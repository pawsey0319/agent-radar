// Stage A storage experiment only. Not exported by radar-core or connected to the product.
import { constants as c } from 'node:fs'
import * as fs from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { setImmediate as yieldLoop } from 'node:timers/promises'

const DAY = 86_400_000, KEYS = 50_000, BATCH = 64, PENDING = 128
const ROW = 40, PAIR = 64, CHECK = 64, FRAME = 104
const CHUNK = 64 * 1024, V1_BYTES = 8 * 1024 * 1024, SOFT = 1024 * 1024, TAIL = 4 * SOFT
const AUTHORITY = 'notifications.v1.json', TEMP = '.notifications.checkpoint.tmp'
const MAGIC = Buffer.from('ARL2CP\r\n'), TX = Buffer.from('ARL2TX\r\n')
const hex = /^[0-9a-f]{64}$/
const hash = (...parts) => { const h = createHash('sha256'); for (const p of parts) h.update(p); return h.digest() }
const occupied = new Set()
const noFollow = c.O_NOFOLLOW | c.O_NONBLOCK
const same = (a, b) => a.dev === b.dev && a.ino === b.ino
const storageError = code => Object.assign(new Error(code), { code })
const check = (ok, code = 'CORRUPT') => { if (!ok) throw storageError(code) }
const positive = n => Number.isSafeInteger(n) && n > 0
const digest = b => b.toString('hex')
const u64 = (b, i) => { const n = Number(b.readBigUInt64LE(i)); check(Number.isSafeInteger(n)); return n }
const set64 = (b, n, i) => { check(Number.isSafeInteger(n) && n >= 0); b.writeBigUInt64LE(BigInt(n), i) }
const absent = async path => { try { return await fs.lstat(path) } catch (e) { if (e.code === 'ENOENT') return null; throw e } }
const kind = e => ['CORRUPT', 'AUTHORITY', 'PERMISSION', 'LOCKED', 'CLOCK', 'CONFLICT'].includes(e?.code) ? e.code
  : ['EACCES', 'EPERM', 'ELOOP'].includes(e?.code) ? 'PERMISSION' : 'IO'
export const isolatedNoticeLimits = Object.freeze({ keys: KEYS, retentionMs: DAY, batch: BATCH, pending: PENDING,
  appendHardBytes: TAIL, compactAtBytes: SOFT, chunkBytes: CHUNK, v1Bytes: V1_BYTES,
  frameBytes: FRAME + PAIR * BATCH, checkpointBytes: CHECK + ROW * KEYS })

// Min-heap keeps hot-path expiry work proportional to actual expired keys, not total keys.
class Index {
  entries = new Map()
  heap = []
  add(key, ts) {
    this.entries.set(key, ts)
    const h = this.heap, item = [key, ts]
    let i = h.length
    h.push(item)
    while (i) {
      const p = (i - 1) >> 1
      if (h[p][1] <= ts) break
      h[i] = h[p]; i = p
    }
    h[i] = item
  }
  prune(now) {
    const cutoff = now - DAY, h = this.heap
    let n = 0
    while (h.length && h[0][1] < cutoff) {
      this.entries.delete(h[0][0]); n++
      const last = h.pop()
      if (!h.length) break
      let i = 0
      while (i * 2 + 1 < h.length) {
        let j = i * 2 + 1
        if (j + 1 < h.length && h[j + 1][1] < h[j][1]) j++
        if (h[j][1] >= last[1]) break
        h[i] = h[j]; i = j
      }
      h[i] = last
    }
    return n
  }
}

function v1(bytes, index) {
  let data
  try { data = JSON.parse(bytes) } catch { throw storageError('CORRUPT') }
  check(data?.version === 1 && data.entries && !Array.isArray(data.entries) && typeof data.entries === 'object')
  for (const [key, ts] of Object.entries(data.entries)) {
    check(index.entries.size < KEYS && hex.test(key) && positive(ts))
    index.add(key, ts)
  }
}

function txPrefix(gen, seq) {
  const prefix = Buffer.alloc(40)
  TX.copy(prefix); set64(prefix, gen, 8); set64(prefix, seq, 16)
  return prefix
}

