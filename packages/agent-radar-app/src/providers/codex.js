import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, opendirSync, readSync, readdirSync, realpathSync, unlinkSync, watch } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { codexRolloutEvent, codexRolloutIdentity, isCodexUuid } from '../../../radar-core/src/parsers/codex-standalone.js'
import { sessionTitle } from '../../../radar-core/src/parsers/dumate.js'
import { contractError, planOf } from '../contract.js'
import { MARKER, configSnapshot, hasWrappedNotify, notifyChange, replaceConfig, sha } from './codex-consent.js'

const apps = ['/Applications/Codex.app', '/Applications/ChatGPT.app', join(homedir(), 'Applications/Codex.app'), join(homedir(), 'Applications/ChatGPT.app')]
const inBundle = ['Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex', 'Contents/Resources/codex']
const cliPaths = ['/opt/homebrew/bin/codex', '/usr/local/bin/codex']
const CODEX_BUNDLE_ID = 'com.openai.codex'
const CODEX_SIGNATURE = `identifier "${CODEX_BUNDLE_ID}" and anchor apple generic and certificate leaf[subject.OU] = "2DC432GLL2"`
const NAVIGATION_AGE_MS = 30 * 60_000
const rolloutThread = /-([a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})\.jsonl$/iu
const MAX_FILES = 128, TAIL = 1024 * 1024, HEAD = 128 * 1024, MAX_CURSOR = MAX_FILES
const POLL_DAYS = 30, OLD_ENTRY_LIMIT = 2048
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

