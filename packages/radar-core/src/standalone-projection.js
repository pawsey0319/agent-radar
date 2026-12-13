// Standalone AR-SA-05/06 contract. The legacy registry is deliberately not involved.
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, fsyncSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { eventTimeMs, redactSecrets, stripControl, uslice } from './text.js'

const SOURCES = ['claude-code', 'codex', 'claude-desktop', 'workbuddy', 'dumate', 'dsh']
const STATES = new Set(['running', 'needs-approval', 'needs-answer', 'done', 'failed', 'canceled', 'unknown'])
const TERMINAL = new Set(['done', 'failed', 'canceled'])
const WAITING = new Set(['needs-approval', 'needs-answer'])
const ACTIONS = ['open', 'resume']
const START = new Set(['session-start', 'turn-start'])
const KINDS = new Set(['session', 'session-metadata', 'wait-cleared', ...START, ...STATES])
const DEFAULT_STALE = 30 * 60_000
const DEFAULT_DONE = 30 * 60_000
const MAX_AGE = 24 * 60 * 60_000
const ORPHAN_MS = 10_000
const MAX_DEPTH = 8
const MAX_SESSIONS = 2048
const MAX_SEEN = 4096
const MAX_NOTICES = 50_000
const MAX_LEDGER_BYTES = 8 * 1024 * 1024
const digest = (...fields) => createHash('sha256').update(JSON.stringify(fields)).digest('hex')
const text = (x, max = 512) => typeof x === 'string' && x.length > 0 && x.length <= max && x === x.trim() && !/[\u0000-\u001f\u007f-\u009f]/.test(x)
const display = (x) => typeof x === 'string' ? uslice(redactSecrets(stripControl(x.slice(0, 2048))), 160) : undefined
const ageBound = (x, fallback) => Number.isSafeInteger(x) && x > 0 && x <= MAX_AGE ? x : fallback
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0

function normalize(raw, now) {
  if (!raw || !text(raw.sessionId) || !KINDS.has(raw.kind) || !STATES.has(raw.state)) return null
  if (STATES.has(raw.kind) && raw.kind !== raw.state) return null
  if (START.has(raw.kind) && raw.state !== 'running') return null
  if ((raw.kind === 'session-metadata' || raw.kind === 'wait-cleared') && raw.state !== 'unknown') return null
  if (!Number.isSafeInteger(raw.ts) || raw.ts <= 0) return null
  const ts = eventTimeMs(raw.ts, undefined, 0)
  if (ts > now + 60_000 || ts < now - MAX_AGE) return null
  const { sessionId, parentId, eventId, seq, epochId, kind, state } = raw
  const requestId = raw.requestId ?? raw.reqId
  if ([parentId, epochId, eventId, requestId].some(x => x !== undefined && !text(x)) ||
      parentId === sessionId || (raw.root === true && parentId !== undefined) ||
      (seq !== undefined && (!Number.isSafeInteger(seq) || seq < 0)) ||
      (kind === 'wait-cleared' && !requestId)) return null
  const ref = text(raw.ref) ? raw.ref : undefined
  const actions = Array.isArray(raw.actions) ? ACTIONS.filter(x => raw.actions.includes(x)) : undefined
  const title = display(raw.title)
  // Fallback fingerprints exclude presentation/capabilities: observing the same event with a new title cannot notify again.
  return { sessionId, parentId, root: raw.root === true, seq, epochId, kind, state, ts, requestId, ref, actions, title,
    key: eventId === undefined ? digest('payload', sessionId, parentId, epochId, seq, ts, kind, state, requestId) : digest('event-id', sessionId, eventId) }
}

function saveLedger(path, entries) {
  const dir = dirname(path)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const temporary = `${path}.${randomUUID()}.tmp`
  const fd = openSync(temporary, 'wx', 0o600)
  try {
    try { writeFileSync(fd, JSON.stringify({ version: 1, entries })); fsyncSync(fd) } finally { closeSync(fd) }
    renameSync(temporary, path)
  } catch (error) {
    try { unlinkSync(temporary) } catch {}
    throw error
  }
}

