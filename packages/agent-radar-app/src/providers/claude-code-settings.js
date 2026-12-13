import { constants as fs, closeSync, fchmodSync, fstatSync, linkSync, lstatSync, openSync, readSync, renameSync, unlinkSync, writeFileSync, fsyncSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { contractError } from '../contract.js'

const limit = 1024 * 1024
const uid = () => process.getuid()
export const hash = (bytes) => bytes === null ? null : createHash('sha256').update(bytes).digest('hex')
export const conflict = () => contractError('CONFLICT')
export const check = (ctx) => ctx.signal.throwIfAborted()

export function directory(path, privateMode = false) {
  const stat = lstatSync(path)
  if (!stat.isDirectory() || stat.uid !== uid() || (stat.mode & (privateMode ? 0o077 : 0o022))) throw conflict()
  return stat
}

export function readSettings(path) {
  try { directory(dirname(path)) } catch (e) { if (e.code === 'ENOENT') return null; throw e }
  let fd
  try {
    const named = lstatSync(path)
    if (!named.isFile() || named.uid !== uid() || named.nlink !== 1 || (named.mode & 0o022)) throw conflict()
    fd = openSync(path, fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK)
    const st = fstatSync(fd)
    if (st.dev !== named.dev || st.ino !== named.ino || st.size > limit) throw conflict()
    const bytes = Buffer.alloc(st.size)
    for (let at = 0; at < bytes.length;) {
      const chunk = readSync(fd, bytes, at, bytes.length - at, at)
      if (!chunk) throw conflict()
      at += chunk
    }
    const current = fstatSync(fd)
    if (current.size !== st.size || current.mtimeMs !== st.mtimeMs || current.ctimeMs !== st.ctimeMs) throw conflict()
    return { bytes, st }
  } catch (e) { if (e.code === 'ENOENT') return null; throw e }
  finally { if (fd !== undefined) closeSync(fd) }
}

// Positional reader, used only after the built-in JSON parser has validated the input.
// Reject duplicate object keys (including escaped aliases), invalid UTF-8 and excessive depth.
export function document(bytes) {
  let text
  try { text = bytes === null ? '{}' : new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); JSON.parse(text) }
  catch { throw conflict() }
  let at = 0
  const spaces = () => { while (at < text.length && ' \r\t\n'.includes(text[at])) at++ }
  function string() {
    const start = at++
    while (text[at] !== '"') { if (text[at++] === '\\') at++ }
    return JSON.parse(text.slice(start, ++at))
  }
  function node(depth) {
    if (depth > 80) throw conflict()
    spaces()
    const start = at
    const type = text[at]
    if (type === '[' || type === '{') {
      const entries = []
      const keys = new Set()
      const close = type === '[' ? ']' : '}'
      at++; spaces()
      while (text[at] !== close) {
        const itemStart = at
        let key
        if (type === '{') {
          key = string(); spaces(); at++
          if (keys.has(key)) throw conflict()
          keys.add(key)
        }
        const value = node(depth + 1)
        entries.push({ key, start: itemStart, end: at, value })
        spaces()
        if (text[at] === ',') { entries.at(-1).comma = at++; spaces() }
      }
      return { start, end: ++at, type, entries }
    }
    if (type === '"') string()
    else while (at < text.length && !',]} \r\t\n'.includes(text[at])) at++
    return { start, end: at, type }
  }
  const root = node(0)
  if (root.type !== '{') throw conflict()
  return { root, text }
}

export const field = (obj, key) => obj.entries.find((entry) => entry.key === key)
export const append = (obj, values, edits) => {
  const end = obj.entries.at(-1)?.end ?? obj.start + 1
  edits.push([end, end, (obj.entries.length ? ',' : '') + values.join(',')])
}
export function remove(obj, indices, edits) {
  for (let i = 0; i < obj.entries.length;) {
    if (!indices.has(i)) { i++; continue }
    const start = i
    while (indices.has(i)) i++
    const first = obj.entries[start]
    const last = obj.entries[i - 1]
    // Keep whitespace outside the removed entry; erase the delimiter separately.
    edits.push([first.start, last.end, ''])
    const comma = last.comma ?? (start > 0 ? obj.entries[start - 1].comma : undefined)
    if (comma !== undefined) edits.push([comma, comma + 1, ''])
  }
}
export function patch(text, edits) {
  for (const [start, end, value] of edits.sort((a, b) => b[0] - a[0])) text = text.slice(0, start) + value + text.slice(end)
  return Buffer.from(text)
}

function same(expected, actual) {
  if (!expected || !actual) return expected === actual
  return expected.st.dev === actual.st.dev && expected.st.ino === actual.st.ino && expected.st.mode === actual.st.mode && expected.bytes.equals(actual.bytes)
}

export function replaceSettings(path, before, after, ctx, verifyLast = () => {}) {
  check(ctx)
  const parent = dirname(path)
  const parentStat = directory(parent)
  const tmp = join(parent, `.agent-radar-claude-code-${randomUUID()}.tmp`)
  let fd, tempCreated = false
  try {
    if (after !== null) {
      fd = openSync(tmp, fs.O_CREAT | fs.O_EXCL | fs.O_WRONLY | fs.O_NOFOLLOW, 0o600)
      tempCreated = true
      writeFileSync(fd, after)
      if (before) fchmodSync(fd, before.st.mode & 0o777)
      fsyncSync(fd)
      closeSync(fd); fd = undefined
    }
    verifyLast()
    const now = directory(parent)
    if (now.ino !== parentStat.ino || now.dev !== parentStat.dev || !same(before, readSettings(path))) throw contractError('CONFIG_DRIFT')
    check(ctx)
    if (after === null) unlinkSync(path)
    else if (before === null) {
      // No-clobber creation even if Claude starts between the recheck and commit.
      try { linkSync(tmp, path) } catch (e) { if (e.code === 'EEXIST') throw contractError('CONFIG_DRIFT'); throw e }
      unlinkSync(tmp); tempCreated = false
    } else { renameSync(tmp, path); tempCreated = false }
    const result = readSettings(path)
    if (after === null ? result !== null : !result?.bytes.equals(after)) throw conflict()
    // Never overwrite a concurrent edit in an attempted rollback. The runtime keeps a
    // pending contribution so explicit revoke can perform an ownership-only recovery.
  } finally {
    if (fd !== undefined) closeSync(fd)
    if (tempCreated) unlinkSync(tmp)
  }
}