function readV2(bytes, index) {
  check(bytes.length >= CHECK)
  const gen = u64(bytes, 8), count = bytes.readUInt32LE(24)
  let seq = u64(bytes, 16), end = CHECK + count * ROW
  check(positive(gen) && count <= KEYS && bytes.readUInt32LE(28) === 0 && bytes.length >= end && bytes.length - end <= TAIL)
  const head = bytes.subarray(0, 32), rows = bytes.subarray(CHECK, end)
  check(hash(head, rows).equals(bytes.subarray(32, CHECK)))
  for (let offset = CHECK; offset < end; offset += ROW) {
    const key = digest(bytes.subarray(offset, offset + 32)), ts = u64(bytes, offset + 32)
    check(positive(ts) && !index.entries.has(key)); index.add(key, ts)
  }
  const checkpointBytes = end
  while (end < bytes.length) {
    const rest = bytes.subarray(end), prefix = txPrefix(gen, seq + 1)
    const fixed = Math.min(24, rest.length)
    check(rest.subarray(0, fixed).equals(prefix.subarray(0, fixed)))
    // Only a valid prefix may be torn. A complete structural checksum is checked even
    // when the body is incomplete; a malformed full frame never qualifies for truncation.
    if (rest.length < 28) {
      if (rest.length > 24) check(rest[24] >= 1 && rest[24] <= BATCH && rest.subarray(25).every(x => x === 0))
      break
    }
    const n = rest.readUInt32LE(24)
    check(n > 0 && n <= BATCH)
    prefix.writeUInt32LE(n, 24); prefix.writeUInt32LE(n * PAIR, 28)
    const sized = Math.min(32, rest.length)
    check(rest.subarray(24, sized).equals(prefix.subarray(24, sized)))
    if (rest.length < 40) break
    const ts = u64(rest, 32)
    check(positive(ts))
    const pHash = hash(rest.subarray(0, 40)), hashed = Math.min(72, rest.length)
    check(rest.subarray(40, hashed).equals(pHash.subarray(0, hashed - 40)))
    if (rest.length < FRAME + n * PAIR) break
    const payload = rest.subarray(FRAME, FRAME + n * PAIR)
    check(hash(pHash, payload).equals(rest.subarray(72, FRAME)))
    index.prune(ts)
    check(index.entries.size + n * 2 <= KEYS)
    for (let i = 0; i < payload.length; i += 32) {
      const key = digest(payload.subarray(i, i + 32))
      check(!index.entries.has(key)); index.add(key, ts)
    }
    end += FRAME + payload.length; seq++
  }
  return { gen, seq, end, checkpointBytes }
}

function encodeFrame(gen, seq, pairs, ts) {
  const body = Buffer.alloc(pairs.length * PAIR), prefix = txPrefix(gen, seq)
  prefix.writeUInt32LE(pairs.length, 24); prefix.writeUInt32LE(body.length, 28); set64(prefix, ts, 32)
  let at = 0
  for (const pair of pairs) for (const key of pair) {
    body.write(key, at, 32, 'hex'); at += 32
  }
  const pHash = hash(prefix)
  return Buffer.concat([prefix, pHash, hash(pHash, body), body])
}

/** A process-owned directory and a trusted writer-lock binding are mandatory. The caller
 * invokes the existing native kernel flock from this directory and keeps it through exit.
 * Tests can inject clock/IO edges. No product or arbitrary-path activation is provided. */
