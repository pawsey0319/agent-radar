// DSH's optional SQLite persistence provider documents read-only access to these
// two views. Never open a JSONL transcript, projection cache, or browser session.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { contractError } from '../contract.js'

const exec = promisify(execFile)
const digest = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const recent = 20_000
const applications = ['/Applications', join(homedir(), 'Applications')].map(root =>
  join(root, 'DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness'))

async function checked(path, directory = false) {
  const stat = await lstat(path)
  if (stat.uid !== process.getuid() || (stat.mode & 0o022) || await realpath(path) !== path ||
      !(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1)) throw contractError('PERMISSION_DENIED')
  return stat
}

export async function sqliteOffer(root) {
  const dir = join(root, '.segments'), path = join(dir, 'sessions.sqlite')
  await checked(root, true)
  await checked(dir, true)
  const file = await checked(path)
  return { transport: 'dsh-sqlite', root, path, identity: digest(root, file.dev, file.ino, file.birthtimeMs) }
}

export function sqlitePlan({ path, root, identity }) {
  return { reads: [path, path + '-wal', path + '-shm', join(root, '*', '*', 'session.lock')], writes: [], dialogs: [], risks: [
    `只读 DSH 已启用的 SQLite 存储 ${identity} 的会话与事件视图。核对本机 DSH 写入进程、会话锁、主会话标识、工作目录、轮次、时间、完成或失败状态、团队进度与明确命名的标题。标题可能含有私人信息。`,
    '仅跟踪接入后的新活动。未确认执行、等待工具或结果未知时不计数。不读取对话正文、工具参数或登录凭据，不改动宿主。此通道不支持定位会话或同步已读。',
  ] }
}

// Match the current uid, full executable path, start time, and the *same* PID's
// open database and per-session writer handle. A leftover session.lock is inert.
export async function sqliteOwner(path, locks, signal) {
  const options = { signal, timeout: 1000, maxBuffer: 128 * 1024, env: { LC_ALL: 'C' } }
  async function holders(files, pid) {
    try {
      const args = ['-nP', ...(pid ? ['-a', '-p', pid] : []), '-Fpn', '--', ...files]
      const { stdout, stderr } = await exec('/usr/sbin/lsof', args, options)
      if (stderr) throw contractError('UNSUPPORTED')
      return stdout.split('\n')
    } catch (error) {
      signal.throwIfAborted()
      // macOS lsof returns 1 even with partial matches if a listed session
      // no longer holds its lock. Keep the positive matches from this PID.
      if (error.code === 1 && !error.stderr && (pid || !error.stdout)) return (error.stdout ?? '').split('\n')
      throw contractError(error.killed ? 'TIMEOUT' : 'UNSUPPORTED')
    }
  }
  const candidates = new Set((await holders([path])).filter(x => /^p[1-9]\d*$/.test(x)).map(x => x.slice(1)))
  if (!candidates.size) throw contractError('OFFLINE')
  if (candidates.size > 16) throw contractError('UNSUPPORTED')
  const { stdout } = await exec('/bin/ps', ['-p', [...candidates].join(','), '-o', 'pid=,uid=,lstart=,comm='], options)
  const owners = stdout.split('\n').map(line => /^(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+\d\d:\d\d:\d\d\s+\d+)\s+(.+)$/.exec(line.trim()))
    .filter(m => m && candidates.has(m[1]) && Number(m[2]) === process.getuid() && applications.includes(m[4]))
  if (owners.length !== 1) throw contractError(owners.length ? 'CONFLICT' : 'OFFLINE')
  const [, pid, , start, app] = owners[0]
  const names = new Set((await holders([path, ...locks], pid)).filter(x => x.startsWith('n')).map(x => x.slice(1)))
  if (!names.has(path) || !Number.isFinite(Date.parse(start))) throw contractError('OFFLINE')
  return { id: digest(pid, start, app), since: Date.parse(start), names }
}

// Public artifact layout. Restrict session IDs to literal path-safe segments.
function lockFor(root, { session_id: id, cwd }) {
  if (!/^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,199}$/.test(id) || (cwd != null && typeof cwd !== 'string')) return
  const slug = cwd?.replace(/[/\\:]+/g, '-').replace(/[^a-zA-Z0-9._-]/g, c => '~' + c.charCodeAt(0).toString(16).toUpperCase().padStart(4,'0')).replace(/^-+/, '') || 'root'
  return join(root, cwd == null ? '_no-cwd' : `--${slug.slice(0,251)}--`, id, 'session.lock')
}

