import { lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createStandaloneProjection } from '../../radar-core/src/index.js'
import { contractError, SOURCES } from './contract.js'
import { createClaudeCodeAdapter } from './providers/claude-code.js'
import { createClaudeDesktopAdapter } from './providers/claude-desktop.js'
import { createCodexAdapter } from './providers/codex.js'
import { createDshAdapter, DSH_STALE_MS } from './providers/dsh.js'
import { createDuMateAdapter } from './providers/dumate.js'
import { createWorkBuddyAdapter } from './providers/workbuddy.js'

const require = createRequire(import.meta.url)
const bundledNode = fileURLToPath(new URL('../../node/bin/node', import.meta.url))
const hookScript = fileURLToPath(new URL('./providers/claude-code-hook.js', import.meta.url))

function directory(path, final) {
  const parent = dirname(path)
  if (parent !== path) directory(parent, false)
  let stat
  try { stat = lstatSync(path) } catch (error) {
    if (error.code !== 'ENOENT' || parent === path) throw error
    try { mkdirSync(path, { mode: 0o700 }) } catch (race) { if (race.code !== 'EEXIST') throw race }
    stat = lstatSync(path)
  }
  const mine = stat.uid === process.getuid()
  const safeAncestor = (mine || stat.uid === 0) && ((stat.mode & 0o022) === 0 ||
    (stat.uid === 0 && (stat.mode & 0o1000) !== 0))
  if (!stat.isDirectory() || !(final ? mine && (stat.mode & 0o7777) === 0o700 : safeAncestor)) {
    throw contractError('STORAGE_ERROR')
  }
  return stat
}

function enterSupport(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || path === '/' || path !== normalize(path) || path.endsWith('/')) {
    throw contractError('INVALID_REQUEST')
  }
  const before = directory(path, true)
  if (realpathSync(path) !== path) throw contractError('STORAGE_ERROR')
  process.chdir(path)
  const after = lstatSync('.')
  if (process.cwd() !== path || before.dev !== after.dev || before.ino !== after.ino ||
      after.uid !== process.getuid() || (after.mode & 0o7777) !== 0o700) throw contractError('STORAGE_ERROR')
  require('./writer-lock.node').acquire()
}

// `fixture` is a programmatic seam for isolated tests of staged bytes only; the launcher never passes it.
export function createAssembly({ appSupportDirectory, fixture = {} }) {
  enterSupport(appSupportDirectory)
  if (process.execPath !== bundledNode || realpathSync(bundledNode) !== bundledNode ||
      realpathSync(hookScript) !== hookScript || !lstatSync(hookScript).isFile()) throw contractError('STORAGE_ERROR')
  const adapters = [
    createClaudeCodeAdapter({ ...fixture.claudeCode, appSupportDirectory, hookNode: bundledNode, hookScript }),
    createCodexAdapter({ ...fixture.codex, appSupportDirectory, bundledNode }),
    createClaudeDesktopAdapter(fixture.claudeDesktop),
    createWorkBuddyAdapter(fixture.workbuddy),
    createDuMateAdapter(fixture.dumate),
    createDshAdapter(fixture.dsh),
  ]
  if (adapters.some((adapter, i) => adapter.id !== SOURCES[i]) || adapters.length !== SOURCES.length) {
    throw contractError('INVALID_REQUEST')
  }
  const projection = createStandaloneProjection({
    now: fixture.now,
    ttlBySource: { dsh: { staleMs: DSH_STALE_MS }, ...fixture.ttlBySource },
    notificationLedgerPath: join(appSupportDirectory, 'notifications.v1.json'),
  })
  return { adapters, projection, feedRefreshMs: fixture.feedRefreshMs ?? 1000 }
}