function notificationLedger(path) {
  if (path !== undefined && (typeof path !== 'string' || !isAbsolute(path))) throw new TypeError('An absolute app-owned ledger path is required')
  let entries = Object.create(null), usable = true
  if (path !== undefined) {
    try {
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      let stored
      try {
        const stat = fstatSync(fd)
        if (!stat.isFile() || stat.size > MAX_LEDGER_BYTES) throw new Error('Ledger size or type')
        const bytes = Buffer.alloc(stat.size)
        let offset = 0
        while (offset < bytes.length) {
          const read = readSync(fd, bytes, offset, bytes.length - offset, offset)
          if (!read) throw new Error('Incomplete ledger')
          offset += read
        }
        if (fstatSync(fd).size !== stat.size) throw new Error('Ledger changed during read')
        stored = JSON.parse(bytes)
      } finally { closeSync(fd) }
      if (stored?.version !== 1 || !stored.entries || Array.isArray(stored.entries) || typeof stored.entries !== 'object') throw new Error('Ledger format')
      const pairs = Object.entries(stored.entries)
      if (pairs.length > MAX_NOTICES || pairs.some(([id, ts]) => !/^[a-f0-9]{64}$/.test(id) || !Number.isSafeInteger(ts) || ts <= 0)) throw new Error('Ledger entries')
      entries = Object.assign(entries, stored.entries)
    } catch (error) { if (error?.code !== 'ENOENT') usable = false }
  }
  return {
    has: key => Object.hasOwn(entries, key),
    commit(keys, now) {
      if (!usable) return false
      const next = Object.create(null)
      for (const [key, ts] of Object.entries(entries)) if (ts >= now - MAX_AGE) next[key] = ts
      for (const key of keys) next[key] = now
      if (Object.keys(next).length > MAX_NOTICES) return false
      try { if (path !== undefined) saveLedger(path, next) } catch { return false }
      entries = next
      return true
    },
  }
}

/**
 * Provide notificationLedgerPath for production (single writer, app-owned absolute path).
 * No-path mode is in-memory only for deterministic tests. Notice ids are persisted before
 * publication: a crash between commit and delivery can lose a popup, not duplicate it.
 * `root:true` is positive source evidence; missing parent alone never promotes a session.
 * Children may contribute waiting to the root, but never terminal status or a separate count.
 */
