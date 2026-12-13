// Codex rollout only: translate explicit structural evidence, never a filename, title,
// tool completion, process status, notify payload, or silence into a task state.
import { createHash } from 'node:crypto'

const rootSources = new Set(['cli', 'vscode', 'exec', 'appServer', 'app_server', 'app-server'])
const starts = new Set(['task_started', 'turn_started'])
const completes = new Set(['task_complete', 'turn_complete'])
const cancels = new Set(['task_aborted', 'turn_aborted', 'turn_canceled', 'turn_cancelled', 'interrupted'])
const failures = new Set(['task_failed', 'turn_failed'])
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
export const isCodexUuid = (value) => typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/iu.test(value)

export function codexRolloutIdentity(record) {
  const meta = record?.payload
  if (record?.type !== 'session_meta' || !object(meta)) return null
  const id = meta.id ?? meta.session_id
  if (!isCodexUuid(id)) return null
  const source = meta.source
  const parent = object(source?.subagent) ? source.subagent.thread_spawn?.parent_thread_id : undefined
  // In an actual 0.174 child rollout, id is the child's thread UUID but session_id
  // is the parent UUID. Never use the latter to identify an explicit child.
  if (isCodexUuid(meta.id) && isCodexUuid(parent) && parent.toLowerCase() !== id.toLowerCase()) {
    return { sessionId: id.toLowerCase(), parentId: parent.toLowerCase() }
  }
  if (rootSources.has(source) && (!meta.id || !meta.session_id || meta.id === meta.session_id)) return { sessionId: id.toLowerCase(), root: true }
  return { sessionId: id.toLowerCase() }
}

function timestamp(record, payload, state) {
  // RFC3339 envelope has sub-second precision. Actual rollout payload numeric epoch
  // seconds are supported only as fallback and never replaced with wall-clock time.
  const parsed = typeof record.timestamp === 'string' && /^\d{4}-\d{2}-\d{2}T/u.test(record.timestamp) ? Date.parse(record.timestamp) : NaN
  if (Number.isFinite(parsed)) return parsed
  const value = state === 'running' ? (payload.started_at_ms ?? payload.started_at) : (payload.completed_at_ms ?? payload.completed_at)
  return Number.isFinite(value) && value > 0 ? Math.trunc(value < 100_000_000_000 ? value * 1000 : value) : NaN
}

export function codexRolloutEvent(record, identity) {
  if (!identity || !object(record?.payload)) return null
  const payload = record.payload
  const type = record.type === 'event_msg' ? payload.type : record.type
  const turn = payload.turn_id
  if (!isCodexUuid(turn)) return null
  let state
  if (starts.has(type)) state = 'running'
  else if (completes.has(type)) state = payload.error == null ? 'done' : 'failed'
  else if (cancels.has(type)) state = 'canceled'
  else if (failures.has(type)) state = 'failed'
  else return null
  const ts = timestamp(record, payload, state)
  if (!Number.isFinite(ts)) return null
  const epochId = turn.toLowerCase()
  const eventId = createHash('sha256').update(JSON.stringify([identity.sessionId, epochId, type, state, ts])).digest('hex')
  return { ...identity, src: 'codex', kind: state === 'running' ? 'turn-start' : 'session', state, ts, eventId, epochId,
    ...(Number.isSafeInteger(record.ordinal) && record.ordinal >= 0 ? { seq: record.ordinal } : {}),
    title: identity.root ? 'Codex 会话' : 'Codex 子任务' }
}
