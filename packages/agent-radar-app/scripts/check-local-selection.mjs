// The connector runs against synthetic service snapshots only. No host or browser is attached.
import assert from 'node:assert/strict'
import { randomUUID, webcrypto } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { runInNewContext } from 'node:vm'
import { setTimeout as delay } from 'node:timers/promises'
import { createRelay } from '../../dsh-radar-connector/index.js'

export async function checkSelection({ root, dir, start, diagnosticsFor, selection, feeds, notices, publish, activity, eventually }) {
  const ids = Array.from({ length: 4 }, () => randomUUID())
  const [a, b,, queued] = ids
  const state = { focused: false, panel: null, selected: a, loaded: true, marker: 'turn/end' }
  const bindings = Object.fromEntries(ids.map(id => [id, {
    session: { getSnapshot: () => ({ sessionId: id, openState: state.loaded ? 'open' : 'loading' }) },
    eventSource: { getSnapshot: () => ({ entries: [{ event: { type: state.marker, time: state.finished } }] }) },
  }]))
  const services = {
    uiWorkspace: { openSession() { throw Error('read-only fixture') } },
    layout: { panelInfo: { getSnapshot: () => ({ activePanelId: state.panel }) } },
    sessions: {
      list: { getSnapshot: () => ({ phase: 'ready', ids, byId: Object.fromEntries(ids.map(id => [id, { id, title: '同名任务' }])) }) },
      subagentAddress: () => null, binding: id => bindings[id],
      retainInfo: id => ({ getSnapshot: () => ({ retainedBy: { mainView: Number(state.selected === id) } }) }),
    },
  }
  const relay = createRelay(join(dir, 'radar-ui-v1.sock'), 51300)
  // Model forwarding by the synthetic logical host, leaving the local listener on an ephemeral port.
  const server = createServer((req, res) => {
    if (req.headers.origin !== origin) { res.writeHead(403); res.end(); return }
    req.headers.host = '127.0.0.1:51300'
    req.headers.origin = `http://${req.headers.host}`
    return relay.route.handler(req, res, { admitted: true })
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  let dispose, results = 0
  const window = { __ModuleLoader__: { load({ factory }) { factory().apply({ get: key => services[key], effect(fn) { dispose = fn() } }) } } }
  window.top = window.self = window
  try {
    await relay.listen()
    runInNewContext(await readFile(new URL('../../dsh-radar-connector/client.js', import.meta.url), 'utf8'), {
      window, document: { visibilityState: 'visible', hasFocus: () => state.focused }, crypto: webcrypto, TextEncoder,
      AbortSignal, setTimeout, clearTimeout, setInterval: fn => setInterval(fn, 10), clearInterval,
      requestAnimationFrame: fn => setTimeout(fn, 1),
      fetch: async (path, init) => {
        const response = await fetch(origin + path, { ...init, headers: { ...init.headers, origin, 'sec-fetch-site': 'same-origin' } })
        if (path.endsWith('/result') && response.ok) results++
        return response
      },
    })
    const worker = start('dsh')
    const rows = await diagnosticsFor(worker)
    await worker.rpc('connect', { selections: [selection(rows, 'dsh')] })
    for (const method of ['dshCompletionPreview', 'dshNavigationPreview']) {
      const plan = await worker.rpc(method)
      await worker.rpc('connect', { selections: [{ src: 'dsh', allow: true, planId: plan.planId }] })
    }
    await activity(ids, Date.now())
    await eventually(() => feeds(worker).at(-1)?.counts?.running === 4, 'selection fixture missing four running tasks').catch(async error => {
      console.error(await worker.rpc('feed'), (await worker.rpc('diagnostics')).find(row => row.src === 'dsh')); throw error
    })
    const time = Date.now()
    const finished = Object.fromEntries(ids.map(id => [id, time]))
    await publish('radar-sessions.json', { running: {}, finished, finishedAt: finished })
    await activity([], time)
    await eventually(() => notices(worker).length === 4, 'selection fixture missing four notifications')
    const before = await worker.rpc('feed')
    assert.equal(before.counts.doneUnread, 4)
    const events = notices(worker)
    // Reverse mapping uses the adapter identity derivation rather than title or list order.
    const { createHash } = await import('node:crypto')
    const hash = value => createHash('sha256').update(value).digest('hex')
    const row = id => `dsh:${hash(JSON.stringify(['a'.repeat(64), 'active-roots-v1', hash(id)]))}`
    const byId = new Map(events.map(n => [n.target.id, n]))
    for (const id of ids) assert.ok(byId.has(row(id)))
    async function check(change, count) {
      Object.assign(state, change)
      const n = results
      await activity([], Date.now())
      await eventually(() => results > n, 'connector did not answer the selection check')
      await delay(50)
      const fresh = await worker.rpc('feed')
      assert.equal(fresh.counts.doneUnread, count, JSON.stringify(change))
      return fresh
    }
    await check({ finished: time }, 4) // hover / background
    await check({ focused: true, selected: null }, 4) // app activation only
    await check({ selected: a, loaded: false }, 4)
    await check({ loaded: true, finished: time - 1 }, 4)
    await check({ marker: 'turn/start', finished: time }, 4)
    const afterQueue = await check({ selected: queued, marker: 'turn/end' }, 3)
    assert.ok(!afterQueue.items.some(item => item.id === row(queued)))
    const afterVisible = await check({ selected: a }, 2)
    assert.ok(!afterVisible.items.some(item => item.id === row(a)) && afterVisible.items.some(item => item.id === row(b)))
    assert.deepEqual(feeds(worker).at(-1), afterVisible)
    await writeFile(join(root, 'selection.json'), JSON.stringify({ before, events: ids.map(id => byId.get(row(id))), afterQueue, afterVisible }), { mode: 0o600 })
    await worker.stop()
    console.log('PASS DSH connector + packaged adapter/Worker: same-title 4→3→2, background, activation, loading, wrong round and next turn preserved')
  } finally { dispose?.(); relay.close(); server.closeAllConnections(); server.close() }
}
