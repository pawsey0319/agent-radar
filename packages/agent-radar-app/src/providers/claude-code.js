import { createServer } from 'node:net'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { chmodSync, lstatSync, mkdirSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, normalize } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { contractError, planOf } from '../contract.js'
import { append, check, conflict, directory, document, field, hash, patch, readSettings, remove, replaceSettings } from './claude-code-settings.js'
import { events, socketName, validId } from './claude-code-hook.js'

const exec = promisify(execFile)
const id = 'claude-code'
const marker = 'agent-radar:claude-code:v1'
const exists = (path, lookup = lstatSync) => { try { return lookup(path) } catch (e) { if (e.code !== 'ENOENT') throw e } }
const shell = (word) => `'${word.replaceAll("'", "'\\''")}'`
const absolute = (path) => typeof path === 'string' && isAbsolute(path) && path === normalize(path) && !/[\u0000-\u001f\u007f]/u.test(path)
const ownedMarker = (json) => typeof json?.command === 'string' && json.command.includes(marker)
const scalar = /^[\w.-]{1,120}$/u
const safeToken = (value) => typeof value === 'string' && scalar.test(value) ? value : undefined
const maxSessions = 512

export function createClaudeCodeAdapter({ appSupportDirectory, hookNode, hookScript, home = homedir(), claudePath } = {}) {
  if (![appSupportDirectory, hookNode, hookScript, home, ...(claudePath ? [claudePath] : [])].every(absolute)) throw contractError('INVALID_REQUEST')
  const config = join(home, '.claude')
  const settings = join(config, 'settings.json')
  const readTarget = () => { directory(home); return readSettings(settings) }
  const projects = join(config, 'projects')
  const paths = claudePath ? [claudePath] : [join(home, '.local/bin/claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude']
  const contribution = { path: settings, marker }
  let executable
  let observedVersion
  const canonicalProjects = () => [projects, join(realpathSync(home), '.claude', 'projects')]

  function command(event, flags) {
    const spawn = [hookNode, hookScript, appSupportDirectory, `${marker}:${flags}`, event].map(shell).join(' ')
    // Avoid even starting Node when dragged to Trash or disconnected.
    return `[ -S ${shell(join(appSupportDirectory, socketName))} ] && [ -x ${shell(hookNode)} ] && [ -r ${shell(hookScript)} ] && /usr/bin/env -i CLAUDE_CODE_ENTRYPOINT="\${CLAUDE_CODE_ENTRYPOINT-}" ${spawn} >/dev/null 2>&1; exit 0`
  }
  const hook = (event, flags) => ({ type: 'command', command: command(event, flags), timeout: 1 })
  const group = (event, flags) => ({ hooks: [hook(event, flags)] })

  function transform(before, revoke = false) {
    const { root, text } = document(before?.bytes ?? null)
    const hooks = field(root, 'hooks')?.value
    if (hooks && hooks.type !== '{') throw conflict()
    const edits = [], insertKeys = [], removedKeys = new Set(), changed = []
    let restoreAbsent = true, createdHooks = false, createdConfig = false
    for (const event of events) {
      const groups = hooks && field(hooks, event)?.value
      if (groups && groups.type !== '[') throw conflict()
      const ownedGroups = new Set()
      let dropKey = false
      const read = (n) => JSON.parse(text.slice(n.start, n.end))
      for (const [index, entry] of (groups?.entries ?? []).entries()) {
        const current = entry.value
        if (current.type !== '{') throw conflict()
        const children = field(current, 'hooks')?.value
        if (children?.type !== '[') throw conflict()
        const ownedChildren = new Set()
        for (const [position, child] of children.entries.entries()) {
          const value = read(child.value)
          if (!ownedMarker(value)) continue
          const flags = Array.from({ length: 16 }, (_, f) => f).find((f) => value.command === command(event, f))
          if (flags === undefined || value.type !== 'command' || value.timeout !== 1 || Object.keys(value).length !== 3 ||
              (!revoke && (ownedGroups.size || ownedChildren.size))) throw conflict()
          ownedChildren.add(position)
          restoreAbsent &&= Boolean(flags & 4)
          dropKey ||= Boolean(flags & 1)
          createdHooks ||= Boolean(flags & 2)
          createdConfig ||= Boolean(flags & 8)
        }
        if (!ownedChildren.size) continue
        ownedGroups.add(index)
        if (revoke && ownedChildren.size === children.entries.length && current.entries.length === 1) continue
        if (revoke) { remove(children, ownedChildren, edits); ownedGroups.delete(index); changed.push(event) }
      }
      if (revoke && ownedGroups.size) {
        if (dropKey && ownedGroups.size === groups.entries.length) removedKeys.add(hooks.entries.findIndex((entry) => entry.key === event))
        else remove(groups, ownedGroups, edits)
        changed.push(event)
      } else if (!revoke && ownedGroups.size === 0) {
        const flags = Number(!groups) | (Number(!hooks) << 1) | (Number(!before) << 2) | (Number(!exists(config)) << 3)
        const value = JSON.stringify(group(event, flags))
        if (groups) append(groups, [value], edits)
        else insertKeys.push(`${JSON.stringify(event)}:${`[${value}]`}`)
        changed.push(event)
      }
    }
    // Any ownership marker in a non-supported event is ambiguous, not ours to remove.
    for (const entry of hooks?.entries ?? []) {
      if (!events.includes(entry.key) && text.slice(entry.start, entry.end).includes(marker)) throw conflict()
    }
    if (removedKeys.size) {
      const rootIndex = root.entries.findIndex((entry) => entry.key === 'hooks')
      // A key created by this adapter may be removed once all its contributions are gone.
      if (removedKeys.size === hooks.entries.length && createdHooks) remove(root, new Set([rootIndex]), edits)
      else remove(hooks, removedKeys, edits)
    }
    if (insertKeys.length) {
      if (hooks) append(hooks, insertKeys, edits)
      else append(root, [`"hooks":{${insertKeys.join(',')}}`], edits)
    }
    if (!edits.length) return { after: before?.bytes ?? null, changed: [] }
    const after = patch(text, edits)
    const parsed = document(after)
    return { after: revoke && restoreAbsent && parsed.root.entries.length === 0 ? null : after, changed: [...new Set(changed)], createdConfig }
  }

  async function detect(ctx) {
    check(ctx)
    executable = undefined; observedVersion = undefined
    for (const candidate of paths) {
      const resolved = tryReal(candidate)
      if (!resolved) continue
      const s = lstatSync(resolved)
      if (!s.isFile() || !(s.mode & 0o111) || (s.mode & 0o022) || ![0, process.getuid()].includes(s.uid)) continue
      const { stdout } = await exec(resolved, ['--version'], { signal: ctx.signal, timeout: 1600, maxBuffer: 4096,
        env: { PATH: '/usr/bin:/bin', HOME: home, LANG: 'C' }, cwd: home })
      const version = /^([\d.]+) \(Claude Code\)\s*$/u.exec(stdout)?.[1]
      // Require at least the verified generation, whose prompt_id lets Core dedupe turns.
      if (!version || !/^2\.1\.(?:33[2-9]|3[4-9]\d|[4-9]\d\d)$/u.test(version)) return { installed: true, supported: false, version }
      executable = { candidate, resolved, fingerprint: fingerprint(s) }
      observedVersion = version
      return { installed: true, version }
    }
    return { installed: false }
  }
  function verifyBinary() {
    if (!executable || observedVersion === undefined || tryReal(executable.candidate) !== executable.resolved ||
        fingerprint(exists(executable.resolved)) !== executable.fingerprint) throw contractError('VERSION_CHANGED')
  }
  function verifySetup() {
    const ok = (file, execute) => {
      const stat = exists(file)
      return stat?.isFile() && (stat.mode & 0o022) === 0 && (!execute || (stat.mode & 0o111) !== 0)
    }
    if (!ok(hookNode, true) || !ok(hookScript, false)) throw contractError('OFFLINE')
    directory(appSupportDirectory, true)
  }
  function preview(before) {
    const { changed } = transform(before)
    return { reads: [settings], writes: changed.length ? [{ ...contribution, beforeHash: hash(before?.bytes ?? null),
      diff: `${before ? '' : '+ Create user settings.json (if absent)\n'}${changed.map((event) => `+ hooks.${event}: append ${marker} (metadata-only, private local socket)`).join('\n')}` }] : [],
    dialogs: [], risks: ['Applies at the user level; existing CLI sessions may need to restart. No account changes, automatic approvals or prompt contents.'] }
  }
  function plan(ctx) { check(ctx); return preview(readTarget()) }
  function apply(approved, consent, ctx) {
    check(ctx)
    if (consent?.allow !== true || consent.src !== id || consent.version !== ctx.detection?.version || consent.planId !== approved?.planId) throw contractError('NOT_AUTHORIZED')
    verifyBinary(); verifySetup()
    const before = readTarget()
    if (planOf(id, preview(before), observedVersion).planId !== consent.planId) throw contractError('CONFIG_DRIFT')
    const { after, changed } = transform(before)
    if (!changed.length) return []
    let created = false
    try {
      if (!exists(config)) { check(ctx); mkdirSync(config, { mode: 0o700 }); created = true }
      replaceSettings(settings, before, after, ctx, verifyBinary)
      return [contribution]
    } catch (error) {
      if (created) { try { rmdirSync(config) } catch {} }
      throw error
    }
  }
  function revoke(contribs, ctx) {
    check(ctx)
    if (!contribs.length) return
    if (contribs.length !== 1 || contribs[0].path !== settings || contribs[0].marker !== marker) throw conflict()
    const before = readTarget()
    if (!before) return
    const { after, changed, createdConfig } = transform(before, true)
    if (!changed.length) return
    const originalDir = directory(config)
    replaceSettings(settings, before, after, ctx)
    if (after === null && createdConfig) {
      // Remove the empty shell we created; never remove Claude-owned contents.
      const currentDir = exists(config)
      if (currentDir?.dev === originalDir.dev && currentDir.ino === originalDir.ino) {
        try { rmdirSync(config) } catch (error) { if (!['ENOTEMPTY', 'EEXIST', 'ENOENT'].includes(error.code)) throw error }
      }
    }
  }

  async function subscribe(_cursor, emit, ctx) {
    check(ctx); verifySetup()
    if (realpathSync(appSupportDirectory) !== process.cwd()) throw contractError('OFFLINE')
    if (preview(readTarget()).writes.length) throw contractError('CONFIG_DRIFT')
    const absoluteSocket = join(appSupportDirectory, socketName)
    const prior = exists(absoluteSocket)
    // Don't remove an existing listener, even if owned by the user. Node's server
    // normally unlinks on close; a crash requires liveness-checked cleanup.
    if (prior) await reclaimSocket(absoluteSocket, prior, ctx)
    const cliProjects = canonicalProjects()
    const sessions = new Map(), clients = new Set()
    let active = true
    const sourceEpoch = randomUUID()
    let seq = 0, lastTs = Date.now() - 1
    const server = createServer({ pauseOnConnect: false }, (client) => {
      if (!active || clients.size >= 64) { client.destroy(); return }
      clients.add(client)
      let raw = '', overflow = false
      client.setEncoding('utf8')
      client.setTimeout(200, () => client.destroy())
      client.on('data', (chunk) => { raw += chunk; if (raw.length > 8192) { overflow = true; client.destroy() } })
      client.on('error', () => {})
      client.on('close', () => clients.delete(client))
      client.on('end', () => {
        if (overflow || ctx.signal.aborted || !active) return
        let decoded
        try { decoded = JSON.parse(raw) } catch { return }
        const event = signalOf(decoded, cliProjects, sessions)
        if (!event) return
        // Local hook receipt order; no wall-clock timestamps were supplied by CLI hooks.
        lastTs = Math.max(Date.now(), lastTs + 1)
        try { emit({ ...event, src: id, ts: lastTs, seq: ++seq, eventId: `${sourceEpoch}:${seq}` }, { replay: false }) }
        catch { ctx.disconnect('PROJECTION_ERROR') }
      })
    })
    function unsubscribe() {
      if (!active) return
      active = false
      ctx.signal.removeEventListener('abort', unsubscribe)
      sessions.clear()
      for (const client of clients) client.destroy()
      if (server.listening) server.close()
    }
    ctx.signal.addEventListener('abort', unsubscribe, { once: true })
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(socketName, () => { server.removeListener('error', reject); server.on('error', () => ctx.disconnect('OFFLINE')); resolve() })
      })
      if (!active || ctx.signal.aborted) { if (server.listening) server.close(); check(ctx) }
      chmodSync(absoluteSocket, 0o600)
    } catch (error) { unsubscribe(); throw error }
    return { unsubscribe }
  }
  return Object.freeze({ id, detect, plan, apply, revoke, subscribe,
    capabilities: () => [], invoke: () => { throw contractError('ACTION_UNAVAILABLE') } })
}

