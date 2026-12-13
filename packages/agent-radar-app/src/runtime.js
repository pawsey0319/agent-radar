import {
  SOURCES, SOURCE_LABELS, ACTIONS, ADAPTER_METHODS, contractError, reasonFor,
  detectionOf, planOf, contribsOf, scopeOf, coveredBy, text,
} from './contract.js'
import { isDeepStrictEqual } from 'node:util'
import { memoryConsentStore } from './consent-store.js'

export { SOURCES, ACTIONS, contractError } from './contract.js'
export { fileConsentStore, memoryConsentStore } from './consent-store.js'

const boundedActions = new Set(['open', 'resume'])
const READY_STATES = new Set(['connected'])
const RETRYABLE = new Set(['OFFLINE', 'TIMEOUT'])
const RETRY_MAX_ATTEMPTS = 12
const retryDelay = attempt => Math.min(30_000, 1000 * 2 ** attempt)
const sameEntries = (a, b) => a.every(v => b.includes(v)) && b.every(v => a.includes(v))
const blankFeed = () => ({ ok: true, counts: { running: 0, approvals: 0, doneUnread: 0, pending: 0 }, items: [] })
export const emptyProjection = Object.freeze({ ingest() {}, setSourceConnected() {}, snapshot: blankFeed })
const unavailableProjection = Object.freeze({ ...emptyProjection, snapshot: () => ({ ...blankFeed(), ok: false, code: 'PROJECTION_UNAVAILABLE' }) })

function contributionKey({ path, marker }) { return JSON.stringify([path, marker]) }
function unionContributions(a, b) {
  return contribsOf(Array.from(new Map([...a, ...b].map(v => [contributionKey(v), v])).values()))
}
const needsCleanup = (record) => ['revoking', 'pending'].includes(record?.status)

