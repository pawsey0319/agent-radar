import { createServer } from 'node:net'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { chmodSync, lstatSync, mkdirSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { createRequire } from 'node:module'
import { basename, dirname, isAbsolute, join, normalize } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { sessionTitle } from '../../../radar-core/src/parsers/dumate.js'
import { contractError, planOf } from '../contract.js'
import { append, check, conflict, directory, document, field, hash, patch, readSettings, remove, replaceSettings } from './claude-code-settings.js'
import { events, socketName, titleProbe, validId } from './claude-code-hook.js'

let nativeProcess
try { nativeProcess = createRequire(import.meta.url)('./claude-code-process.node') } catch { nativeProcess = undefined }

const exec = promisify(execFile)
const id = 'claude-code'
const legacy = 'agent-radar:claude-code:v1'
const marker = `${legacy}:stable2`
const exists = (path, lookup = lstatSync) => { try { return lookup(path) } catch (e) { if (e.code !== 'ENOENT') throw e } }
const shell = (word) => `'${word.replaceAll("'", "'\\''")}'`
const absolute = (path) => typeof path === 'string' && isAbsolute(path) && path === normalize(path) && !/[\u0000-\u001f\u007f]/u.test(path)
const ownedMarker = (json) => typeof json?.command === 'string' && json.command.includes(legacy)
const scalar = /^[\w.-]{1,120}$/u
const safeToken = (value) => typeof value === 'string' && scalar.test(value) ? value : undefined
const maxSessions = 512
// Retain every accepted identifier while its exact verified process instance is
// alive. The hard global ceiling is fail-closed, never an eviction window.
const maxAcceptedPromptDigests = 131072
const nodePath = 'node/bin/node', scriptPath = 'runtime/src/providers/claude-code-hook.js'
const localBuild = /\[ -x '\/private\/tmp\/agent-radar-local\.([A-Za-z0-9]{8})\/Agent Radar - LOCAL UNSIGNED\.app\/Contents\/Resources\/node\/bin\/node' \]/u
const migration = /^agent-radar:claude-code:v1:stable2:from:(installed|[A-Za-z0-9]{8})$/u
const processEvidenceRisk = '仅核验发起 Hook 的 Claude Code 进程 PID、启动时间与可执行路径，以证明同一会话轮次仍存活；不读取内容，也不授予标题或导航权限。'

export function createClaudeCodeAdapter({ appSupportDirectory, hookNode, hookScript, home = homedir(), claudePath,
  processProbe = nativeProcess, resourceLimits = {} } = {}) {
  if (![appSupportDirectory, hookNode, hookScript, home, ...(claudePath ? [claudePath] : [])].every(absolute)) throw contractError('INVALID_REQUEST')
  // Tests may lower these ceilings to exercise the production rejection path
  // cheaply. No caller can raise either hard product limit.
  const sessionLimit = Number.isSafeInteger(resourceLimits?.sessions) && resourceLimits.sessions > 0
    ? Math.min(maxSessions, resourceLimits.sessions) : maxSessions
  const promptDigestLimit = Number.isSafeInteger(resourceLimits?.promptDigests) && resourceLimits.promptDigests > 0
    ? Math.min(maxAcceptedPromptDigests, resourceLimits.promptDigests) : maxAcceptedPromptDigests
  const config = join(home, '.claude')
  const settings = join(config, 'settings.json')
  const readTarget = () => { directory(home); return readSettings(settings) }
  const projects = join(config, 'projects')
  const paths = claudePath ? [claudePath] : [join(home, '.local/bin/claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude']
  const contribution = { path: settings, marker }
  let executable
  let observedVersion
  const legacyBase = tag => tag === 'installed' ? join(home, 'Applications/Agent Radar.app/Contents/Resources') :
    `/private/tmp/agent-radar-local.${tag}/Agent Radar - LOCAL UNSIGNED.app/Contents/Resources`
  const canonicalProjects = () => [projects, join(realpathSync(home), '.claude', 'projects')]

  function command(event, flags, tag, stable = false) {
    const node = tag ? join(legacyBase(tag), nodePath) : hookNode
    const script = tag ? join(legacyBase(tag), scriptPath) : hookScript
    const spawn = [node, script, appSupportDirectory, `${tag ? (stable ? marker : legacy) : marker}:${flags}`, event].map(shell).join(' ')
    // Avoid even starting Node when dragged to Trash or disconnected.
    return `[ -S ${shell(join(appSupportDirectory, socketName))} ] && [ -x ${shell(node)} ] && [ -r ${shell(script)} ] && /usr/bin/env -i CLAUDE_CODE_ENTRYPOINT="\${CLAUDE_CODE_ENTRYPOINT-}" ${spawn} >/dev/null 2>&1; exit 0`
  }
  const hook = (event, flags) => ({ type: 'command', command: command(event, flags), timeout: 1 })
  const group = (event, flags) => ({ hooks: [hook(event, flags)] })

  function transform(before, ctx, revoke = false, restoreTag) {
    const { root, text } = document(before?.bytes ?? null)
    const hooks = field(root, 'hooks')?.value
    if (hooks && hooks.type !== '{') throw conflict()
    const edits = [], insertKeys = [], removedKeys = new Set(), changed = []
    let restoreAbsent = true, createdHooks = false, createdConfig = false
    let previous, creationFlags, currentBundle = false
    const migrated = new Set()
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
          let flags = [0, 1, 3, 7, 15].find(f => value.command === command(event, f))
          if (flags === undefined && ctx.owned?.some(v => v.path === settings && (v.marker === legacy || v.marker === marker || migration.test(v.marker)))) {
            const tag = localBuild.exec(value.command)?.[1] ?? 'installed'
            flags = [0, 1, 3, 7, 15].find(f => value.command === command(event, f, tag) || value.command === command(event, f, tag, true))
            // Never mix generations, accept partial migrations, or adopt an edited hook group.
            if (flags === undefined || migrated.has(event) || (previous && previous !== tag) ||
                current.type !== '{' || current.entries.some(field => field.key !== 'hooks') || children.entries.length !== 1 ||
                (creationFlags !== undefined && creationFlags !== (flags & ~1))) throw conflict()
            previous = tag; creationFlags = flags & ~1; migrated.add(event)
            if (!revoke) {
              const target = field(child.value, 'command').value
              if (text.slice(target.start, target.end) !== JSON.stringify(value.command)) throw conflict()
              edits.push([target.start, target.end, JSON.stringify(command(event, flags))]); changed.push(event)
            }
          }
          if (flags !== undefined && !migrated.has(event)) currentBundle = true
           if (flags === undefined || value.type !== 'command' || value.timeout !== 1 || Object.keys(value).length !== 3 ||
              (!revoke && (ownedGroups.size || ownedChildren.size))) throw conflict()
          if (restoreTag && event !== 'SessionEnd') {
            if (currentBundle) {
              const target = field(child.value, 'command').value
              edits.push([target.start, target.end, JSON.stringify(command(event, flags, restoreTag))]); changed.push(event)
            }
            continue
          }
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
      if (!events.includes(entry.key) && text.slice(entry.start, entry.end).includes(legacy)) throw conflict()
    }
    if (currentBundle && ctx.owned?.length && !ctx.owned.some(v => v.path === settings &&
        (v.marker === marker || v.marker === legacy || migration.test(v.marker)))) throw conflict()
    if (previous) {
      // Never load, inspect or run a former bundle, including a missing temporary build.
      const completeMigration = migrated.size === events.length ||
        (migrated.size === events.length - 1 && !migrated.has('SessionEnd') && events.filter(event => event !== 'SessionEnd').every(event => migrated.has(event)))
      if (!completeMigration || (restoreTag && previous !== restoreTag)) throw conflict()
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
    return { after: revoke && restoreAbsent && parsed.root.entries.length === 0 ? null : after, changed: [...new Set(changed)], createdConfig, previous }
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
  function preview(before, ctx) {
    const { changed, previous } = transform(before, ctx)
    // The staged candidate may only exercise its hooks *inside* a disposable test home.
    const temporary = /^\/(?:private\/)?(?:tmp|var\/(?:tmp|folders))\//u
    if ([hookNode, hookScript].some(path => temporary.test(path)) && !temporary.test(home)) throw conflict()
    return { reads: [settings], writes: changed.length ? [{ path: settings, marker: previous ? `${marker}:from:${previous}` : marker, beforeHash: hash(before?.bytes ?? null),
      diff: `${before ? '' : '+ Create user settings.json (if absent)\n'}${changed.map(event => `${previous && event !== 'SessionEnd' ? '~ migrate' : '+ append'} hooks.${event}: ${marker} (metadata-only, private local socket)`).join('\n')}` }] : [],
     dialogs: [], risks: ['用户级 Hook；既有 CLI 可能需要重新启动。不读取对话、命令行或工具内容。仅验证 Hook 所属 Claude Code 进程、启动时间与前台终端标识；仅在已有系统授权时可定位 Terminal 标签。', processEvidenceRisk] }
  }
  function plan(ctx) { check(ctx); return preview(readTarget(), ctx) }
  function titlePlan() {
    return { reads: [], writes: [], dialogs: [], risks: [
      '仅接收 Claude Code 本地 SessionStart 和 UserPromptSubmit 钩子提供的自定义会话名（session_title），按项目、完整会话 ID 和进程实例匹配。新轮附带有效标题时才更新；不接收提示正文。列表和提醒显示脱敏、截断后的名称，仍可能包含私人信息。不读对话文件、不修改设置。',
    ] }
  }
  function apply(approved, consent, ctx) {
    check(ctx)
    if (consent?.allow !== true || consent.src !== id || consent.version !== ctx.detection?.version || consent.planId !== approved?.planId) throw contractError('NOT_AUTHORIZED')
    verifyBinary(); verifySetup()
    const before = readTarget()
    if (planOf(id, preview(before, ctx), observedVersion).planId !== consent.planId) throw contractError('CONFIG_DRIFT')
    const { after, changed, previous } = transform(before, ctx)
    if (!changed.length) return []
    let created = false
    try {
      if (!exists(config)) { check(ctx); mkdirSync(config, { mode: 0o700 }); created = true }
      replaceSettings(settings, before, after, ctx, verifyBinary)
      return [previous ? { path: settings, marker: `${marker}:from:${previous}` } : contribution]
    } catch (error) {
      if (created) { try { rmdirSync(config) } catch {} }
      throw error
    }
  }
  function revoke(contribs, ctx) {
    check(ctx)
    if (!contribs.length) return
    const prior = contribs.some(v => v.marker === legacy || v.marker === marker)
    const from = contribs.map(v => migration.exec(v.marker)?.[1]).find(Boolean)
    if (contribs.length !== 1 && !(contribs.length === 2 && prior && from) ||
        contribs.some(v => v.path !== settings || ![legacy, marker].includes(v.marker) && !migration.test(v.marker))) throw conflict()
    const before = readTarget()
    if (!before) return
    // A failed transaction only owns the migration selector. A committed revoke
    // owns both selectors and removes the complete contribution instead.
    const { after, changed, createdConfig } = transform(before, { ...ctx, owned: [...(ctx.owned ?? []), ...contribs] }, true)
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
    if (preview(readTarget(), ctx).writes.length) throw contractError('CONFIG_DRIFT')
    const absoluteSocket = join(appSupportDirectory, socketName)
    const prior = exists(absoluteSocket)
    // Don't remove an existing listener, even if owned by the user. Node's server
    // normally unlinks on close; a crash requires liveness-checked cleanup.
    if (prior) await reclaimSocket(absoluteSocket, prior, ctx)
    const cliProjects = canonicalProjects()
    const sessions = new Map(), clients = new Set()
    let active = true
    const sourceEpoch = randomUUID()
    let seq = 0
    const limits = {
      acceptedPromptDigests: 0,
      maxSessions: sessionLimit,
      maxAcceptedPromptDigests: promptDigestLimit,
      reported: false,
      onLimit() {
        if (this.reported) return
        this.reported = true
        // Reject only this event. Keep the listener and tracked session
        // lifecycles alive so verified exits can release their exact capacity.
        ctx.markPartialCoverage?.('RESOURCE_LIMIT')
      },
    }
    const heartbeat = setInterval(() => {
      if (!active || !processProbe?.inspect || !ctx.observeProcess) return
      for (const [key, session] of sessions) {
        const { sessionId } = session
        if (!session.process || !session.instanceId || !session.epoch || session.processStopped) continue
        let current
        try { current = processProbe.inspect(session.process.pid) }
        catch { continue }
        const same = current && current !== 'exited' && current.pid === session.process.pid &&
          current.started === session.process.started && current.path === session.process.path
        const observedAt = Date.now()
        if (current === 'exited' || (current && current !== 'exited' && !same)) session.processStopped = true
        if (!session.terminal) {
          try { ctx.observeProcess({ sessionId, instanceId: session.instanceId, epochId: session.epoch,
            observedAt, state: current === 'exited' ? 'exited' : same ? 'alive' : 'unknown' }) }
          catch { ctx.disconnect('PROJECTION_ERROR') }
        }
        if (session.processStopped) {
          limits.acceptedPromptDigests -= session.acceptedPromptIds.size
          sessions.delete(key)
        }
      }
    }, 1000)
    heartbeat.unref?.()
    const server = createServer({ pauseOnConnect: false }, (client) => {
      if (!active || clients.size >= 64) { client.destroy(); return }
      clients.add(client)
      let raw = '', overflow = false, titleGranted = false
      const peerPid = processProbe?.peerPid(client._handle?.fd)
      let cliProcess
      if (Number.isSafeInteger(peerPid) && processProbe?.inspect) {
        let current = peerPid
        for (let depth = 0; depth < 8 && current > 1; depth++) {
          const inspected = processProbe.inspect(current)
          if (!inspected || inspected === 'exited') break
          if (executable && inspected.path === executable.resolved) { cliProcess = inspected; break }
          current = inspected.parent
        }
      }
      client.setEncoding('utf8')
      client.setTimeout(200, () => client.destroy())
      client.on('data', (chunk) => {
        raw += chunk
        if (raw === titleProbe) {
          titleGranted = active && Boolean(cliProcess) && ctx.titlesEnabled?.() === true
          client.write(titleGranted ? '1' : '0')
        }
        if (raw.length > 8192) { overflow = true; client.destroy() }
      })
      client.on('error', () => {})
      client.on('close', () => clients.delete(client))
      client.on('end', () => {
        if (overflow || ctx.signal.aborted || !active) return
        let decoded
        try { decoded = JSON.parse(raw) } catch { return }
        const enabled = ctx.titlesEnabled?.() === true
        if (!enabled || !titleGranted || !['SessionStart', 'UserPromptSubmit'].includes(decoded?.event)) delete decoded?.title
        if (decoded?.client === 'desktop' || decoded?.client === 'sdk' || decoded?.client === 'sdk-cli') return
        const event = signalOf(decoded, cliProjects, sessions, enabled, cliProcess, limits)
        if (!event) return
        try {
          // Use wall-clock receipt time verbatim: artificial monotonic increments can
          // place evidence in the future relative to Core's clock.
          const observedAt = Date.now()
          emit({ ...event, src: id, ts: observedAt, seq: ++seq, eventId: `${sourceEpoch}:${seq}` }, { replay: false })
          if (event.instanceId && event.epochId && ctx.observeProcess) ctx.observeProcess({
            sessionId: event.sessionId, instanceId: event.instanceId, epochId: event.epochId,
            observedAt, state: event.kind === 'done' || event.kind === 'failed' ? 'exited' : event.state === 'unknown' ? 'unknown' : 'alive',
          })
        }
        catch { ctx.disconnect('PROJECTION_ERROR') }
      })
    })
    function unsubscribe() {
      if (!active) return
      active = false
      clearInterval(heartbeat)
      ctx.signal.removeEventListener('abort', unsubscribe)
      sessions.clear()
      limits.acceptedPromptDigests = 0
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
  return Object.freeze({ id, detect, plan, titlePlan, apply, revoke, subscribe,
    processEvidenceRisk: () => processEvidenceRisk,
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

export function signalOf(value, projects, sessions, titlesEnabled, process, limits = { acceptedPromptDigests: 0, onLimit() {} }) {
  if (!value || !events.includes(value.event) || !validId(value.session) || !absolute(value.transcript)) return null
  const { session, event } = value
  // Strictly direct root transcript: <configured CLI only>/projects/<workspace>/<UUID>.jsonl.
  // No reads, no realpath lookups of transcripts, no sharing of Desktop's audit namespace.
  const project = dirname(value.transcript)
  if (!projects.includes(dirname(project)) || basename(value.transcript) !== `${session}.jsonl`) return null
  const workspace = basename(project)
  const prompt = safeToken(value.prompt), toolUse = safeToken(value.toolUse)
  const tool = safeToken(value.tool), elicitation = safeToken(value.elicitation), mcp = safeToken(value.mcp)
  const instanceId = process ? createHash('sha256').update(JSON.stringify([process.pid, process.started, process.path])).digest('hex') : undefined
  // A terminal from an unverified peer cannot close even an unknown placeholder:
  // a reused session ID or an exited old process would otherwise be ambiguous.
  if (!instanceId && (event === 'Stop' || event === 'StopFailure' || event === 'SessionEnd')) return null
  const key = JSON.stringify([session, instanceId ?? null])
  let entry = sessions.get(key)
  if (entry && entry.workspace !== workspace) return null
  if (entry?.processStopped) return null
  if (!entry) {
    if (event !== 'UserPromptSubmit' && !(titlesEnabled && event === 'SessionStart')) return null
    if (sessions.size >= (limits.maxSessions ?? maxSessions)) { limits.onLimit(); return null }
    sessions.set(key, entry = { terminal: false, workspace, instanceId, sessionId: session, acceptedPromptIds: new Set() })
  } else { sessions.delete(key); sessions.set(key, entry) }
  if (process && entry.instanceId === instanceId) entry.process = process
  if (!titlesEnabled) entry.title = undefined
  else if (event === 'SessionStart' && instanceId && Object.hasOwn(value, 'title')) {
    entry.title = sessionTitle(value.title, [session, workspace])
  }
  const base = { root: true, client: 'cli', ref: session, sessionId: session, title: entry.title ?? null, actions: [],
        ...(instanceId ? { instanceId } : {}) }
  if (event === 'SessionStart') {
    // Starting the program without a prompt does not make it a running task.
    if (!entry.epoch) return null
    return { ...base, kind: 'session-metadata', state: 'unknown' }
  }
  if (event === 'UserPromptSubmit') {
    // Keep a compact digest of every accepted ID for this exact session and
    // verified process instance; never inspect or retain prompt text.
    if (!prompt) return null
    const promptDigest = createHash('sha256').update(prompt).digest('hex')
    if (entry.acceptedPromptIds.has(promptDigest)) return null
    if (limits.acceptedPromptDigests >= (limits.maxAcceptedPromptDigests ?? maxAcceptedPromptDigests)) { limits.onLimit(); return null }
    const ambiguousStop = Boolean(entry.epoch && !entry.terminal)
    entry.promptDigest = promptDigest; entry.wait = undefined; entry.terminal = false
    entry.ambiguousStop = ambiguousStop
    entry.processStopped = false
    entry.acceptedPromptIds.add(promptDigest)
    limits.acceptedPromptDigests++
    entry.epoch = createHash('sha256').update(JSON.stringify([session, prompt, instanceId ?? 'unverified', randomUUID()])).digest('hex')
    if (titlesEnabled && instanceId) entry.title = sessionTitle(value.title, [session, workspace]) ?? entry.title
    return { ...base, title: entry.title ?? null, kind: instanceId ? 'session-start' : 'unknown', state: instanceId ? 'running' : 'unknown', epochId: entry.epoch }
  }
  const terminalPromptDigest = prompt ? createHash('sha256').update(prompt).digest('hex') : undefined
  if (!entry.epoch || entry.terminal || (entry.promptDigest && terminalPromptDigest && terminalPromptDigest !== entry.promptDigest)) return null
  // A promptless terminal is safe only when this session has had one unresolved
  // turn. After A→B, an unlabelled Stop could belong to either turn; fail closed.
  if ((event === 'Stop' || event === 'StopFailure') && !prompt && entry.ambiguousStop) return null
  const epoch = { ...base, epochId: entry.epoch }
  if (event === 'SessionEnd') {
    entry.terminal = true; entry.wait = undefined
    // Session closure says nothing about the result of the last turn.
    return { ...epoch, kind: 'unknown', state: 'unknown' }
  }
  if (event === 'Stop' || event === 'StopFailure') {
    entry.terminal = true; entry.ambiguousStop = false; entry.wait = undefined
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
