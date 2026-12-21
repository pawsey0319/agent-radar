import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { lstat } from 'node:fs/promises'
import { createRuntime, fileConsentStore, contractError } from './runtime.js'
import { reasonFor } from './contract.js'
import { createSourceOpener } from './open-source.js'
import { createClaudeCoworkActionCandidate } from './providers/claude-cowork-action.js'

/** The app's child pipes are the only transport. Do not expose this RPC over a socket. */
export function runWorker({ input = process.stdin, output = process.stdout, feedRefreshMs = 0, sourceOpenOptions, ...options } = {}) {
  if (feedRefreshMs !== 0 && (!Number.isInteger(feedRefreshMs) || feedRefreshMs < 250 || feedRefreshMs > 60_000)) {
    throw contractError('INVALID_REQUEST')
  }
  let closing = false
  let lastFeed
  const write = (value) => {
    if (!output.destroyed && !output.writableEnded) {
      output.write(JSON.stringify(value) + '\n')
      return true
    }
    return false
  }
  const publishFeed = (data, refresh = false) => {
    if (feedRefreshMs) {
      // A timer cannot add to pipe backpressure. Event pushes retain their original behavior.
      if (refresh && output.writableNeedDrain) return
      const key = JSON.stringify(data)
      if (key === lastFeed) return
      if (write({ event: 'feed', data })) lastFeed = key
    } else write({ event: 'feed', data })
  }
  const sourceOpener = createSourceOpener(sourceOpenOptions)
  const coworkAction = createClaudeCoworkActionCandidate()
  const sourceDiagnostics = (rows) => rows.map((row) => ({ ...row, canOpenSource: sourceOpener.canOpen(row.src) }))
  const publishDiagnostics = (rows = runtime.diagnostics()) => {
    if (!closing) write({ event: 'diagnostics', data: sourceDiagnostics(rows) })
  }
  const runtime = createRuntime({ ...options, onDiagnostics: publishDiagnostics,
    onFeed: publishFeed, onNotifications: (data) => write({ event: 'notifications', data }) })
  const refreshSources = () => sourceOpener.refresh().then(() => publishDiagnostics())
  const refreshTimer = feedRefreshMs ? setInterval(() => {
    if (!closing && !output.writableNeedDrain) publishFeed(runtime.feed(), true)
  }, feedRefreshMs) : undefined
  refreshTimer?.unref()
  const start = runtime.start()
  // EOF/signal may stop startup before a request awaits readiness; still preserve the
  // rejection for RPC callers, but do not let it take down orderly shutdown.
  void start.catch(() => {})
  const lines = createInterface({ input, crlfDelay: Infinity })
  let closeTask
  function close() {
    if (closeTask) return closeTask
    closing = true
    if (refreshTimer) clearInterval(refreshTimer)
    sourceOpener.stop()
    coworkAction.revoke()
    closeTask = runtime.stop().finally(() => { lines.close(); input.pause() })
    return closeTask
  }
  input.on('error', () => { void close() })
  output.on('error', () => { void close() })
  lines.once('close', () => { void close() })
  lines.on('line', async (line) => {
    if (closing) return
    let request
    try {
      if (line.length > 1_048_576) throw contractError('INVALID_REQUEST')
      request = JSON.parse(line)
      const { id, method, params = {} } = request ?? {}
      if (!(Number.isSafeInteger(id) || (typeof id === 'string' && id.length > 0 && id.length <= 128)) ||
          params === null || typeof params !== 'object' || Array.isArray(params)) throw contractError('INVALID_REQUEST')
      let result
      switch (method) {
        case 'diagnostics': result = sourceDiagnostics(runtime.diagnostics()); break
        case 'feed': result = runtime.feed(); break
        case 'discover': {
          const [rows] = await Promise.all([start.then(() => runtime.discover()), refreshSources()])
          result = sourceDiagnostics(rows)
          break
        }
        case 'connect': await start; result = sourceDiagnostics(await runtime.connect(params.selections)); break
        case 'revoke': {
          await start
          if (params.src === 'claude-desktop') coworkAction.revoke()
          const row = await runtime.revoke(params.src)
          result = sourceDiagnostics([row])[0]
          break
        }
        case 'invoke':
          await start
          result = await runtime.invoke(params.src, params.action, params.ref, params.expected)
          break
        case 'titlePreview': await start; result = runtime.titlePreview(params.src); break
        case 'dshNavigationPreview':
          if (Object.keys(params).length) throw contractError('INVALID_REQUEST')
          await start
          result = runtime.dshNavigationPreview()
          break
        case 'dshCompletionPreview':
          if (Object.keys(params).length) throw contractError('INVALID_REQUEST')
          await start
          result = runtime.dshCompletionPreview()
          break
        case 'openSource':
          if (!Object.hasOwn(params, 'src') || Object.keys(params).length !== 1) throw contractError('INVALID_REQUEST')
          try { result = await sourceOpener.open(params.src) } finally { publishDiagnostics() }
          break
        case 'coworkActionPreview':
          if (Object.keys(params).length !== 0) throw contractError('INVALID_REQUEST')
          result = coworkAction.preview()
          break
        case 'coworkActionDecline':
          if (Object.keys(params).length !== 1 || typeof params.planId !== 'string') throw contractError('INVALID_REQUEST')
          result = coworkAction.accept({ planId: params.planId, allow: false })
          break
        case 'stop': await close(); result = { stopped: true }; break
        default: throw contractError('INVALID_REQUEST')
      }
      write({ id, ok: true, result })
    } catch (error) {
      const id = request?.id
      write({ id: Number.isSafeInteger(id) || (typeof id === 'string' && id.length <= 128) ? id : null,
        ok: false, code: reasonFor(error) })
    }
  })
  // Readiness is independent of slow discovery; publish the initial projection even with no providers.
  publishFeed(runtime.feed())
  void refreshSources()
  return { close, ready: start }
}

async function main() {
  const [, , flag, appSupportDirectory, ...unexpected] = process.argv
  if (flag !== '--app-support' || !appSupportDirectory || unexpected.length) throw contractError('INVALID_REQUEST')
  // Integration supplies this static sibling at build time. Not passed by the UI or user input.
  const module = new URL('./assembly.js', import.meta.url)
  const present = await lstat(module).then(() => true, (error) => { if (error.code === 'ENOENT') return false; throw error })
  const assembly = present ? await import(module) : undefined
  const options = await assembly?.createAssembly?.({ appSupportDirectory }) ?? {}
  const worker = runWorker({ ...options, store: fileConsentStore(appSupportDirectory) })
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { void worker.close() })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => { process.stderr.write(`Radar worker startup: ${reasonFor(error)}\n`); process.exitCode = 1 })
}