export function createStandaloneProjection({ now = Date.now, ttlBySource = {}, notificationLedgerPath } = {}) {
  const sources = new Map(SOURCES.map(src => [src, { src, online: false, generation: 0, rows: new Map(), seen: new Map(),
    staleMs: ageBound(ttlBySource?.[src]?.staleMs, DEFAULT_STALE), doneMs: ageBound(ttlBySource?.[src]?.doneMs, DEFAULT_DONE) }]))
  const queue = new Map()
  const ledger = notificationLedger(notificationLedgerPath)

  function setSourceConnected(src, connected) {
    const source = sources.get(src)
    if (!source || typeof connected !== 'boolean' || source.online === connected) return
    source.online = connected
    if (connected) source.generation++
    else for (const [key, notice] of queue) if (notice.data.src === src && notice.waiting) queue.delete(key)
  }

  function findRoot(source, node) {
    let current = node
    const seen = new Set()
    for (let hops = 0; current && hops <= MAX_DEPTH; hops++) {
      if (seen.has(current.id)) return null
      seen.add(current.id)
      if (current.root) return current
      current = source.rows.get(current.parentId)
    }
    return null
  }

  function prune(source, time) {
    for (const row of source.rows.values()) {
      if ((!row.everAttached && !row.root && time - row.firstSeen >= ORPHAN_MS && !findRoot(source, row)) || time - row.lastSeen >= MAX_AGE) {
        source.rows.delete(row.id)
      }
    }
    for (const [key, ts] of source.seen) if (ts < time - MAX_AGE) source.seen.delete(key)
  }

  function currentStatus(source, node, at) {
    if (TERMINAL.has(node.state)) return node.state
    return (!source.online || node.liveGeneration !== source.generation || at - node.liveAt >= source.staleMs) ? 'stale' : node.state
  }

  function queueNotice(source, root, origin, type, seenAt) {
    if (seenAt - origin.ts >= source.staleMs || Math.abs(seenAt - origin.ts) >= MAX_AGE) return
    const waiting = type === 'waiting'
    const id = digest(source.src, root.id, root.epochKey, type, waiting ? origin.waitKey : null)
    // The same broker event replayed without its original start still must not notify again.
    const alias = digest(source.src, origin.id, type, waiting ? origin.waitEvent : origin.key)
    if (ledger.has(id) || ledger.has(alias) || queue.has(id) || queue.size >= MAX_NOTICES / 2) return
    queue.set(id, { alias, waiting, generation: source.generation, at: origin.ts,
      rootId: root.id, originId: origin.id, epochKey: root.epochKey, waitKey: origin.waitKey,
      data: { id, src: source.src, title: root.title ?? 'Agent session', body: waiting
        ? (origin.state === 'needs-approval' ? 'Waiting for approval' : 'Waiting for input')
        : ({ done: 'Session completed', failed: 'Session failed', canceled: 'Session canceled' })[root.state] } })
  }

  function belongsToEpoch(root, node) {
    return node === root || root.epochFloor === undefined || node.ts >= root.epochFloor
  }

  function ingest(raw, { replay = false } = {}) {
    const time = now()
    const source = sources.get(raw?.src)
    if (!source?.online || typeof replay !== 'boolean') return false
    const e = normalize(raw, time)
    if (!e || source.seen.has(e.key)) return false
    const { rows } = source
    // Avoid rescanning all roots during the normal high-frequency path; clean at capacity or on a snapshot.
    if (rows.size >= MAX_SESSIONS) prune(source, time)
    let row = rows.get(e.sessionId)
    if ((row && ((e.root && !row.root) || (e.parentId !== undefined && row.parentId !== e.parentId))) ||
        (!row && (!e.root && !e.parentId || rows.size >= MAX_SESSIONS || e.kind === 'wait-cleared'))) return false
    if (!row && e.parentId) {
      let parent = rows.get(e.parentId)
      for (let hops = 1; parent; hops++) {
        if (hops > MAX_DEPTH || parent.id === e.sessionId || parent.parentId === e.sessionId) return false
        parent = rows.get(parent.parentId)
      }
    }
    if (!row) {
      row = { id: e.sessionId, root: e.root, parentId: e.parentId, firstSeen: time, lastSeen: e.ts,
        state: 'unknown', ts: 0, metaTs: 0, everAttached: false }
      rows.set(row.id, row)
    }
    if (e.kind !== 'session-metadata') {
      const explicitStart = START.has(e.kind) && e.ts > row.ts
      const newEpoch = explicitStart && (TERMINAL.has(row.state) || (e.epochId !== undefined && e.epochId !== row.explicitEpoch))
      if (e.ts < row.ts || (!newEpoch && e.seq !== undefined && row.seq !== undefined && e.seq <= row.seq) ||
          (!newEpoch && row.explicitEpoch !== undefined && e.epochId !== undefined && row.explicitEpoch !== e.epochId) ||
          (TERMINAL.has(row.state) && !newEpoch)) return false
      if (e.kind === 'wait-cleared' && (!WAITING.has(row.state) || e.requestId !== row.waitRequest)) return false
      if (e.state === 'unknown' && WAITING.has(row.state) && e.kind !== 'wait-cleared') return false
      const continuingWait = !newEpoch && WAITING.has(e.state) && WAITING.has(row.state) && (!e.requestId || e.requestId === row.waitRequest)
      if (newEpoch || !row.epochKey) {
        row.epochFloor = row.epochKey ? e.ts : undefined
        row.startedAt = e.state === 'running' ? e.ts : undefined
        row.explicitEpoch = e.epochId
        row.epochKey = e.epochId ? digest('epoch', e.epochId) : e.key
        row.seq = undefined
        row.liveGeneration = undefined
        row.everLive = false
      }
      if (row.explicitEpoch === undefined) row.explicitEpoch = e.epochId
      if (e.state === 'running' && row.startedAt === undefined) row.startedAt = e.ts
      if (WAITING.has(e.state)) {
        if (!continuingWait) {
          row.waitRequest = e.requestId
          row.waitKey = e.requestId ?? e.key
          row.waitEvent = e.key
          row.waitLive = !replay
        }
      } else { row.waitLive = false; row.waitRequest = undefined; row.waitKey = undefined; row.waitEvent = undefined }
      row.state = e.state
      row.ts = e.ts
      row.key = e.key
      if (e.seq !== undefined) row.seq = e.seq
      if (!replay) { row.liveGeneration = source.generation; row.liveAt = e.ts; row.everLive = true }
    }
    row.lastSeen = Math.max(e.ts, row.lastSeen)
    if (e.ts >= row.metaTs) {
      row.metaTs = e.ts
      if (e.title) row.title = e.title
      if (e.ref !== undefined) row.ref = e.ref
      if (e.actions !== undefined) row.actions = e.actions
    }
    source.seen.set(e.key, e.ts)
    if (source.seen.size > MAX_SEEN) source.seen.delete(source.seen.keys().next().value)
    const root = findRoot(source, row)
    if (!root) return true
    row.everAttached = true
    if (!replay && e.kind !== 'session-metadata' && root.everLive && root.liveGeneration === source.generation) {
      if (row === root && TERMINAL.has(root.state)) queueNotice(source, root, root, 'terminal', time)
      else if (['running', ...WAITING].includes(currentStatus(source, root, time))) {
        const candidates = row === root ? rows.values() : [row]
        for (const node of candidates) {
          if (node.waitLive && WAITING.has(currentStatus(source, node, time)) && belongsToEpoch(root, node) && findRoot(source, node) === root) {
            queueNotice(source, root, node, 'waiting', time)
          }
        }
      }
    }
    return true
  }

  function snapshot() {
    const time = now(), items = []
    const counts = { running: 0, approvals: 0, questions: 0, doneUnread: 0, pending: 0, failed: 0 }
    let online = false
    for (const source of sources.values()) {
      online ||= source.online
      prune(source, time)
      const children = new Map()
      for (const node of source.rows.values()) {
        if (node.root || !node.everLive) continue
        const root = findRoot(source, node)
        if (!root || !belongsToEpoch(root, node)) continue
        node.everAttached = true
        if (!children.has(root.id)) children.set(root.id, [])
        children.get(root.id).push(node)
      }
      const project = (row, status) => ({ kind: 'session', id: `${source.src}:${row.id}`, src: source.src,
        ref: row.ref ?? row.id, title: row.title ?? 'Agent session', status, updatedAt: row.ts,
        ...(row.startedAt !== undefined ? { startedAt: row.startedAt } : {}),
        ...(TERMINAL.has(status) ? { finishedAt: row.ts } : {}),
        actions: !source.online || status === 'stale' ? [] : [...(row.actions ?? [])] })
      for (const root of source.rows.values()) {
        if (!root.root || !root.everLive || (TERMINAL.has(root.state) && time - root.ts >= source.doneMs)) continue
        let status = currentStatus(source, root, time)
        const nested = (children.get(root.id) ?? []).map(row => project(row, status === 'stale' && !TERMINAL.has(row.state) ? 'stale' : currentStatus(source, row, time)))
          .sort((a, b) => compare(a.id, b.id))
        if (status === 'running') {
          if (nested.some(x => x.status === 'needs-approval')) status = 'needs-approval'
          else if (nested.some(x => x.status === 'needs-answer')) status = 'needs-answer'
        }
        if (status === 'running') counts.running++
        if (status === 'needs-approval') { counts.approvals++; counts.pending++ }
        if (status === 'needs-answer') { counts.questions++; counts.pending++ }
        if (status === 'done') counts.doneUnread++
        if (status === 'failed') counts.failed++
        items.push({ ...project(root, status), ...(nested.length ? { children: nested } : {}) })
      }
    }
    items.sort((a, b) => b.updatedAt - a.updatedAt || compare(a.id, b.id))
    return { ok: online, ...(!online ? { code: 'NO_CONNECTED_SOURCE' } : {}), counts, items }
  }

  function drainNotifications() {
    const time = now(), keys = new Set(), notices = []
    for (const [id, notice] of queue) {
      const source = sources.get(notice.data.src)
      const root = source.rows.get(notice.rootId), origin = source.rows.get(notice.originId)
      const invalidWait = notice.waiting && (!source.online || notice.generation !== source.generation ||
        !root || !origin || root.epochKey !== notice.epochKey || origin.waitKey !== notice.waitKey ||
        !WAITING.has(currentStatus(source, origin, time)) || !['running', ...WAITING].includes(currentStatus(source, root, time)) ||
        findRoot(source, origin) !== root || !belongsToEpoch(root, origin))
      if (time - notice.at >= source.staleMs || invalidWait ||
          ledger.has(id) || ledger.has(notice.alias) || keys.has(notice.alias)) {
        queue.delete(id)
        continue
      }
      keys.add(id)
      keys.add(notice.alias)
      notices.push(notice.data)
    }
    if (!notices.length || !ledger.commit(keys, time)) return []
    queue.clear()
    return notices
  }

  return { ingest, setSourceConnected, snapshot, drainNotifications }
}