/** Standalone composition boundary; no adapter, DSH, UI, or legacy reducer is imported here. */
export function createRuntime({ adapters = [], projection = unavailableProjection, store = memoryConsentStore(),
  onDiagnostics = () => {}, onFeed = () => {}, onNotifications = () => {}, timeoutMs = 5000,
  now = Date.now, planTtlMs = 10 * 60_000, retryClock = { set: setTimeout, clear: clearTimeout } } = {}) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || !Number.isFinite(planTtlMs) || planTtlMs <= 0) {
    throw contractError('INVALID_REQUEST')
  }
  const slots = new Map(SOURCES.map((src) => [src, {
    src, label: SOURCE_LABELS[src], state: 'detected', reason: 'NOT_CHECKED', actions: [],
    queue: Promise.resolve(), retries: 0, retryEpoch: 0, revocations: 0,
  }]))
  for (const adapter of adapters) {
    const slot = slots.get(adapter?.id)
    if (!slot || slot.adapter || ADAPTER_METHODS.some((key) => typeof adapter[key] !== 'function')) throw contractError('INVALID_REQUEST')
    slot.adapter = adapter
  }
  let started = false
  let stopping = false
  let boot
  let stopTask
  let storageError = false
  const legal = (src) => {
    const slot = slots.get(src)
    if (!slot) throw contractError('INVALID_REQUEST')
    return slot
  }
  const offer = (fn, value) => { try { fn(value) } catch {} }
  const publish = () => offer(onDiagnostics, diagnostics())
  const publishFeed = () => {
    offer(onFeed, feed())
    try {
      const notices = projection.drainNotifications?.()
      if (Array.isArray(notices) && notices.length) offer(onNotifications, structuredClone(notices))
    } catch {}
  }
  function diagnostic(slot) {
    const releasing = !slot.subscription && (slot.inFlightSubscription || slot.inFlightDisposal)
    const cleanupReason = slot.cleanupReason ?? slot.unsubscribeReason ?? ((needsCleanup(slot.record) || releasing) ? 'CONFLICT' : undefined)
    return structuredClone({ src: slot.src, label: slot.label, state: slot.state, reason: slot.reason,
      version: slot.detection?.version, running: slot.detection?.running, authorized: slot.record?.status === 'active' && !slot.cleanupReason,
      revokePending: Boolean(cleanupReason), cleanupReason,
      actions: slot.actions, plan: slot.preview?.plan })
  }
  function diagnostics() { return Array.from(slots.values(), diagnostic) }
  function feed() {
    try { return structuredClone(projection.snapshot()) } catch { return { ...blankFeed(), ok: false, code: 'PROJECTION_ERROR' } }
  }
  function state(slot, value, reason) {
    slot.state = value
    slot.reason = reason
    if (!READY_STATES.has(value)) slot.actions = []
    publish()
  }
  function failed(slot, error) {
    const reason = reasonFor(error)
    if (!stopping) state(slot, reason === 'PERMISSION_DENIED' ? 'permission-denied' :
      reason === 'UNSUPPORTED' ? 'unsupported' : reason === 'NOT_INSTALLED' ? 'not-installed' : 'detected', reason)
    return diagnostic(slot)
  }
  function serial(slot, fn) {
    const next = slot.queue.then(() => {
      if (stopping) throw contractError('STOPPED')
      return fn()
    })
    slot.queue = next.catch(() => {})
    return next
  }
  async function run(slot, phase, fn, controller = new AbortController(), disconnect = () => {}) {
    const { signal } = controller
    if ((stopping && !['revoke', 'unsubscribe'].includes(phase)) || signal.aborted) throw contractError('STOPPED')
    const mutates = phase === 'apply' || phase === 'revoke'
    const inspects = phase === 'detect' || phase === 'plan' || phase === 'capabilities'
    if (mutates && slot.inFlightWrite) throw contractError('CONFLICT')
    if (inspects && slot.inFlightInspection) throw contractError('TIMEOUT')
    const retryEpoch = slot.retryEpoch
    const ctx = Object.freeze({ signal, src: slot.src, phase,
      detection: slot.detection && Object.freeze({ ...slot.detection }), disconnect })
    const abort = () => rejectAbort(signal.reason ?? contractError('STOPPED'))
    let rejectAbort
    const cancellation = new Promise((_, reject) => { rejectAbort = reject })
    signal.addEventListener('abort', abort, { once: true })
    const timer = setTimeout(() => controller.abort(contractError('TIMEOUT')), timeoutMs)
    const actual = Promise.resolve().then(() => {
      if (signal.aborted) throw signal.reason
      return fn(ctx)
    })
    if (mutates || inspects) {
      const key = mutates ? 'inFlightWrite' : 'inFlightInspection'
      slot[key] = actual
      const clear = () => {
        if (slot[key] !== actual) return
        slot[key] = undefined
        reconcileRetry(slot)
      }
      actual.then(clear, error => {
        if (inspects) fenceLateFailure(slot, signal, retryEpoch, error)
        clear()
      })
    }
    slot.operation = controller
    try { return await Promise.race([actual, cancellation]) } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      if (slot.operation === controller) slot.operation = undefined
    }
  }
  function assess(raw, allowPending = true) {
    if (!raw || !['active', 'pending', 'revoking'].includes(raw.status)) throw contractError('STORAGE_ERROR')
    const contribs = contribsOf(raw.contribs)
    if (raw.status === 'pending' && allowPending && Object.hasOwn(raw, 'previous')) {
      const previous = raw.previous === null ? null : assess(raw.previous, false)
      if ((previous && previous.status !== 'active') || contribs.some(v => previous?.contribs.some(old => contributionKey(old) === contributionKey(v)))) {
        throw contractError('STORAGE_ERROR')
      }
      return { status: 'pending', contribs, previous }
    }
    if (raw.status !== 'active') return { status: raw.status, contribs }
    const { scope } = raw
    if (!scope || !coveredBy({ ...scope, writes: contribsOf(scope.writes) }, scope)) throw contractError('STORAGE_ERROR')
    if (Object.hasOwn(scope, 'version') && !text(scope.version, 120)) throw contractError('STORAGE_ERROR')
    return { status: raw.status, scope, contribs: contribsOf(contribs, scope.writes) }
  }
  function put(slot, record, prepare = false) {
    if (storageError) throw contractError('STORAGE_ERROR')
    try {
      store.save(slot.src, record)
      const actual = store.load()[slot.src]
      if (record === null ? actual !== undefined : actual === undefined || !isDeepStrictEqual(assess(actual), record)) {
        throw contractError('STORAGE_ERROR')
      }
    } catch {
      // A store can report an error after installing bytes. Never publish newly granted consent
      // on that path; recovery must first re-establish the pending fence on disk.
      slot.cleanupReason = 'STORAGE_ERROR'
      if (prepare) slot.record = record
      throw contractError('STORAGE_ERROR')
    }
    slot.record = record
    slot.cleanupReason = undefined
  }
  function checkpoint(slot, record) {
    if (!store.saveRecovery || !store.loadRecovery) return
    try {
      store.saveRecovery(slot.src, record)
      const actual = store.loadRecovery()[slot.src]
      if (record === null ? actual !== undefined : actual === undefined || !isDeepStrictEqual(assess(actual), record)) {
        throw contractError('STORAGE_ERROR')
      }
    } catch { throw contractError('STORAGE_ERROR') }
  }
  async function rollback(slot, pending, { rewriteJournal = true } = {}) {
    // Keep the aborted transaction eligible for retry, not an in-memory active record.
    slot.record = pending
    try {
      if (rewriteJournal) put(slot, pending, true)
      if (pending.contribs.length) {
        if (slot.inFlightWrite) throw contractError('TIMEOUT')
        await run(slot, 'revoke', ctx => slot.adapter.revoke(structuredClone(pending.contribs), ctx))
      }
      put(slot, pending.previous)
      checkpoint(slot, null)
    } catch (error) {
      slot.record = pending
      slot.cleanupReason = reasonFor(error)
      throw error
    }
  }
  function cancelRetry(slot, { reset = false, abort = false } = {}) {
    slot.retryEpoch++
    slot.retryIntent = undefined
    if (slot.retryTimer) retryClock.clear(slot.retryTimer.handle)
    slot.retryTimer = undefined
    if (reset) slot.retries = 0
    if (abort && slot.automaticOperation) slot.operation?.abort(contractError('STOPPED'))
  }
  function retryPermitted(slot) {
    return !stopping && !slot.revocations && !storageError && !slot.storageError && !slot.cleanupReason &&
      !slot.retryDisposal && slot.record?.status === 'active' && Boolean(slot.record.scope.version) && slot.retries < RETRY_MAX_ATTEMPTS
  }
  function retryIdle(slot) {
    return !slot.unsubscribeReason && !slot.inFlightSubscription && !slot.inFlightDisposal &&
      !slot.inFlightWrite && !slot.inFlightInspection && !slot.subscription
  }
  function scheduleRetry(slot, reason, token) {
    if (token !== slot.retryEpoch) return
    if (!RETRYABLE.has(reason)) { cancelRetry(slot); return }
    slot.retryIntent = { token, reason }
    reconcileRetry(slot)
  }
  function fenceLateFailure(slot, signal, token, error) {
    if (token !== slot.retryEpoch || !RETRYABLE.has(signal.reason?.code)) return
    // A late abort acknowledgement is not a new failure. A real permanent
    // adapter error, even after the deadline, supersedes the retryable reason.
    if (error?.name === 'AbortError' && reasonFor(error) === 'ADAPTER_ERROR' &&
        (error.code === undefined || error.code === 'ABORT_ERR' || error.code === 20)) return
    if (!RETRYABLE.has(reasonFor(error))) {
      cancelRetry(slot)
      failed(slot, error)
    }
  }
  function reconcileRetry(slot) {
    const intent = slot.retryIntent
    if (!intent || intent.token !== slot.retryEpoch) return
    if (!retryPermitted(slot)) { cancelRetry(slot); return }
    if (slot.retryTimer || !retryIdle(slot)) return
    // Keep the ticket until the serial turn starts, not just until the timer
    // fires. Both actual settlements (and duplicate callbacks) may try to arm it.
    const ticket = { fired: false, handle: undefined }
    slot.retryTimer = ticket
    ticket.handle = retryClock.set(() => {
      if (slot.retryTimer !== ticket || ticket.fired) return
      ticket.fired = true
      void serial(slot, async () => {
        if (slot.retryTimer !== ticket) return
        slot.retryTimer = undefined
        if (!retryPermitted(slot)) { cancelRetry(slot); return }
        if (!retryIdle(slot)) return // Keep intent for the eventual settlement.
        slot.retryIntent = undefined
        slot.retries++
        slot.automaticOperation = true
        try { await scan(slot, true, { automatic: true, token: intent.token }) }
        finally { slot.automaticOperation = false }
      }).catch(() => {})
    }, retryDelay(slot.retries))
    ticket.handle?.unref?.()
  }
  function verifyGrant(slot, plan) {
    const { scope } = slot.record
    if (scope.version !== slot.detection.version) throw contractError('VERSION_CHANGED')
    if (plan.writes.length || !coveredBy(plan, scope) || !sameEntries(plan.reads, scope.reads) ||
        !sameEntries(plan.dialogs, scope.dialogs) || !sameEntries(plan.risks, scope.risks)) throw contractError('NOT_AUTHORIZED')
  }
  async function preview(slot, { verifyVersion = false } = {}) {
    slot.preview = undefined
    if (!slot.adapter) throw contractError('NO_ADAPTER')
    slot.detection = undefined
    const detection = detectionOf(await run(slot, 'detect', (ctx) => slot.adapter.detect(ctx)))
    slot.detection = detection
    if (slot.revocations || stopping) throw contractError('STOPPED')
    if (!detection.supported) throw contractError('UNSUPPORTED')
    if (!detection.installed) throw contractError('NOT_INSTALLED')
    if (verifyVersion && slot.record.scope.version !== detection.version) throw contractError('VERSION_CHANGED')
    const plan = planOf(slot.src, await run(slot, 'plan', (ctx) => slot.adapter.plan(ctx)), detection.version)
    slot.preview = { plan, until: now() + planTtlMs }
    return plan
  }
  function sourceLink(slot, connected) {
    try { projection.setSourceConnected(slot.src, connected) } catch { throw contractError('PROJECTION_ERROR') }
    publishFeed()
  }
  function acceptEvent(slot, subscription, raw, metadata = {}) {
    if (subscription !== slot.subscription || subscription.controller.signal.aborted || stopping) return false
    if (!raw || !text(raw.sessionId, 512) || (raw.src !== undefined && raw.src !== slot.src) ||
        !Number.isFinite(raw.ts) || !text(raw.kind, 128) || !text(raw.state, 128)) return false
    if (metadata?.replay !== true && metadata?.replay !== false) return false
    let event, cursor
    try { event = structuredClone({ ...raw, src: slot.src }); cursor = structuredClone(metadata.cursor) } catch { return false }
    const replay = metadata.replay || (subscription.resuming && (!subscription.ready || event.ts <= subscription.liveAfter))
    if (!subscription.ready) {
      if (subscription.pending.length >= 256) { subscription.disconnect('CONFLICT'); return false }
      subscription.pending.push([event, { cursor, replay }])
      return true
    }
    try {
      projection.ingest(event, { replay })
      if (cursor !== undefined) slot.cursor = cursor
      publishFeed()
      return true
    } catch { return false }
  }
  async function detach(slot) {
    const subscription = slot.subscription
    if (!subscription) return
    slot.subscription = undefined
    subscription.controller.abort(contractError('STOPPED'))
    subscription.pending.length = 0
    try { if (subscription.linked) sourceLink(slot, false) } finally { await subscription.dispose?.() }
  }
  async function attach(slot, commit = () => {}, { resuming = false, keepCursor = true } = {}) {
    if (slot.subscription || slot.inFlightSubscription || slot.inFlightDisposal || slot.retryDisposal) throw contractError('CONFLICT')
    let unsubscribe
    let disposed = false
    const controller = new AbortController()
    // Existing scopes may resume their cursor, but a gap backlog stays historical even if
    // an adapter marks it live. Fresh post-subscribe observations still govern activity.
    const subscription = { controller, ready: false, pending: [], resuming, liveAfter: now() }
    subscription.dispose = async () => {
      if (!unsubscribe || disposed) return
      disposed = true
      const actual = Promise.resolve().then(() => unsubscribe())
      slot.inFlightDisposal = actual
      const clear = (code) => {
        if (slot.inFlightDisposal !== actual) return
        slot.inFlightDisposal = undefined
        slot.unsubscribeReason = code
        if (code) slot.retryDisposal = subscription.dispose
        else slot.retryDisposal = undefined
        reconcileRetry(slot)
        if (!stopping) publish()
      }
      actual.then(() => clear(undefined), error => { disposed = false; clear(reasonFor(error)) })
      try { await run(slot, 'unsubscribe', () => actual) }
      catch (error) { if (slot.inFlightDisposal === actual) slot.unsubscribeReason = reasonFor(error); throw error }
    }
    subscription.disconnect = (code = 'OFFLINE') => {
      if (slot.subscription !== subscription) return
      const reason = reasonFor({ code })
      const token = slot.retryEpoch
      // Queue cleanup behind attach. Fence stale emissions immediately.
      controller.abort(contractError(reason))
      void serial(slot, async () => {
        // A preparatory attach may already have failed and rolled back before this runs.
        if (slot.subscription !== subscription) return
        try { await detach(slot) } finally {
          failed(slot, { code: reason })
          scheduleRetry(slot, reason, token)
        }
      }).catch(() => {})
    }
    slot.subscription = subscription
    try {
      const token = slot.retryEpoch
      await run(slot, 'subscribe', async (ctx) => {
        const actual = Promise.resolve().then(async () => {
          const result = await slot.adapter.subscribe(keepCursor ? structuredClone(slot.cursor) : undefined, (event, metadata) =>
            acceptEvent(slot, subscription, event, metadata), ctx)
          if (typeof result?.unsubscribe !== 'function') throw contractError('INVALID_SUBSCRIPTION')
          unsubscribe = result.unsubscribe.bind(result)
          if (controller.signal.aborted) await subscription.dispose()
        })
        slot.inFlightSubscription = actual
        const clear = () => {
          if (slot.inFlightSubscription !== actual) return
          slot.inFlightSubscription = undefined
          reconcileRetry(slot)
          if (!stopping && slot.subscription !== subscription) publish()
        }
        actual.then(clear, error => { fenceLateFailure(slot, controller.signal, token, error); clear() })
        await actual
      }, controller, subscription.disconnect)
      const raw = await run(slot, 'capabilities', (ctx) => slot.adapter.capabilities(ctx), controller, subscription.disconnect)
      if (controller.signal.aborted) throw controller.signal.reason
      if (stopping || slot.revocations) throw contractError('STOPPED')
      // No external Core state, cursor, or notification before the authorization commit.
      commit()
      cancelRetry(slot, { reset: true })
      subscription.linked = true
      sourceLink(slot, true)
      slot.actions = Array.isArray(raw) ? ACTIONS.filter((action) => boundedActions.has(action) && raw.includes(action)) : []
      subscription.ready = true
      state(slot, 'connected', null)
      for (const [event, metadata] of subscription.pending) acceptEvent(slot, subscription, event, metadata)
      subscription.pending.length = 0
    } catch (error) {
      try { await detach(slot) } catch {}
      throw error
    }
  }
  async function scan(slot, resume, { automatic = false, token = slot.retryEpoch } = {}) {
    // Discovery can report the pending cleanup, but must not turn an attach
    // conflict with this source's own in-flight work into a permanent failure.
    if (slot.subscription?.ready || slot.inFlightSubscription || slot.inFlightDisposal) return diagnostic(slot)
    try {
      if (storageError || slot.storageError || slot.cleanupReason === 'STORAGE_ERROR') throw contractError('STORAGE_ERROR')
      if (needsCleanup(slot.record) || slot.cleanupReason) throw contractError(slot.cleanupReason ?? 'CONFLICT')
      const active = resume && slot.record?.status === 'active'
      const plan = await preview(slot, { verifyVersion: automatic && active })
      if (slot.revocations || stopping || (automatic && token !== slot.retryEpoch)) throw contractError('STOPPED')
      if (active) {
        if (!slot.record.scope.version) throw contractError('NOT_AUTHORIZED')
        verifyGrant(slot, plan)
        await attach(slot, undefined, { resuming: true })
      } else state(slot, slot.detection.running === false ? 'not-running' : 'detected', 'NOT_AUTHORIZED')
      return diagnostic(slot)
    } catch (error) {
      if (token !== slot.retryEpoch) return diagnostic(slot)
      if (error.code === 'NO_ADAPTER') state(slot, 'unsupported', 'NO_ADAPTER')
      else failed(slot, error)
      scheduleRetry(slot, reasonFor(error), token)
      return diagnostic(slot)
    }
  }
  function start() {
    if (stopping) return Promise.reject(contractError('STOPPED'))
    if (boot) return boot
    started = true
    let records = {}, recoveries = {}
    try { records = store.load(); recoveries = store.loadRecovery?.() ?? {} } catch { storageError = true }
    for (const slot of slots.values()) {
      if (!Object.hasOwn(recoveries, slot.src) && !Object.hasOwn(records, slot.src)) continue
      try {
        if (Object.hasOwn(recoveries, slot.src)) {
          const recovery = assess(recoveries[slot.src])
          if (recovery.status !== 'pending' || !Object.hasOwn(recovery, 'previous')) throw contractError('STORAGE_ERROR')
          slot.record = recovery
        } else slot.record = assess(records[slot.src])
      } catch { slot.storageError = true }
    }
    boot = Promise.all(Array.from(slots.values(), (slot) => serial(slot, () => scan(slot, true))))
    return boot
  }
  const guard = () => { if (!started || stopping) throw contractError('STOPPED') }
  async function discover() {
    guard()
    return Promise.all(Array.from(slots.values(), (slot) => serial(slot, () => scan(slot, true))))
  }
  async function connect(selections) {
    guard()
    if (!Array.isArray(selections) || selections.length > SOURCES.length || selections.some((s) =>
      !s || !slots.has(s.src) || typeof s.allow !== 'boolean') || new Set(selections.map((s) => s.src)).size !== selections.length) {
      throw contractError('INVALID_REQUEST')
    }
    const requested = structuredClone(selections)
    // Include all source rows. Omitting or declining one source is not a write or silent revocation.
    return Promise.all(Array.from(slots.values(), (slot) => {
      const selection = requested.find(({ src }) => src === slot.src)
      return !selection?.allow ? diagnostic(slot) : serial(slot, async () => {
        try {
          if (storageError || slot.storageError) throw contractError('STORAGE_ERROR')
          if (needsCleanup(slot.record) || slot.cleanupReason || slot.inFlightSubscription || slot.inFlightDisposal) {
            throw contractError(slot.cleanupReason ?? 'CONFLICT')
          }
          const prior = slot.preview
          if (!prior || prior.until <= now() || prior.plan.planId !== selection.planId) throw contractError('PLAN_EXPIRED')
          if (slot.subscription?.ready) return diagnostic(slot)
          const version = slot.detection?.version
          const current = await preview(slot)
          if (version !== slot.detection.version) throw contractError('VERSION_CHANGED')
          if (current.planId !== prior.plan.planId) throw contractError('CONFIG_DRIFT')
          if (slot.revocations) throw contractError('STOPPED')
          const previous = slot.record ?? null
          const scope = scopeOf(current)
          const owned = previous?.contribs ?? []
          // Providers revoke by selector, not by edit. Never mutate an already-owned selector in a
          // transaction whose rollback would remove pre-existing contributions as well.
          if (scope.writes.some(v => owned.some(old => contributionKey(old) === contributionKey(v)))) {
            throw contractError('CONFLICT')
          }
          const cumulative = { ...scope, writes: unionContributions(owned, scope.writes), ...(version ? { version } : {}) }
          const keepCursor = previous?.status === 'active' && isDeepStrictEqual(previous.scope, cumulative)
          const pending = { status: 'pending', contribs: scope.writes, previous }
          // Record the maximum authorized delta before any adapter effect; legacy v1 pending
          // records without `previous` remain explicitly revocable by their original scope.
          put(slot, pending, true)
          const consent = Object.freeze({ src: slot.src, planId: current.planId, allow: true, version })
          let rollbackRecord = pending
          let attemptedCommit = false
          try {
            const contributions = contribsOf(await run(slot, 'apply', ctx => slot.adapter.apply(structuredClone(current), consent, ctx)), scope.writes)
            rollbackRecord = { ...pending, contribs: contributions }
            await attach(slot, () => {
              checkpoint(slot, rollbackRecord)
              attemptedCommit = true
              put(slot, { status: 'active', scope: cumulative, contribs: unionContributions(owned, contributions) })
              checkpoint(slot, null)
              // A manual re-authorization may change identity or scope. Do not advance
              // the new subscription from another grant's checkpoint.
              if (!keepCursor) slot.cursor = undefined
            }, { keepCursor, resuming: previous?.status === 'active' })
          } catch (error) {
            try { await rollback(slot, rollbackRecord, { rewriteJournal: attemptedCommit }) } catch {}
            throw error
          }
          return diagnostic(slot)
        } catch (error) { return failed(slot, error) }
      })
    }))
  }
  async function revoke(src) {
    guard()
    const slot = legal(src)
    slot.revocations++
    cancelRetry(slot, { reset: true, abort: true })
    return serial(slot, async () => {
      try {
        if (storageError || slot.storageError) throw contractError('STORAGE_ERROR')
        slot.preview = undefined
        slot.cursor = undefined
        if (!slot.adapter && slot.record) throw contractError('NO_ADAPTER')
        if (slot.retryDisposal) await slot.retryDisposal()
        if (slot.inFlightSubscription || slot.inFlightDisposal) throw contractError(slot.unsubscribeReason ?? 'CONFLICT')
        if (slot.record?.status === 'pending' && Object.hasOwn(slot.record, 'previous')) {
          // This click first resolves the aborted transaction. Prior authorization is restored,
          // never silently revoked as part of cleaning up the attempted expansion.
          await rollback(slot, slot.record)
          state(slot, slot.detection?.running === false ? 'not-running' : 'detected', 'NOT_AUTHORIZED')
          return diagnostic(slot)
        }
        if (!slot.record) return diagnostic(slot)
        const { contribs } = slot.record
        // Fence live access even if persistent storage fails, then report failure to the user.
        try { put(slot, { status: 'revoking', contribs }) } finally { await detach(slot) }
        await run(slot, 'revoke', (ctx) => slot.adapter.revoke(structuredClone(contribs), ctx))
        put(slot, null)
        state(slot, slot.detection?.running === false ? 'not-running' : 'detected', 'NOT_AUTHORIZED')
        return diagnostic(slot)
      } catch (error) { return failed(slot, error) }
    }).finally(() => { slot.revocations-- })
  }
  async function invoke(src, action, ref) {
    guard()
    const slot = legal(src)
    return serial(slot, async () => {
      if (!slot.subscription?.ready || slot.subscription.controller.signal.aborted) throw contractError('NOT_CONNECTED')
      if (!boundedActions.has(action) || !slot.actions.includes(action) || !text(ref, 1024) || !feed()?.items?.some?.((item) =>
        item.src === src && item.ref === ref && Array.isArray(item.actions) && item.actions.includes(action))) {
        throw contractError('ACTION_UNAVAILABLE')
      }
      await run(slot, 'invoke', (ctx) => slot.adapter.invoke(action, ref, ctx))
      return { invoked: true }
    })
  }
  function stop() {
    if (stopTask) return stopTask
    stopping = true
    for (const slot of slots.values()) {
      cancelRetry(slot)
      slot.operation?.abort(contractError('STOPPED'))
    }
    stopTask = Promise.allSettled(Array.from(slots.values(), async (slot) => {
      await slot.queue
      await detach(slot)
    })).then(() => undefined)
    return stopTask
  }
  return Object.freeze({ start, stop, discover, connect, revoke, diagnostics, feed, invoke })
}
