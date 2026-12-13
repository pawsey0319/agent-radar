// Test child only; run with the built Node binary against isolated HOME/App Support.
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { lstatSync } from 'node:fs'
const [, , resources, root, mode = 'refresh'] = process.argv
if (!root?.startsWith('/private/tmp/agent-radar-local.') || !resources?.startsWith(root + '/')) throw Error('isolated candidate required')
const load = (path) => import(pathToFileURL(join(resources, 'runtime', path)))
const { createAssembly } = await load('src/assembly.js')
const { runWorker } = await load('src/worker.js')
const { fileConsentStore } = await load('src/runtime.js')
const support = join(root, mode === 'legacy' ? 'fixture-legacy' : 'fixture-support')
const notInstalled = () => ({ installed: false, running: false })
const installed = () => ({ installed: true, running: true, version: 'fixture' })
const fail = () => { throw Error('Host access forbidden in fixture') }
const fixture = {
  claudeCode: { home: join(root, 'fixture-home'), claudePath: join(root, 'fake-claude') },
  codex: { inspectInstall: notInstalled, openApp: fail },
  claudeDesktop: { auditRoot: join(root, 'audits'), intervalMs: 20, scanMs: 60, probe: installed, openApp: fail },
  workbuddy: { auditDirectory: join(root, 'workbuddy'), installedProbe: installed, runningProbe: () => true, pollMs: 20 },
  dumate: { installedProbe: notInstalled, runningProbe: fail },
  dsh: { hostsDirectory: join(root, 'absent-dsh'), installedProbe: notInstalled, listenerProbe: fail, fetchFeed: fail },
  ttlBySource: { 'claude-desktop': { staleMs: 900 } },
  feedRefreshMs: 250,
}
const opts = createAssembly({ appSupportDirectory: support, fixture })
if (mode === 'legacy') delete opts.feedRefreshMs // exercises the previously supported omitted parameter
const worker = runWorker({ ...opts, store: fileConsentStore(support) })
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { void worker.close() })
if (process.cwd() !== support || (lstatSync(support).mode & 0o777) !== 0o700) throw Error('unsafe support directory')
