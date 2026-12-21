import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, normalize } from 'node:path'
import { promisify } from 'node:util'
import { createStandaloneDesktopAudit, desktopSessionId } from '../../../radar-core/src/standalone-claude-desktop.js'
import { sessionTitle } from '../../../radar-core/src/parsers/dumate.js'
import { contractError } from '../contract.js'
import { bindCoworkTarget } from './claude-cowork-action.js'

const exec = promisify(execFile)
const ID = 'claude-desktop'
const BUNDLE_ID = 'com.anthropic.claudefordesktop'
const AUDIT_ROOT = join(homedir(), 'Library', 'Application Support', 'Claude-3p', 'local-agent-mode-sessions')
const APP_PATHS = ['/Applications/Claude.app', join(homedir(), 'Applications', 'Claude.app')]
const RISK = '只读 Cowork 审计文件（<账户>/00000000/<会话>/audit.jsonl），只提取状态与时间。仅打开 Claude，不定位会话、不代批或作答。'
const UUID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/u
const MIRROR_LIMIT = 512 * 1024
const BLOCK = 128 * 1024, TAIL = 1024 * 1024, LINE_MAX = 1024 * 1024, MAX_SESSIONS = 128
const absent = error => ['ENOENT', 'ENOTDIR'].includes(error?.code)
const denied = error => ['EACCES', 'EPERM', 'ELOOP', 'PERMISSION_DENIED'].includes(error?.code)
const keyOf = stat => `${stat.dev}:${stat.ino}`

async function localApp(signal) {
  for (const app of APP_PATHS) {
    signal.throwIfAborted()
    try {
      if (!(await lstat(app)).isDirectory()) continue
      const plist = join(app, 'Contents', 'Info.plist')
      const read = (field) => exec('/usr/libexec/PlistBuddy', ['-c', `Print ${field}`, plist], { signal, timeout: 1500, maxBuffer: 4096 })
      const { stdout: bundle } = await read('CFBundleIdentifier')
      if (bundle.trim() !== BUNDLE_ID) continue
      const { stdout: ver } = await read('CFBundleShortVersionString')
      const version = ver.trim().slice(0, 120) || undefined
      let running
      try {
        // Process names only: no process arguments, environment or account storage.
        const { stdout } = await exec('/bin/ps', ['-axo', 'comm'], { signal, timeout: 1500, maxBuffer: 512 * 1024 })
        running = stdout.split('\n').some(line => APP_PATHS.some(path => line.trim() === `${path}/Contents/MacOS/Claude`))
      } catch { signal.throwIfAborted() }
      return { installed: true, running, version }
    } catch (error) { signal.throwIfAborted(); if (denied(error)) throw error }
  }
  return { installed: false }
}

async function localOpen(signal) {
  await exec('/usr/bin/open', ['-b', BUNDLE_ID], { signal, timeout: 2500, maxBuffer: 4096 })
}

async function auditDirectory(path) {
  const dir = await lstat(path)
  if (!dir.isDirectory() || await realpath(path) !== path) throw contractError('PERMISSION_DENIED')
  return keyOf(dir)
}

async function auditEntries(root, signal) {
  const out = []
  for (const account of await readdir(root, { withFileTypes: true })) {
    if (!account.isDirectory()) continue
    const bucket = join(root, account.name, '00000000')
    let sessions
    try { await auditDirectory(bucket); sessions = await readdir(bucket, { withFileTypes: true }) }
    catch (error) { if (absent(error) || error.code === 'PERMISSION_DENIED') continue; throw error }
    for (const session of sessions) {
      signal.throwIfAborted()
      if (!session.isDirectory()) continue
      const path = join(bucket, session.name, 'audit.jsonl')
      try {
        const stat = await lstat(path)
        if (stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid() && !(stat.mode & 0o022)) {
          out.push({ path, account: account.name, directory: session.name, sid: desktopSessionId(account.name, session.name), stat })
        }
      } catch (error) { if (!absent(error)) throw error }
    }
  }
  return out.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs || a.sid.localeCompare(b.sid)).slice(0, MAX_SESSIONS)
}

