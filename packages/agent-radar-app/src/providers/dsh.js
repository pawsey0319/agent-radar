import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { createConnection } from 'node:net'
import { constants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { redactSecrets, stripControl, uslice } from '../../../radar-core/src/text.js'
import { contractError } from '../contract.js'
import { sqliteOffer, sqlitePlan, subscribeSqlite } from './dsh-sqlite.js'

const exec = promisify(execFile)
const ROOT = join(homedir(), '.dsh', 'agent-bridge', 'hosts')
const APPS = ['/Applications/DeepSeek Harness.app', join(homedir(), 'Applications', 'DeepSeek Harness.app')]
const FILE = 'radar-url.json'
const FILE_FEED = 'active-roots-v1'
const SNAPSHOT_FILE = `${FILE_FEED}.json`
const FINISH_FILE = 'radar-sessions.json'
const UI_SOCKET = 'radar-ui-v1.sock'
const MODEL = '1.0.0'
const LIMIT = 1_048_576
const MAX_ITEMS = 256 // no more than the runtime's pre-subscribe event budget
// One live host is trusted at a time. Stale host directories are ordered by updatedAt and only a
// bounded prefix is probed, so a long history of ports can never veto the active one by count alone.
const MAX_PROBES = 8
// HTTP lists may be truncated. Only active-roots-v1 declares a complete set.
// Neither omission nor inactivity is evidence of a task result.
export const DSH_STALE_MS = 20_000
const urlOf = (port) => `http://127.0.0.1:${port}/x-radar/radar`
const digest = (values) => createHash('sha256').update(JSON.stringify(values)).digest('hex')
const validPort = (value) => Number.isSafeInteger(value) && value > 0 && value <= 65535
const runBy = new Set(['turn', 'team', 'job', 'children'])
// A new risk is a new display scope: runtime must not resume a status-only grant.
const TITLE_RISK = '从同一个已验证的只读雷达接口读取正在运行的顶层 DSH 会话标题，脱敏并截断后显示在 Agent Radar；标题本身可能含有私人信息。不读取对话正文，不向宿主写入。'
const SNAPSHOT_RISK = '新增只读范围：读取已验证宿主同目录的 active-roots-v1.json，仅接收正在运行的顶层 DSH 会话摘要和脱敏标题（标题仍可能含有私人信息）。不访问 HTTP、不读取对话或凭据、不写入宿主。'
const hexDigest = /^[a-f\d]{64}$/u

function displayTitle(value, id) {
  if (typeof value !== 'string') return '无标题'
  const clean = stripControl(value.replace(/[\p{Bidi_Control}\p{Surrogate}]/gu, '')).replace(/\s+/gu, ' ').trim()
  // The host can substitute the raw ID for an untitled session. Do not display it.
  if (!clean || clean === id || (id.length >= 8 && clean.includes(id))) return '无标题'
  return uslice(redactSecrets(clean), 160)
}

async function verifyDirectory(dir) {
  const meta = await lstat(dir)
  if (!meta.isDirectory() || await realpath(dir) !== dir || (meta.mode & 0o022) !== 0 || meta.uid !== process.getuid()) {
    throw contractError('PERMISSION_DENIED')
  }
}

async function readDescriptor(root, port) {
  const dir = join(root, String(port)), path = join(dir, FILE)
  await verifyDirectory(root)
  await verifyDirectory(dir)
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const meta = await file.stat()
    if (!meta.isFile() || meta.size > 4096 || (meta.mode & 0o022) !== 0 || meta.uid !== process.getuid() ||
        await realpath(dirname(path)) !== dir) throw contractError('PERMISSION_DENIED')
    const body = Buffer.alloc(4097)
    const { bytesRead } = await file.read(body, 0, body.length, 0)
    if (bytesRead > 4096) throw contractError('UNSUPPORTED')
    const record = JSON.parse(body.subarray(0, bytesRead).toString('utf8'))
    if (record?.port !== port || record.host !== String(port) || record.url !== urlOf(port) || !Number.isFinite(record.updatedAt)) {
      throw contractError('UNSUPPORTED')
    }
    // Do not interpret an unrecognized declaration as a legacy HTTP descriptor.
    const transport = !Object.hasOwn(record, 'standaloneFeed') ? 'http' :
      record.standaloneFeed === FILE_FEED ? FILE_FEED : 'unsupported'
    return { path, url: record.url, port, updatedAt: record.updatedAt, transport,
      snapshotPath: transport === FILE_FEED ? join(dir, SNAPSHOT_FILE) : undefined }
  } finally { await file.close() }
}

