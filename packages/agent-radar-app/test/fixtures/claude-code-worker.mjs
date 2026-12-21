import { join } from 'node:path'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createClaudeCodeAdapter } from '../../src/providers/claude-code.js'
import { fileConsentStore } from '../../src/runtime.js'
import { runWorker } from '../../src/worker.js'
import { createStandaloneProjection } from '../../../radar-core/src/standalone-projection.js'

const [home, appSupportDirectory, claudePath, probeMode, staleMsArg] = process.argv.slice(2)
process.chdir(appSupportDirectory)
const statePath = join(appSupportDirectory, 'synthetic-claude-process-state')
const staleMs = Number(staleMsArg)
runWorker({ adapters: [createClaudeCodeAdapter({ home, appSupportDirectory, claudePath, hookNode: process.execPath,
  hookScript: fileURLToPath(new URL('../../src/providers/claude-code-hook.js', import.meta.url)),
  // Tests inject a deterministic process tree; they never inspect host processes.
  processProbe: probeMode === 'unverified' ? null : { peerPid: () => 1000, inspect: pid => pid === 1000 ? { pid, parent: 1001, path: '/synthetic/hook-node', started: 10 }
    : pid === 1001 ? (() => {
      const state = existsSync(statePath) ? readFileSync(statePath, 'utf8').trim() : 'alive'
      return state === 'exited' ? 'exited' : { pid, parent: 1, path: realpathSync(claudePath), started: state === 'reused' ? 21 : 20 }
    })() : null } })],
  store: fileConsentStore(appSupportDirectory), projection: createStandaloneProjection({ notificationLedgerPath: join(appSupportDirectory, 'test-ledger.json'),
    ...(Number.isSafeInteger(staleMs) && staleMs >= 1000 ? { ttlBySource: { 'claude-code': { staleMs } } } : {}) }) })
