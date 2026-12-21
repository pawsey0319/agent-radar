import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { sessionTitle } from '../../../radar-core/src/parsers/dumate.js'
import { contractError } from '../contract.js'

const exec = promisify(execFile)
const AUDIT_DIR = join(homedir(), '.workbuddy', 'audit-log')
const BUNDLE_ID = 'com.tencent.workbuddy.mac'
const BUNDLE_PATHS = ['/Applications/WorkBuddy.app', join(homedir(), 'Applications', 'WorkBuddy.app')]
const READ_LIMIT = 256 * 1024, LINE_LIMIT = 64 * 1024, PAGE_EVENTS = 64, ANCHOR = 64
const identifier = (v) => typeof v === 'string' && /^[\w.:-]{1,256}$/u.test(v)
const digest = (v) => createHash('sha256').update(v).digest('hex')
const dayOf = (date) => [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, '0')).join('-')

// Activity is a bounded observation, not a lease renewed by polling. WorkBuddy
// leaves active rows behind after exit. Never treat those as a fresh turn.
const ACTIVE_MS = 90_000
const states = new Map([['active', 'running'], ['completed', 'done'], ['failed', 'failed'], ['canceled', 'canceled'], ['cancelled', 'canceled']])
async function activitySnapshot(path, since, time, signal, results, trackedIds = [], fenceIds = []) {
  const { DatabaseSync } = await import('node:sqlite')
  const checked = async file => {
    const st = await lstat(file)
    if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid() || (st.mode & 0o022) ||
        st.size > 64 * 1024 * 1024 || await realpath(file) !== file) throw contractError('PERMISSION_DENIED')
    return `${st.dev}:${st.ino}`
  }
  const key = await checked(path)
  for (const suffix of ['-wal', '-shm', '-journal']) {
    try { await checked(path + suffix) } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  signal.throwIfAborted()
  const db = new DatabaseSync(path, { readOnly: true, allowExtension: false })
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=25')
    if (db.prepare("SELECT type FROM sqlite_master WHERE name='sessions'").get()?.type !== 'table') throw contractError('UNSUPPORTED')
    const columns = db.prepare("PRAGMA table_info('sessions')").all().map(column => column.name)
    const parentFilter = columns.includes('parent_session_id') ? ' AND parent_session_id IS NULL' : ''
    const statuses = results ? "('active','completed','failed','canceled','cancelled')" : "('active')"
    const rows = db.prepare(`SELECT id, status, last_activity_at AS stamp,
        substr(coalesce(nullif(trim(custom_title),''),title),1,256) AS title
      FROM sessions WHERE status IN ${statuses} AND deleted_at IS NULL AND coalesce(is_background_automation,0)=0
        AND coalesce(is_playground,0)=0 AND visibility IS NULL AND conversation_origin IS NULL
        AND source_mode IN ('craft','working')${parentFilter} AND last_activity_at > ? AND last_activity_at <= ? ORDER BY last_activity_at DESC, id LIMIT 257`)
      .all(Math.max(since, time - ACTIVE_MS), time)
    if (await checked(path) !== key) throw contractError('UNSUPPORTED')
    signal.throwIfAborted()
    const toEntry = row => ({
      sessionId: digest(row.id), ts: row.stamp, state: states.get(row.status),
      title: sessionTitle(row.title, [row.id]) ?? null, sourceId: row.id,
    })
    const overflow = rows.length > 256
    // Keep the 257th row as a capacity sentinel only; it is never a session
    // event. The newest 256 remain an explicit partial observation.
    if (new Set(rows.filter(row => identifier(row.id)).map(row => digest(row.id))).size !== rows.filter(row => identifier(row.id)).length) {
      throw contractError('UNSUPPORTED')
    }
    const overflowSessionIds = overflow ? rows.slice(256).filter(row => identifier(row.id)).map(row => digest(row.id)) : []
    const entries = rows.slice(0, 256).filter(row => identifier(row.id) && Number.isSafeInteger(row.stamp) && states.has(row.status)).map(toEntry)
    if (new Set(entries.map(row => row.sessionId)).size !== entries.length) throw contractError('UNSUPPORTED')
    // A single bounded primary-key batch lookup distinguishes a tracked row
    // that aged out of the discovery window from deletion or lost eligibility.
    // Never widen the recent scan or issue one query per tracked root.
    const lookupTracked = async ids => {
      const tracked = new Map()
      if (ids.length > 256 || new Set(ids).size !== ids.length || ids.some(id => !identifier(id))) {
        throw contractError('UNSUPPORTED')
      }
      if (!ids.length) return tracked
      const trackedRows = db.prepare(`SELECT id, status, last_activity_at AS stamp,
          substr(coalesce(nullif(trim(custom_title),''),title),1,256) AS title,
          deleted_at, coalesce(is_background_automation,0) AS background,
          coalesce(is_playground,0) AS playground, source_mode, visibility, conversation_origin${columns.includes('parent_session_id') ? ', parent_session_id' : ''}
        FROM sessions WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY id LIMIT 257`).all(...ids)
      if (trackedRows.length > 256 || trackedRows.length > ids.length || await checked(path) !== key) {
        throw contractError('UNSUPPORTED')
      }
      const requested = new Set(ids)
      for (const row of trackedRows) {
        if (!identifier(row.id) || !requested.has(row.id) || !Number.isSafeInteger(row.stamp)) throw contractError('UNSUPPORTED')
        const eligible = states.has(row.status) && (results || row.status === 'active') && row.deleted_at == null &&
          row.background === 0 && row.playground === 0 && row.visibility == null && row.conversation_origin == null &&
          ['craft', 'working'].includes(row.source_mode) && (!columns.includes('parent_session_id') || row.parent_session_id == null)
        tracked.set(digest(row.id), { sourceId: row.id, entry: eligible ? toEntry(row) : null })
      }
      if (tracked.size !== trackedRows.length) throw contractError('UNSUPPORTED')
      return tracked
    }
    const tracked = await lookupTracked(trackedIds)
    const fenced = await lookupTracked(fenceIds)
    if ([...tracked.keys()].some(id => fenced.has(id))) throw contractError('UNSUPPORTED')
    return { key, entries, tracked, fenced, overflow, overflowSessionIds }
  } finally { db.close() }
}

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
  // Standalone prompts are narrower than the legacy HUD's safety feed. A
  // rule match, automatic block or sandbox event is not a request for input.
  if (typeof row.eventType !== 'string') return null
  const match = /^(file-safety|command-safety)\.(needs-approval|approved|denied)$/u.exec(row.eventType)
  if (!match || (row.category !== undefined && row.category !== match[1])) return null
  const outcome = match[2]
  const pending = outcome === 'needs-approval' && ['info', 'needs-approval', 'pending', undefined].includes(row.decision)
  // A matching explicit decision can only clear the prompt, never end a task.
  const cleared = outcome !== 'needs-approval' && row.decision === outcome
  if (!pending && !cleared) return null
  const sessionId = digest(row.sessionId), requestId = digest(row.toolCallId)
  return { sessionId, requestId, eventId: digest(JSON.stringify([sessionId, requestId, row.timestamp, pending])),
    ts: row.timestamp, kind: pending ? 'session' : 'wait-cleared', state: pending ? 'needs-approval' : 'unknown',
    title: 'WorkBuddy 等待批准' }
}