function offeredPlan(offer) {
  if (offer.transport === 'dsh-sqlite') return sqlitePlan(offer)
  if (offer.transport === FILE_FEED) return { reads: [offer.path, offer.snapshotPath], writes: [], dialogs: [], risks: [
    `只读取已验证的本机 DSH 宿主（端口 ${offer.port}，宿主身份 ${offer.identity}）声明的活动根会话摘要；不会跟随其他宿主。`,
    SNAPSHOT_RISK,
  ] }
  return { reads: [offer.path], writes: [], dialogs: [], risks: [
    `仅访问已验证的回环雷达 ${offer.url}，宿主身份 ${offer.identity}。不会跟随其他宿主或非回环地址。`,
    '只接收明确活动的 DSH 顶层会话，不读取内容或凭据，不承诺等待、终态或内联操作。既有 DSH 服务可能自行维护其雷达缓存与账本。',
    TITLE_RISK,
  ] }
}

function hasFields(value, fields) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key))
}

function isoTime(value) {
  if (typeof value !== 'string') return NaN
  const m = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u.exec(value)
  if (!m) return NaN
  const [, yr, mo, dy] = m.map(Number)
  const calendar = new Date(0)
  calendar.setUTCFullYear(yr, mo - 1, dy)
  return calendar.getUTCFullYear() === yr && calendar.getUTCMonth() === mo - 1 && calendar.getUTCDate() === dy ? Date.parse(value) : NaN
}

async function fileFeedOf(root, pinned, now, signal) {
  const path = pinned.snapshotPath, dir = dirname(path)
  const privateFile = (meta) => meta.isFile() && meta.uid === process.getuid() && (meta.mode & 0o7777) === 0o600
  let file
  try {
    await verifyDirectory(root)
    await verifyDirectory(dir)
    const before = await lstat(path)
    if (!privateFile(before) || before.nlink !== 1) throw contractError('PERMISSION_DENIED')
    if (before.size > LIMIT) throw contractError('UNSUPPORTED')
    signal.throwIfAborted()
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const meta = await file.stat()
    // Publishers rotate this file by rename. Independently validate the opened fd,
    // rather than requiring the original lstat inode to still be at the path.
    if (!privateFile(meta) || meta.nlink > 1 || await realpath(dir) !== dir) throw contractError('PERMISSION_DENIED')
    if (meta.size > LIMIT) throw contractError('UNSUPPORTED')
    const bytes = Buffer.alloc(meta.size + 1)
    let total = 0
    while (total < bytes.length) {
      signal.throwIfAborted()
      const { bytesRead } = await file.read(bytes, total, bytes.length - total, total)
      if (!bytesRead) break
      total += bytesRead
    }
    signal.throwIfAborted()
    const after = await file.stat()
    // Atomic rotation may unlink the already checked fd while we read it.
    if (!privateFile(after) || after.nlink > 1) throw contractError('PERMISSION_DENIED')
    if (total !== meta.size || after.size !== meta.size || after.mtimeMs !== meta.mtimeMs) throw contractError('UNSUPPORTED')
    const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, total)))
    const snapshot = isoTime(body?.generatedAt)
    if (!hasFields(body, ['ok', 'eventModel', 'generatedAt', 'dsh', 'sources', 'items']) || body.ok !== true || body.eventModel !== MODEL ||
        !hasFields(body.dsh, ['port', 'url']) || body.dsh.port !== pinned.port || body.dsh.url !== `http://127.0.0.1:${pinned.port}` ||
        !hasFields(body.sources, ['sessions']) || body.sources.sessions !== 'sessionController' ||
        !Array.isArray(body.items) || body.items.length > MAX_ITEMS || !Number.isFinite(snapshot) || snapshot > now() + 30_000) {
      throw contractError('UNSUPPORTED')
    }
    const ids = new Set()
    for (const row of body.items) {
      if (!hasFields(row, ['kind', 'agent', 'id', 'status', 'runningBy', 'title']) || row.kind !== 'session' || row.agent !== 'dsh' ||
          row.status !== 'running' || !runBy.has(row.runningBy) || typeof row.id !== 'string' || !hexDigest.test(row.id) ||
          typeof row.title !== 'string' || ids.has(row.id)) throw contractError('UNSUPPORTED')
      ids.add(row.id)
    }
    if (now() - snapshot >= DSH_STALE_MS) throw contractError('OFFLINE')
    return { snapshot, items: body.items }
  } catch (error) {
    signal.throwIfAborted()
    if (['ENOENT', 'OFFLINE'].includes(error.code)) throw contractError('OFFLINE')
    if (['EACCES', 'EPERM', 'ELOOP', 'PERMISSION_DENIED'].includes(error.code)) throw contractError('PERMISSION_DENIED')
    throw contractError('UNSUPPORTED')
  } finally { await file?.close() }
}

