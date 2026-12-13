import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { lstat } from 'node:fs/promises'
import { createRuntime, fileConsentStore, contractError } from './runtime.js'
import { reasonFor } from './contract.js'

/** The app's child pipes are the only transport. Do not expose this RPC over a socket. */
export function runWorker({ input = process.stdin, output = process.stdout, feedRefreshMs = 0, ...options } = {}) {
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
  const runtime = createRuntime({ ...options, onDiagnostics: (data) => write({ event: 'diagnostics', data }),
    onFeed: publishFeed, onNotifications: (data) => write({ event: 'notifications', data }) })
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
        case 'diagnostics': result = runtime.diagnostics(); break
        case 'feed': result = runtime.feed(); break
        case 'discover': await start; result = await runtime.discover(); break
        case 'connect': await start; result = await runtime.connect(params.selections); break
        case 'revoke': await start; result = await runtime.revoke(params.src); break
        case 'invoke': await start; result = await runtime.invoke(params.src, params.action, params.ref); break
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
