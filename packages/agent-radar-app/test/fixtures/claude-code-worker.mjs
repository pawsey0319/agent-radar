import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createClaudeCodeAdapter } from '../../src/providers/claude-code.js'
import { fileConsentStore } from '../../src/runtime.js'
import { runWorker } from '../../src/worker.js'
import { createStandaloneProjection } from '../../../radar-core/src/standalone-projection.js'

const [home, appSupportDirectory, claudePath] = process.argv.slice(2)
process.chdir(appSupportDirectory)
runWorker({ adapters: [createClaudeCodeAdapter({ home, appSupportDirectory, claudePath, hookNode: process.execPath,
  hookScript: fileURLToPath(new URL('../../src/providers/claude-code-hook.js', import.meta.url)) })],
store: fileConsentStore(appSupportDirectory), projection: createStandaloneProjection({ notificationLedgerPath: join(appSupportDirectory, 'test-ledger.json') }) })
