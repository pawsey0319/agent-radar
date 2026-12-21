// Standalone AR-SA-05/06 contract. The legacy registry is deliberately not involved.
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, fsyncSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { eventTimeMs, redactSecrets, stripControl, uslice } from './text.js'

const SOURCES = ['claude-code', 'codex', 'claude-desktop', 'workbuddy', 'dumate', 'dsh']
const SOURCE_TITLES = { 'claude-code': 'Claude Code', codex: 'Codex', 'claude-desktop': 'Claude Desktop', workbuddy: 'WorkBuddy', dumate: 'DuMate', dsh: 'DSH' }
const STATES = new Set(['running', 'needs-approval', 'needs-answer', 'done', 'failed', 'canceled', 'unknown'])
const TERMINAL = new Set(['done', 'failed', 'canceled'])
const WAITING = new Set(['needs-approval', 'needs-answer'])
const ACTIONS = ['open', 'resume']
const START = new Set(['session-start', 'turn-start'])
const ACTIVITY = new Set(['turn', 'team', 'job', 'children'])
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

// Each source owns a separate map. Keep raw ids for provider callbacks and
// navigation; use this opaque key for row links, presentation and delivery.
// Escape the reserved prefix even for a provider id that looks like our hash.
function sessionKey(id, instanceId) {
  if (instanceId !== undefined) return `@${digest('instance', id, instanceId)}`
  return id.startsWith('@') ? `@${id}` : id
}
const rowKey = row => sessionKey(row.id, row.instanceId)