// A rollout is append-only. Repeated starts (including aliases such as
// task_started/turn_started) cannot renew a previous turn. Terminal-only tails
// remain useful after a bounded read, but not when they contradict a known turn.
function acceptTurn(entry, event) {
  const { epochId, ts, state } = event
  if (ts < (entry.lastTs ?? 0)) return false
  if (entry.turn !== epochId) {
    if ((entry.turn && state !== 'running') || entry.past.has(epochId)) return false
    if (entry.turn) {
      entry.past.add(entry.turn)
      if (entry.past.size > 256) entry.past.delete(entry.past.values().next().value)
    }
    entry.turn = epochId
  } else if (entry.terminal || state === 'running') return false
  entry.lastTs = ts
  entry.terminal = state !== 'running'
  return true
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

// The optional name index is append ordered. Keep only names for unambiguous
// rollout roots, never infer identity or activity from an index row.
function threadNames(path, roots, cached) {
  const ids = [...roots].filter(([, entries]) => entries.length === 1).map(([id]) => id).sort()
  if (!ids.length) return
  let fd
  try {
    const stat = noLinks(path, 'isFile')
    if (!stat || stat.uid !== process.getuid() || stat.nlink !== 1 || (stat.mode & 0o022)) return
    const fingerprint = info => JSON.stringify([info.dev, info.ino, info.ctimeMs, info.mtimeMs, info.size, ids])
    const key = fingerprint(stat)
    if (cached?.key === key) return cached
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    if (fingerprint(fstatSync(fd)) !== key || realpathSync(path) !== path) return
    const start = Math.max(0, stat.size - TAIL)
    const bytes = readAt(fd, start, stat.size - start)
    if (bytes.length !== stat.size - start || fingerprint(fstatSync(fd)) !== key || !sameFile(stat, noLinks(path, 'isFile'))) return
    const titles = new Map(), updated = new Map()
    let pos = start ? bytes.indexOf(10) + 1 : 0
    for (let end; (end = bytes.indexOf(10, pos)) >= 0; pos = end + 1) {
      let row
      try { row = JSON.parse(bytes.subarray(pos, end).toString('utf8')) } catch { continue }
      if (!isCodexUuid(row?.id)) continue
      const id = row.id.toLowerCase()
      if (roots.get(id)?.length !== 1) continue
      if (row.updated_at !== undefined) {
        const stamp = typeof row.updated_at === 'string' ? Date.parse(row.updated_at) : NaN
        if (!Number.isSafeInteger(stamp) || stamp < (updated.get(id) ?? 0)) continue
        updated.set(id, stamp)
      }
      titles.set(id, sessionTitle(row.thread_name, [id]))
    }
    return { key, titles }
  } catch { /* An unavailable optional index must not break lifecycle delivery. */ }
  finally { if (fd !== undefined) closeSync(fd) }
}
function dayDirs(root, now, days = 2) {
  return Array.from({ length: days }, (_, ago) => {
    const day = new Date(now); day.setDate(day.getDate() - ago)
    return join(root, String(day.getFullYear()), zero(day.getMonth() + 1), zero(day.getDate()))
  })
}

// Extended discovery is only for the separately approved polling scope. A
// resumed Codex thread appends in the directory of its original creation date.
function recentRollouts(root, time, extended) {
  const listed = []
  const cutoff = new Date(time); cutoff.setDate(cutoff.getDate() - 1); cutoff.setHours(0, 0, 0, 0)
  let remaining = OLD_ENTRY_LIMIT
  for (const [ago, dir] of dayDirs(root, time, extended ? POLL_DAYS : 2).entries()) {
    if (!noLinks(dir, 'isDirectory')) continue
    const directory = opendirSync(dir)
    try {
      while (ago < 2 || remaining > 0) {
        const file = directory.readSync()
        if (!file) break
        if (ago >= 2) remaining--
        if (!file.isFile() || !validRollout(file.name)) continue
        const path = join(dir, file.name)
        const info = noLinks(path, 'isFile')
        if (!info || (ago >= 2 && (info.mtimeMs < cutoff.getTime() || info.mtimeMs > time ||
            info.uid !== process.getuid() || info.nlink !== 1 || (info.mode & 0o022)))) continue
        listed.push({ path, info, older: ago >= 2 })
      }
    } finally { directory.closeSync() }
    if (!remaining) break
  }
  return listed.sort((a, b) => b.info.mtimeMs - a.info.mtimeMs || a.path.localeCompare(b.path)).slice(0, MAX_FILES)
}

/** Standalone Codex adapter v1; options are a trusted assembly/test seam, never RPC input. */
export function createCodexAdapter({ appSupportDirectory, codexHome = join(homedir(), '.codex'),
  bundledNode = process.execPath, pollMs = 2500, now = Date.now, inspectInstall = survey, openApp = launchApp,
  verifyNavigation = verifyNavigationApp } = {}) {
  if (![appSupportDirectory, codexHome, bundledNode].every((p) => typeof p === 'string' && isAbsolute(p) && resolve(p) === p) ||
      !Number.isFinite(pollMs) || pollMs < 20) throw contractError('INVALID_REQUEST')
  const config = join(codexHome, 'config.toml')
  const root = join(codexHome, 'sessions')
  const index = join(codexHome, 'session_index.jsonl')
  const wake = join(appSupportDirectory, 'codex-rollout.wake')
  const contribution = { path: config, marker: MARKER }
  const priorInstall = (ctx) => ctx.owned?.some(v => v.path === config && v.marker === MARKER)
    ? join(homedir(), 'Applications/Agent Radar.app/Contents/Resources/node/bin/node') : undefined
  const writeDiff = '+ Add Radar notify chain around existing command (if any); original arguments redacted.\n+ Wake local rollout reader; does not send the payload to Radar.'
  const risks = ['Only Codex JSONL rollouts from today/yesterday are monitored. No account, login or transcript summaries are read from config.',
    'Only an existing supported top-level single-line notify can be chained; existing commands still receive the original arguments and payload.',
    'Open only opens the app. Return to session only requests navigation for a verified local desktop thread; no prompt, continuation or confirmation of target arrival. Approvals and dispatch are unavailable.']
  const pollingRisks = [
    `Codex read-only polling: scan today's and yesterday's rollout directories plus up to ${OLD_ENTRY_LIMIT} older entries across ${POLL_DAYS} days for files updated today or yesterday. Monitor lifecycle metadata in the ${MAX_FILES} most recent files, not conversations or credentials.`,
    'Another notifier wraps the previous Radar command. Radar checks config ownership only and will not edit it or run the wrapper. Disconnect stops polling; cleanup remains pending until the original notify chain is restored manually.',
    risks[2],
  ]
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
    const installed = priorInstall(ctx)
    let after
    try { after = notifyChange(before.bytes, wake, bundledNode, false, installed) }
    catch (error) {
      if (error.code !== 'CONFLICT' || !hasWrappedNotify(before.bytes, wake, bundledNode, installed)) throw error
      return { before, after: null, extended: true, raw: { reads: [root, config], writes: [], dialogs: [], risks: pollingRisks } }
    }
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
          !sameFile(target, stat) || stat.size !== target.offset || stat.size < target.observedOffset || realpathSync(target.path) !== target.path) return false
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
    titlePlan: () => ({ reads: [index], writes: [], dialogs: [], risks: [
      '只读 Codex 会话索引末尾最多 1 MiB，按完整线程 ID 匹配 thread_name。会话名经脱敏、截断后显示在列表和提醒中，仍可能包含私人信息。不会读取额外对话或改写配置。',
    ] }),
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
      const after = notifyChange(before.bytes, wake, bundledNode, true, priorInstall(ctx))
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
      const { raw, extended = false } = preview(ctx)
      // Check both directions: a wrapper appearing between approval and attach
      // may not expand the window; a disappearing wrapper may not enable wake.
      if (extended !== (ctx.approvedPlan?.risks?.[0] === pollingRisks[0]) ||
          (extended && ctx.approvedPlan.planId !== planOf(adapter.id, raw, ctx.detection?.version).planId)) throw contractError('NOT_AUTHORIZED')
      const app = inspectInstall().app
      let navApp
      if (app) {
        try { if (await verifyNavigation(app, ctx)) navApp = app } catch { /* Explicit App-only capability. */ }
      }
      guard(ctx)
      if (!extended) ensureWake()
      let poll, watcher, scheduled, stopped = false, initial = true
      const positions = new Map(Array.isArray(previous?.files) ? previous.files.slice(-MAX_CURSOR) : [])
      const entries = new Map()
      const roots = new Map()
      let names
      function dispose() {
        if (stopped) return
        stopped = true
        clearInterval(poll); clearTimeout(scheduled); watcher?.close()
        names = undefined
        roots.clear(); entries.clear()
        if (live?.roots === roots) live = null
        ctx.signal.removeEventListener('abort', dispose)
        if (!extended) {
          try { if (noLinks(wake, 'isFile')) unlinkSync(wake) } catch {}
        }
      }
      function scan() {
        if (stopped || ctx.signal.aborted) return
        const selection = noLinks(codexHome, 'isDirectory') && noLinks(root, 'isDirectory')
          ? recentRollouts(root, now(), extended) : []
        const permitted = new Set(selection.map(({ path }) => path)); const offers = []
        roots.clear()
        for (const path of entries.keys()) if (!permitted.has(path)) entries.delete(path)
        for (const path of positions.keys()) if (!permitted.has(path)) positions.delete(path)
        for (const { path, info, older } of selection) {
          guard(ctx)
          let fd
          try {
            fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
            const stat = fstatSync(fd)
            if (!stat.isFile() || !sameFile(info, stat) || realpathSync(path) !== path || stat.uid !== process.getuid() ||
                stat.nlink !== 1 || (stat.mode & 0o022) || (older && stat.mtimeMs !== info.mtimeMs)) continue
            let entry = entries.get(path)
            const saved = positions.get(path)
            const currentFile = sameFile(saved, stat) && saved.offset <= stat.size
            if (!currentFile) positions.delete(path)
            if (!entry || !sameFile(entry, stat) || entry.offset > stat.size) {
              const first = firstRecord(fd, stat.size)
              const identity = codexRolloutIdentity(first)
              if (!identity) continue
              const desktop = desktopThread(path, first, identity.sessionId)
              entry = { ...identity, path, dev: stat.dev, ino: stat.ino, offset: currentFile ? saved.offset : 0, past: new Set(),
                client: desktop ? 'desktop' : identity.root && first.payload.source === 'cli' ? 'cli' : undefined,
                desktop: !older && desktop }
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
              if (!event || (row.payload.thread_id !== undefined && (!isCodexUuid(row.payload.thread_id) ||
                  row.payload.thread_id.toLowerCase() !== entry.sessionId))) continue
              if (entry.client) event.client = entry.client
              orderTs = Math.max(orderTs, event.ts)
              // A large append may skip unrelated rows. A complete, timestamped
              // lifecycle row in the retained tail can still be new evidence.
              const replay = initial || event.ts < subscribedAt
              if (!acceptTurn(entry, event) && !replay) continue
              if (!replay && event.ts >= (entry.liveAt ?? 0)) {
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
        names = ctx.titlesEnabled?.() === true ? threadNames(index, roots, names) : undefined
        for (const [sessionId, targets] of roots) {
          const title = names?.titles.get(sessionId) ?? null
          for (const target of targets) {
            // Rename/clear without another lifecycle row. Keep the last event's
            // time and omit actions so this cannot renew or replace navigation.
            if (target.titleAt && target.title !== title && !emit({ src: 'codex', sessionId, root: true,
              kind: 'session-metadata', state: 'unknown', ts: target.titleAt, eventId: randomUUID(), title }, { replay: true })) {
              throw contractError('OFFLINE')
            }
            target.title = title
            target.titleAt = target.liveAt
          }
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
              dayDirs(root, now()).includes(dirname(path)) &&
              stat.uid === process.getuid() && stat.nlink === 1 && !(stat.mode & 0o022) &&
              event.ts <= now() && now() - event.ts < NAVIGATION_AGE_MS) actions.push('resume')
          const title = event.root ? names?.titles.get(event.sessionId) ?? null : null
          if (!emit({ ...event, title, ...(actions.length ? { ref: event.sessionId } : {}), actions }, { replay, cursor: { files: [...positions] } })) {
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
        if (!extended) {
          watcher = watch(wake, { persistent: false }, () => { if (!scheduled) scheduled = setTimeout(() => { scheduled = undefined; safeScan() }, 30) })
          watcher.on('error', () => { watcher.close(); watcher = undefined })
        }
        // Do cold replay only after runtime attaches: its pre-attach queue is intentionally bounded.
        scheduled = setTimeout(() => { scheduled = undefined; safeScan() }, 0)
        poll = setInterval(safeScan, pollMs)
      } catch (error) { dispose(); throw error }
      return { unsubscribe: dispose }
    },
  }
  return Object.freeze(adapter)
}
