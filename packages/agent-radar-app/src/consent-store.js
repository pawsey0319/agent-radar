import { randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { SOURCES, contractError } from './contract.js'

export function memoryConsentStore() {
  const records = new Map(), recovery = new Map()
  const copy = (map) => Object.fromEntries([...map].map(([src, value]) => [src, structuredClone(value)]))
  const put = (map, src, value) => value === null ? map.delete(src) : map.set(src, structuredClone(value))
  return {
    load: () => copy(records), save: (src, value) => put(records, src, value),
    loadRecovery: () => copy(recovery), saveRecovery: (src, value) => put(recovery, src, value),
  }
}

// Explicit app-owned directory, supplied from the native Bundle ID. Never accepts a host config path.
export function fileConsentStore(appSupportDirectory) {
  if (typeof appSupportDirectory !== 'string' || !isAbsolute(appSupportDirectory)) throw contractError('STORAGE_ERROR')
  const path = join(appSupportDirectory, 'consents.v1.json')
  // A separate atomic recovery fence survives ambiguous active-record save/read-back failures.
  const recoveryPath = join(appSupportDirectory, 'consents-recovery.v1.json')
  function loadFile(path) {
    try {
      if (!lstatSync(path).isFile()) throw contractError('STORAGE_ERROR')
      const data = JSON.parse(readFileSync(path, 'utf8'))
      if (data?.version !== 1 || !data.records || typeof data.records !== 'object' || Array.isArray(data.records)) {
        throw contractError('STORAGE_ERROR')
      }
      return Object.fromEntries(SOURCES.filter((src) => Object.hasOwn(data.records, src)).map((src) => [src, data.records[src]]))
    } catch (error) {
      if (error?.code === 'ENOENT') return {}
      throw contractError('STORAGE_ERROR')
    }
  }
  function saveFile(path, src, record) {
    const records = loadFile(path)
    if (record === null) delete records[src]
    else records[src] = record
    const tmp = join(appSupportDirectory, `.consents-${randomUUID()}.tmp`)
    let fd
    let created = false
    try {
      mkdirSync(appSupportDirectory, { recursive: true, mode: 0o700 })
      if (!lstatSync(appSupportDirectory).isDirectory()) throw contractError('STORAGE_ERROR')
      fd = openSync(tmp, 'wx', 0o600)
      created = true
      writeFileSync(fd, JSON.stringify({ version: 1, records }) + '\n')
      fsyncSync(fd)
      closeSync(fd)
      fd = undefined
      renameSync(tmp, path)
      created = false
    } catch {
      throw contractError('STORAGE_ERROR')
    } finally {
      if (fd !== undefined) try { closeSync(fd) } catch {}
      if (created) try { unlinkSync(tmp) } catch {}
    }
  }
  return {
    load: () => loadFile(path), save: (src, record) => saveFile(path, src, record),
    loadRecovery: () => loadFile(recoveryPath), saveRecovery: (src, record) => saveFile(recoveryPath, src, record),
  }
}
