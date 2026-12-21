import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createClaudeCodeAdapter } from '../../src/providers/claude-code.js'
import { fileConsentStore } from '../../src/runtime.js'
import { runWorker } from '../../src/worker.js'
import { createStandaloneProjection } from '../../../radar-core/src/standalone-projection.js'

const args = process.argv.slice(2)
const [home, appSupportDirectory, claudePath] = args
const limitsJson = args.at(-1) || '{}'
process.chdir(appSupportDirectory)
const peerFile = join(appSupportDirectory, 'synthetic-peer-pid')
const inspect = pid => {
  if (pid !== 1001 && pid !== 1002) return null
  if (existsSync(join(appSupportDirectory, `exit-${pid}`))) return 'exited'
  return { pid, parent: 1, path: realpathSync(claudePath), started: pid === 1001 ? 20 : 30 }
}
const processProbe = {
  peerPid: () => Number(existsSync(peerFile) ? readFileSync(peerFile, 'utf8') : '1001'),
  inspect,
}
runWorker({ feedRefreshMs: 1000, adapters: [createClaudeCodeAdapter({ home, appSupportDirectory, claudePath,
  hookNode: process.execPath, hookScript: fileURLToPath(new URL('../../src/providers/claude-code-hook.js', import.meta.url)),
  processProbe, resourceLimits: JSON.parse(limitsJson) })],
  store: fileConsentStore(appSupportDirectory),
  projection: createStandaloneProjection({ notificationLedgerPath: join(appSupportDirectory, 'test-ledger.json') }) })