export async function openIsolatedNoticeLedger({ directory, acquireWriter, wall = Date.now,
  monotonic = () => performance.now(), fault = async () => {} } = {}) {
  const tempRoot = await fs.realpath(tmpdir())
  check(typeof directory === 'string' && directory === resolve(directory) &&
    dirname(directory) === tempRoot && /^radar-notice-ledger\.[A-Za-z0-9]+$/.test(basename(directory)) &&
    typeof acquireWriter === 'function', 'PERMISSION')
  check(!occupied.has(directory), 'LOCKED')
  const wallStart = wall(), monoStart = monotonic()
  occupied.add(directory)
  const path = join(directory, AUTHORITY), temporary = join(directory, TEMP), uid = process.geteuid()
  const fileOk = st => st?.isFile() && st.uid === uid && st.nlink === 1 && (st.mode & 0o7777) === 0o600
  const dirOk = st => st?.isDirectory() && st.uid === uid && (st.mode & 0o7777) === 0o700
  const index = new Index(), queue = []
  const stats = { frames: 0, appendedBytes: 0, checkpoints: 0, checkpointBytesWritten: 0, syncs: 0,
    shortWrites: 0, peakPending: 0, peakInFlight: 0, rejectedCapacity: 0, rejectedQueue: 0,
    clockSkew: 0, tailRepairs: 0, expired: 0, peakAuthorityBytes: 0, peakCombinedBytes: 0,
    lastCheckpointMs: 0, peakCheckpointMs: 0, writeCalls: 0 }
  const inc = (key, amount = 1) => { stats[key] = Math.min(Number.MAX_SAFE_INTEGER, stats[key] + amount) }
  let dir, dirIdentity, fd, identity, state, failure, phase = 'opening', inFlight, drain, stop, maintenance = false
  let expiredSinceCheckpoint = 0
  let lastTime = wallStart, skew = false
  const clock = () => {
    const w = wall(), mono = monotonic(), anchored = Math.floor(wallStart + mono - monoStart)
    check(positive(w) && positive(anchored) && Number.isFinite(mono) && mono >= monoStart, 'CLOCK')
    const anomaly = Math.abs(w - anchored) > 2_000 || w < lastTime
    if (anomaly && !skew) inc('clockSkew')
    skew = anomaly
    lastTime = Math.max(lastTime, Math.min(w, anchored))
    return lastTime
  }
  const expire = ts => { const n = index.prune(ts); expiredSinceCheckpoint += n; inc('expired', n) }
  async function rootCheck() {
    const current = await fs.lstat(directory)
    check(dirOk(current) && same(current, dirIdentity) && same(await dir.stat(), dirIdentity), 'PERMISSION')
  }
  async function named(handle, name, expected, size) {
    const st = await handle.stat(), onPath = await absent(name)
    check(fileOk(st) && fileOk(onPath), onPath ? 'PERMISSION' : 'AUTHORITY')
    check(same(st, onPath) && (!expected || same(st, expected)) && st.size === onPath.size &&
      (size === undefined || st.size === size), 'AUTHORITY')
    return st
  }
  async function writeAll(handle, buffer, position, label) {
    let at = 0
    while (at < buffer.length) {
      const want = Math.min(buffer.length - at, CHUNK)
      const forced = await fault(`before-${label}-write`, { remaining: want, position: position + at })
      const length = forced === undefined ? want : forced
      check(Number.isInteger(length) && length > 0 && length <= want, 'IO')
      const { bytesWritten } = await handle.write(buffer, at, length, position + at)
      check(bytesWritten > 0 && bytesWritten <= length, 'IO')
      inc('writeCalls')
      if (bytesWritten < want) inc('shortWrites')
      at += bytesWritten
      await fault(`after-${label}-write`, { bytesWritten, written: at, position })
    }
  }
  async function sync(handle, label) {
    await fault(`before-${label}-sync`); await handle.sync(); inc('syncs'); await fault(`after-${label}-sync`)
  }
  function sizes(authority, temporaryBytes = 0) {
    stats.peakAuthorityBytes = Math.max(stats.peakAuthorityBytes, authority)
    stats.peakCombinedBytes = Math.max(stats.peakCombinedBytes, authority + temporaryBytes)
  }
  async function discardPriorTemp() {
    if (!await absent(temporary)) return
    check(fd, 'AUTHORITY')
    const tmp = await fs.open(temporary, c.O_RDONLY | noFollow)
    try {
      await rootCheck(); await named(fd, path, identity); const prior = await named(tmp, temporary)
      check(prior.size <= CHECK + ROW * KEYS, 'CORRUPT')
      await fs.unlink(temporary); await sync(dir, 'cleanup-dir')
    } finally { await tmp.close() }
  }
  async function checkpoint() {
    const start = performance.now()
    const oldSize = state.end, gen = state.gen + 1, seq = state.seq, count = index.entries.size
    const head = Buffer.alloc(CHECK)
    MAGIC.copy(head); set64(head, gen, 8); set64(head, seq, 16); head.writeUInt32LE(count, 24)
    await rootCheck()
    if (fd) await named(fd, path, identity, oldSize)
    else check(!await absent(path), 'AUTHORITY')
    const tmp = await fs.open(temporary, c.O_CREAT | c.O_EXCL | c.O_RDWR | noFollow, 0o600)
    let adopted = false
    try {
      const tmpIdentity = await named(tmp, temporary, undefined, 0)
      const h = createHash('sha256').update(head.subarray(0, 32))
      const rows = Buffer.alloc(Math.floor(CHUNK / ROW) * ROW)
      let used = 0, next = CHECK
      const flush = async () => {
        const block = rows.subarray(0, used)
        h.update(block); await writeAll(tmp, block, next, 'checkpoint'); next += used; used = 0
        sizes(oldSize, next); await yieldLoop()
      }
      for (const [key, ts] of index.entries) {
        rows.write(key, used, 32, 'hex'); set64(rows, ts, used + 32); used += ROW
        if (used === rows.length) await flush()
      }
      if (used) await flush()
      h.digest().copy(head, 32); await writeAll(tmp, head, 0, 'checkpoint'); sizes(oldSize, next)
      await sync(tmp, 'checkpoint')
      await fault('before-rename'); await rootCheck(); await named(tmp, temporary, tmpIdentity, next)
      if (fd) await named(fd, path, identity, oldSize)
      else check(!await absent(path), 'AUTHORITY')
      await fs.rename(temporary, path); await fault('after-rename')
      await sync(dir, 'checkpoint-dir'); await rootCheck(); await named(tmp, path, tmpIdentity, next)
      if (fd) await fd.close()
      fd = tmp; adopted = true; identity = tmpIdentity
      state = { gen, seq, end: next, checkpointBytes: next }
      expiredSinceCheckpoint = 0; inc('checkpoints'); inc('checkpointBytesWritten', next); sizes(next)
      stats.lastCheckpointMs = performance.now() - start
      stats.peakCheckpointMs = Math.max(stats.peakCheckpointMs, stats.lastCheckpointMs)
    } finally { if (!adopted) await tmp.close() }
  }
  async function runBatch(pairs) {
    const before = clock(); expire(before)
    const tail = state.end - state.checkpointBytes
    if (tail >= SOFT || expiredSinceCheckpoint >= 512 || tail + FRAME + pairs.length * PAIR > TAIL) await checkpoint()
    // Stamp the actual append admission, not a queued arrival or the start of compaction.
    const ts = clock(); expire(ts)
    const accepted = [], reserved = new Set(), out = []
    for (const pair of pairs) {
      if (pair.some(k => index.entries.has(k) || reserved.has(k))) out.push('duplicate')
      else if (index.entries.size + reserved.size + 2 > KEYS) { inc('rejectedCapacity'); out.push('capacity') }
      else { for (const k of pair) reserved.add(k); accepted.push(pair); out.push('durable') }
    }
    if (!accepted.length) return out
    const frame = encodeFrame(state.gen, state.seq + 1, accepted, ts)
    check(state.end - state.checkpointBytes + frame.length <= TAIL)
    await rootCheck(); await named(fd, path, identity, state.end)
    await writeAll(fd, frame, state.end, 'append')
    await sync(fd, 'append'); await rootCheck(); await named(fd, path, identity, state.end + frame.length)
    for (const key of reserved) index.add(key, ts)
    state.end += frame.length; state.seq++; inc('frames'); inc('appendedBytes', frame.length); sizes(state.end)
    return out
  }
  const poison = error => { failure = kind(error) }
  function pump() {
    if (drain || maintenance || !queue.length) return
    drain = (async () => {
      while (queue.length && !failure) {
        const job = queue.shift()
        inFlight = job.pairs.length; stats.peakInFlight = Math.max(stats.peakInFlight, inFlight)
        try { job.reply(await runBatch(job.pairs)) }
        catch (error) { poison(error); job.reply(job.pairs.map(() => 'storage')) }
        finally { inFlight = 0 }
      }
      if (failure) while (queue.length) { const job = queue.shift(); job.reply(job.pairs.map(() => 'storage')) }
    })().finally(() => { drain = undefined; pump() })
  }
  function commit(pairs) {
    check(Array.isArray(pairs) && pairs.length > 0 && pairs.length <= BATCH, 'INPUT')
    const owned = []
    for (const pair of pairs) {
      check(Array.isArray(pair) && pair.length === 2 && pair.every(k => typeof k === 'string' && hex.test(k)) &&
        typeof pair[0] === 'string' && typeof pair[1] === 'string' && pair[0] !== pair[1], 'INPUT')
      owned.push([pair[0], pair[1]])
    }
    if (failure || phase !== 'ready') return Promise.resolve(owned.map(() => 'storage'))
    const pending = queue.reduce((n, job) => n + job.pairs.length, 0)
    if (pending + owned.length > PENDING) {
      inc('rejectedQueue', owned.length); return Promise.resolve(owned.map(() => 'queue'))
    }
    return new Promise(reply => { queue.push({ pairs: owned, reply }); stats.peakPending = Math.max(stats.peakPending, pending + owned.length); pump() })
  }
  // Maintenance is exclusive: no second flight, no retries from poisoned memory. Export
  // returns verified v1 bytes only; there is deliberately no production downgrade writer.
  async function maintain(mode) {
    check(phase === 'ready' && !failure && !inFlight && !maintenance && !queue.length, 'CONFLICT')
    const work = (async () => {
      try {
        await rootCheck(); await named(fd, path, identity, state.end)
        if (mode === 'checkpoint') { expire(clock()); await checkpoint(); return }
        // Sample once under maintenance; export a view without pruning the index or writing authority.
        const asOf = clock(), cutoff = asOf - DAY
        const entries = Object.create(null)
        let count = 0
        for (const [key, ts] of index.entries) {
          if (ts < cutoff) continue
          entries[key] = ts; count++
        }
        const bytes = Buffer.from(JSON.stringify({ version: 1, entries }))
        check(bytes.length <= V1_BYTES)
        const proof = new Index(); v1(bytes, proof)
        check(proof.entries.size === count)
        for (const [key, ts] of proof.entries) check(entries[key] === ts)
        return bytes
      } catch (error) { poison(error); throw storageError(failure) }
    })()
    maintenance = work
    try { return await work }
    finally { maintenance = false; pump() }
  }
  async function closeHandles() {
    try { await fd?.close() } finally { try { await dir?.close() } finally { occupied.delete(directory) } }
  }
  try {
    check(positive(wallStart) && Number.isFinite(monoStart), 'CLOCK')
    check(dirOk(await fs.lstat(directory)) && await fs.realpath(directory) === directory, 'PERMISSION')
    dir = await fs.open(directory, c.O_DIRECTORY | c.O_RDONLY | noFollow)
    dirIdentity = await dir.stat(); await rootCheck()
    try { await acquireWriter(directory) } catch (e) { throw storageError(e?.code === 'CONFLICT' ? 'LOCKED' : kind(e)) }
    await rootCheck()
    const existing = await absent(path)
    if (existing) {
      check(fileOk(existing), 'PERMISSION')
      fd = await fs.open(path, c.O_RDWR | noFollow); identity = await named(fd, path, existing)
      const size = identity.size
      check(size > 0 && size <= V1_BYTES); sizes(size)
      const bytes = Buffer.alloc(size)
      let at = 0
      while (at < size) {
        const { bytesRead } = await fd.read(bytes, at, Math.min(CHUNK, size - at), at)
        check(bytesRead > 0); at += bytesRead
      }
      await rootCheck(); await named(fd, path, identity, size)
      const v2 = bytes.subarray(0, MAGIC.length).equals(MAGIC)
      state = v2 ? readV2(bytes, index) : (v1(bytes, index), { gen: 0, seq: 0, end: size })
      await discardPriorTemp()
      if (!v2) await checkpoint()
      else if (state.end !== size) {
        await rootCheck(); await named(fd, path, identity, size)
        await fault('before-tail-truncate'); await fd.truncate(state.end); await sync(fd, 'tail')
        await sync(dir, 'recover-dir'); await rootCheck(); await named(fd, path, identity, state.end); inc('tailRepairs')
      } else {
        // A complete pre-fsync frame can survive process death. Make the observed prefix
        // durable before accepting anything new; do not re-emit any recovered notice.
        await sync(fd, 'recover'); await sync(dir, 'recover-dir')
        await rootCheck(); await named(fd, path, identity, state.end)
      }
    } else {
      check(!await absent(temporary), 'AUTHORITY')
      state = { gen: 0, seq: 0, end: 0 }; await checkpoint()
    }
    expire(clock()); phase = 'ready'
  } catch (error) {
    try { await closeHandles() } catch {}
    throw storageError(kind(error))
  }
  return Object.freeze({ commit, compact: () => maintain('checkpoint'), exportV1: () => maintain('export'),
    diagnostics: () => ({ ...stats, failure: failure ?? null, clockAnomaly: skew, phase, inFlight: inFlight ?? 0,
      pending: queue.reduce((n, job) => n + job.pairs.length, 0), entries: index.entries.size, authorityBytes: state.end,
      tailBytes: state.end - state.checkpointBytes }),
    close() {
      if (stop) return stop
      phase = 'closing'
      stop = (async () => {
        if (maintenance) try { await maintenance } catch {}
        while (drain) await drain
        try { await closeHandles() } finally { phase = 'closed' }
      })()
      return stop
    },
  })
}