function normalize(raw, now) {
  if (!raw || !text(raw.sessionId) || !KINDS.has(raw.kind) || !STATES.has(raw.state)) return null
  if (STATES.has(raw.kind) && raw.kind !== raw.state) return null
  if (START.has(raw.kind) && raw.state !== 'running') return null
  if ((raw.kind === 'session-metadata' || raw.kind === 'wait-cleared') && raw.state !== 'unknown') return null
  if (!Number.isSafeInteger(raw.ts) || raw.ts <= 0) return null
  const ts = eventTimeMs(raw.ts, undefined, 0)
  if (ts > now + 60_000 || ts < now - MAX_AGE) return null
  const { sessionId, parentId, eventId, seq, epochId, kind, state } = raw
  const instanceId = raw.instanceId
  const client = raw.client
  const cliSessionId = raw.cliSessionId
  const requestId = raw.requestId ?? raw.reqId
  if ([parentId, epochId, eventId, requestId, instanceId, cliSessionId].some(x => x !== undefined && !text(x)) ||
      (client !== undefined && !['cli', 'desktop'].includes(client)) ||
      parentId === sessionId || (raw.root === true && parentId !== undefined) ||
      (seq !== undefined && (!Number.isSafeInteger(seq) || seq < 0)) ||
      (kind === 'wait-cleared' && !requestId)) return null
  const ref = text(raw.ref) ? raw.ref : undefined
  const actions = Array.isArray(raw.actions) ? ACTIONS.filter(x => raw.actions.includes(x)) : undefined
  const title = raw.title === null ? null : display(raw.title)
  // Fallback fingerprints exclude presentation/capabilities: observing the same event with a new title cannot notify again.
  const scope = sessionKey(sessionId, instanceId)
  return { sessionId, parentId, root: raw.root === true, seq, epochId, instanceId, client, cliSessionId, kind, state, ts, requestId, ref, actions, title,
    key: eventId === undefined ? digest('payload', scope, parentId, epochId, seq, ts, kind, state, requestId)
      : epochId === undefined ? digest('event-id', scope, eventId) : digest('event-id', scope, eventId, epochId) }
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

  function setSourceConnected(src, connected, { revoked = false } = {}) {
    const source = sources.get(src)
    if (!source || typeof connected !== 'boolean' || (source.online === connected && !revoked)) return
    source.online = connected
    if (src === 'dsh') source.missing = undefined
    if (connected) {
      source.generation++; source.snapshotAt = undefined
      if (src === 'workbuddy') source.workbuddyCoverage = undefined
    }
    else {
      // No pending notice survives its subscription. Explicit revocation also
      // forgets offline rows; the durable delivery ledger is not a session cache.
      for (const [key, notice] of queue) if (notice.data.src === src) queue.delete(key)
      if (revoked || src === 'dumate' || src === 'claude-desktop' || src === 'workbuddy') {
        source.rows.clear()
        source.seen.clear()
        if (src === 'workbuddy') { source.workbuddySnapshotAt = undefined; source.workbuddyCoverage = undefined }
        source.snapshotAt = undefined
        return
      }
      // A DSH result belongs to a specific subscription and its optional grant.
      // Do not expose it via another online source after detach. Nonterminal
      // observations still become stale rather than a fabricated empty snapshot.
      if (src === 'dsh') for (const [id, row] of source.rows) if (TERMINAL.has(row.state)) source.rows.delete(id)
    }
  }

  function findRoot(source, node) {
    let current = node
    const seen = new Set()
    for (let hops = 0; current && hops <= MAX_DEPTH; hops++) {
      if (seen.has(current.id)) return null
      seen.add(current.id)
      if (current.root) return current
      if (!current.parentId) return null
      current = source.rows.get(sessionKey(current.parentId, current.instanceId))
    }
    return null
  }

  function prune(source, time) {
    for (const [key, row] of source.rows) {
      if ((!row.everAttached && !row.root && time - row.firstSeen >= ORPHAN_MS && !findRoot(source, row)) || time - row.lastSeen >= MAX_AGE) {
        source.rows.delete(key)
      }
    }
    for (const [key, ts] of source.seen) if (ts < time - MAX_AGE) source.seen.delete(key)
  }

  function currentStatus(source, node, at) {
    if (TERMINAL.has(node.state)) return node.state
    return (!source.online || node.liveGeneration !== source.generation || at - Math.max(node.proofAt ?? 0, node.liveAt) >= source.staleMs) ? 'stale' : node.state
  }

  function queueNotice(source, root, origin, type, seenAt) {
    if (source.src === 'claude-desktop' && root.cliSessionId &&
        [...sources.get('claude-code').rows.values()].some(row => row.root && row.id === root.cliSessionId && row.everLive)) return
    if (seenAt - origin.ts >= source.staleMs || Math.abs(seenAt - origin.ts) >= MAX_AGE) return
    const waiting = type === 'waiting'
    if (!waiting && root.state === 'done' && ledger.has(readCompletionKey(source, root))) return
    const rootId = rowKey(root), originId = rowKey(origin)
    const id = digest(source.src, rootId, root.epochKey, type, waiting ? origin.waitKey : null)
    // The same broker event replayed without its original start still must not notify again.
    // WorkBuddy supplies complete snapshots, not an event key; its origin.key is
    // therefore absent and a root-only alias would suppress every later turn.
    // Bind that source's terminal alias to its stable explicit epoch instead.
    const alias = source.src === 'workbuddy' && !waiting
      ? digest(source.src, originId, root.epochKey, type)
      : digest(source.src, originId, type, waiting ? origin.waitEvent : origin.key)
    if (ledger.has(id) || ledger.has(alias) || queue.has(id) || queue.size >= MAX_NOTICES / 2) return
    queue.set(id, { alias, waiting, generation: source.generation, at: origin.ts,
      rootId, originId, epochKey: root.epochKey, waitKey: origin.waitKey,
      data: { id, src: source.src, title: root.title ?? `${SOURCE_TITLES[source.src]} · 无标题`,
        target: { id: `${source.src}:${rootId}`, status: waiting ? origin.state : root.state, updatedAt: root.ts,
          ...(root.epochKey ? { turnKey: root.epochKey } : {}), ...(root.instanceId ? { instanceId: root.instanceId } : {}) },
        ...(!waiting && root.state === 'done' ? { completion: { src: source.src, id: `${source.src}:${rootId}`,
          finishedAt: root.ts, turnKey: root.epochKey, ...(root.instanceId ? { instanceId: root.instanceId } : {}) } } : {}),
        body: waiting
        ? (origin.state === 'needs-approval' ? 'Waiting for approval' : 'Waiting for input')
        : ({ done: 'Session completed', failed: 'Session failed', canceled: 'Session canceled' })[root.state] } })
  }

  function belongsToEpoch(root, node) {
    return node === root || root.epochFloor === undefined || node.ts >= root.epochFloor
  }

  const readCompletionKey = (source, row) => digest('read-completion', source.src, row.id, row.epochKey, row.instanceId ?? null)

  // The complete file is an observation, not a lifecycle log. Build off to the
  // side so neither partial counts nor synthetic completions can escape.
  function replaceDshRoots(events, { snapshot, replay, finished = [], trackMissing = false }) {
    const source = sources.get('dsh'), time = now()
    const retry = snapshot === source.snapshotAt
    if (!source.online || typeof replay !== 'boolean' || !Number.isSafeInteger(snapshot) || Math.abs(time - snapshot) > 30_000 ||
        snapshot < (source.snapshotAt ?? 0) || !Array.isArray(events) || events.length > 256 ||
        (retry && (!source.missing?.size || !finished?.length || replay))) return false
    const rows = new Map()
    for (const event of events) {
      const e = normalize(event, time)
      if (!e?.root || e.kind !== 'session' || e.state !== 'running' || e.ts !== snapshot || !ACTIVITY.has(event.runningBy) ||
          !/^[a-f\d]{64}$/u.test(e.sessionId)) return false
      const scope = sessionKey(e.sessionId, e.instanceId)
      if (rows.has(scope)) return false
      rows.set(scope, { id: e.sessionId, root: true, title: e.title, state: 'running', runningBy: event.runningBy,
        instanceId: e.instanceId, explicitEpoch: e.epochId, epochKey: e.epochId && digest('epoch', e.epochId),
        actions: retry ? source.rows.get(scope)?.actions : e.actions,
        progress: retry ? source.rows.get(scope)?.progress : event.progress,
        ts: snapshot, lastSeen: snapshot, metaTs: snapshot, liveAt: snapshot, liveGeneration: source.generation, everLive: true })
    }
    // A complete activity set is authoritative immediately, even on startup.
    // Never synthesize a result from a missing row. Require independent evidence
    // of a finish after our last live sample in this subscription generation.
    // A second read can only confirm roots withdrawn by this very snapshot.
    // Never extend their activity lifetime or accept a changed active set.
    const missing = retry ? new Map(source.missing) : new Map()
    for (const [scope, old] of source.rows) {
      if (old.state !== 'running') continue
      if (retry) {
        const current = rows.get(scope)
        if (!current || current.explicitEpoch !== old.explicitEpoch || current.title !== old.title || current.runningBy !== old.runningBy) return false
      } else if (!rows.has(scope)) missing.set(scope, old)
    }
    if (retry) for (const scope of rows.keys()) if (source.rows.get(scope)?.state !== 'running') return false
    const completed = []
    if (!Array.isArray(finished) || finished.length > 256 || (replay && finished.length)) return false
    for (const { sessionId, instanceId, epochId, finishedAt } of finished) {
      if (!text(sessionId) || (instanceId !== undefined && !text(instanceId))) return false
      const scope = sessionKey(sessionId, instanceId)
      const old = missing.get(scope)
      if (!old || old.explicitEpoch !== epochId || old.state !== 'running' || old.liveGeneration !== source.generation || rows.has(scope) ||
          !Number.isSafeInteger(finishedAt) || finishedAt <= old.ts || finishedAt > snapshot) return false
      missing.delete(scope)
      const key = digest('dsh:done', scope, finishedAt)
      const done = { id: sessionId, title: old.title, state: 'done', root: true, everLive: true,
        actions: old.actions, progress: old.progress, instanceId: old.instanceId, explicitEpoch: old.explicitEpoch,
        ts: finishedAt, lastSeen: finishedAt, epochKey: old.epochKey ?? key, key }
      rows.set(scope, done)
      completed.push(done)
    }
    for (const [scope, old] of source.rows) {
      if (rows.size >= MAX_SESSIONS) break
      if (old.state === 'done' && !rows.has(scope) && old.liveGeneration === source.generation && time - old.ts < source.doneMs) rows.set(scope, old)
    }
    source.rows = rows
    source.missing = trackMissing && !replay ? missing : undefined
    source.snapshotAt = snapshot
    for (const done of completed) {
      done.liveGeneration = source.generation
      queueNotice(source, done, done, 'terminal', time)
    }
    return true
  }

  // These are individual safety prompts, not evidence of a running session.
  // Retain closed/expired keys so rotation or a repeat cannot re-open a prompt.
  function safetyPrompt(source, e, replay, time) {
    if (!e.requestId || e.root || e.parentId ||
      !(e.kind === 'session' && e.state === 'needs-approval' || e.kind === 'wait-cleared')) return false
    const id = digest('workbuddy:approval', e.sessionId, e.requestId)
    const scope = sessionKey(id, e.instanceId)
    const old = source.rows.get(scope)
    if (old && (e.ts < old.ts || e.kind !== 'wait-cleared')) return false
    if (!old && source.rows.size >= MAX_SESSIONS) {
      prune(source, time)
      if (source.rows.size >= MAX_SESSIONS) return false
    }
    const prompt = { id, instanceId: e.instanceId, approval: true, title: 'WorkBuddy 等待批准', state: e.state,
      ts: e.ts, lastSeen: e.ts, liveAt: e.ts, liveGeneration: source.generation,
      epochKey: id, waitKey: id, waitEvent: e.key, everLive: !replay }
    source.rows.set(scope, prompt)
    if (!replay && e.state === 'needs-approval') queueNotice(source, prompt, prompt, 'waiting', time)
    return true
  }

  function ingest(raw, { replay = false } = {}) {
    const time = now()
    const source = sources.get(raw?.src)
    if (!source?.online || typeof replay !== 'boolean') return false
    const e = normalize(raw, time)
    if (!e || source.seen.has(e.key)) return false
    if (source.src === 'workbuddy') return safetyPrompt(source, e, replay, time)
    const { rows } = source
    // Avoid rescanning all roots during the normal high-frequency path; clean at capacity or on a snapshot.
    if (rows.size >= MAX_SESSIONS) prune(source, time)
    const key = sessionKey(e.sessionId, e.instanceId)
    let row = rows.get(key)
    if ((row && ((e.root && !row.root) || (e.parentId !== undefined && row.parentId !== e.parentId))) ||
        (!row && (!e.root && !e.parentId || rows.size >= MAX_SESSIONS || e.kind === 'wait-cleared'))) return false
    if (!row && e.parentId) {
      let parent = rows.get(sessionKey(e.parentId, e.instanceId))
      for (let hops = 1; parent; hops++) {
        if (hops > MAX_DEPTH || parent.id === e.sessionId || parent.parentId === e.sessionId) return false
        parent = parent.parentId && rows.get(sessionKey(parent.parentId, e.instanceId))
      }
    }
    if (!row) {
      row = { id: e.sessionId, root: e.root, parentId: e.parentId, instanceId: e.instanceId, client: e.client, cliSessionId: e.cliSessionId, firstSeen: time, lastSeen: e.ts,
        state: 'unknown', ts: 0, metaTs: 0, everAttached: false }
      rows.set(key, row)
    }
    if (e.kind !== 'session-metadata') {
      // Only Claude Code numbers accepted hooks across turns within one subscription.
      // The provider filters repeated prompt IDs before assigning this sequence.
      // Never compare sequence numbers across reconnects or infer order from a tie alone.
      const sequencedCliStart = source.src === 'claude-code' && e.kind === 'session-start' && e.root &&
        e.instanceId !== undefined && row.liveGeneration === source.generation &&
        row.explicitEpoch !== undefined && row.seq !== undefined
      if (sequencedCliStart && (replay || e.epochId === undefined || e.epochId === row.explicitEpoch ||
          e.seq === undefined || e.seq <= row.seq)) return false
      const explicitStart = START.has(e.kind) && (e.ts > row.ts || (sequencedCliStart && e.ts === row.ts))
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
        row.proofAt = undefined
        row.client = e.client ?? row.client
        row.cliSessionId = e.cliSessionId ?? row.cliSessionId
        row.epochKey = e.epochId ? digest('epoch', e.epochId) : e.key
        row.seq = undefined
        row.liveGeneration = undefined
        row.everLive = false
        row.progress = undefined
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
      if (source.src === 'dsh') row.runningBy = ACTIVITY.has(raw.runningBy) ? raw.runningBy : undefined
      if (source.src === 'dsh' && raw.progress && Number.isSafeInteger(raw.progress.done) &&
          Number.isSafeInteger(raw.progress.total) && raw.progress.done >= 0 && raw.progress.total > 0 &&
          raw.progress.done <= raw.progress.total) row.progress = { done: raw.progress.done, total: raw.progress.total }
      row.ts = e.ts
      row.key = e.key
      if (e.seq !== undefined) row.seq = e.seq
      if (!replay) { row.liveGeneration = source.generation; row.liveAt = e.ts; row.everLive = true }
    }
    row.lastSeen = Math.max(e.ts, row.lastSeen)
    if (e.ts >= row.metaTs) {
      row.metaTs = e.ts
      if (e.title !== undefined) row.title = e.title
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
    const cliSessionIds = new Set([...sources.get('claude-code').rows.values()].filter(row => row.root && row.everLive).map(row => row.id))
    for (const source of sources.values()) {
      online ||= source.online
      prune(source, time)
      const children = new Map()
      for (const node of source.rows.values()) {
        if (node.approval) {
          if (node.everLive && currentStatus(source, node, time) === 'needs-approval') {
            counts.approvals++; counts.pending++
            items.push({ kind: 'approval', id: `workbuddy:${rowKey(node)}`, src: 'workbuddy', ref: node.id,
              turnKey: node.epochKey, ...(node.instanceId ? { instanceId: node.instanceId } : {}),
              title: node.title, status: node.state, updatedAt: node.ts, actions: [] })
          }
          continue
        }
        if (node.root || !node.everLive) continue
        const root = findRoot(source, node)
        if (!root || !belongsToEpoch(root, node)) continue
        node.everAttached = true
        if (!children.has(root)) children.set(root, [])
        children.get(root).push(node)
      }
      const project = (row, status) => ({ kind: 'session', id: `${source.src}:${rowKey(row)}`, src: source.src,
        ref: row.ref ?? row.id, title: row.title ?? `${SOURCE_TITLES[source.src]} · 无标题`, status, updatedAt: row.ts,
        ...(row.epochKey ? { turnKey: row.epochKey } : {}), ...(row.instanceId ? { instanceId: row.instanceId } : {}),
        ...(row.client ? { client: row.client } : {}),
        ...(row.runningBy && status === 'running' ? { runningBy: row.runningBy } : {}),
        ...(row.progress && status !== 'stale' ? { progress: row.progress } : {}),
        ...(row.startedAt !== undefined ? { startedAt: row.startedAt } : {}),
        ...(TERMINAL.has(status) ? { finishedAt: row.ts, completion: { src: source.src, sessionId: row.id,
          finishedAt: row.ts, turnKey: row.epochKey, ...(row.instanceId ? { instanceId: row.instanceId } : {}) } } : {}),
        actions: !source.online || status === 'stale' ? [] : [...(row.actions ?? [])] })
      for (const root of source.rows.values()) {
        if (!root.root || !root.everLive || (TERMINAL.has(root.state) && time - root.ts >= source.doneMs)) continue
        if (source.src === 'claude-desktop' && root.cliSessionId && cliSessionIds.has(root.cliSessionId)) continue
        if (root.state === 'done' && ledger.has(readCompletionKey(source, root))) continue
        let status = currentStatus(source, root, time)
        const nested = (children.get(root) ?? []).map(row => project(row, status === 'stale' && !TERMINAL.has(row.state) ? 'stale' : currentStatus(source, row, time)))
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
    const workbuddyCoverage = [...sources.values()].find(source => source.src === 'workbuddy' && source.online)?.workbuddyCoverage
    return { ok: online, ...(!online ? { code: 'NO_CONNECTED_SOURCE' } : {}), counts, items,
      ...(workbuddyCoverage ? { coverage: { completeness: 'partial', reason: workbuddyCoverage } } : {}) }
  }

  function drainNotifications() {
    const time = now(), keys = new Set(), notices = []
    for (const [id, notice] of queue) {
      const source = sources.get(notice.data.src)
      const root = source.rows.get(notice.rootId), origin = source.rows.get(notice.originId)
      const invalidWait = notice.waiting && (!source.online || notice.generation !== source.generation ||
        !root || !origin || root.epochKey !== notice.epochKey || origin.waitKey !== notice.waitKey ||
        !WAITING.has(currentStatus(source, origin, time)) || !['running', ...WAITING].includes(currentStatus(source, root, time)) ||
        (origin.approval ? origin !== root : findRoot(source, origin) !== root) || !belongsToEpoch(root, origin))
      const superseded = !notice.waiting && (!source.online || notice.generation !== source.generation ||
        !root || root !== origin || root.liveGeneration !== notice.generation || root.epochKey !== notice.epochKey ||
        !TERMINAL.has(root.state) || root.state !== notice.data.target.status || root.ts !== notice.at || time - notice.at >= source.doneMs)
      if (time - notice.at >= source.staleMs || invalidWait || superseded ||
          ledger.has(id) || ledger.has(notice.alias) || keys.has(notice.alias)) {
        queue.delete(id)
        continue
      }
      keys.add(id)
      keys.add(notice.alias)
      // A live child wait can outlast an update to its parent in the same turn.
      // Refresh the route after the validity checks without extending the wait TTL.
      notices.push(notice.waiting ? { ...notice.data, target: { ...notice.data.target, updatedAt: root.ts } } : notice.data)
    }
    if (!notices.length || !ledger.commit(keys, time)) return []
    queue.clear()
    return notices
  }

  function replaceWorkBuddyRoots(events, { observedAt, coverage } = {}) {
    const source = sources.get('workbuddy'), time = now()
    const partial = coverage?.completeness === 'partial'
    const identityFences = Array.isArray(events) ? (events.identityFences ?? []) : []
    const validCoverage = coverage === undefined ||
      (coverage?.completeness === 'complete' && coverage.reason === undefined) ||
      (partial && ['WORKBUDDY_CAPACITY', 'WORKBUDDY_UNAVAILABLE'].includes(coverage.reason))
    if (!source?.online || !Number.isSafeInteger(observedAt) || observedAt > time || observedAt < (source.workbuddySnapshotAt ?? 0) ||
        !validCoverage || !Array.isArray(events) || events.length > 256 ||
        events.some(event => Object.hasOwn(event ?? {}, 'partialSnapshot')) ||
        !Array.isArray(identityFences) || identityFences.length > 256 || (!partial && identityFences.length > 0) ||
        identityFences.some(fence => !text(fence?.sessionId) || !/^[a-f0-9]{64}$/u.test(fence.sessionId) ||
          !text(fence.epochId) || !Number.isSafeInteger(fence.ts) || fence.ts > time || time - fence.ts >= 90_000 ||
          [fence.instanceId].some(x => x !== undefined && !text(x)))) return false
    // A partial capacity snapshot updates only its selected, positively
    // observed roots; omissions cannot prove completion or disappearance.
    const rows = partial ? new Map(source.rows) : new Map([...source.rows].filter(([, row]) => row.approval))
    const eventScopes = new Set(events.map(event => text(event?.sessionId) ? sessionKey(event.sessionId, event.instanceId) : ''))
    const fenceScopes = new Set()
    for (const fence of identityFences) {
      const scope = sessionKey(fence.sessionId, fence.instanceId)
      const prior = source.rows.get(scope)
      if (eventScopes.has(scope) || fenceScopes.has(scope) || !prior?.root ||
          prior.liveGeneration !== source.generation || prior.explicitEpoch !== fence.epochId ||
          prior.ts !== fence.ts || !['running', 'unknown'].includes(prior.state)) return false
      fenceScopes.add(scope)
    }
    const seen = new Set()
    for (const { sessionId, ts, title, instanceId, epochId, state = 'running' } of events) {
      if (!text(sessionId) || !/^[a-f0-9]{64}$/u.test(sessionId) || !Number.isSafeInteger(ts) ||
          !text(epochId) || [instanceId].some(x => x !== undefined && !text(x)) ||
          !['running', 'done', 'failed', 'canceled', 'unknown'].includes(state) ||
          ts > time || time - ts >= 90_000) return false
      const scope = sessionKey(sessionId, instanceId)
      if (seen.has(scope)) return false
      seen.add(scope)
      const prior = source.rows.get(scope)
      if (!prior) {
        // A terminal row without a live observation is historical, not a completion.
        if (state !== 'running') continue
        if (rows.size >= MAX_SESSIONS) return false
        const row = { id: sessionId, root: true, title: display(title), state, ts,
          instanceId, explicitEpoch: epochId, epochKey: digest('epoch', epochId), startedAt: ts,
          lastSeen: ts, metaTs: ts, liveAt: ts, liveGeneration: source.generation, everLive: true }
        rows.set(scope, row)
        continue
      }
      if (!prior.root || prior.liveGeneration !== source.generation) continue
      if (ts < prior.ts) { rows.set(scope, prior); continue }
      const sameEpoch = prior.explicitEpoch === epochId
      // Capacity omission may recover an ordinary capacity-unknown root, but
      // never bypasses a later real WorkBuddy outage boundary.
      const capacityRecovery = state === 'running' && prior.capacityUnknown === true &&
        prior.workbuddyUnavailableAt === undefined && ts >= prior.ts
      const unavailableRecovery = state === 'running' && prior.workbuddyUnavailableAt !== undefined &&
        ts > prior.ts && ts > prior.workbuddyUnavailableAt
      const nextEpoch = state === 'running' && !sameEpoch && ts > prior.ts &&
        (TERMINAL.has(prior.state) || capacityRecovery)
      if (!sameEpoch && !nextEpoch) { rows.set(scope, prior); continue }
      if (state === 'running' && prior.state !== 'running' && !nextEpoch && !capacityRecovery && !unavailableRecovery) { rows.set(scope, prior); continue }
      if (TERMINAL.has(prior.state) && state === 'running' && !nextEpoch) { rows.set(scope, prior); continue }
      if (TERMINAL.has(state) && !((prior.state === state && ts === prior.ts) ||
          (['running', 'unknown'].includes(prior.state) && ts > prior.ts))) { rows.set(scope, prior); continue }
      if (state === 'unknown' && prior.state !== 'running') {
        if (prior.state === 'unknown' && coverage?.reason === 'WORKBUDDY_UNAVAILABLE' &&
            (prior.workbuddyUnavailableAt === undefined || observedAt > prior.workbuddyUnavailableAt)) {
          rows.set(scope, { ...prior, workbuddyUnavailableAt: observedAt })
        } else rows.set(scope, prior)
        continue
      }
      const row = { ...prior, title: display(title) ?? prior.title, state,
        capacityUnknown: undefined,
        workbuddyUnavailableAt: state === 'unknown' && prior.state === 'running' &&
          coverage?.reason === 'WORKBUDDY_UNAVAILABLE' ? observedAt : undefined,
        ts: TERMINAL.has(state) || state === 'unknown' ? ts : Math.max(prior.ts, ts),
        lastSeen: Math.max(prior.lastSeen, ts), metaTs: Math.max(prior.metaTs, ts),
        ...(nextEpoch ? { explicitEpoch: epochId, epochKey: digest('epoch', epochId), startedAt: ts,
          epochFloor: prior.ts, proofAt: undefined } : {}),
        liveAt: ts, liveGeneration: source.generation, everLive: true }
      rows.set(scope, row)
      if (TERMINAL.has(state) && state !== prior.state) queueNotice(source, row, row, 'terminal', time)
    }
    for (const fence of identityFences) {
      const scope = sessionKey(fence.sessionId, fence.instanceId)
      const prior = rows.get(scope)
      if (coverage?.reason === 'WORKBUDDY_UNAVAILABLE') {
        rows.set(scope, { ...prior, state: 'unknown', capacityUnknown: true,
          workbuddyUnavailableAt: Math.max(prior.workbuddyUnavailableAt ?? 0, observedAt) })
      }
    }
    if (partial) {
      for (const [scope, row] of rows) {
        if (row.root && ['running', 'unknown'].includes(row.state) && !seen.has(scope)) {
          rows.set(scope, { ...row, state: 'unknown', capacityUnknown: true })
        }
      }
    }
    source.rows = rows
    source.workbuddySnapshotAt = observedAt
    source.workbuddyCoverage = partial ? coverage.reason : undefined
    return true
  }

  function updateTitle(src, sessionId, value, instanceId) {
    if (!text(sessionId) || (instanceId !== undefined && !text(instanceId))) return false
    const source = sources.get(src)
    const rootId = sessionKey(sessionId, instanceId)
    const row = source?.rows.get(rootId)
    if (!source?.online || !row || row.liveGeneration !== source.generation) return false
    const title = value === null ? null : display(value)
    if (title === undefined || row.title === title) return false
    row.title = title
    for (const entry of queue.values()) {
      if (entry.data.src === src && entry.rootId === rootId) entry.data.title = title ?? `${SOURCE_TITLES[src]} · 无标题`
    }
    return true
  }

  function observeSelection(observation) {
    if (!observation || !text(observation.src) || !text(observation.sessionId) ||
        !Number.isSafeInteger(observation.observedAt) || !Number.isSafeInteger(observation.finishedAt) ||
        observation.observedAt <= observation.finishedAt || observation.observedAt > now() ||
        (observation.instanceId !== undefined && !text(observation.instanceId)) || observation.foreground !== true ||
        observation.selected !== true || observation.loaded !== true) return false
    const source = sources.get(observation.src)
    const rootId = sessionKey(observation.sessionId, observation.instanceId)
    const row = source?.rows.get(rootId)
    if (!source?.online || !row || row.root !== true || row.state !== 'done' || row.ts !== observation.finishedAt ||
        row.liveGeneration !== source.generation ||
        observation.instanceId !== row.instanceId || observation.epochId !== row.explicitEpoch) return false
    const key = readCompletionKey(source, row)
    if (ledger.has(key) || !ledger.commit([key], observation.observedAt)) return false
    for (const [id, notice] of queue) if (notice.data.src === source.src && notice.rootId === rootId && notice.epochKey === row.epochKey) queue.delete(id)
    return true
  }

  function observeProcess(observation) {
    if (!observation || !text(observation.src) || !text(observation.sessionId) || !text(observation.instanceId) ||
        !text(observation.epochId) || !Number.isSafeInteger(observation.observedAt) ||
        !['alive', 'exited', 'unknown'].includes(observation.state)) return false
    const source = sources.get(observation.src)
    const rootId = sessionKey(observation.sessionId, observation.instanceId)
    const row = source?.rows.get(rootId)
    if (!source?.online || !row || !row.root || row.liveGeneration !== source.generation || row.instanceId !== observation.instanceId ||
        row.explicitEpoch !== observation.epochId || !(row.state === 'running' || WAITING.has(row.state)) ||
        !Number.isSafeInteger(row.ts) || observation.observedAt < Math.max(row.ts, row.proofAt ?? 0) || observation.observedAt > now()) return false
    if (observation.state === 'alive') {
      row.proofAt = observation.observedAt
      return true
    }
    row.state = 'unknown'
    row.ts = observation.observedAt
    row.lastSeen = observation.observedAt
    row.liveAt = observation.observedAt
    row.liveGeneration = source.generation
    row.everLive = true
    for (const [id, notice] of queue) if (notice.data.src === source.src && notice.rootId === rootId) queue.delete(id)
    return true
  }

  return { ingest, replaceDshRoots, replaceWorkBuddyRoots, setSourceConnected, snapshot, drainNotifications, updateTitle, observeSelection, observeProcess }
}
