import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { workbuddyVerdict } from '../../../radar-core/src/parsers/workbuddy.js'
import { contractError } from '../contract.js'

const exec = promisify(execFile)
const AUDIT_DIR = join(homedir(), '.workbuddy', 'audit-log')
const BUNDLE_ID = 'com.tencent.workbuddy.mac'
const BUNDLE_PATHS = ['/Applications/WorkBuddy.app', join(homedir(), 'Applications', 'WorkBuddy.app')]
const READ_LIMIT = 256 * 1024, LINE_LIMIT = 64 * 1024, PAGE_EVENTS = 64, ANCHOR = 64
const identifier = (v) => typeof v === 'string' && /^[\w.:-]{1,256}$/u.test(v)
const digest = (v) => createHash('sha256').update(v).digest('hex')
const dayOf = (date) => [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, '0')).join('-')

async function detectInstalled(signal) {
  for (const app of BUNDLE_PATHS) {
    try { if (!(await lstat(app)).isDirectory()) continue }
    catch (e) { if (e.code === 'ENOENT') continue; throw e }
    const info = join(app, 'Contents', 'Info.plist')
    const get = async (key) => (await exec('/usr/libexec/PlistBuddy', ['-c', `Print ${key}`, info], { signal, timeout: 1500, maxBuffer: 4096 })).stdout.trim()
    if (await get('CFBundleIdentifier') !== BUNDLE_ID) continue
    const version = await get('CFBundleShortVersionString')
    return { installed: true, version }
  }
  return { installed: false }
}

async function detectRunning(signal) {
  const { stdout } = await exec('/bin/ps', ['-axo', 'comm='], { signal, timeout: 1500, maxBuffer: 512 * 1024 })
  return stdout.split('\n').some(line => BUNDLE_PATHS.some(app => ['Electron', 'WorkBuddy'].some(executable =>
    line.trim() === join(app, 'Contents', 'MacOS', executable))))
}

export function parseWorkBuddyAuditLine(line) {
  if (line.length > LINE_LIMIT) return null
  let row
  try { row = JSON.parse(line.toString('utf8')) } catch { return null }
  if (!identifier(row?.sessionId) || !identifier(row.toolCallId) || !Number.isSafeInteger(row.timestamp) || row.timestamp <= 0) return null
  // An ask rule match, a denial, and a blocked operation are not evidence of an open approval prompt.
  const verdict = workbuddyVerdict(row)
  if (verdict.reason === 'unknown-type') return null
  const pending = verdict.reason === 'needs-approval' && verdict.pending &&
    (row.eventType === 'file-safety.needs-approval' || row.eventType === 'command-safety.needs-approval')
  // Observed explicitly paired file approvals. An allow-list hit or sandbox audit is not a user decision.
  const cleared = !verdict.pending && ['file-safety.approved', 'command-safety.approved'].includes(row.eventType) && row.decision === 'approved'
  if (!pending && !cleared) return null
  const sessionId = digest(row.sessionId), requestId = digest(row.toolCallId)
  return { sessionId, requestId, eventId: digest(JSON.stringify([sessionId, requestId, row.timestamp, pending])),
    ts: row.timestamp, kind: pending ? 'session' : 'wait-cleared', state: pending ? 'needs-approval' : 'unknown',
    title: 'WorkBuddy 等待批准' }
}