// The optional completion ledger is neither an activity feed nor a source of
// titles. Only a previously observed root with a matching explicit finish can
// produce a completion. No raw session ID ever leaves this reader.
async function finishedRoots(pinned, previous, current, signal) {
  const dir = dirname(pinned.snapshotPath)
  await verifyDirectory(dir)
  const fd = await open(join(dir, FINISH_FILE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const s = await fd.stat()
    if (!s.isFile() || s.size > LIMIT || s.nlink !== 1 || s.uid !== process.getuid() || (s.mode & 0o022)) return []
    const buf = Buffer.alloc(s.size + 1)
    const { bytesRead } = await fd.read(buf, 0, buf.length, 0)
    const after = await fd.stat()
    if (bytesRead !== s.size || s.mtimeMs !== after.mtimeMs || after.nlink !== 1 || s.ino !== after.ino) return []
    signal.throwIfAborted()
    const { finished, finishedAt, running } = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(buf.subarray(0, bytesRead)))
    if (![finished, finishedAt, running].every(v => v && typeof v === 'object' && !Array.isArray(v))) return []
    const ended = []
    for (const [raw, stamp] of Object.entries(finished)) {
      if (!/^[\w.:-]{1,256}$/u.test(raw) || !Number.isSafeInteger(stamp) || stamp !== finishedAt[raw] ||
          Object.hasOwn(running, raw) || stamp > current.snapshot || stamp <= previous.snapshot) continue
      const hash = createHash('sha256').update(raw).digest('hex')
      if (!previous.roots.has(hash) || current.items.some(r => r.id === hash)) continue
      ended.push({ sessionId: previous.roots.get(hash), finishedAt: stamp, key: hash })
    }
    return ended
  } finally { await fd.close() }
}

export function parseListenerPids(stdout) {
  const pids = new Set()
  for (const raw of String(stdout ?? '').split('\n')) {
    const row = raw.trim()
    if (!row.startsWith('p')) continue // lsof -Fp also emits f/t/n field rows; only p rows carry PIDs.
    const pid = row.slice(1)
    if (!/^[1-9]\d*$/u.test(pid)) return null
    pids.add(pid)
  }
  return pids.size === 1 ? [...pids][0] : null
}

async function inspectListener(port, signal) {
  const options = { signal, timeout: 1200, maxBuffer: 8192, env: { LC_ALL: 'C' } }
  let output
  try {
    output = await exec('/usr/sbin/lsof', ['-nP', '-iTCP@127.0.0.1:' + port, '-sTCP:LISTEN', '-Fp'], options)
  } catch (error) {
    signal.throwIfAborted()
    // lsof -Fp: exit 1 plus no diagnostics or field output is the no-match case.
    // Ambiguous output, process/permission failures, and timeout are not evidence of zero listeners.
    if (error.code === 1 && error.stdout === '' && error.stderr === '') return { noListener: true }
    throw contractError(error.killed || error.code === 'ETIMEDOUT' ? 'TIMEOUT' : 'UNSUPPORTED')
  }
  if (output.stderr) return null
  const pid = parseListenerPids(output.stdout)
  if (pid === null) return null
  const { stdout: ps, stderr } = await exec('/bin/ps', ['-p', pid, '-o', 'uid=', '-o', 'lstart=', '-o', 'comm='], options)
  if (stderr) return null
  const info = /^(\d+)\s+(\S+\s+\S+\s+\d+\s+\d\d:\d\d:\d\d\s+\d+)\s+(.*)$/u.exec(ps.trim())
  if (!info || Number(info[1]) !== process.getuid() || !APPS.some(app => info[3] === join(app, 'Contents', 'MacOS', 'DeepSeek Harness'))) return null
  return { pid, identity: digest([pid, info[2], info[3]]) }
}

async function detectInstalled(signal) {
  for (const app of APPS) {
    try { if (!(await lstat(app)).isDirectory()) continue }
    catch (error) { if (error.code === 'ENOENT') continue; throw error }
    const { stdout } = await exec('/usr/libexec/PlistBuddy', ['-c', 'Print CFBundleShortVersionString', join(app, 'Contents', 'Info.plist')],
      { signal, timeout: 1200, maxBuffer: 4096 })
    const { stdout: ps } = await exec('/bin/ps', ['-axo', 'comm='], { signal, timeout: 1200, maxBuffer: 512 * 1024 })
    const executable = join(app, 'Contents', 'MacOS', 'DeepSeek Harness')
    return { installed: true, version: stdout.trim(), running: ps.split('\n').some(line => line.trim() === executable) }
  }
  return { installed: false, running: false }
}

