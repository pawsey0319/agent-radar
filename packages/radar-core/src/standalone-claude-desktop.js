import { createHash } from 'node:crypto'
import { parseDesktopAuditRow } from './parsers/claude.js'

const src = 'claude-desktop'
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const identity = (s) => typeof s === 'string' && /^[\w.:-]{1,160}$/u.test(s) ? s : undefined
const string = (value) => typeof value === 'string' ? value : undefined

export const desktopSessionId = (account, session) => `desktop:${hash([account, session])}`

/** Map audit observations to the standalone Core contract; the legacy registry has its own semantics. */
export function createStandaloneDesktopAudit(sessionId) {
  let latest = 0, userTurn, announced = false, currentWait
  return (row, now = Date.now()) => {
    if (!row || typeof row !== 'object' || Array.isArray(row) || row.parent_tool_use_id || row.tool_use_id ||
        row.parent_session_id || row.is_subagent === true) return null
    // The legacy parser also knows how to summarize user content; standalone does not ask for any of it.
    const subtype = string(row.subtype)
    const response = row.type === 'system' && subtype === 'permission_response'
    const fact = parseDesktopAuditRow({ type: string(row.type), subtype: response ? 'permission_request' : subtype,
      status: string(row.status), _audit_timestamp: string(row._audit_timestamp), timestamp: string(row.timestamp),
      is_error: row.is_error, tool_name: string(row.tool_name), uuid: string(row.uuid) })
    if (!fact?.ts || fact.ts <= 0 || fact.ts > now + 60_000 || fact.ts < latest) return null
    const { ts, type, status, isError, toolName } = fact
    const uuid = identity(row.uuid)
    if (type === 'user') {
      // Tool results also appear as user records; they are never positive evidence of a new turn.
      const content = row.message?.content
      const prompt = typeof content === 'string' ? content.length > 0 : Array.isArray(content) &&
        content.some(part => part?.type === 'text') && !content.some(part => part?.type === 'tool_result')
      if (prompt && uuid !== userTurn?.uuid && uuid) { userTurn = { uuid, ts }; announced = false }
      return null
    }
    let state, kind = 'session', requestId
    if (type === 'result' && typeof isError === 'boolean') state = isError ? 'failed' : 'done'
    else if (type === 'system' && subtype === 'permission_request') {
      state = toolName === 'AskUserQuestion' ? 'needs-answer' : 'needs-approval'
      requestId = uuid
      currentWait = requestId
    } else if (type === 'system' && subtype === 'permission_response' && uuid && uuid === currentWait &&
      typeof row.granted === 'boolean') {
      // Observe the host's paired response only to clear an outstanding wait. Never send a receipt.
      state = 'unknown'; kind = 'wait-cleared'; requestId = uuid; currentWait = undefined
    } else if (type === 'system' && (subtype === 'thinking_tokens' || subtype === 'status' && status === 'requesting')) {
      state = 'running'; currentWait = undefined
      if (userTurn && !announced && userTurn.ts <= ts) { kind = 'turn-start'; announced = true }
    } else return null // Includes task_notification (may be a child failure), progress, and results without is_error.
    if (state === 'done' || state === 'failed') { userTurn = undefined; currentWait = undefined }
    latest = ts
    return { src, sessionId, root: true, ts, kind, state, ...(requestId ? { requestId } : {}),
      ...(kind === 'turn-start' ? { epochId: userTurn.uuid } : {}),
      eventId: hash([type, subtype, ts, state, uuid ?? null, requestId ?? null]),
      title: 'Claude Desktop · Cowork', actions: ['open'] }
  }
}