// The 8-digit directory is only a candidate selector. The file name must agree with
// its complete Cowork ID, and each emitted audit event must prove the same CLI UUID.
async function titleMirror(auditPath, root, rootKey, enabled) {
  const session = dirname(auditPath), bucket = dirname(session), short = basename(session)
  if (!enabled() || !/^[a-f\d]{8}$/u.test(short)) return
  let file
  try {
    const bucketKey = await auditDirectory(bucket)
    const matches = (await readdir(bucket)).filter(name => name.startsWith(`local_${short}-`) &&
      name.endsWith('.json') && UUID.test(name.slice(6, -5)))
    if (!enabled() || matches.length !== 1) return
    const path = join(bucket, matches[0])
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = await file.stat()
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || (stat.mode & 0o022) ||
        stat.size < 2 || stat.size > MIRROR_LIMIT || await realpath(path) !== path ||
        await auditDirectory(bucket) !== bucketKey || await auditDirectory(root) !== rootKey || !enabled()) return
    const bytes = Buffer.alloc(stat.size + 1)
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
    const after = await lstat(path)
    if (!enabled() || bytesRead !== stat.size || keyOf(after) !== keyOf(stat) || after.ctimeMs !== stat.ctimeMs) return
    const meta = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes.subarray(0, bytesRead)))
    if (meta?.sessionId !== matches[0].slice(0, -5) || typeof meta.cliSessionId !== 'string' || !UUID.test(meta.cliSessionId)) return
    const title = sessionTitle(meta.title, [meta.sessionId, meta.cliSessionId, short, basename(dirname(bucket))])
    return { cli: meta.cliSessionId, id: meta.sessionId, title }
  } catch { /* A missing, malformed or inaccessible title cannot interrupt status observation. */ }
  finally { await file?.close().catch(() => {}) }
}

