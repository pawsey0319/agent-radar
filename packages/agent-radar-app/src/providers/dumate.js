import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { contractError } from '../runtime.js'

const exec = promisify(execFile)
const LOG_NAME = 'AgtEvent.log'
const ARCHIVE = /^AgtEvent-\d{4}-\d{2}-\d{2}T[\d.:-]+\.log$/u
const LOG_ROOT = join(homedir(), 'Library', 'Application Support', 'qianfan-desktop-app', 'log', 'desktop-main')
const APP_PATHS = ['/Applications/DuMate.app', join(homedir(), 'Applications', 'DuMate.app')]
const HEADER = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}(?:Z|[+-]\d{2}:\d{2})?)\t[^\r\n]*?\[AgtEvent\][^\r\n]*?\bevent: (\{.*\})\r?$/u
const HIST_BYTES = 8 * 1024 * 1024
const LIVE_BYTES = 512 * 1024
const LINE_LIMIT = 128 * 1024
const ANCHOR_BYTES = 64
const META_LIMIT = 4096
const eligible = (v) => typeof v === 'string' && /^[\w.:-]{1,256}$/u.test(v)
const hash = (v) => createHash('sha256').update(v).digest('hex')

function parse(line) {
  if (line.length > LINE_LIMIT) return null
  const header = HEADER.exec(line.toString('utf8'))
  if (!header) return null
  const ts = Date.parse(header[1])
  if (!Number.isFinite(ts)) return null
  try {
    const event = JSON.parse(header[2])
    const { properties: props, type } = event
    if (!props || typeof props !== 'object') return null
    const sid = props.sessionID ?? props.sessionId ?? props.info?.id
    if (!eligible(sid)) return null
    return { ts, type, props, sessionId: sid }
  } catch { return null }
}

async function readAt(file, start, size) {
  const data = Buffer.alloc(size)
  let consumed = 0
  while (consumed < size) {
    const { bytesRead } = await file.read(data, consumed, size - consumed, start + consumed)
    if (!bytesRead) break
    consumed += bytesRead
  }
  return data.subarray(0, consumed)
}

async function openRegular(path, authorizedDirectory) {
  // Reject symlink aliases in the final component and changes to the authorized directory.
  if (await realpath(dirname(path)) !== authorizedDirectory) throw contractError('PERMISSION_DENIED')
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile()) throw contractError('PERMISSION_DENIED')
    return { file, stat, key: `${stat.dev}:${stat.ino}` }
  } catch (error) { await file.close(); throw error }
}

async function detectRunning(signal) {
  // Read executable names only; never inspect other applications' arguments or environment.
  const { stdout } = await exec('/bin/ps', ['-axo', 'comm'], { signal, timeout: 1500, maxBuffer: 512 * 1024 })
  return stdout.split('\n').some((line) => /(?:^|\/)(?:DuMate|qianfan-desktop)(?:\.app\/Contents\/MacOS\/[^/]+)?$/iu.test(line.trim()))
}

async function detectInstalled(paths, signal) {
  for (const app of paths) {
    try {
      if (!(await lstat(app)).isDirectory()) continue
      const { stdout } = await exec('/usr/libexec/PlistBuddy', ['-c', 'Print CFBundleShortVersionString', join(app, 'Contents', 'Info.plist')],
        { signal, timeout: 1500, maxBuffer: 4096 })
      return { installed: true, version: stdout.trim().slice(0, 120) || undefined }
    } catch (error) { if (error?.code !== 'ENOENT') return { installed: true } }
  }
  return { installed: false }
}

