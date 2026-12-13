import { spawn, spawnSync } from 'node:child_process'
import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, realpathSync, unlinkSync, watch } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { codexRolloutEvent, codexRolloutIdentity, isCodexUuid } from '../../../radar-core/src/parsers/codex-standalone.js'
import { contractError, planOf } from '../contract.js'
import { MARKER, configSnapshot, notifyChange, replaceConfig, sha } from './codex-consent.js'

const apps = ['/Applications/Codex.app', '/Applications/ChatGPT.app', join(homedir(), 'Applications/Codex.app'), join(homedir(), 'Applications/ChatGPT.app')]
const inBundle = ['Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex', 'Contents/Resources/codex']
const cliPaths = ['/opt/homebrew/bin/codex', '/usr/local/bin/codex']
const CODEX_BUNDLE_ID = 'com.openai.codex'
const CODEX_SIGNATURE = `identifier "${CODEX_BUNDLE_ID}" and anchor apple generic and certificate leaf[subject.OU] = "2DC432GLL2"`
const NAVIGATION_AGE_MS = 30 * 60_000
const rolloutThread = /-([a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})\.jsonl$/iu
const MAX_FILES = 128, TAIL = 1024 * 1024, HEAD = 128 * 1024, MAX_CURSOR = MAX_FILES
const zero = (n) => String(n).padStart(2, '0')
const sameFile = (a, b) => a?.dev === b?.dev && a?.ino === b?.ino
const validRollout = (name) => /^rollout-[\w.-]+\.jsonl$/u.test(name)
const guard = (ctx) => ctx.signal.throwIfAborted()
const absent = (e) => ['ENOENT', 'ENOTDIR'].includes(e.code)
function noLinks(path, expected) {
  try {
    const info = lstatSync(path)
    if (!info[expected]() || realpathSync(path) !== path) throw contractError('CONFLICT')
    return info
  } catch (error) { if (!absent(error)) throw error }
}
function toolOutput(path, args) {
  const out = spawnSync(path, args, { timeout: 500, encoding: 'utf8', maxBuffer: 2048, stdio: ['ignore', 'pipe', 'ignore'] })
  return out.status === 0 ? out.stdout.trim() : null
}
function survey() {
  if (process.platform !== 'darwin') return { installed: false, supported: false }
  const app = apps.find((candidate) => toolOutput('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', join(candidate, 'Contents/Info.plist')]) === CODEX_BUNDLE_ID)
  const bins = [...(app ? inBundle.map((p) => join(app, p)) : []), ...cliPaths]
  for (const bin of bins) {
    const version = /^codex-cli ([\w.+-]{1,80})$/u.exec(toolOutput(bin, ['--version']) ?? '')?.[1]
    if (version) return { installed: true, version, app, running: toolOutput('/usr/bin/pgrep', ['-x', 'codex']) !== null }
  }
  return { installed: Boolean(app), app, supported: Boolean(!app) }
}
function schemeDeclared(app) {
  try {
    if (!apps.includes(app) || !noLinks(app, 'isDirectory')) return false
    const plist = join(app, 'Contents', 'Info.plist')
    if (!noLinks(plist, 'isFile') || toolOutput('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', plist]) !== CODEX_BUNDLE_ID) return false
    const raw = toolOutput('/usr/bin/plutil', ['-extract', 'CFBundleURLTypes', 'json', '-o', '-', plist])
    const urlTypes = JSON.parse(raw)
    return Array.isArray(urlTypes) && urlTypes.some((v) => Array.isArray(v?.CFBundleURLSchemes) && v.CFBundleURLSchemes.includes('codex'))
  } catch { return false }
}
function runNative(program, args, ctx, timeout = 3000) {
  guard(ctx)
  return new Promise((done, reject) => {
    const child = spawn(program, args, { stdio: 'ignore', signal: ctx.signal, timeout })
    child.once('error', reject)
    child.once('close', (code) => code === 0 ? done() : reject(contractError('ACTION_UNAVAILABLE')))
  })
}
async function verifyNavigationApp(app, ctx) {
  if (!schemeDeclared(app)) return false
  const before = noLinks(app, 'isDirectory')
  if (!before) return false
  await runNative('/usr/bin/codesign', ['--verify', '--strict', `-R=${CODEX_SIGNATURE}`, app], ctx, 2000)
  const after = noLinks(app, 'isDirectory')
  return sameFile(before, after) && before.ctimeMs === after.ctimeMs
}
function launchApp(app, ctx, url) {
  return runNative('/usr/bin/open', ['-a', app, ...(url === undefined ? [] : [url])], ctx)
}
function desktopThread(path, row, ref) {
  // Only evidence for a local Codex Desktop thread. CLI/app-server metadata can
  // form a task row, but does not establish desktop addressability. Filename
  // corroborates the structured ID; it can never establish it on its own.
  const meta = row?.payload
  return codexRolloutIdentity(row)?.root === true && meta?.source === 'vscode' && meta.originator === 'Codex Desktop' &&
    isCodexUuid(meta.id) && meta.id.toLowerCase() === ref && rolloutThread.exec(basename(path))?.[1]?.toLowerCase() === ref
}
function readAt(fd, pos, amount) {
  const data = Buffer.alloc(amount)
  return data.subarray(0, readSync(fd, data, 0, data.length, pos))
}
function records(bytes, offset) {
  const out = []
  let last = 0
  for (let end; (end = bytes.indexOf(10, last)) !== -1; last = end + 1) {
    try { out.push({ row: JSON.parse(bytes.subarray(last, end).toString('utf8')), start: offset + last, end: offset + end + 1 }) } catch {}
  }
  return { out, offset: offset + last }
}
function firstRecord(fd, size) {
  const bytes = readAt(fd, 0, Math.min(HEAD, size))
  const end = bytes.indexOf(10)
  if (end < 0) return null
  try { return JSON.parse(bytes.subarray(0, end).toString('utf8')) } catch { return null }
}
function dayDirs(root, now) {
  return [0, -1].map((delta) => {
    const day = new Date(now); day.setDate(day.getDate() + delta)
    return join(root, String(day.getFullYear()), zero(day.getMonth() + 1), zero(day.getDate()))
  })
}

