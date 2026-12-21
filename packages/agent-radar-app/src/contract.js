import { createHash } from 'node:crypto'
import { isAbsolute, normalize } from 'node:path'

export const SOURCE_LABELS = Object.freeze({
  'claude-code': 'Claude Code', codex: 'Codex', 'claude-desktop': 'Claude Desktop',
  workbuddy: 'WorkBuddy', dumate: 'DuMate', dsh: 'DSH（可选）',
})
export const SOURCES = Object.freeze(Object.keys(SOURCE_LABELS))
export const ACTIONS = Object.freeze(['open', 'resume', 'dispatch', 'approve', 'answer'])
export const ADAPTER_METHODS = Object.freeze(['detect', 'plan', 'apply', 'subscribe', 'capabilities', 'invoke', 'revoke'])
const CODES = new Set(['UNSUPPORTED', 'PERMISSION_DENIED', 'VERSION_CHANGED', 'CONFIG_DRIFT', 'CONFLICT',
  'TIMEOUT', 'OFFLINE', 'INVALID_DETECTION', 'INVALID_PLAN', 'INVALID_CONTRIBUTIONS', 'INVALID_SUBSCRIPTION',
  'NOT_AUTHORIZED', 'NOT_CONNECTED', 'PLAN_EXPIRED', 'NO_ADAPTER', 'NOT_INSTALLED', 'ACTION_UNAVAILABLE',
  'INVALID_REQUEST', 'ADAPTER_ERROR', 'STORAGE_ERROR', 'PROJECTION_ERROR', 'STOPPED', 'LAUNCH_FAILED'])

export function contractError(code) {
  return Object.assign(new Error(code), { code })
}

// No adapter exception messages, paths, stack traces or host config go to diagnostics.
export function reasonFor(error) {
  if (error && ['EACCES', 'EPERM'].includes(error.code)) return 'PERMISSION_DENIED'
  return CODES.has(error?.code) ? error.code : 'ADAPTER_ERROR'
}

const plain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
export const text = (value, len) => typeof value === 'string' && value.length > 0 && value.length <= len && !value.includes('\0')
const pathOk = (value) => text(value, 4096) && isAbsolute(value) && normalize(value) === value && value !== '/' &&
  !/(?:^|\/)(?:\.credentials\.json|auth\.json|cookies(?:\.sqlite)?|login data|keychains?|\.ssh)(?:\/|$)/iu.test(value)
const markerOk = (value) => text(value, 200) && /^agent-radar:[\w:./-]+$/u.test(value)
const list = (field, fieldOk, max = 32) => Array.isArray(field) && field.length <= max && field.every(fieldOk)
const hashOf = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const keyFor = ({ path, marker }) => JSON.stringify([path, marker])

export function detectionOf(raw) {
  if (!plain(raw) || typeof raw.installed !== 'boolean' || !['undefined', 'boolean'].includes(typeof raw.running) ||
      !['undefined', 'boolean'].includes(typeof raw.supported) || (raw.version !== undefined && !text(raw.version, 120))) {
    throw contractError('INVALID_DETECTION')
  }
  const { installed, running, supported = true, version } = raw
  return { installed, running, supported, version }
}

export function planOf(src, raw, version) {
  const writeOk = (write) => plain(write) && pathOk(write.path) && markerOk(write.marker) &&
    (write.beforeHash === null || (typeof write.beforeHash === 'string' && /^[\da-f]{64}$/u.test(write.beforeHash))) && typeof write.diff === 'string' && text(write.diff || ' ', 32768)
  if (!plain(raw) || !list(raw.reads, pathOk) || !list(raw.writes, writeOk) ||
    !list(raw.dialogs, (v) => text(v, 1024)) || !list(raw.risks, (v) => text(v, 1024))) throw contractError('INVALID_PLAN')
  const { reads, dialogs, risks } = raw
  const writes = raw.writes.map(({ path, marker, beforeHash, diff }) => ({ path, marker, beforeHash, diff }))
  if (new Set(writes.map(keyFor)).size !== writes.length || (writes.length && !version)) throw contractError('INVALID_PLAN')
  const plan = { reads: [...reads], writes, dialogs: [...dialogs], risks: [...risks] }
  return { ...plan, planId: hashOf([src, version, plan]) }
}

export function contribsOf(raw, allowed) {
  if (!list(raw, (v) => plain(v) && pathOk(v.path) && markerOk(v.marker))) throw contractError('INVALID_CONTRIBUTIONS')
  const keys = new Set(raw.map(keyFor))
  if (keys.size !== raw.length || (allowed && raw.some((v) => !allowed.some((item) => keyFor(item) === keyFor(v))))) {
    throw contractError('INVALID_CONTRIBUTIONS')
  }
  return raw.map(({ path, marker }) => ({ path, marker }))
}

export function scopeOf(plan) {
  return { reads: plan.reads, writes: contribsOf(plan.writes), dialogs: plan.dialogs, risks: plan.risks }
}

// A new write target or permission/dialog/risk requires a fresh preview. Startup never reapplies writes.
export function coveredBy(plan, scope) {
  if (!scope || !['reads', 'writes', 'dialogs', 'risks'].every((k) => Array.isArray(scope[k]))) return false
  const requested = scopeOf(plan)
  return ['reads', 'dialogs', 'risks'].every((k) => requested[k].every((entry) => scope[k].includes(entry))) &&
    requested.writes.every((entry) => scope.writes.some((allowed) => keyFor(entry) === keyFor(allowed)))
}
