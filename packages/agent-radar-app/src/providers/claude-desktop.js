import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, normalize } from 'node:path'
import { promisify } from 'node:util'
import { createStandaloneDesktopAudit, desktopSessionId } from '../../../radar-core/src/standalone-claude-desktop.js'
import { contractError } from '../contract.js'

const exec = promisify(execFile)
const ID = 'claude-desktop'
const BUNDLE_ID = 'com.anthropic.claudefordesktop'
const AUDIT_ROOT = join(homedir(), 'Library', 'Application Support', 'Claude-3p', 'local-agent-mode-sessions')
const APP_PATHS = ['/Applications/Claude.app', join(homedir(), 'Applications', 'Claude.app')]
const RISK = '只读 Cowork 审计文件（<账户>/00000000/<会话>/audit.jsonl），只提取状态与时间。仅打开 Claude，不定位会话、不代批或作答。'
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
        if (stat.isFile() && stat.nlink === 1) out.push({ path, sid: desktopSessionId(account.name, session.name), stat })
      } catch (error) { if (!absent(error)) throw error }
    }
  }
  return out.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs || a.sid.localeCompare(b.sid)).slice(0, MAX_SESSIONS)
}

/** Factory options are assembly/test injections only, never passed through worker RPC or environment. */
export function createClaudeDesktopAdapter({ auditRoot = AUDIT_ROOT, probe = localApp, openApp = localOpen,
  intervalMs = 1000, scanMs = 5000, now = Date.now } = {}) {
  if (!isAbsolute(auditRoot) || normalize(auditRoot) !== auditRoot || auditRoot === '/') throw new TypeError('Invalid audit directory')
  let activeRefs = new Set()
  const preview = () => ({ reads: [auditRoot], writes: [], dialogs: [], risks: [RISK] })
  function noContributions(rows) {
    if (!Array.isArray(rows) || rows.length) throw contractError('INVALID_CONTRIBUTIONS')
  }
  return Object.freeze({
    id: ID,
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
      if (JSON.stringify(plan.reads) !== JSON.stringify([auditRoot]) || plan.dialogs?.length !== 0 ||
          JSON.stringify(plan.risks) !== JSON.stringify([RISK])) throw contractError('INVALID_PLAN')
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
    async subscribe(cursor, emit, { signal, disconnect, detection }) {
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
          if (!stat.isFile() || stat.nlink !== 1 || await realpath(path) !== path || keyOf(await lstat(path)) !== keyOf(stat) ||
              await auditDirectory(auditRoot) !== authorizedRoot) return
          let stream = streams.get(sid)
          if (stream.key !== keyOf(stat) || stream.offset > stat.size) {
            const offset = Math.max(0, stat.size - TAIL)
            stream = { ...stream, key: keyOf(stat), offset, discard: offset > 0, bytes: Buffer.alloc(0), historyEnd: stat.size }
            streams.set(sid, stream)
          }
          const length = Math.min(stat.size - stream.offset, BLOCK)
          if (ended() || length <= 0) return
          const chunk = Buffer.alloc(length)
          const { bytesRead } = await fd.read(chunk, 0, length, stream.offset)
          if (!bytesRead || ended()) return
          const base = stream.offset - stream.bytes.length
          stream.offset += bytesRead
          const buffer = Buffer.concat([stream.bytes, chunk.subarray(0, bytesRead)])
          let from = 0, newline
          while (!ended() && (newline = buffer.indexOf(10, from)) !== -1) {
            const line = buffer.subarray(from, newline)
            from = newline + 1
            if (stream.discard) { stream.discard = false; continue }
            if (line.length > LINE_MAX) continue
            let row
            try { row = JSON.parse(line.toString('utf8')) } catch { continue }
            const event = stream.decode(row, now())
            if (!event) continue
            const position = base + from
            const next = { ...checkpoints, [sid]: { key: stream.key, position } }
            if (emit(event, { replay: position <= stream.historyEnd || event.ts < subscribedAt, cursor: next })) {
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