/** `logDirectory` and probes are internal injection seams for isolated fixtures (never worker input/env). */
export function createDuMateAdapter({ logDirectory = LOG_ROOT, intervalMs = 1000,
  installedProbe = (signal) => detectInstalled(APP_PATHS, signal), runningProbe = detectRunning } = {}) {
  let authorizedDirectory
  const latestPath = join(logDirectory, LOG_NAME)
  return {
    id: 'dumate',
    async detect({ signal }) {
      const app = await installedProbe(signal)
      if (!app.installed) return app
      let running
      try { running = await runningProbe(signal) } catch { signal.throwIfAborted() }
      return { ...app, running }
    },
    async plan({ signal }) {
      signal.throwIfAborted()
      // Probe metadata only; permission to read event bodies is applied in subscribe.
      try {
        const current = await lstat(latestPath)
        const finalDir = await realpath(logDirectory)
        if (!current.isFile() || finalDir !== logDirectory) throw contractError('PERMISSION_DENIED')
      } catch (error) {
        if (error?.code === 'ENOENT') throw contractError('OFFLINE')
        throw error
      }
      return { reads: [logDirectory, latestPath], writes: [], dialogs: [],
        risks: ['只读 AgtEvent.log 与同目录最近一次符合 AgtEvent-时间戳.log 的轮转文件；仅提取来源、时序及会话归属，不转发提示词或回答内容。'] }
    },
    apply() { return [] },
    capabilities() { return [] },
    invoke() { throw contractError('ACTION_UNAVAILABLE') },
    revoke() { authorizedDirectory = undefined },
    async subscribe(cursor, emit, ctx) {
      const { signal } = ctx
      authorizedDirectory = logDirectory
      const lineage = new Map()
      const marker = new Map() // Dedicated to adapter-local vendor epoch evidence, never used to aggregate sessions.
      let timer, stopped = false, pending = Promise.resolve(), missing = 0, initial = true
      let historyKey, historyEnd
      let previous = cursor && typeof cursor.key === 'string' && Number.isSafeInteger(cursor.offset) && cursor.offset >= 0 ? cursor : null
      const resume = previous !== null
      const stoppedNow = () => stopped || signal.aborted
      const put = (map, sid, value) => {
        if (map.size >= META_LIMIT && !map.has(sid)) map.delete(map.keys().next().value)
        map.set(sid, value)
      }
      function eventOf(row, line, metadataOnly) {
        const { ts, type, props, sessionId } = row
        const event = { kind: 'session', state: 'unknown', sessionId, ts, eventId: hash(line) }
        if (type === 'session.updated' || type === 'session.created') {
          const info = props.info ?? {}
          const prior = lineage.get(sessionId)
          let evidence
          if (eligible(info.parentID) && info.parentID !== sessionId) evidence = { parentId: info.parentID }
          else if (info.is_subagent === true || info.parentID != null && info.parentID !== '') evidence = { root: false }
          else if (info.is_subagent === false && prior?.root !== false && !prior?.parentId) evidence = { root: true }
          else evidence = prior
          if (!evidence) return null
          put(lineage, sessionId, evidence)
          return { ...event, ...evidence, kind: 'session-metadata' }
        }
        if (metadataOnly) return null
        Object.assign(event, lineage.get(sessionId))
        const before = marker.get(sessionId) ?? {}
        const newest = (before.ts ?? -Infinity) <= ts
        const remember = (step, requestId = before.requestId) => {
          if (newest) put(marker, sessionId, { step, ts, requestId })
        }
        if (type === 'session.status' && props.status?.type === 'busy') {
          // DuMate emits busy heartbeats; only a correlated reply / terminal clears a pending wait.
          if (before.step === 'waiting') return null
          event.state = 'running'
          if (newest && ['idle', 'terminal'].includes(before.step)) {
            event.kind = 'session-start'
            event.epochId = event.eventId
          }
          remember('busy')
        } else if (type === 'session.idle' || (type === 'session.status' && props.status?.type === 'idle')) {
          // Idle is inactivity, not success. Do not overwrite proven terminal or manufacture an answer.
          if (['terminal', 'idle', 'waiting'].includes(before.step)) return null
          remember('idle')
          return event
        } else if (type === 'session.turn.completed') {
          const status = typeof props.status === 'string' ? props.status.toLowerCase() : ''
          if (['completed', 'success', 'ok'].includes(status)) event.state = 'done'
          else if (['failed', 'error'].includes(status)) event.state = 'failed'
          else if (['abort', 'aborted', 'canceled', 'cancelled'].includes(status)) event.state = 'canceled'
          else return null
          if (eligible(props.requestID)) event.requestId = props.requestID
          remember('terminal')
        } else if (type === 'question.asked') {
          if (!eligible(props.id)) return null
          event.state = 'needs-answer'; event.requestId = props.id
          remember('waiting', props.id)
        } else if (type === 'question.replied') {
          if (!eligible(props.requestID) || before.step !== 'waiting' || before.requestId !== props.requestID || !newest) return null
          event.requestId = props.requestID
          event.kind = 'wait-cleared'
          // A reply ends a wait, but is not a busy signal on its own.
          remember('answered', undefined)
        } else return null
        return event
      }
      async function readEvents(file, key, from, until, { replayUntil = -1, metadataOnly = false, truncated = false, emitLimit = Infinity }) {
        const bytes = await readAt(file, from, Math.max(0, until - from))
        let start = 0
        if (truncated) {
          const next = bytes.indexOf(10)
          if (next < 0) return { key, offset: from + bytes.length, anchor: null }
          start = next + 1
        }
        let end, emitted = 0
        const cursorAt = (edge) => ({ key, offset: from + edge,
          anchor: edge < ANCHOR_BYTES ? null : hash(bytes.subarray(edge - ANCHOR_BYTES, edge)) })
        while (!stoppedNow() && (end = bytes.indexOf(10, start)) >= 0) {
          if (emitted >= emitLimit) return cursorAt(start)
          const payload = bytes.subarray(start, end)
          start = end + 1
          const row = parse(payload)
          if (!row) continue
          const event = eventOf(row, payload, metadataOnly)
          if (!event) continue
          const cursor = cursorAt(start)
          if (!emit(event, metadataOnly ? { replay: true } : { replay: cursor.offset <= replayUntil, cursor })) {
            return cursorAt(start - payload.length - 1)
          }
          emitted++
        }
        // Always retain an unfinished tail so UTF-8 and newline-framed records survive append boundaries.
        if (bytes.length - start > LINE_LIMIT) return { key, offset: from + bytes.length, anchor: null, skipping: true }
        const offset = from + start
        const anchor = start < ANCHOR_BYTES ? null : hash(bytes.subarray(start - ANCHOR_BYTES, start))
        return { key, offset, anchor }
      }
      async function backfill() {
        const names = await readdir(authorizedDirectory)
        const latest = names.filter((name) => ARCHIVE.test(name)).sort().at(-1)
        if (!latest || stoppedNow()) return
        let opened
        try {
          opened = await openRegular(join(authorizedDirectory, latest), authorizedDirectory)
          const from = Math.max(0, opened.stat.size - HIST_BYTES)
          await readEvents(opened.file, opened.key, from, opened.stat.size, { metadataOnly: true, truncated: from > 0 })
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error
        } finally { await opened?.file.close() }
      }
      async function poll() {
        if (stoppedNow()) return
        let opened
        try {
          opened = await openRegular(latestPath, authorizedDirectory)
          missing = 0
          const { file, stat, key } = opened
          const before = previous
          let reset = !before || before.key !== key || stat.size < before.offset
          if (!reset && before.anchor && before.offset >= ANCHOR_BYTES) {
            const anchor = await readAt(file, before.offset - ANCHOR_BYTES, ANCHOR_BYTES)
            reset = hash(anchor) !== before.anchor
          }
          if (reset && !initial) { historyKey = undefined; historyEnd = undefined }
          if (reset && before?.key === key) { lineage.clear(); marker.clear() }
          if (reset || initial) await backfill()
          if (initial && resume && !reset && before.offset > 0) {
            const from = Math.max(0, before.offset - HIST_BYTES)
            await readEvents(file, key, from, before.offset, { metadataOnly: true, truncated: from > 0 })
          }
          const from = reset ? Math.max(0, stat.size - HIST_BYTES) : before.offset
          const to = reset ? stat.size : Math.min(stat.size, from + LIVE_BYTES)
          if (from !== to) {
            // Read the warm-up in batches after subscribe returns, so the runtime pre-connect buffer cannot overflow.
            const next = await readEvents(file, key, from, to, { replayUntil: key === historyKey ? historyEnd : -1,
              emitLimit: 128, truncated: reset ? from > 0 : Boolean(before.skipping) })
            if (next.offset > from || reset) previous = next
          } else if (reset) previous = { key, offset: from, anchor: null }
          initial = false
        } catch (error) {
          if (error?.code === 'ENOENT' && ++missing < 3) return // brief rename/create window
          throw error
        } finally { await opened?.file.close() }
      }
      const close = () => { stopped = true; clearTimeout(timer) }
      const schedule = () => {
        if (!stoppedNow()) timer = setTimeout(() => {
          pending = poll().then(schedule, (error) => {
            close()
            if (!signal.aborted) ctx.disconnect(['EACCES', 'EPERM', 'ELOOP', 'PERMISSION_DENIED'].includes(error?.code) ? 'PERMISSION_DENIED' : 'OFFLINE')
          })
        }, intervalMs)
      }
      signal.addEventListener('abort', close, { once: true })
      try {
        const opened = await openRegular(latestPath, authorizedDirectory)
        historyKey = opened.key
        historyEnd = opened.stat.size
        await opened.file.close()
        signal.throwIfAborted()
        schedule()
        return { async unsubscribe() { close(); signal.removeEventListener('abort', close); await pending } }
      } catch (error) {
        close()
        signal.removeEventListener('abort', close)
        if (error?.code === 'ENOENT') throw contractError('OFFLINE')
        throw error
      }
    },
  }
}