async function feedOf(res, port, now) {
  if ([401, 403].includes(res.status)) throw contractError('PERMISSION_DENIED')
  if (res.status !== 200 || !/^application\/json(?:;|$)/iu.test(res.headers.get('content-type') ?? '') || !res.body ||
      Number(res.headers.get('content-length')) > LIMIT) throw contractError('UNSUPPORTED')
  const chunks = []
  let total = 0
  for await (const chunk of res.body) {
    total += chunk.length
    if (total > LIMIT) throw contractError('UNSUPPORTED')
    chunks.push(chunk)
  }
  let body
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw contractError('UNSUPPORTED') }
  const snapshot = Date.parse(body?.generatedAt)
  if (body?.ok !== true || body.dsh?.port !== port || body.dsh.url !== `http://127.0.0.1:${port}` || body.eventModel !== MODEL ||
      body.sources?.sessions !== 'sessionController' || !Array.isArray(body.items) || body.items.length > MAX_ITEMS ||
      !Number.isFinite(snapshot) || Math.abs(now - snapshot) > 30_000) throw contractError('UNSUPPORTED')
  return { snapshot, items: body.items }
}

// The HTTP listener may belong to the desktop host child rather than the
// application registered with LaunchServices. Never pick an unrelated app by name.
export async function desktopOwner(listener, signal, lookup = async pid => {
  const { stdout } = await exec('/bin/ps', ['-p', String(pid), '-o', 'uid=', '-o', 'ppid=', '-o', 'comm='],
    {signal, timeout: 700, maxBuffer: 4096})
  const parts = stdout.trim().match(/^([0-9]+)\s+([0-9]+)\s+([^\r\n]+)$/u)
  if (!parts) return null
  return {uid:Number(parts[1]), parent:Number(parts[2]), exe:parts[3]}
}) {
  let pid = Number(listener)
  let executable
  for (let i = 0; i < 4; i++) {
    signal.throwIfAborted()
    if (!Number.isSafeInteger(pid) || pid <= 1) break
    const row = await lookup(pid)
    if (!row || row.uid !== process.getuid() || !APPS.some(bundle => row.exe === join(bundle,'Contents/MacOS/DeepSeek Harness')) ||
        (executable && executable !== row.exe)) break
    executable = row.exe
    if (row.parent === 1) return pid
    pid = row.parent
  }
  throw contractError('OUTCOME_UNKNOWN')
}

async function exchange(pinned, op, ids, signal, checks) {
  const dir = dirname(pinned.snapshotPath), path = join(dir, UI_SOCKET)
  await verifyDirectory(dir)
  const stat = await lstat(path)
  if (!stat.isSocket() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600 || await realpath(path) !== path) throw contractError('PERMISSION_DENIED')
  signal.throwIfAborted()
  const nonce = randomBytes(32).toString('hex')
  return new Promise((resolve, reject) => {
    const socket = createConnection({ path, signal }), timer = setTimeout(() => socket.destroy(contractError('TIMEOUT')), op === 'open' ? 3550 : 1250)
    let data = ''
    socket.setEncoding('utf8')
    socket.once('connect', () => {
      if (!signal.aborted) socket.write(JSON.stringify({ port: pinned.port, nonce, op, ids, checks }) + '\n')
    })
    socket.on('data', chunk => {
      data += chunk
      if (data.length > 262144) socket.destroy(contractError('UNSUPPORTED'))
    })
    socket.once('error', reject)
    socket.once('end', () => {
      try {
        const result = JSON.parse(data)
        if (!signal.aborted && result?.nonce === nonce && result.op === op && result.port === pinned.port) return resolve(result)
      } catch {}
      reject(contractError('OUTCOME_UNKNOWN'))
    })
    socket.once('close', () => { clearTimeout(timer); reject(contractError('OFFLINE')) })
  })
}

function progressRows(rows, ids) {
  const found = new Map()
  if (!Array.isArray(rows) || rows.length > ids.size) return found
  for (const row of rows) {
    if (!ids.has(row?.id) || found.has(row.id)) return new Map()
    let progress
    if (Number.isSafeInteger(row.total) && row.total > 0 && row.total <= 512 &&
        Number.isSafeInteger(row.done) && row.done >= 0 && row.done <= row.total) {
      const current = displayTitle(row.current, row.id)
      progress = { done: row.done, total: row.total, ...(current !== '无标题' && row.done < row.total ? { current } : {}) }
    }
    found.set(row.id, progress)
  }
  return found
}

