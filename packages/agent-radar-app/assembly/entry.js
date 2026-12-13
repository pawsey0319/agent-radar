import { fileConsentStore, contractError } from './src/runtime.js'
import { reasonFor } from './src/contract.js'
import { runWorker } from './src/worker.js'
import { createAssembly } from './src/assembly.js'

try {
  const [, , flag, appSupportDirectory, ...unexpected] = process.argv
  if (flag !== '--app-support' || !appSupportDirectory || unexpected.length) throw contractError('INVALID_REQUEST')
  const options = createAssembly({ appSupportDirectory })
  const worker = runWorker({ ...options, store: fileConsentStore(appSupportDirectory) })
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { void worker.close() })
} catch (error) {
  process.stderr.write(`Radar worker startup: ${reasonFor(error)}\n`)
  process.exitCode = 1
}