/** Standalone Codex adapter v1; options are a trusted assembly/test seam, never RPC input. */
export function createCodexAdapter({ appSupportDirectory, codexHome = join(homedir(), '.codex'),
  bundledNode = process.execPath, pollMs = 2500, now = Date.now, inspectInstall = survey, openApp = launchApp,
  verifyNavigation = verifyNavigationApp } = {}) {
  if (![appSupportDirectory, codexHome, bundledNode].every((p) => typeof p === 'string' && isAbsolute(p) && resolve(p) === p) ||
      !Number.isFinite(pollMs) || pollMs < 20) throw contractError('INVALID_REQUEST')
  const config = join(codexHome, 'config.toml')
  const root = join(codexHome, 'sessions')
  const wake = join(appSupportDirectory, 'codex-rollout.wake')
  const contribution = { path: config, marker: MARKER }
  const writeDiff = '+ Add Radar notify chain around existing command (if any); original arguments redacted.\n+ Wake local rollout reader; does not send the payload to Radar.'
  const risks = ['Only Codex JSONL rollouts from today/yesterday are monitored. No account, login or transcript summaries are read from config.',
    'Only an existing supported top-level single-line notify can be chained; existing commands still receive the original arguments and payload.',
    'Open only opens the app. Return to session only requests navigation for a verified local desktop thread; no prompt, continuation or confirmation of target arrival. Approvals and dispatch are unavailable.']
  let live = null
  function ensureWake() {
    mkdirSync(appSupportDirectory, { recursive: true, mode: 0o700 })
    const parent = noLinks(appSupportDirectory, 'isDirectory')
    if (parent?.uid !== process.getuid() || (parent?.mode & 0o022)) throw contractError('CONFLICT')
    const fd = openSync(wake, constants.O_RDONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
    try {
      const info = fstatSync(fd)
      if (!info.isFile() || info.uid !== process.getuid() || info.nlink !== 1 || (info.mode & 0o077)) throw contractError('CONFLICT')
    } finally { closeSync(fd) }
  }
  function preview(ctx) {
    guard(ctx)
    noLinks(codexHome, 'isDirectory')
    noLinks(root, 'isDirectory')
    const before = configSnapshot(config)
    const after = notifyChange(before.bytes, wake, bundledNode)
    return { before, after, raw: { reads: [root, config], writes: after === null ? [] : [{ ...contribution, beforeHash: sha(before.bytes), diff: writeDiff }],
      dialogs: [], risks } }
  }
  function currentNavigation(ref) {
    const targets = live?.roots.get(ref)
    if (!targets || targets.length !== 1) return false
    const [target] = targets
    const time = now()
    if (!target.desktop || !target.liveAt || time - target.liveAt >= NAVIGATION_AGE_MS || target.liveAt > time ||
        !dayDirs(root, time).includes(dirname(target.path))) return false
    // Also reject a duplicate canonical thread filename that arrived after the
    // latest poll; never guess which of two local rollouts is authoritative.
    let fd
    try {
      let matching = 0
      for (const dir of dayDirs(root, time)) {
        if (!noLinks(dir, 'isDirectory')) continue
        for (const name of readdirSync(dir)) {
          if (validRollout(name) && rolloutThread.exec(name)?.[1]?.toLowerCase() === ref && ++matching > 1) return false
        }
      }
      if (matching !== 1) return false
      const info = noLinks(target.path, 'isFile')
      if (!info || !sameFile(target, info)) return false
      fd = openSync(target.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      const stat = fstatSync(fd)
      if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || (stat.mode & 0o022) ||
          !sameFile(target, stat) || stat.size < target.observedOffset || realpathSync(target.path) !== target.path) return false
      const first = firstRecord(fd, stat.size)
      if (!desktopThread(target.path, first, ref)) return false
      // A same-inode truncate/rewrite can preserve the size and header but lose
      // the event that authorized the row. Recheck that exact structural event.
      const bytes = readAt(fd, target.observedStart, target.observedOffset - target.observedStart)
      const row = records(bytes, target.observedStart).out[0]
      return row?.end === target.observedOffset && codexRolloutEvent(row.row, codexRolloutIdentity(first))?.eventId === target.observedEvent
    } catch { return false } finally { if (fd !== undefined) closeSync(fd) }
  }
  function recheck(ctx, version) {
    guard(ctx)
    const actual = inspectInstall()
    if (!actual.installed || actual.supported === false || !version || actual.version !== version) throw contractError('VERSION_CHANGED')
    guard(ctx)
  }
  const adapter = {
    id: 'codex',
    detect(ctx) { guard(ctx); const { app: _app, ...result } = inspectInstall(); return result },
    plan(ctx) { return preview(ctx).raw },
    apply(plan, consent, ctx) {
      guard(ctx)
      if (!consent?.allow || consent.src !== adapter.id || consent.planId !== plan?.planId) throw contractError('NOT_AUTHORIZED')
      recheck(ctx, consent.version)
      const { before, after, raw } = preview(ctx)
      const expected = planOf(adapter.id, raw, consent.version)
      if (expected.planId !== plan.planId) throw contractError('CONFIG_DRIFT')
      if (after === null) return []
      replaceConfig(config, before, after, () => recheck(ctx, consent.version))
      return [contribution]
    },
    revoke(contributions, ctx) {
      guard(ctx)
      if (contributions.length > 1 || contributions.some((v) => v.path !== config || v.marker !== MARKER)) throw contractError('CONFLICT')
      if (!contributions.length || !noLinks(codexHome, 'isDirectory')) return
      const before = configSnapshot(config)
      const after = notifyChange(before.bytes, wake, bundledNode, true)
      if (after !== null) replaceConfig(config, before, after, () => guard(ctx))
    },
    capabilities(ctx) {
      guard(ctx)
      const app = inspectInstall().app
      return !app ? [] : live?.navApp === app ? ['open', 'resume'] : ['open']
    },
    async invoke(action, ref, ctx) {
      guard(ctx)
      const app = inspectInstall().app
      if (!isCodexUuid(ref) || !live?.roots.has(ref.toLowerCase()) || !app) throw contractError('ACTION_UNAVAILABLE')
      if (action === 'open') { await openApp(app, ctx); return }
      if (action !== 'resume' || ref !== ref.toLowerCase() || live.navApp !== app || !currentNavigation(ref)) throw contractError('ACTION_UNAVAILABLE')
      const subscription = live
      try {
        if (!await verifyNavigation(app, ctx)) throw contractError('ACTION_UNAVAILABLE')
        guard(ctx)
        if (live !== subscription || inspectInstall().app !== app || !currentNavigation(ref)) throw contractError('ACTION_UNAVAILABLE')
        // The open result is only Launch Services delivery, not the active thread.
        await openApp(app, ctx, `codex://threads/${ref}`)
      } catch { throw contractError('ACTION_UNAVAILABLE') }
    },
    async subscribe(previous, emit, ctx) {
      guard(ctx)
      if (live) throw contractError('CONFLICT')
      const app = inspectInstall().app
      let navApp
      if (app) {
        try { if (await verifyNavigation(app, ctx)) navApp = app } catch { /* Explicit App-only capability. */ }
      }
      guard(ctx)
      ensureWake()
      let poll, watcher, scheduled, stopped = false, initial = true
      const positions = new Map(Array.isArray(previous?.files) ? previous.files.slice(-MAX_CURSOR) : [])
      const entries = new Map()
      const roots = new Map()
      function dispose() {
        if (stopped) return
        stopped = true
        clearInterval(poll); clearTimeout(scheduled); watcher?.close()
        if (live?.roots === roots) live = null
        ctx.signal.removeEventListener('abort', dispose)
        try { if (noLinks(wake, 'isFile')) unlinkSync(wake) } catch {}
      }
      function scan() {
        if (stopped || ctx.signal.aborted) return
        const listed = []
        if (noLinks(codexHome, 'isDirectory') && noLinks(root, 'isDirectory')) {
          for (const dir of dayDirs(root, now())) {
            if (!noLinks(dir, 'isDirectory')) continue
            for (const file of readdirSync(dir, { withFileTypes: true })) {
              if (!file.isFile() || !validRollout(file.name)) continue
              const path = join(dir, file.name)
              const info = noLinks(path, 'isFile')
              if (info) listed.push({ path, info })
            }
          }
        }
        const selection = listed.sort((a, b) => b.info.mtimeMs - a.info.mtimeMs || a.path.localeCompare(b.path)).slice(0, MAX_FILES)
        const permitted = new Set(selection.map(({ path }) => path)); const offers = []
        roots.clear()
        for (const path of entries.keys()) if (!permitted.has(path)) entries.delete(path)
        for (const path of positions.keys()) if (!permitted.has(path)) positions.delete(path)
        for (const { path, info } of selection) {
          guard(ctx)
          let fd
          try {
            fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
            const stat = fstatSync(fd)
            if (!stat.isFile() || !sameFile(info, stat) || realpathSync(path) !== path) continue
            let entry = entries.get(path)
            const saved = positions.get(path)
            const currentFile = sameFile(saved, stat) && saved.offset <= stat.size
            if (!currentFile) positions.delete(path)
            if (!entry || !sameFile(entry, stat) || entry.offset > stat.size) {
              const first = firstRecord(fd, stat.size)
              const identity = codexRolloutIdentity(first)
              if (!identity) continue
              entry = { ...identity, path, dev: stat.dev, ino: stat.ino, offset: currentFile ? saved.offset : 0,
                desktop: desktopThread(path, first, identity.sessionId) }
              entries.set(path, entry)
            }
            if (entry.root) {
              if (!roots.has(entry.sessionId)) roots.set(entry.sessionId, [])
              roots.get(entry.sessionId).push(entry)
            }
            if (stat.size <= entry.offset) continue
            const start = Math.max(entry.offset, stat.size - TAIL)
            let bytes = readAt(fd, start, stat.size - start)
            let base = start
            if (start > entry.offset) { const newline = bytes.indexOf(10); base += newline + 1; bytes = newline < 0 ? Buffer.alloc(0) : bytes.subarray(newline + 1) }
            const read = records(bytes, base)
            const identity = { sessionId: entry.sessionId, ...(entry.root ? { root: true } : entry.parentId ? { parentId: entry.parentId } : {}) }
            let orderTs = -Infinity
            for (const { row, start: eventStart, end } of read.out) {
              const event = codexRolloutEvent(row, identity)
              if (!event) continue
              orderTs = Math.max(orderTs, event.ts)
              const replay = initial || (start > entry.offset) || (!currentFile && event.ts < subscribedAt)
              if (!replay && event.ts > (entry.liveAt ?? 0)) {
                entry.liveAt = event.ts
                entry.observedStart = eventStart
                entry.observedOffset = end
                entry.observedEvent = event.eventId
              }
              offers.push({ path, end, stat, orderTs, event, replay })
            }
            entry.offset = read.offset
          } catch (error) { if (!absent(error)) throw error }
          finally { if (fd !== undefined) closeSync(fd) }
        }
        // Cross-file order is deterministic. Freeze committed cursors only after emit accepts;
        // leave a rejected event available for replay on the next subscribe.
        offers.sort((a, b) => a.orderTs - b.orderTs || a.path.localeCompare(b.path) || a.end - b.end)
        for (const offer of offers) {
          const { path, event, end, stat, replay } = offer
          const prior = positions.get(path)
          positions.set(path, { dev: stat.dev, ino: stat.ino, offset: Math.max(end, prior?.offset ?? 0) })
          const targets = roots.get(event.sessionId)
          const actions = event.root && app ? ['open'] : []
          if (!replay && !initial && navApp && event.root && targets?.length === 1 && targets[0].desktop &&
              stat.uid === process.getuid() && stat.nlink === 1 && !(stat.mode & 0o022) &&
              event.ts <= now() && now() - event.ts < NAVIGATION_AGE_MS) actions.push('resume')
          if (!emit({ ...event, ...(actions.length ? { ref: event.sessionId } : {}), actions }, { replay, cursor: { files: [...positions] } })) {
            if (prior) positions.set(path, prior); else positions.delete(path)
            throw contractError('OFFLINE')
          }
        }
        for (const [path, entry] of entries) positions.set(path, { dev: entry.dev, ino: entry.ino, offset: entry.offset })
        initial = false
      }
      function safeScan() {
        try { scan() } catch (error) { dispose(); ctx.disconnect(['EACCES', 'EPERM'].includes(error?.code) ? 'PERMISSION_DENIED' : error?.code ?? 'OFFLINE') }
      }
      const subscribedAt = now()
      live = { roots, navApp }
      ctx.signal.addEventListener('abort', dispose, { once: true })
      try {
        watcher = watch(wake, { persistent: false }, () => { if (!scheduled) scheduled = setTimeout(() => { scheduled = undefined; safeScan() }, 30) })
        watcher.on('error', () => { watcher.close(); watcher = undefined })
        // Do cold replay only after runtime attaches: its pre-attach queue is intentionally bounded.
        scheduled = setTimeout(() => { scheduled = undefined; safeScan() }, 0)
        poll = setInterval(safeScan, pollMs)
      } catch (error) { dispose(); throw error }
      return { unsubscribe: dispose }
    },
  }
  return Object.freeze(adapter)
}