// Never SELECT a whole data column. DSH codec 1 is compressed and not suitable
// for field projection. Do not decode the payload to obtain a missing field.
const fields = `SELECT seq, time, type,
  CASE WHEN codec=0 AND type IN ('turn/start','step/start','turn/end') THEN data ->> 'turn' END AS turn,
  CASE WHEN codec=0 AND type='turn/end' THEN data ->> '$.reason.kind' END AS reason,
  CASE WHEN codec=0 AND type='session/title' AND data ->> '$.source.kind' IN ('user','provider') THEN substr(data ->> 'title',1,256) END AS title,
  CASE WHEN codec=0 AND type='team/task' AND data ->> 'version'=2 THEN data ->> 'teamId' END AS team,
  CASE WHEN codec=0 AND type='team/task' THEN data ->> '$.task.id' END AS task,
  CASE WHEN codec=0 AND type='team/task' THEN data ->> '$.task.status' END AS status
  FROM session_events WHERE session_id=? AND seq>=?
  AND type IN ('turn/start','step/start','turn/end','session/title','team/task','tool/call','approval/asked','step/end')
  ORDER BY seq LIMIT 2049`

function sample(DatabaseSync, path, now, previous) {
  const db = new DatabaseSync(path, {readOnly:true, allowExtension:false})
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=25; BEGIN')
    if (db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='view' AND name IN ('session_summary','session_events')").get().n !== 2) throw contractError('UNSUPPORTED')
    // A silent open turn remains tied to its own writer, never to the age of
    // some other session. Rechecking ownership does not emit a heartbeat.
    const tracked = [...previous].filter(([,state]) => state.turn != null).map(([id]) => id)
    const sessions = db.prepare(`SELECT session_id, created_at, cwd, event_count, last_event_time
      FROM session_summary WHERE parent_session IS NULL AND origin IS NULL AND inherited_count=0
      AND (last_event_time>=? OR session_id IN (${tracked.map(()=>'?').join(',')}))
      ORDER BY last_event_time DESC LIMIT 65`).all(now - recent, ...tracked)
    if (sessions.length > 64) throw contractError('CONFLICT')
    const query = db.prepare(fields)
    return sessions.map(row => {
      const prev = previous.get(row.session_id)
      if (prev && (prev.created !== row.created_at || row.event_count < prev.count)) throw contractError('CONFIG_DRIFT')
      if (row.last_event_time > now + 1000 || !Number.isSafeInteger(row.event_count)) throw contractError('UNSUPPORTED')
      const events = row.event_count === prev?.count ? [] : query.all(row.session_id, prev?.count ?? Math.max(0,row.event_count - 2048))
      if (events.length > 2048) throw contractError('CONFLICT')
      return { row, events }
    })
  } finally { db.close() }
}

