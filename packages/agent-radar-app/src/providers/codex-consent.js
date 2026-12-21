import { createHash, randomUUID } from 'node:crypto'
import { constants, closeSync, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { contractError } from '../contract.js'

export const MARKER = 'agent-radar:codex:notify-v1'
const BEGIN = `# ${MARKER} begin`
const ORIGINAL = `# ${MARKER} original `
const END = `# ${MARKER} end`
const LIMIT = 1024 * 1024
const fail = (code = 'CONFLICT') => { throw contractError(code) }
export const sha = (bytes) => bytes === null ? null : createHash('sha256').update(bytes).digest('hex')

// argv: wake path, bundled node existence guard, original argv…, Codex payload.
// No shell interpolation of user argv/payload. No networking, subprocess for Radar only
// when its wake file and bundle still exist. exec preserves the old command's status.
const SCRIPT = 'if [ "$#" -lt 3 ]; then exit 0; fi; wake=$1; node=$2; shift 2; if [ -x "$node" ] && [ -f "$wake" ] && [ ! -L "$wake" ]; then /usr/bin/touch -c "$wake" 2>/dev/null || :; fi; if [ "$#" -gt 1 ]; then exec "$@"; fi; exit 0'
function render(original, wake, node) {
  return `notify = ${JSON.stringify(['/bin/sh', '-c', SCRIPT, MARKER, wake, node, ...original])}`
}

// Intentionally accepts a conservative TOML subset for notify, not values of other settings.
// Refuse ambiguous top-level syntax rather than risk introducing a duplicate key or editing
// a string literal. Quoted notify, multiline notify and TOML-only string escapes are unsupported.
function inspect(text) {
  const lines = text.match(/[^\n]*\n|[^\n]+$/gu) ?? []
  const body = (i) => lines[i]?.replace(/\r?\n$/u, '')
  let found = -1, original = null, own = null
  for (let i = 0; i < lines.length; i++) {
    const line = body(i)
    const trim = line.trimStart()
    if (/^\[\[?\s*[\w"']/u.test(trim)) {
      // notify as a table name, or our marker outside its top-level ownership span, is not ours to repair.
      if (lines.slice(i).some((next) => /^\s*\[\[?\s*(?:notify(?=[\s.\]])|["']|\\)/u.test(next) || next.includes(`# ${MARKER}`))) fail('UNSUPPORTED')
      break
    }
    if (line === BEGIN) {
      if (own || found !== -1) fail()
      const raw = body(i + 1)
      if (!raw?.startsWith(ORIGINAL) || body(i + 3) !== END) fail()
      const flag = raw.slice(ORIGINAL.length, ORIGINAL.length + 1)
      const prior = raw.slice(ORIGINAL.length + 1)
      if (!['0', '1', '2', '3'].includes(flag) || (['0', '3'].includes(flag) && prior !== '')) fail()
      own = { i, prior, flag, generated: body(i + 2), lineEnding: lines[i].endsWith('\r\n') ? '\r\n' : '\n' }
      if (flag === '1' || flag === '2') original = parseNotify(prior)
      i += 3
      continue
    }
    if (trim.startsWith(`# ${MARKER}`)) fail()
    if (!trim || trim.startsWith('#')) continue
    const key = /^([A-Za-z0-9_-]+)\s*=\s*(.*)$/u.exec(trim)
    if (!key) fail('UNSUPPORTED')
    if (key[1] === 'notify') {
      if (found !== -1 || own) fail()
      found = i
      original = parseNotify(line)
      if (original[0] === '/bin/sh' && original[1] === '-c' && original[3] === MARKER) fail()
    } else if (/"""|'''/u.test(key[2])) fail('UNSUPPORTED')
  }
  return { lines, found, original, own }
}

function parseNotify(line) {
  const match = /^\s*notify\s*=\s*(\[\s*(?:"(?:[^"\\\x00-\x1F]|\\["\\bfnrt]|\\u[\da-fA-F]{4})*"\s*(?:,\s*"(?:[^"\\\x00-\x1F]|\\["\\bfnrt]|\\u[\da-fA-F]{4})*"\s*)*)?\])\s*(?:#.*)?$/u.exec(line)
  if (!match) fail('UNSUPPORTED')
  const argv = JSON.parse(match[1])
  if (argv.some((part) => part.includes('\0')) || (argv.length && (!argv[0] || argv[0].startsWith('-')))) fail('UNSUPPORTED')
  return argv
}

// A different notifier can move our command out of its comment block and
// serialize the entire original argv into a single argument. Only recognize
// that shape for read-only polling: never execute, unwrap or rewrite it. Check
// a synthetic copy with the same strict ownership rules as a normal installation.
export function hasWrappedNotify(bytes, wake, node, installedNode) {
  if (!installedNode || !bytes) return false
  try {
    const lines = bytes.toString('utf8').match(/[^\n]*\n|[^\n]+$/gu) ?? []
    const body = (line) => line?.replace(/\r?\n$/u, '')
    const i = lines.findIndex(line => body(line) === BEGIN)
    if (i < 0 || !body(lines[i + 1])?.startsWith(ORIGINAL) || body(lines[i + 2]) !== END) return false
    const outer = lines.findIndex(line => /^\s*notify\s*=/u.test(line))
    if (outer <= i + 2 || lines.slice(0, outer).some(line => /^\s*\[/u.test(line))) return false
    const argv = parseNotify(body(lines[outer]))
    const embedded = argv.filter(value => value.includes(MARKER))
    if (embedded.length !== 1 || argv[0] === embedded[0]) return false
    const inner = JSON.parse(embedded[0])
    if (!Array.isArray(inner) || inner[3] !== MARKER || !inner.every(v => typeof v === 'string')) return false
    lines.splice(outer, 1)
    const eol = lines[i].endsWith('\r\n') ? '\r\n' : '\n'
    lines.splice(i + 2, 0, `notify = ${JSON.stringify(inner)}${eol}`)
    return notifyChange(Buffer.from(lines.join('')), wake, node, false, installedNode) === null
  } catch { return false }
}

export function notifyChange(bytes, wake, node, revoke = false, installedNode) {
  // Reject non-UTF-8 before any rewrite, preserving the supplied bytes on failure.
  const text = bytes?.toString('utf8') ?? ''
  if (bytes && !Buffer.from(text).equals(bytes)) fail('UNSUPPORTED')
  const { lines, found, original, own } = inspect(text)
  let generated = render(original ?? [], wake, node)
  if (own) {
    // The bundled Node path is only an -x guard; the script never runs it. A
    // moved app can still poll rollouts even if the old wake guard is absent.
    // Only a recorded owner may recognize a previous local build or install.
    if (installedNode && own.generated !== generated) {
      let argv
      try { argv = JSON.parse(own.generated.slice('notify = '.length)) } catch { fail() }
      const priorNode = argv?.[5]
      if (typeof priorNode !== 'string' || (priorNode !== installedNode &&
          !/^\/private\/tmp\/agent-radar-local\.[a-zA-Z0-9]{8}\/Agent Radar - LOCAL UNSIGNED\.app\/Contents\/Resources\/node\/bin\/node$/u.test(priorNode))) fail()
      generated = render(original ?? [], wake, priorNode)
    }
    const eol = own.lineEnding
    const prefix = `${BEGIN}${eol}${ORIGINAL}${own.flag}${own.prior}${eol}${generated}${eol}${END}${eol}`
    if (own.generated !== generated || lines.slice(own.i, own.i + 4).join('') !== prefix) fail()
    if (!revoke) return null
    if (own.flag === '2' && own.i + 4 < lines.length) fail() // Cannot safely restore a no-EOL row before foreign additions.
    lines.splice(own.i, 4, ...(['0', '3'].includes(own.flag) ? [] : [own.prior + (own.flag === '1' ? eol : '')]))
    return own.flag === '3' && lines.length === 0 ? false : Buffer.from(lines.join(''))
  }
  if (revoke) return null
  const i = found === -1 ? 0 : found
  const eol = (lines[i] ?? lines[0])?.endsWith('\r\n') ? '\r\n' : '\n'
  const flag = bytes === null ? '3' : found === -1 ? '0' : lines[i].endsWith('\n') ? '1' : '2'
  const prior = found === -1 ? '' : lines[i].replace(/\r?\n$/u, '')
  lines.splice(i, found === -1 ? 0 : 1, `${BEGIN}${eol}${ORIGINAL}${flag}${prior}${eol}${generated}${eol}${END}${eol}`)
  return Buffer.from(lines.join(''))
}

// Existing files must be regular, private to this user (no hard links), and reached
// from a canonical real directory. Never use config symlinks or follow their targets.
export function configSnapshot(path) {
  const dir = dirname(path)
  let fd
  try {
    if (realpathSync(dir) !== dir) fail()
    const parent = lstatSync(dir)
    if (!parent.isDirectory() || parent.uid !== process.getuid() || (parent.mode & 0o022)) fail()
    try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) }
    catch (error) { if (error.code === 'ENOENT') return { bytes: null, parent }; throw error }
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || stat.size > LIMIT || (stat.mode & 0o022)) fail()
    const bytes = readFileSync(fd)
    const current = fstatSync(fd)
    if (bytes.length !== stat.size || !sameStat(stat, current)) fail('CONFIG_DRIFT')
    return { bytes, stat, parent }
  } catch (error) { if (['ELOOP', 'ENOTDIR'].includes(error.code)) fail(); throw error }
  finally { if (fd !== undefined) closeSync(fd) }
}
const sameStat = (a, b) => a?.dev === b?.dev && a?.ino === b?.ino && a?.mode === b?.mode && a?.ctimeMs === b?.ctimeMs

function assertUnchanged(path, before) {
  const latest = configSnapshot(path)
  if (before.parent.dev !== latest.parent.dev || before.parent.ino !== latest.parent.ino ||
      !sameStat(before.stat, latest.stat) || sha(before.bytes) !== sha(latest.bytes)) fail('CONFIG_DRIFT')
}

export function replaceConfig(path, before, after, check) {
  if (after === false) {
    check()
    assertUnchanged(path, before)
    unlinkSync(path)
    if (configSnapshot(path).bytes !== null) fail('CONFLICT')
    return
  }
  const tmp = join(dirname(path), `.${basename(path)}.radar-${randomUUID()}`)
  let fd, made = false
  try {
    fd = openSync(tmp, 'wx', before.stat ? before.stat.mode & 0o777 : 0o600)
    made = true
    writeFileSync(fd, after)
    if (before.stat) fchmodSync(fd, before.stat.mode & 0o777)
    fsyncSync(fd)
    closeSync(fd); fd = undefined
    check()
    assertUnchanged(path, before)
    renameSync(tmp, path); made = false
    const written = configSnapshot(path)
    if (!written.bytes?.equals(after)) fail('CONFLICT')
    return written
  } finally {
    if (fd !== undefined) closeSync(fd)
    if (made) unlinkSync(tmp)
  }
}