/** Local-only file observer. Paths and clock are internal injection seams, not worker RPC or environment settings. */
export function createWorkBuddyAdapter({ auditDirectory = AUDIT_DIR, pollMs = 1000, now = () => new Date(),
  database = join(dirname(auditDirectory), 'workbuddy.db'), installedProbe = detectInstalled, runningProbe = detectRunning } = {}) {
  const legacyTitlePlan = () => ({ reads: [database, database + '-wal', database + '-shm'], writes: [], dialogs: [], risks: [
    '只读 WorkBuddy 本机会话状态、活动时间、标题和标识。仅显示连接后 90 秒内有新活动的前台主会话；无新活动会撤下，不推断完成。断开即停读。',
  ] })
  async function checkDirectory(signal) {
    signal.throwIfAborted()
    try {
      if (!(await lstat(auditDirectory)).isDirectory() || await realpath(auditDirectory) !== auditDirectory) throw contractError('PERMISSION_DENIED')
    } catch (error) { if (error.code === 'ENOENT') throw contractError('OFFLINE'); throw error }
    signal.throwIfAborted()
  }
  return {
    id: 'workbuddy',
    legacyTitlePlan,
    titlePlan: () => ({ ...legacyTitlePlan(), reads: [...legacyTitlePlan().reads, database + '-journal'], risks: [
      ...legacyTitlePlan().risks,
      '另核对同一主会话的新活动时间及明确完成、失败或取消状态。只提醒本次连接已看到运行、随后明确完成或失败的任务；退出或静默不报结果。标题可能包含私人信息。',
    ] }),
    async detect({ signal }) {
      const detected = await installedProbe(signal)
      if (!detected.installed) return detected
      return { ...detected, running: await runningProbe(signal) }
    },
    async plan({ signal }) {
      await checkDirectory(signal)
      return { reads: [auditDirectory], writes: [], dialogs: [], risks: [
        '只读当日安全审计，仅对新出现的明确待批请求显示待批行并提醒一次。审批请回到 WorkBuddy 处理；不统计运行任务、不报告完成或失败，不转发命令和路径，不访问账号或会话存储。',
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
      const subscribedAt = now().getTime()
      let replayEnd = 0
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
          // A rename over the day log after open unlinks this descriptor. Drop
          // it without reading or advancing the cursor; reopen on the next tick.
          if (stat.nlink === 0) return
          if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || (stat.mode & 0o022) ||
              await realpath(auditDirectory) !== auditDirectory) throw contractError('PERMISSION_DENIED')
          if (!alive()) return
          const key = `${stat.dev}:${stat.ino}`
          let same = current?.day === day && current.key === key && current.offset <= stat.size
          if (same && current.anchor) same = digest(await read(file, current.offset - ANCHOR, ANCHOR)) === current.anchor
          // A new inode or a truncate/rewrite invalidates the previous byte
          // boundary. The replacement can contain both copied and live rows.
          if (prime) replayEnd = stat.size
          else if (!same) replayEnd = 0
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
            // Keep the initial snapshot and pre-subscription backlog silent.
            // Projection also deduplicates copied rows by session and request.
            emit(event, { cursor: position, replay: origin + start <= replayEnd || event.ts < subscribedAt })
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
      let since, lastSet, databaseKey, previous = new Map(), previousSourceIds = new Map()
      // A private, independently bounded identity fence keeps epochs for roots
      // omitted by a completely full live set without increasing visible rows.
      let identityFences = new Map(), identityFenceSourceIds = new Map()
      let outageAtByRoot = new Map()
      async function observeActivity() {
        if (!alive() || !ctx.titlesEnabled?.() || !ctx.replaceWorkBuddyRoots) return
        const time = now().getTime()
        since ??= ctx.titlesAuthorizedAt?.() ?? time
        const results = ctx.legacyTitlesOnly?.() === false
        let rows = [], preserveTracking = false, nextSourceIds = new Map(), retainedPrevious = new Map(), partial = false, partialReason
        try {
          if (await runningProbe(signal)) {
            if (!alive() || !ctx.titlesEnabled()) return
            const { key, entries, tracked, fenced, overflow, overflowSessionIds } = await activitySnapshot(database, since, time, signal, results,
              [...previousSourceIds.values()], [...identityFenceSourceIds.values()])
            if (databaseKey && databaseKey !== key) throw contractError('OFFLINE')
            databaseKey = key
            partial = overflow
            const seen = new Set(), overflowIds = new Set(overflowSessionIds)
            for (const entry of entries) {
              const prior = previous.get(entry.sessionId) ?? identityFences.get(entry.sessionId)
              const { sourceId, ...root } = entry
              seen.add(entry.sessionId)
              const outageAt = outageAtByRoot.get(entry.sessionId)
              if ((prior && entry.ts < prior.ts) || (entry.state === 'running' &&
                  outageAt !== undefined && entry.ts <= outageAt)) {
                // Core cannot adopt a rollback or a running observation at/before
                // an accepted outage. Keep the exact baseline and its original TTL.
                if (prior && time - prior.ts < ACTIVE_MS) {
                  rows.push(prior)
                  nextSourceIds.set(entry.sessionId, sourceId)
                }
                continue
              }
              if (entry.state === 'running') {
                if (prior && prior.state !== 'running' && entry.ts <= prior.ts) continue
                const epochId = prior?.state === 'running' ? prior.epochId : digest(`${entry.sessionId}:${entry.ts}`)
                rows.push({ ...root, epochId })
                nextSourceIds.set(entry.sessionId, sourceId)
              } else if (results && prior?.state === 'running' && entry.ts > prior.ts) {
                rows.push({ ...root, epochId: prior.epochId })
                nextSourceIds.set(entry.sessionId, sourceId)
              } else if (results && prior?.state === entry.state) {
                // A rename or repeated snapshot must never move the terminal timestamp.
                rows.push({ ...prior, title: root.title })
                nextSourceIds.set(entry.sessionId, sourceId)
              }
            }
            // Recent discovery intentionally excludes old history. For each
            // previously authorized root, keep only an exact still-qualified
            // prior row while its original activity window remains open.
            for (const [sessionId, prior] of new Map([...previous, ...identityFences])) {
              if (seen.has(sessionId)) continue
              const state = tracked.get(sessionId) ?? fenced.get(sessionId)
              if (!state?.entry || time - prior.ts >= ACTIVE_MS) continue
              if (overflowIds.has(sessionId)) {
                // A sentinel is deliberately not projected as a running row,
                // but retain its bounded adapter identity so a later admitted
                // observation keeps the same epoch across capacity/outage gaps.
                retainedPrevious.set(sessionId, prior)
                nextSourceIds.set(sessionId, state.sourceId)
                continue
              }
              rows.push(prior)
              nextSourceIds.set(sessionId, state.sourceId)
            }
          } else {
            rows = [...previous.values()].filter(row => time - row.ts < ACTIVE_MS && row.state === 'running')
              .map(row => ({ ...row, state: 'unknown' }))
            preserveTracking = true
            partialReason = 'WORKBUDDY_UNAVAILABLE'
          }
        } catch {
          // Unavailable metadata must never take down the independent approval feed.
          rows = [...previous.values()].filter(row => time - row.ts < ACTIVE_MS && row.state === 'running')
            .map(row => ({ ...row, state: 'unknown' }))
          preserveTracking = true
          partialReason = 'WORKBUDDY_UNAVAILABLE'
        }
        if (!alive() || !ctx.titlesEnabled()) return
        if (preserveTracking) partial = true
        const candidates = new Map(rows.map(row => [row.sessionId, row]))
        if (candidates.size > 256) partial = true
        const acceptedRows = [...candidates.values()].sort((a, b) => b.ts - a.ts || a.sessionId.localeCompare(b.sessionId)).slice(0, 256)
        const acceptedIds = new Set(acceptedRows.map(row => row.sessionId))
        const acceptedSourceIds = new Map([...nextSourceIds].filter(([sessionId]) => acceptedIds.has(sessionId)))
        const nextIdentityFences = preserveTracking
          ? new Map([...identityFences].filter(([, prior]) => time - prior.ts < ACTIVE_MS))
          : new Map(retainedPrevious)
        for (const [sessionId, prior] of new Map([...previous, ...identityFences])) {
          if (acceptedIds.has(sessionId) || nextIdentityFences.has(sessionId)) continue
          const sourceId = nextSourceIds.get(sessionId)
          if (sourceId !== undefined && time - prior.ts < ACTIVE_MS) nextIdentityFences.set(sessionId, prior)
        }
        const boundedFences = new Map([...nextIdentityFences].sort((a, b) => b[1].ts - a[1].ts || a[0].localeCompare(b[0])).slice(0, 256))
        const nextFenceSourceIds = new Map([...boundedFences].flatMap(([sessionId]) => {
          const sourceId = nextSourceIds.get(sessionId) ?? identityFenceSourceIds.get(sessionId) ?? previousSourceIds.get(sessionId)
          return sourceId === undefined ? [] : [[sessionId, sourceId]]
        }))
        // Retain omitted terminal identities locally to distinguish a replay
        // from a new turn, but only live identities can acquire outage fences.
        const fenceMetadata = [...boundedFences].filter(([, prior]) => prior.state === 'running')
          .map(([sessionId, prior]) => ({ sessionId, epochId: prior.epochId,
            ts: prior.ts, ...(prior.instanceId === undefined ? {} : { instanceId: prior.instanceId }) }))
        Object.defineProperty(acceptedRows, 'identityFences', { value: fenceMetadata })
        const coverage = partial ? { completeness: 'partial', reason: partialReason ?? 'WORKBUDDY_CAPACITY' } : undefined
        const signature = digest(JSON.stringify({ coverage, rows: acceptedRows, identityFences: [...boundedFences.values()] }))
        // Fence outages at observation time, not at the beginning of an async poll.
        const unavailable = partialReason === 'WORKBUDDY_UNAVAILABLE'
        const observedAt = unavailable ? now().getTime() : time
        // Re-submit each actual outage observation even when its visible snapshot
        // is unchanged, so Core can advance the private same-turn recovery fence.
        if ((signature !== lastSet || unavailable) && ctx.replaceWorkBuddyRoots(acceptedRows, observedAt, coverage)) {
          if (!preserveTracking) {
            previous = new Map(acceptedRows.map(row => [row.sessionId, row]))
            previousSourceIds = acceptedSourceIds
          }
          identityFences = boundedFences
          identityFenceSourceIds = nextFenceSourceIds
          const nextOutages = new Map()
          for (const [sessionId, prior] of new Map([...previous, ...boundedFences])) {
            if (prior.state !== 'running' || observedAt - prior.ts >= ACTIVE_MS) continue
            const priorOutage = outageAtByRoot.get(sessionId)
            if (unavailable) nextOutages.set(sessionId, observedAt)
            else if (priorOutage !== undefined && prior.ts <= priorOutage) nextOutages.set(sessionId, priorOutage)
          }
          // A rejected newer stamp may still be in the SQL window when the
          // original root expires. Keep only the denial time, never its epoch
          // or lifetime, within the same 256 active + 256 private ID budget.
          for (const [sessionId, outageAt] of outageAtByRoot) {
            if (nextOutages.size >= 512) break
            if ((!previous.has(sessionId) || observedAt - previous.get(sessionId).ts >= ACTIVE_MS) &&
                !boundedFences.has(sessionId) && observedAt - outageAt < ACTIVE_MS) {
              nextOutages.set(sessionId, outageAt)
            }
          }
          outageAtByRoot = nextOutages
          lastSet = signature
        }
      }
      const tick = () => {
        if (!alive()) return
        inFlight = poll(false).then(observeActivity).then(schedule, error => {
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