/** Optional DSH HUD exchange. Config/probes are trusted assembly/fixtures, never worker RPC. */
export function createDshAdapter({ hostsDirectory = ROOT, installedProbe = detectInstalled, listenerProbe = inspectListener,
  sessionsDirectory = hostsDirectory === ROOT ? join(homedir(), '.dsh', 'sessions') : undefined, ownerProbe,
  fetchFeed = fetch, now = Date.now, pollMs = 1500 } = {}) {
  let offered, navigate
  const subscriptions = new Set()
  async function resolve(signal) {
    signal.throwIfAborted()
    let entries
    try { await verifyDirectory(hostsDirectory); entries = await readdir(hostsDirectory, { withFileTypes: true }) }
    catch (error) { if (error.code === 'ENOENT') throw contractError('UNSUPPORTED'); throw error }
    const ports = entries.filter(ent => ent.isDirectory() && /^[1-9]\d{0,4}$/u.test(ent.name) && validPort(Number(ent.name)))
    const descriptors = []
    for (const ent of ports) {
      try { descriptors.push(await readDescriptor(hostsDirectory, Number(ent.name))) }
      catch (error) {
        signal.throwIfAborted()
        if (['EACCES', 'EPERM', 'ELOOP', 'PERMISSION_DENIED'].includes(error.code)) throw error
      }
    }
    if (!descriptors.length) throw contractError('UNSUPPORTED')
    descriptors.sort((a, b) => b.updatedAt - a.updatedAt || b.port - a.port)
    // Newest updatedAt first; a candidate that cannot prove its loopback listener yields to the next.
    // Only one host is ever trusted, and the probe prefix is bounded so stale history cannot stall.
    let noListener = 0
    for (const descriptor of descriptors.slice(0, MAX_PROBES)) {
      if (descriptor.transport === 'unsupported') throw contractError('UNSUPPORTED')
      let peer
      try { peer = await listenerProbe(descriptor.port, signal) }
      catch (error) {
        signal.throwIfAborted()
        if (['EACCES', 'EPERM', 'ELOOP', 'PERMISSION_DENIED'].includes(error.code)) throw error
        if (descriptor.transport === FILE_FEED) throw contractError(error.code === 'TIMEOUT' || error.killed ? 'TIMEOUT' : 'UNSUPPORTED')
        continue
      }
      signal.throwIfAborted()
      if (peer?.noListener === true && peer.identity === undefined) {
        if (descriptor.transport === FILE_FEED) throw contractError('OFFLINE')
        noListener += 1
        continue
      }
      if (peer && !peer.noListener && hexDigest.test(peer.identity)) return { ...descriptor, identity: peer.identity, pid: peer.pid }
      if (descriptor.transport === FILE_FEED) throw contractError('UNSUPPORTED')
    }
    if (noListener && descriptors.length === 1) throw contractError('OFFLINE')
    throw contractError('UNSUPPORTED')
  }
  return {
    id: 'dsh',
    processEvidenceEnabled() { return offered?.transport === 'dsh-sqlite' },
    detect({ signal }) { return installedProbe(signal) },
    async plan({ signal }) {
      offered = undefined
      try { offered = await resolve(signal) }
      catch (error) {
        signal.throwIfAborted()
        if (!sessionsDirectory || !['UNSUPPORTED','OFFLINE'].includes(error.code)) throw error
        try { offered = await sqliteOffer(sessionsDirectory) }
        catch (failure) { throw failure.code === 'ENOENT' ? error : failure }
      }
      return offeredPlan(offered)
    },
    completionPlan() {
      if (offered?.transport !== FILE_FEED) return null
      return { reads: [join(dirname(offered.snapshotPath), FINISH_FILE)], writes: [], dialogs: [], risks: [
        `仅用于当前 DSH 实例 ${offered.identity} 的完成提醒。只读本机任务记录（含会话标识、标题和时间），仅核对刚刚在运行的会话的结束时间。不读对话，不写入 DSH。`] }
    },
    apply(plan, consent, { signal }) {
      signal.throwIfAborted()
      const expected = offered && offeredPlan(offered)
      if (consent?.allow !== true || consent.src !== 'dsh' || !expected ||
          !Object.entries(expected).every(([key, values]) => Array.isArray(plan?.[key]) && plan[key].length === values.length &&
            values.every((value, index) => plan[key][index] === value))) {
        throw contractError('NOT_AUTHORIZED')
      }
      return []
    },
    navigationPlan() {
      if (offered?.transport !== FILE_FEED) return null
      return { reads: [join(dirname(offered.snapshotPath), UI_SOCKET)], writes: [], dialogs: [], risks: [
        `仅连接本机 DSH 实例 ${offered.identity} 的可选连接器。读取团队完成数与当前步骤，明确点击时请求切换会话并核对主视图。另在已授权完成提醒时核对前台选中与加载状态，用于撤下对应轮次提醒。断开即撤销。不读对话，不发送消息。`] }
    },
    capabilities() { return offered?.transport === FILE_FEED ? ['resume'] : [] },
    invoke(action, ref, { signal }) {
      if (action !== 'resume' || !navigate) throw contractError('ACTION_UNAVAILABLE')
      return navigate(ref, signal)
    },
    revoke() {
      offered = undefined
      for (const close of subscriptions) close()
    },
    async subscribe(cursor, emit, ctx) {
      const { signal } = ctx
      // Runtime reaches subscribe only after an explicit apply or an exact persisted read/risk scope match.
      const pinned = offered
      if (!pinned) throw contractError('NOT_AUTHORIZED')
      if (pinned.transport === 'dsh-sqlite') return subscribeSqlite(pinned,emit,ctx,{ownerProbe,now,pollMs,subscriptions,displayTitle})
      const stop = new AbortController()
      let stopped = false, timer, pending = Promise.resolve(), lastSnapshot = cursor?.identity === pinned.identity &&
        (cursor.transport ?? 'http') === pinned.transport && Number.isFinite(cursor.snapshot) ? cursor.snapshot : -Infinity
      let baseline = true
      let previous, retry
      const targets = new Map()
      const allowed = () => active() && ctx.navigationEnabled?.() === true
      const active = () => !stopped && !signal.aborted
      const close = () => {
        stopped = true
        if (navigate === openTarget) navigate = undefined
        targets.clear()
        clearTimeout(timer)
        subscriptions.delete(close)
        signal.removeEventListener('abort', close)
        stop.abort(contractError('STOPPED'))
      }
      async function recheck(requestSignal) {
        let current, peer
        try {
          current = await readDescriptor(hostsDirectory, pinned.port)
          peer = await listenerProbe(current.port, requestSignal)
          requestSignal.throwIfAborted()
        } catch (error) {
          if (['EACCES', 'EPERM', 'ELOOP', 'PERMISSION_DENIED'].includes(error.code)) throw contractError('PERMISSION_DENIED')
          signal.throwIfAborted()
          if (error.code === 'TIMEOUT' || error.killed || requestSignal.aborted) throw contractError('TIMEOUT')
          if (error.code === 'ENOENT') throw contractError('OFFLINE')
          throw contractError('UNSUPPORTED')
        }
        if (peer?.noListener === true && peer.identity === undefined) throw contractError('OFFLINE')
        if (!peer || peer.noListener || !hexDigest.test(peer.identity)) throw contractError('UNSUPPORTED')
        if (current.transport === 'unsupported') throw contractError('UNSUPPORTED')
        if (peer.identity !== pinned.identity || current.transport !== pinned.transport) throw contractError('NOT_AUTHORIZED')
      }
      async function openTarget(ref, invocation) {
        const target = targets.get(ref)
        if (!allowed() || !target || target.until <= now()) throw contractError('ACTION_UNAVAILABLE')
        const request = AbortSignal.any([invocation, signal, stop.signal])
        await recheck(request)
        const fresh = await fileFeedOf(hostsDirectory, pinned, now, request)
        const running = fresh.items.some(r => r.id === target.key)
        if (!allowed() || targets.get(ref) !== target || target.finished === running || fresh.snapshot < lastSnapshot || target.until <= now()) throw contractError('ACTION_UNAVAILABLE')
        const result = await exchange(pinned, 'open', [target.key], request).catch(() => { throw contractError('OUTCOME_UNKNOWN') })
        if (!allowed() || result.selected !== target.key) throw contractError('OUTCOME_UNKNOWN')
        await recheck(request)
        const pid = listenerProbe === inspectListener ? await desktopOwner(pinned.pid, request) : Number(pinned.pid)
        if (!allowed() || request.aborted) throw contractError('OUTCOME_UNKNOWN')
        return { selected: true, pid }
      }
      if (pinned.transport === FILE_FEED) navigate = openTarget
      async function read() {
        const requestSignal = AbortSignal.any([signal, stop.signal, AbortSignal.timeout(2800)])
        await recheck(requestSignal)
        if (pinned.transport === FILE_FEED) {
          try {
            const body = await fileFeedOf(hostsDirectory, pinned, now, requestSignal)
            if (retry && (body.snapshot !== lastSnapshot || digest(body.items) !== retry.signature)) retry = undefined
            if (ctx.completionsEnabled?.()) {
              // Remove missing roots immediately. Keep only the previous sample's
              // unmatched IDs for two reads of this exact, still-fresh snapshot.
              if (previous?.roots.size && body.snapshot > previous.snapshot) {
                const roots = new Map(previous.roots)
                for (const item of body.items) roots.delete(item.id)
                if (roots.size) retry = { roots, snapshot: previous.snapshot, signature: digest(body.items), remaining: 2 }
              }
              if (retry) {
                const repeated = body.snapshot === lastSnapshot
                body.finished = await finishedRoots(pinned, retry, body, requestSignal).catch(() => [])
                if (repeated && body.finished.length) {
                  const check = await fileFeedOf(hostsDirectory, pinned, now, requestSignal)
                  if (check.snapshot !== body.snapshot || digest(check.items) !== retry.signature) {
                    retry = undefined
                    body.finished = []
                  }
                }
                if (retry) {
                  const matched = new Set(body.finished.map(row => row.sessionId))
                  for (const [key, id] of retry.roots) if (matched.has(id)) retry.roots.delete(key)
                  if (!retry.roots.size || (repeated && --retry.remaining === 0)) retry = undefined
                }
              }
            }
            if (allowed() && body.snapshot > lastSnapshot) {
              const ids = new Set(body.items.map(row => row.id))
              for (const t of targets.values()) if (t.finished && t.until > now() && ids.size < MAX_ITEMS) ids.add(t.key)
              if (ids.size) {
                try {
                  const checks = []
                  if (ctx.completionsEnabled?.() && ctx.observeSelection) for (const t of targets.values()) {
                    if (t.finished && !t.viewed && t.until > now() && ids.has(t.key) && !body.items.some(r => r.id === t.key)) {
                      checks.push({ id:t.key, finishedAt:t.finishedAt })
                    }
                  }
                  // Keep each request below the bounded v1 socket frame size.
                  const count = Math.max(0,Math.floor((19000 - ids.size * 67) / 110))
                  const requested = checks.slice(0,count)
                  const after = now()
                  const result = await exchange(pinned, 'progress', [...ids], requestSignal, requested.length ? requested : undefined)
                  if (allowed()) body.matched = progressRows(result.rows, ids)
                  const seen = result.seen
                  if (seen && requested.some(c => c.id === seen.id && c.finishedAt === seen.finishedAt) &&
                      Number.isSafeInteger(seen.observedAt) && seen.observedAt >= after && seen.observedAt <= now() &&
                      seen.observedAt > seen.finishedAt) body.seen = seen
                } catch { /* Optional UI failure cannot erase the activity feed. */ }
              }
            }
            await recheck(requestSignal)
            if (body.snapshot < lastSnapshot) throw contractError('UNSUPPORTED')
            if (now() - body.snapshot >= DSH_STALE_MS) throw contractError('OFFLINE')
            return body
          } catch (error) {
            signal.throwIfAborted()
            stop.signal.throwIfAborted()
            if (requestSignal.aborted) throw contractError('TIMEOUT')
            throw error
          }
        }
        let response
        try {
          response = await fetchFeed(pinned.url, { signal: requestSignal, method: 'GET', redirect: 'manual',
            credentials: 'omit', cache: 'no-store', headers: { accept: 'application/json' } })
        } catch (error) {
          signal.throwIfAborted()
          if (requestSignal.aborted) throw contractError('TIMEOUT')
          // A generic fetch error is not evidence of an outage. If the peer went
          // away between validation and GET, a new listener check can prove it.
          await recheck(requestSignal)
          throw contractError('ADAPTER_ERROR')
        }
        if (response.status >= 300 && response.status < 400) {
          await response.body?.cancel()
          throw contractError('UNSUPPORTED')
        }
        let body
        try { body = await feedOf(response, pinned.port, now()) }
        catch (error) {
          signal.throwIfAborted()
          if (requestSignal.aborted) throw contractError('TIMEOUT')
          throw error
        }
        await recheck(requestSignal)
        return body
      }
      function deliver({ snapshot, items, finished, matched, seen }) {
        if (!active() || snapshot < lastSnapshot || (snapshot === lastSnapshot && !(baseline && pinned.transport === FILE_FEED) && !finished?.length)) return
        const ids = new Set()
        const events = []
        const complete = pinned.transport === FILE_FEED
        const metadata = { replay: baseline, cursor: { identity: pinned.identity, snapshot, ...(complete ? { transport: FILE_FEED } : {}) } }
        for (const row of items) {
          if (row?.kind !== 'session' || row.agent !== 'dsh' || row.status !== 'running' || !runBy.has(row.runningBy) ||
              row.parentId || row.parentSession || row.parentSessionId || typeof row.id !== 'string' ||
              !/^[\w.:-]{1,256}$/u.test(row.id) || ids.has(row.id)) continue
          ids.add(row.id)
          const sessionId = digest(pinned.transport === FILE_FEED ? [pinned.identity, FILE_FEED, row.id] : [pinned.identity, row.id])
          const located = allowed() && matched?.has(row.id)
          // Running is labeled by the documented top-level sessionController view; there is no terminal signal.
          events.push({ kind: 'session', state: 'running', root: true, sessionId, ts: snapshot, runningBy: row.runningBy,
            ...(located ? { actions: ['resume'], progress: matched.get(row.id) } : {}),
            title: displayTitle(row.title, row.id), eventId: digest([sessionId, snapshot]) })
        }
        if (complete && ctx.replaceActiveRoots) {
          if (snapshot > lastSnapshot) {
            for (const [ref, target] of targets) {
              if (target.finished ? target.until <= now() || ids.has(target.key) : !ids.has(target.key)) targets.delete(ref)
            }
            for (const [i, event] of events.entries()) {
              if (!event.actions) { targets.delete(event.sessionId); continue }
              const old = targets.get(event.sessionId)
              if (old) old.until = snapshot + DSH_STALE_MS
              else targets.set(event.sessionId, { key: items[i].id, finished: false, until: snapshot + DSH_STALE_MS })
            }
          }
          if (allowed() && ctx.completionsEnabled?.()) for (const item of finished ?? []) {
            if (item.key) targets.set(item.sessionId, { key: item.key, finished: true, finishedAt:item.finishedAt, until: item.finishedAt + 1800000 })
          }
          if (finished?.length && ctx.completionsEnabled?.()) metadata.finished = finished
          if (retry) metadata.trackMissing = true
          if (events.length !== items.length || !ctx.replaceActiveRoots(events, metadata)) throw contractError('ADAPTER_ERROR')
          if (seen && allowed() && ctx.completionsEnabled?.()) for (const [sessionId,t] of targets) {
            if (t.finished && t.key === seen.id && t.finishedAt === seen.finishedAt && !ids.has(t.key) && t.until > now()) {
              t.viewed = ctx.observeSelection?.({sessionId, finishedAt:t.finishedAt, observedAt:seen.observedAt,
                foreground:true, selected:true, loaded:true}) === true
            }
          }
          previous = { snapshot, roots: new Map(items.map((r, i) => [r.id, events[i].sessionId])) }
        } else {
          // Legacy HTTP and standalone event-only consumers do not support withdrawal.
          for (const event of events) if (emit(event, metadata) === false) throw contractError('ADAPTER_ERROR')
        }
        baseline = false
        lastSnapshot = snapshot
      }
      let probeRetry = false
      function schedule() {
        if (!active()) return
        timer = setTimeout(() => {
          pending = read().then(deliver).then(() => { probeRetry = false; schedule() }, (error) => {
            // Recheck the exact same peer once. No synthetic heartbeat or extension
            // of the accepted snapshot; never retry a failed identity check here.
            if (active() && pinned.transport === FILE_FEED && !probeRetry && error?.code === 'TIMEOUT' &&
                now() - lastSnapshot < DSH_STALE_MS - 3000) {
              probeRetry = true
              schedule()
              return
            }
            const report = active()
            close()
            if (report) ctx.disconnect(['OFFLINE', 'UNSUPPORTED', 'PERMISSION_DENIED', 'NOT_AUTHORIZED', 'TIMEOUT'].includes(error?.code) ? error.code : 'ADAPTER_ERROR')
          })
        }, probeRetry || retry ? Math.min(100, pollMs) : pollMs)
      }
      subscriptions.add(close)
      signal.addEventListener('abort', close, { once: true })
      try { deliver(await read()); schedule() }
      catch (error) { close(); throw error }
      return { async unsubscribe() { close(); await pending } }
    },
  }
}
