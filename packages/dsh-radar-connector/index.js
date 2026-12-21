import { createServer } from 'node:net'
import { randomUUID } from 'node:crypto'
import { chmodSync, lstatSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const inject = ['webServer']
export const name = 'dsh-radar-connector'
const prefix = '/agent-radar-ui-v1/'
const hash = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x)

// One local request, one visible renderer, one reply. Never retry a navigation.
export function createRelay(path, port) {
  const pending = new Map(), clients = new Set()
  let closed = false, lastClient = 0
  let lastHttp = 0, lastStage = 'waiting', lastResult = 0
  const server = createServer(socket => {
    if (closed || clients.size >= 8) return socket.destroy()
    clients.add(socket)
    let input = '', ticket
    socket.setTimeout(3700, () => socket.destroy())
    socket.on('error', () => socket.destroy())
    socket.on('close', () => { clients.delete(socket); if (ticket) pending.delete(ticket) })
    socket.setEncoding('utf8')
    socket.on('data', chunk => {
      input += chunk
      if (ticket || input.length > 20000) return socket.destroy()
      if (!input.includes('\n')) return
      let msg
      try { msg = JSON.parse(input) } catch { return socket.destroy() }
      const { op, ids, nonce } = msg ?? {}
      if (op === 'health' && msg.port === port && hash(nonce)) {
        const age = at => at ? Math.max(0, Date.now() - at) : null
        socket.end(JSON.stringify({ op, nonce, port, version: '0.1.4', stage: lastStage,
          httpAge: age(lastHttp), clientAge: age(lastClient), resultAge: age(lastResult) }) + '\n')
        return
      }
      if (msg?.port !== port || !['open','progress'].includes(op) || !hash(nonce) || !Array.isArray(ids) ||
          ids.length > 256 || (op === 'open' && ids.length !== 1) || !ids.every(hash) || new Set(ids).size !== ids.length) return socket.destroy()
      // The renderer may have been throttled or just resumed. A lapsed heartbeat
      // must not drop a fresh request before the first tick can collect it.
      ticket = randomUUID()
      const expires = Date.now() + (op === 'open' ? 3200 : 1100)
      const timer = setTimeout(() => socket.destroy(), expires - Date.now())
      socket.once('close', () => clearTimeout(timer))
      const checks = op === 'progress' && Array.isArray(msg.checks) && msg.checks.length <= ids.length
        ? msg.checks.filter(c => ids.includes(c?.id) && Number.isSafeInteger(c.finishedAt) && c.finishedAt > 0)
          .map(({id,finishedAt}) => ({id,finishedAt})) : []
      pending.set(ticket, { job: { ticket, ids, expires, op, ...(checks.length ? {checks} : {}) }, socket, nonce })
    })
  })
  // DSH has already admitted the Peer. Use the IncomingMessage directly:
  // no re-serialization of browser headers, and no dependence on fixed framing.
  async function handler(req, res, peer) {
    lastHttp = Date.now()
    lastStage = 'received'
    function send(status, stage, data = {}) {
      lastStage = stage
      if (res.destroyed || res.writableEnded) return
      res.writeHead(status, { 'content-type':'application/json; charset=utf-8', 'cache-control':'no-store' })
      res.end(JSON.stringify(data))
    }
    if (closed) return send(503,'closed')
    if (req.method !== 'POST') { res.setHeader('allow','POST'); return send(405,'method') }
    const path = req.url?.split('?',1)[0]
    if (path !== prefix+'take' && path !== prefix+'result') return send(404,'path')
    const h = req.headers, host = h.host
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(host)) return send(403,'authority')
    // DSH Desktop validates dsh-app://app then strips both provenance fields.
    // Only the host's required-auth handler may supply the admitted peer.
    if (!peer || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket?.remoteAddress)) return send(403,'peer')
    if (h['x-radar-ui'] !== '1') return send(403,'marker')
    const desktop = h.origin === undefined && h['sec-fetch-site'] === undefined
    if (!desktop && h.origin !== `http://${host}`) return send(403,'origin')
    if (!desktop && h['sec-fetch-site'] !== 'same-origin') return send(403,'site')
    if (h['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return send(415,'mime')
    const take = path === prefix+'take'
    const limit = take ? 64 : 262144
    const length = h['content-length'] === undefined ? null : Number(h['content-length'])
    if (length !== null && (!Number.isSafeInteger(length) || length <= 0 || length > limit || h['transfer-encoding'])) return send(413,'size')
    if (h['transfer-encoding'] && h['transfer-encoding'] !== 'chunked') return send(400,'framing')
    let body
    try {
      let count=0
      const chunks=[]
      lastStage='reading'
      for await (const chunk of req) {
        const bytes=Buffer.from(chunk)
        count+=bytes.length
        if (count > limit) return send(413,'limit')
        chunks.push(bytes)
      }
      if (!count || (length !== null && count !== length) || req.aborted || res.destroyed) return send(400,'incomplete')
      body=JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (!body || typeof body !== 'object' || Array.isArray(body)) return send(400,'shape')
    } catch { return send(400,'body') }
    if (take) {
      if (Object.keys(body).length) return send(400,'shape')
      lastClient=Date.now()
      for (const entry of pending.values()) {
        if (entry.taken || entry.socket.destroyed || entry.job.expires <= lastClient) continue
        entry.taken=true
        return send(200,'claimed',entry.job)
      }
      return send(200,'polling')
    }
    const entry=pending.get(body.ticket)
    if (!entry?.taken || entry.socket.destroyed || entry.job.expires <= Date.now()) return send(409,'expired')
    pending.delete(body.ticket)
    lastResult=Date.now()
    const {op,ids}=entry.job
    const result={nonce:entry.nonce,op,port}
    if (op === 'open') result.selected=body.selected === ids[0] ? body.selected : null
    else result.rows=Array.isArray(body.rows) ? body.rows.filter(row=>ids.includes(row?.id)).slice(0,ids.length) : []
    const seen = body.seen
    if (entry.job.checks?.some(c => c.id === seen?.id && c.finishedAt === seen.finishedAt) &&
        Number.isSafeInteger(seen.observedAt) && seen.observedAt > seen.finishedAt && seen.observedAt <= Date.now()) {
      result.seen = { id:seen.id, finishedAt:seen.finishedAt, observedAt:seen.observedAt }
    }
    entry.socket.end(JSON.stringify(result)+'\n')
    const stage=['list-pending','no-target','not-selected','client-error'].includes(body.stage) ? body.stage : 'replied'
    return send(200,stage,{ok:true})
  }
  return { route: { kind: 'prefix', path: prefix.slice(0,-1), auth: 'required', handler }, listen() {
    return new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(path, () => {
        try { chmodSync(path, 0o600); resolve() } catch (error) { server.close(); reject(error) }
      })
    })
  }, close() {
    closed = true
    for (const socket of clients) socket.destroy()
    pending.clear()
    if (server.listening) server.close()
  } }
}

export function apply(ctx) {
  ctx.effect(() => {
    let relay, dispose, stopped = false, starting = false
    const start = async () => {
      if (relay || starting || stopped) return
      const port = Number(ctx.webServer.port)
      if (!Number.isInteger(port) || port <= 0 || port > 65535) return
      const dir = join(homedir(), '.dsh', 'agent-bridge', 'hosts', String(port))
      starting = true
      let candidate
      try {
        const st = lstatSync(dir)
        if (!st.isDirectory() || realpathSync(dir) !== dir || st.uid !== process.getuid() || (st.mode & 0o022)) return
        const path = join(dir, 'radar-ui-v1.sock')
        if (Buffer.byteLength(path) >= 104) return
        candidate = createRelay(path, port)
        await candidate.listen()
        if (stopped) return candidate.close()
        dispose = ctx.webServer.register(candidate.route)
        relay = candidate
      } catch { candidate?.close() } finally { starting = false }
    }
    void start()
    const timer = setInterval(start, 3000)
    return () => { stopped = true; clearInterval(timer); relay?.close(); dispose?.() }
  })
}