/** Factory options are assembly/test injections only, never passed through worker RPC or environment. */
export function createClaudeDesktopAdapter({ auditRoot = AUDIT_ROOT, probe = localApp, openApp = localOpen,
  intervalMs = 1000, scanMs = 5000, now = Date.now } = {}) {
  if (!isAbsolute(auditRoot) || normalize(auditRoot) !== auditRoot || auditRoot === '/') throw new TypeError('Invalid audit directory')
  let activeRefs = new Set()
  const legacyPlan = () => ({ reads: [auditRoot], writes: [], dialogs: [], risks: [RISK] })
  const preview = () => ({ reads: [auditRoot, join(auditRoot, '<账户>', '00000000', 'local_<UUID>.json')], writes: [], dialogs: [],
    risks: [RISK, '另只读同账户的 Cowork 会话元数据文件，仅以会话标识核对标题，脱敏并截断后显示在列表和提醒中。文件可能含首条消息等私人信息，不提取这些字段；标题本身仍可能包含隐私。'] })
  function noContributions(rows) {
    if (!Array.isArray(rows) || rows.length) throw contractError('INVALID_CONTRIBUTIONS')
  }
  return Object.freeze({
    id: ID,
    legacyPlan,
    detect: ({ signal }) => probe(signal),
    async plan({ signal }) {
      signal.throwIfAborted()
      try { await auditDirectory(auditRoot); await readdir(auditRoot) }
      catch (error) { if (!absent(error)) throw error } // No Cowork sessions yet; authorize the fixed future location.
      signal.throwIfAborted()
      return preview()
    },
    apply(plan, consent, { signal }) {
      signal.throwIfAborted()
      if (consent?.allow !== true || consent.src !== ID || consent.planId !== plan?.planId || !plan.planId) throw contractError('NOT_AUTHORIZED')
      const expected = preview()
      if (JSON.stringify(plan.reads) !== JSON.stringify(expected.reads) || plan.dialogs?.length !== 0 ||
          JSON.stringify(plan.risks) !== JSON.stringify(expected.risks)) throw contractError('INVALID_PLAN')
      noContributions(plan.writes)
      return []
    },
    capabilities: () => ['open'],
    async invoke(action, ref, { signal }) {
      if (action !== 'open' || !activeRefs.has(ref)) throw contractError('ACTION_UNAVAILABLE')
      const app = await probe(signal)
      signal.throwIfAborted()
      if (!activeRefs.has(ref)) throw contractError('ACTION_UNAVAILABLE')
      if (!app.installed) throw contractError('NOT_INSTALLED')
      await openApp(signal) // No path, deep link, session id or payload is passed to the launcher.
    },
    revoke(contribs) { noContributions(contribs); activeRefs.clear() },
    async subscribe(cursor, emit, { signal, disconnect, detection, titlesEnabled, updateTitle }) {
      signal.throwIfAborted()
      const subscribedAt = now()
      const refs = new Set()
      activeRefs = refs
      const streams = new Map()
      let checkpoints = { ...cursor }
      let timer, pending, stopped = false, entries = [], authorizedRoot, nextScan = -Infinity
      let seenRunning = detection?.running === true, offlineScans = 0
      const close = () => { stopped = true; clearTimeout(timer); refs.clear() }
      const ended = () => stopped || signal.aborted
      const canReadTitles = () => !ended() && titlesEnabled?.() === true
      async function scan(initial = false) {
        let rootKey
        try { rootKey = await auditDirectory(auditRoot) }
        catch (error) { if (!authorizedRoot && absent(error)) return; throw error }
        if (authorizedRoot && rootKey !== authorizedRoot) throw contractError('OFFLINE')
        authorizedRoot = rootKey
        const found = await auditEntries(auditRoot, signal)
        const keep = new Set(found.map(x => x.sid))
        for (const sid of streams.keys()) if (!keep.has(sid)) { streams.delete(sid); refs.delete(sid) }
        checkpoints = Object.fromEntries(Object.entries(checkpoints).filter(([sid]) => keep.has(sid)))
        entries = found
        // Capture the first scan's file lengths before reading any body. Bytes appended past them are not history.
        for (const { sid, stat } of found) if (!streams.has(sid)) {
          const checkpoint = checkpoints[sid]
          const position = checkpoint?.key === keyOf(stat) && Number.isSafeInteger(checkpoint.position) &&
            checkpoint.position >= 0 && checkpoint.position <= stat.size ? checkpoint.position : 0
          const offset = Math.max(0, position - TAIL, stat.size - TAIL)
          streams.set(sid, { key: keyOf(stat), offset, discard: offset > 0, bytes: Buffer.alloc(0),
            historyEnd: initial ? stat.size : 0, decode: createStandaloneDesktopAudit(sid) })
        }
      }
      async function read(entry) {
        const { sid, path } = entry
        let fd
        try {
          const parent = dirname(path)
          await auditDirectory(parent)
          fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
          const stat = await fd.stat()
          if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || (stat.mode & 0o022) ||
              await realpath(path) !== path || keyOf(await lstat(path)) !== keyOf(stat) ||
              await auditDirectory(auditRoot) !== authorizedRoot) return
          let stream = streams.get(sid)
          if (stream.key !== keyOf(stat) || stream.offset > stat.size) {
            const offset = Math.max(0, stat.size - TAIL)
            stream = { ...stream, key: keyOf(stat), offset, discard: offset > 0, bytes: Buffer.alloc(0), historyEnd: stat.size,
              titleIdentity: undefined, lastTitleCheck: undefined }
            streams.set(sid, stream)
          }
          const length = Math.min(stat.size - stream.offset, BLOCK)
          if (ended()) return
          if (length <= 0) {
            if (updateTitle && canReadTitles() && stream.titleIdentity &&
                (stream.lastTitleCheck === undefined || now() - stream.lastTitleCheck >= Math.max(scanMs, 5000))) {
              stream.lastTitleCheck = now()
              const mirror = await titleMirror(path, auditRoot, authorizedRoot, canReadTitles)
              if (canReadTitles() && keyOf(await lstat(path)) === stream.key && canReadTitles()) {
                if (mirror?.cli === stream.titleIdentity) stream.coworkId ??= mirror.id
                updateTitle(sid, mirror?.cli === stream.titleIdentity && mirror.id === stream.coworkId ? mirror.title ?? null : null)
              }
            }
            return
          }
          const chunk = Buffer.alloc(length)
          const { bytesRead } = await fd.read(chunk, 0, length, stream.offset)
          if (!bytesRead || ended()) return
          const base = stream.offset - stream.bytes.length
          stream.offset += bytesRead
          const buffer = Buffer.concat([stream.bytes, chunk.subarray(0, bytesRead)])
          let from = 0, newline, mirror
          while (!ended() && (newline = buffer.indexOf(10, from)) !== -1) {
            const line = buffer.subarray(from, newline)
            from = newline + 1
            if (stream.discard) { stream.discard = false; continue }
            if (line.length > LINE_MAX) continue
            let row
            try { row = JSON.parse(line.toString('utf8')) } catch { continue }
            const event = stream.decode(row, now())
            if (!event) continue
            event.title = null
            let target
            if (canReadTitles() && typeof row.session_id === 'string' && UUID.test(row.session_id)) {
              // Resolve at most once per changed audit block, never for an idle file or a preview.
              mirror ??= await titleMirror(path, auditRoot, authorizedRoot, canReadTitles) ?? false
              if (ended()) return
              if (canReadTitles()) target = bindCoworkTarget({ account: entry.account,
                directory: entry.directory, event, cli: row.session_id, mirror })
              if (target) {
                event.title = mirror.title ?? 'Claude Desktop · 无标题'
                // Internal correlation only: never use the audit prefix, a title or a digest as the CLI session ID.
                event.cliSessionId = target.cli
                event.coworkId = target.id
              }
            }
            const position = base + from
            const next = { ...checkpoints, [sid]: { key: stream.key, position } }
            const replay = position <= stream.historyEnd || event.ts < subscribedAt
            if (emit(event, { replay, cursor: next })) {
              if (!replay) {
                stream.titleIdentity = typeof row.session_id === 'string' && UUID.test(row.session_id) ? row.session_id : undefined
                stream.coworkId = target?.id
                stream.lastTitleCheck = canReadTitles() && mirror !== undefined ? now() : undefined
              }
              checkpoints = next
              refs.add(sid)
            }
          }
          stream.bytes = buffer.subarray(from)
          if (stream.bytes.length > LINE_MAX) { stream.bytes = Buffer.alloc(0); stream.discard = true }
        } catch (error) {
          // A disappearing/rotating entry is not failure. No symlink target is read.
          if (absent(error) || ['ELOOP', 'PERMISSION_DENIED'].includes(error?.code)) return
          throw error
        } finally { await fd?.close() }
      }
      async function poll() {
        if (ended()) return
        if (now() >= nextScan) {
          const app = await probe(signal)
          if (!app.installed) throw contractError('OFFLINE')
          offlineScans = seenRunning && app.running === false ? offlineScans + 1 : 0
          if (offlineScans >= 3) throw contractError('OFFLINE')
          seenRunning ||= app.running === true
          await scan()
          nextScan = now() + scanMs
        }
        for (const entry of entries) { if (ended()) break; await read(entry) }
      }
      const schedule = (delay) => {
        if (ended()) return
        timer = setTimeout(() => {
          pending = poll().then(() => schedule(intervalMs), error => {
            close()
            if (!signal.aborted) disconnect(denied(error) ? 'PERMISSION_DENIED' : 'OFFLINE')
          })
        }, delay)
      }
      signal.addEventListener('abort', close, { once: true })
      try {
        await scan(true) // Capture the authorized startup boundary before streaming any file body.
        signal.throwIfAborted()
        nextScan = now() + scanMs
        schedule(0) // Avoid filling the runtime's pre-connect event buffer with historical records.
        return { async unsubscribe() { close(); signal.removeEventListener('abort', close); await pending } }
      } catch (error) {
        close(); signal.removeEventListener('abort', close)
        throw error
      }
    },
  })
}
