import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { contractError } from '../contract.js'

const exec = promisify(execFile)
const ROOT = join(homedir(), '.dsh', 'agent-bridge', 'hosts')
const APPS = ['/Applications/DeepSeek Harness.app', join(homedir(), 'Applications', 'DeepSeek Harness.app')]
const FILE = 'radar-url.json'
const MODEL = '1.0.0'
const LIMIT = 1_048_576
const MAX_ITEMS = 256 // no more than the runtime's pre-subscribe event budget
// One live host is trusted at a time. Stale host directories are ordered by updatedAt and only a
// bounded prefix is probed, so a long history of ports can never veto the active one by count alone.
const MAX_PROBES = 8
// Integration should set ttlBySource.dsh.staleMs accordingly. A missing row can be omitted/truncated;
// only the Core inactivity policy may age it out, never a synthetic completion.
export const DSH_STALE_MS = 20_000
const urlOf = (port) => `http://127.0.0.1:${port}/x-radar/radar`
const digest = (values) => createHash('sha256').update(JSON.stringify(values)).digest('hex')
const validPort = (value) => Number.isSafeInteger(value) && value > 0 && value <= 65535
const runBy = new Set(['turn', 'team', 'job', 'children'])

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
    const record = JSON.parse(body.subarray(0, bytesRead).toString('utf8'))
    if (record?.port !== port || record.host !== String(port) || record.url !== urlOf(port) || !Number.isFinite(record.updatedAt)) {
      throw contractError('UNSUPPORTED')
    }
    return { path, url: record.url, port, updatedAt: record.updatedAt }
  } finally { await file.close() }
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
    throw contractError('UNSUPPORTED')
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

/** Read-only optional DSH HUD exchange. Config/probes are trusted assembly/fixtures, never worker RPC. */
export function createDshAdapter({ hostsDirectory = ROOT, installedProbe = detectInstalled, listenerProbe = inspectListener,
  fetchFeed = fetch, now = Date.now, pollMs = 3500 } = {}) {
  let offered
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
      let peer
      try { peer = await listenerProbe(descriptor.port, signal) }
      catch (error) {
        signal.throwIfAborted()
        if (['EACCES', 'EPERM', 'ELOOP', 'PERMISSION_DENIED'].includes(error.code)) throw error
        continue
      }
      signal.throwIfAborted()
      if (peer?.noListener === true && peer.identity === undefined) { noListener += 1; continue }
      if (peer && !peer.noListener && /^[a-f\d]{64}$/u.test(peer.identity)) return { ...descriptor, identity: peer.identity }
    }
    if (noListener && descriptors.length === 1) throw contractError('OFFLINE')
    throw contractError('UNSUPPORTED')
  }
  return {
    id: 'dsh',
    detect({ signal }) { return installedProbe(signal) },
    async plan({ signal }) {
      offered = await resolve(signal)
      return { reads: [offered.path], writes: [], dialogs: [], risks: [
        `仅访问已验证的回环雷达 ${offered.url}，宿主身份 ${offered.identity}。不会跟随其他宿主或非回环地址。`,
        '只接收明确活动的 DSH 顶层会话，不读取内容或凭据，不承诺等待、终态或内联操作。既有 DSH 服务可能自行维护其雷达缓存与账本。',
      ] }
    },
    apply(plan, consent, { signal }) {
      signal.throwIfAborted()
      if (consent?.allow !== true || consent.src !== 'dsh' || !offered || plan.reads[0] !== offered.path || plan.writes.length) {
        throw contractError('NOT_AUTHORIZED')
      }
      return []
    },
    capabilities() { return [] },
    invoke() { throw contractError('ACTION_UNAVAILABLE') },
    revoke() { offered = undefined },
    async subscribe(cursor, emit, ctx) {
      const { signal } = ctx
      const pinned = offered
      if (!pinned) throw contractError('NOT_AUTHORIZED')
      let stopped = false, timer, pending = Promise.resolve(), lastSnapshot = cursor?.identity === pinned.identity ? cursor.snapshot : -Infinity
      let baseline = true
      const active = () => !stopped && !signal.aborted
      const close = () => { stopped = true; clearTimeout(timer) }
      async function recheck(requestSignal) {
        let current, peer
        try {
          current = await readDescriptor(hostsDirectory, pinned.port)
          peer = await listenerProbe(current.port, requestSignal)
          requestSignal.throwIfAborted()
        } catch (error) {
          if (['EACCES', 'EPERM', 'ELOOP', 'PERMISSION_DENIED'].includes(error.code)) throw contractError('PERMISSION_DENIED')
          signal.throwIfAborted()
          throw contractError('UNSUPPORTED')
        }
        if (peer?.noListener === true && peer.identity === undefined) throw contractError('OFFLINE')
        if (!peer || peer.noListener || !/^[a-f\d]{64}$/u.test(peer.identity)) throw contractError('UNSUPPORTED')
        if (peer.identity !== pinned.identity) throw contractError('NOT_AUTHORIZED')
      }
      async function read() {
        const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(2800)])
        await recheck(requestSignal)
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
      function deliver({ snapshot, items }) {
        if (!active() || snapshot <= lastSnapshot) return
        const ids = new Set()
        for (const row of items) {
          if (row?.kind !== 'session' || row.agent !== 'dsh' || row.status !== 'running' || !runBy.has(row.runningBy) ||
              row.parentId || row.parentSession || row.parentSessionId || typeof row.id !== 'string' ||
              !/^[\w.:-]{1,256}$/u.test(row.id) || ids.has(row.id)) continue
          ids.add(row.id)
          const sessionId = digest([pinned.identity, row.id])
          // Running is labeled by the documented top-level sessionController view; there is no terminal signal.
          emit({ kind: 'session', state: 'running', root: true, sessionId, ts: snapshot,
            title: 'DSH 进行中的会话', eventId: digest([sessionId, snapshot]) },
          { replay: baseline, cursor: { identity: pinned.identity, snapshot } })
        }
        baseline = false
        lastSnapshot = snapshot
      }
      function schedule() {
        if (!active()) return
        timer = setTimeout(() => {
          pending = read().then(deliver).then(schedule, (error) => {
            close()
            if (!signal.aborted) ctx.disconnect(['OFFLINE', 'UNSUPPORTED', 'PERMISSION_DENIED', 'NOT_AUTHORIZED', 'TIMEOUT'].includes(error?.code) ? error.code : 'ADAPTER_ERROR')
          })
        }, pollMs)
      }
      signal.addEventListener('abort', close, { once: true })
      try { deliver(await read()); schedule() }
      catch (error) { close(); signal.removeEventListener('abort', close); throw error }
      return { async unsubscribe() { close(); signal.removeEventListener('abort', close); await pending } }
    },
  }
}
