import { appendFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createStandaloneProjection } from '../../../radar-core/src/standalone-projection.js'
import { createClaudeDesktopAdapter } from '../../src/providers/claude-desktop.js'
import { fileConsentStore } from '../../src/consent-store.js'
import { runWorker } from '../../src/worker.js'

const [root] = process.argv.slice(2)
if (!root) throw Error('An isolated fixture root is required')
let clock = 1_800_000_000_000
let desktopRunning = false
const bump = (message) => {
  if (Number.isSafeInteger(message?.clock)) clock = message.clock
  if (typeof message?.running === 'boolean') desktopRunning = message.running
  process.send({ applied: true })
}
process.on('message', bump)
process.once('disconnect', () => process.off('message', bump))
const src = 'claude-desktop'
const desktop = createClaudeDesktopAdapter({ auditRoot: join(root, 'audits'), intervalMs: 10, scanMs: 1,
  now: () => clock, probe: async () => ({ installed: true, running: desktopRunning, version: 'fixture-1' }),
  openApp: async () => appendFile(join(root, 'launcher-spy'), 'open Claude.app\n') })
const cli = {
  id: 'claude-code', detect: () => ({ installed: true, running: true }),
  plan: () => ({ reads: [], writes: [], dialogs: [], risks: [] }), apply: () => [], revoke: () => {},
  subscribe(_cursor, emit) {
    // Deliberately collide with a Desktop session id, title and timestamps across two real runtime slots.
    for (const sessionId of process.argv.slice(3)) emit({ sessionId, ts: clock, kind: 'session', state: 'running',
      title: 'Claude Desktop · Cowork', root: true, actions: [] }, { replay: false })
    return { unsubscribe() {} }
  }, capabilities: () => [], invoke: () => { throw Error('CLI spy unexpectedly invoked') },
}
const projection = createStandaloneProjection({ now: () => clock })
runWorker({ adapters: [desktop, cli], projection, store: fileConsentStore(join(root, 'app-support')) })