const fingerprint = (s) => s && [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].join(':')
function tryReal(path) { try { return realpathSync(path) } catch (e) { if (e.code !== 'ENOENT') throw e } }
async function reclaimSocket(path, prior, ctx) {
  if (!prior.isSocket() || prior.uid !== process.getuid() || (prior.mode & 0o077)) throw conflict()
  const { connect } = await import('node:net')
  const dead = await new Promise((resolve) => {
    const probe = connect(socketName)
    probe.once('error', (error) => resolve(error.code === 'ECONNREFUSED'))
    probe.once('connect', () => { probe.destroy(); resolve(false) })
    probe.setTimeout(150, () => { probe.destroy(); resolve(false) })
  })
  check(ctx)
  if (!dead || fingerprint(exists(path)) !== fingerprint(prior)) throw conflict()
  unlinkSync(path)
}

function signalOf(value, projects, sessions) {
  if (!value || !events.includes(value.event) || !validId(value.session) || !absolute(value.transcript)) return null
  const { session, event } = value
  // Strictly direct root transcript: <configured CLI only>/projects/<workspace>/<UUID>.jsonl.
  // No reads, no realpath lookups of transcripts, no sharing of Desktop's audit namespace.
  const project = dirname(value.transcript)
  if (!projects.includes(dirname(project)) || basename(value.transcript) !== `${session}.jsonl`) return null
  const prompt = safeToken(value.prompt), toolUse = safeToken(value.toolUse)
  const tool = safeToken(value.tool), elicitation = safeToken(value.elicitation), mcp = safeToken(value.mcp)
  let entry = sessions.get(session)
  if (!entry) {
    if (event !== 'UserPromptSubmit') return null
    if (sessions.size >= maxSessions) sessions.delete(sessions.keys().next().value)
    sessions.set(session, entry = { terminal: false })
  } else { sessions.delete(session); sessions.set(session, entry) }
  const base = { root: true, ref: session, sessionId: session, title: 'Claude Code', actions: [] }
  if (event === 'SessionStart') {
    // Starting the program without a prompt does not make it a running task.
    return { ...base, kind: 'session-metadata', state: 'unknown' }
  }
  if (event === 'UserPromptSubmit') {
    if (!prompt || prompt === entry.prompt) return null
    entry.prompt = prompt; entry.wait = undefined; entry.terminal = false
    entry.epoch = createHash('sha256').update(JSON.stringify([session, prompt])).digest('hex')
    return { ...base, kind: 'session-start', state: 'running', epochId: entry.epoch }
  }
  if (!entry.epoch || entry.terminal || (entry.prompt && prompt && prompt !== entry.prompt)) return null
  const epoch = { ...base, epochId: entry.epoch }
  if (event === 'Stop' || event === 'StopFailure') {
    entry.terminal = true; entry.wait = undefined
    const state = event === 'Stop' ? 'done' : 'failed'
    return { ...epoch, kind: state, state }
  }
  if (event === 'PermissionRequest' || event === 'Elicitation') {
    const state = event === 'PermissionRequest' ? 'needs-approval' : 'needs-answer'
    const requestId = toolUse ?? elicitation ?? (event === 'Elicitation' && mcp ? `mcp:${mcp}` : `${state}:${tool ?? 'unknown'}`)
    if (entry.wait?.requestId === requestId) return null
    entry.wait = { requestId, state, toolUse, elicitation, mcp }
    return { ...epoch, kind: state, state, requestId }
  }
  const wait = entry.wait
  if (!wait) return null
  const matches = event === 'ElicitationResult' ? wait.state === 'needs-answer' && (wait.elicitation ? wait.elicitation === elicitation : wait.mcp && wait.mcp === mcp)
    : wait.state === 'needs-approval' && wait.toolUse && wait.toolUse === toolUse
  if (!matches) return null
  entry.wait = undefined
  return { ...epoch, kind: 'running', state: 'running', requestId: wait.requestId }
}
