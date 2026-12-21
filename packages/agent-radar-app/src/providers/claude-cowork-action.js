import { randomUUID } from 'node:crypto'
import { desktopSessionId } from '../../../radar-core/src/standalone-claude-desktop.js'
import { contractError } from '../contract.js'

const STATUS = Object.freeze({
  src: 'claude-desktop', action: 'resume', state: 'blocked', reason: 'MAPPING_UNVERIFIED',
  authorized: false, canAccept: false, persistence: 'session-only',
})
const EMPTY = Object.freeze([])
const RISKS = Object.freeze([
  '定位需要同账户的完整 Cowork 标识、审计记录中的完整 CLI 标识及独立授权。仅有标题权限或短目录名不能授权定位。本预览不读取额外文件。',
  '未验证当前 Claude 版本能否在两个 Cowork 会话间准确切换及返回前台已选中、已加载的回执。仅能打开 Claude，不自动清除结果。',
])
const PLAN_TTL_MS = 10 * 60_000
const PLAN_ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u

// Internal, ephemeral binding only. `mirror` is a uniquely resolved sidecar from
// the same account, not a caller-supplied URL, title or renderer-provided ID.
export function bindCoworkTarget({ account, directory, event, cli, mirror }) {
  if (typeof account !== 'string' || !account || !/^[a-f\d]{8}$/u.test(directory) ||
      event?.src !== 'claude-desktop' || event.root !== true || event.sessionId !== desktopSessionId(account, directory) ||
      typeof cli !== 'string' || !PLAN_ID.test(cli) || mirror?.cli !== cli || typeof mirror.id !== 'string' ||
      !mirror.id.startsWith(`local_${directory}-`) || !PLAN_ID.test(mirror.id.slice(6))) return
  return Object.freeze({ account, cli, id: mirror.id, ref: event.sessionId, ts: event.ts, state: event.state })
}

// No URL is launched here. A future trusted transport must independently prove
// its app/account and re-read the binding before it dispatches the one request.
export function coworkRequest(target, current, now) {
  if (!target || !current || target.ref !== current.ref || target.account !== current.account || target.cli !== current.cli ||
      target.id !== current.id || target.ts !== current.ts || target.state !== current.state ||
      !Number.isSafeInteger(now) || !Number.isSafeInteger(target.ts) || target.ts > now || now - target.ts >= 30 * 60_000 ||
      typeof target.id !== 'string' || !target.id.startsWith('local_') || !PLAN_ID.test(target.id.slice(6))) return
  return Object.freeze({ requestId: randomUUID(), requestedAt: now, url: `claude://claude.ai/cowork/${target.id}` })
}

// For both manual selection and the navigation reply. Never use the request
// timestamp, URL dispatch result or title to synthesize a viewed receipt.
export function coworkSelection(target, view, now, request) {
  if (!target || target.state !== 'done' || view?.account !== target.account || view.id !== target.id ||
      view.foreground !== true || view.selected !== true || view.loaded !== true ||
      !Number.isSafeInteger(now) || !Number.isSafeInteger(view.observedAt) || view.observedAt > now ||
      view.finishedAt !== target.ts || view.observedAt <= target.ts || now - view.observedAt > 5_000 ||
      (request ? view.requestId !== request.requestId || view.observedAt < request.requestedAt ||
        request.url !== `claude://claude.ai/cowork/${target.id}` || now - request.requestedAt > 5_000 : view.requestId !== undefined)) return
  return { sessionId: target.ref, finishedAt: view.finishedAt, observedAt: view.observedAt, foreground: true, selected: true, loaded: true }
}

/**
 * Independent, session-only Cowork action preview. Not an observation adapter and
 * not an invokable capability. No grant, I/O, target lookup or launch path.
 * Legacy navigation paired the audit-directory key to the first same-prefix file.
 * The standalone digest identifies the audit key, not the metadata file or its
 * contents. A short prefix (even if unique in a scan) is not a full-ID binding.
 * Keep this blocked until a trusted same-account binding and real A/B navigation
 * evidence exist. `now` is a host/test clock, not input from renderer or RPC.
 */
export function createClaudeCoworkActionCandidate({ now = () => performance.now() } = {}) {
  let pending
  return Object.freeze({
    status: () => STATUS,
    preview() {
      pending = { id: randomUUID(), expiresAt: now() + PLAN_TTL_MS }
      return Object.freeze({ ...STATUS, planId: pending.id, reads: EMPTY, writes: EMPTY, dialogs: EMPTY, risks: RISKS })
    },
    accept(selection) {
      if (!selection || typeof selection !== 'object' || Array.isArray(selection) ||
          Object.keys(selection).length !== 2 || !Object.hasOwn(selection, 'planId') || !Object.hasOwn(selection, 'allow') ||
          typeof selection.allow !== 'boolean' || typeof selection.planId !== 'string' || !PLAN_ID.test(selection.planId)) {
        throw contractError('INVALID_REQUEST')
      }
      if (!pending || pending.id !== selection.planId || !(now() < pending.expiresAt)) throw contractError('PLAN_EXPIRED')
      pending = undefined
      if (selection.allow) throw contractError('ACTION_UNAVAILABLE')
      return Object.freeze({ ...STATUS, decision: 'declined' })
    },
    // Also discard pending previews on observation detach/stop if hosted over RPC.
    revoke() {
      pending = undefined
      return STATUS
    },
  })
}