export async function subscribeSqlite(offer, emit, ctx, { ownerProbe = sqliteOwner, now, pollMs, subscriptions, displayTitle }) {
  const { DatabaseSync } = await import('node:sqlite')
  const { root, path, identity } = offer
  const stop = new AbortController(), signal = AbortSignal.any([stop.signal, ctx.signal])
  let peer, timer, pending, baseline = true, priorSample = 0
  const previous = new Map(), since = now()
  const close = () => {
    stop.abort()
    clearTimeout(timer)
    subscriptions.delete(close)
    ctx.signal.removeEventListener('abort',close)
    previous.clear()
  }
  async function validate() {
    signal.throwIfAborted()
    if ((await sqliteOffer(root)).identity !== identity) throw contractError('NOT_AUTHORIZED')
    // Require the live WAL pair. Even a read-only SQLite connection must not
    // create absent sidecars in the host's directory.
    for (const ext of ['-wal','-shm']) await checked(path + ext)
    signal.throwIfAborted()
  }
  async function poll() {
    await validate()
    const time = now()
    const rows = sample(DatabaseSync, path, time, previous)
    const locks = []
    for (const {row} of rows) {
      const lock = lockFor(root, row)
      if (!lock) continue
      try {
        await checked(dirname(lock),true)
        await checked(lock)
        locks.push(lock)
      } catch (error) { if (error.code !== 'ENOENT') throw error }
    }
    const writer = await ownerProbe(path,locks,signal)
    await validate()
    if (peer && peer !== writer.id) throw contractError('OFFLINE')
    peer = writer.id
    const instanceId = digest(identity,peer), alive = new Set()
    for (const {row, events} of rows) {
      const id = row.session_id, lock = lockFor(root,row)
      if (!lock || !locks.includes(lock) || !writer.names.has(lock)) continue
      alive.add(id)
      const known = previous.has(id)
      const state = previous.get(id) ?? { sessionId:digest(instanceId,id,row.created_at), created:row.created_at,
        tasks:new Map(), incomplete:row.event_count > 2048 }
      previous.set(id,state)
      state.count = row.event_count
      for (const e of events) {
        if (!Number.isSafeInteger(e.time) || e.time > time + 1000) throw contractError('UNSUPPORTED')
        const live = !baseline && e.time >= Math.max(since,writer.since,time-recent) && (known || e.time > priorSample)
        if (e.type === 'session/title') state.title = displayTitle(e.title,id)
        if (e.type === 'team/task') {
          if (!e.team || !e.task || !['completed','deleted','pending','in_progress'].includes(e.status) || (state.team && state.team !== e.team)) state.incomplete = true
          else if (state.tasks.size <= 512) {
            state.team = e.team
            if (e.status === 'deleted') state.tasks.delete(e.task)
            else state.tasks.set(e.task,e.status)
          }
        }
        if (e.type === 'turn/start') {
          state.turn = e.turn
          state.epochId = digest(state.sessionId,e.turn,e.seq)
          state.running = false
          state.started = false
        }
        if (!Number.isSafeInteger(state.turn) || state.turn < 1) continue
        if (e.type === 'turn/end' && (!live || !Number.isSafeInteger(e.turn) || e.turn < 1)) {
          // A known different turn cannot affect the current one. An opaque end
          // makes the current writer lock insufficient proof, but proves no outcome.
          if (Number.isSafeInteger(e.turn) && e.turn >= 1 && e.turn !== state.turn) continue
          state.turn = undefined
          if (state.running) {
            const ts = Math.max(e.time, state.emittedAt)
            if (emit({kind:'session',root:true,state:'unknown',sessionId:state.sessionId,instanceId,
              epochId:state.epochId,ts,seq:e.seq,eventId:digest(state.sessionId,e.seq)},{replay:false}) === false) throw contractError('ADAPTER_ERROR')
            state.emittedAt = ts
            state.running = false
          }
          continue
        }
        if (!live) continue
        let next
        if (e.type === 'turn/start' || e.type === 'step/start') {
          if (state.turn !== e.turn) continue
          next = 'running'
        } else if (e.type === 'turn/end' && state.turn === e.turn) {
          next = e.reason === 'completed' ? 'done' : e.reason === 'error' ? 'failed' : e.reason === 'aborted' ? 'canceled' : 'unknown'
          state.turn = undefined
        } else if (state.running) next = ['team/task','session/title'].includes(e.type) ? 'running' : 'unknown'
        if (!next || (!state.started && next !== 'running')) continue
        const kind = next === 'running' && !state.started ? 'turn-start' : 'session'
        state.started = true
        state.running = next === 'running'
        const total = state.tasks.size
        const progress = total && total <= 512 && !state.incomplete ? { total, done:[...state.tasks.values()].filter(s=>s==='completed').length } : undefined
        signal.throwIfAborted()
        if (emit({ kind, root:true, sessionId:state.sessionId, instanceId, epochId:state.epochId, state:next,
          title:state.title ?? '无标题', ts:e.time, seq:e.seq, eventId:digest(state.sessionId,e.seq),
          runningBy:'turn', ...(progress ? { progress } : {}) }, {replay:false}) === false) throw contractError('ADAPTER_ERROR')
        state.emittedAt = e.time
      }
      if (state.running && !signal.aborted && (!state.proof || time - state.proof >= 5000)) {
        if (ctx.observeProcess?.({state:'alive',sessionId:state.sessionId,instanceId,epochId:state.epochId,observedAt:time})) {
          state.proof = time
        }
      }
    }
    for (const [id,state] of previous) if (!alive.has(id)) {
      previous.delete(id)
      if (state.running) emit({kind:'session',root:true,state:'unknown',sessionId:state.sessionId,instanceId,epochId:state.epochId,ts:time},{replay:false})
    }
    priorSample = time
    baseline = false
  }
  function schedule() {
    if (signal.aborted) return
    timer = setTimeout(() => {
      pending = poll().then(schedule,error => {
        if (!signal.aborted) { close(); ctx.disconnect(error.code === 'ENOENT' ? 'OFFLINE' : error.code ?? 'ADAPTER_ERROR') }
      })
    },pollMs)
  }
  ctx.signal.addEventListener('abort',close,{once:true})
  subscriptions.add(close)
  try { await poll(); schedule() } catch (error) {
    close()
    if (error.code === 'ENOENT') throw contractError('OFFLINE')
    if (error.code === 'ERR_SQLITE_ERROR') throw contractError('UNSUPPORTED')
    throw error
  }
  return { async unsubscribe() { close(); await pending } }
}