/** Local-only file observer. Paths and clock are internal injection seams, not worker RPC or environment settings. */
export function createWorkBuddyAdapter({ auditDirectory = AUDIT_DIR, pollMs = 1000, now = () => new Date(),
  installedProbe = detectInstalled, runningProbe = detectRunning } = {}) {
  async function checkDirectory(signal) {
    signal.throwIfAborted()
    try {
      if (!(await lstat(auditDirectory)).isDirectory() || await realpath(auditDirectory) !== auditDirectory) throw contractError('PERMISSION_DENIED')
    } catch (error) { if (error.code === 'ENOENT') throw contractError('OFFLINE'); throw error }
    signal.throwIfAborted()
  }
  return {
    id: 'workbuddy',
    async detect({ signal }) {
      const detected = await installedProbe(signal)
      if (!detected.installed) return detected
      return { ...detected, running: await runningProbe(signal) }
    },
    async plan({ signal }) {
      await checkDirectory(signal)
      return { reads: [auditDirectory], writes: [], dialogs: [], risks: [
        '只读当日安全审计；没有根会话和任务结果的证据，不生成任务或提醒。审批只能在 WorkBuddy 内处理；命令和路径预览不会转发，也不会访问账号或会话存储。',
      ] }
    },
    async apply(plan, consent, { signal }) {
      if (consent.src !== 'workbuddy' || consent.allow !== true || plan.reads.length !== 1 || plan.reads[0] !== auditDirectory || plan.writes.length) throw contractError('NOT_AUTHORIZED')
      await checkDirectory(signal)
      return []
    },
    capabilities() { return [] },
    invoke() { throw contractError('ACTION_UNAVAILABLE') },
    revoke(contributions) { if (contributions.length) throw contractError('CONFLICT') },
    async subscribe(cursor, emit, ctx) {
      const { signal } = ctx
      await checkDirectory(signal)
      let stopped = false, timer, inFlight = Promise.resolve()
      let current = cursor?.day === dayOf(now()) && Number.isSafeInteger(cursor.offset) && cursor.offset >= 0 ? cursor : null
      let initialDay = dayOf(now()), replayEnd
      const alive = () => !stopped && !signal.aborted
      const stop = () => { stopped = true; clearTimeout(timer) }
      const read = async (file, from, size) => {
        const buf = Buffer.alloc(size)
        const { bytesRead } = size ? await file.read(buf, 0, size, from) : { bytesRead: 0 }
        return buf.subarray(0, bytesRead)
      }
      async function poll(prime) {
        await checkDirectory(signal)
        const day = dayOf(now())
        let file
        try {
          // Opening is nonblocking even if a nonregular file has been substituted.
          file = await open(join(auditDirectory, `${day}.jsonl`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
          const stat = await file.stat()
          if (!stat.isFile() || await realpath(auditDirectory) !== auditDirectory) throw contractError('PERMISSION_DENIED')
          if (!alive()) return
          const key = `${stat.dev}:${stat.ino}`
          let same = current?.day === day && current.key === key && current.offset <= stat.size
          if (same && current.anchor) same = digest(await read(file, current.offset - ANCHOR, ANCHOR)) === current.anchor
          if (prime) {
            initialDay = day
            replayEnd = stat.size
          } else if (day === initialDay && !same && current?.key) replayEnd = stat.size // Replacement may contain copied history.
          if (!same) {
            const offset = Math.max(0, stat.size - READ_LIMIT)
            current = { day, key, offset, skipping: offset > 0, anchor: null }
          }
          if (prime) return
          const origin = current.offset
          const buf = await read(file, origin, Math.min(stat.size - origin, READ_LIMIT))
          let start = 0, end, count = 0
          const commit = async (offset, skipping) => {
            current = { day, key, offset, skipping, anchor: offset < ANCHOR ? null : digest(await read(file, offset - ANCHOR, ANCHOR)) }
            return current
          }
          if (current.skipping) {
            end = buf.indexOf(10)
            if (end < 0) { if (buf.length) await commit(origin + buf.length, true); return }
            start = end + 1
          }
          while (alive() && count < PAGE_EVENTS && (end = buf.indexOf(10, start)) >= 0) {
            const begin = start
            const event = parseWorkBuddyAuditLine(buf.subarray(begin, end))
            start = end + 1
            if (!event) continue
            const position = await commit(origin + start, false)
            if (!alive()) return
            // Include gaps during a reconnect as history; a line completed after the original baseline is live.
            emit(event, { cursor: position, replay: day === initialDay && origin + start <= replayEnd })
            count++
          }
          if (!alive()) return
          if (count === PAGE_EVENTS || buf.length - start <= LINE_LIMIT) await commit(origin + start, false)
          else await commit(origin + buf.length, true)
        } catch (error) {
          if (error.code === 'ENOENT') { if (prime) replayEnd = 0; return }
          if (['EACCES', 'EPERM', 'ELOOP'].includes(error.code)) throw contractError('PERMISSION_DENIED')
          throw error
        } finally { await file?.close() }
      }
      const tick = () => {
        if (!alive()) return
        inFlight = poll(false).then(schedule, error => {
          stop()
          if (!signal.aborted) ctx.disconnect(error.code === 'PERMISSION_DENIED' ? 'PERMISSION_DENIED' : 'OFFLINE')
        })
      }
      const schedule = () => { if (alive()) timer = setTimeout(tick, pollMs) }
      signal.addEventListener('abort', stop, { once: true })
      try { await poll(true); schedule() }
      catch (error) { stop(); signal.removeEventListener('abort', stop); throw error }
      return { async unsubscribe() { stop(); signal.removeEventListener('abort', stop); await inFlight } }
    },
  }
}
