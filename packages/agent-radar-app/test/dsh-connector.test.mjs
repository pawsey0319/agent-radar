import { test } from 'node:test'
import { clickTarget } from './fixtures/providers.mjs'
import { createServer } from 'node:http'
import assert from 'node:assert/strict'
import { createHash, webcrypto } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import { createRelay } from '../../dsh-radar-connector/index.js'
import { createRuntime } from '../src/runtime.js'
import { createDshAdapter, desktopOwner } from '../src/providers/dsh.js'
import { createStandaloneProjection } from '../../radar-core/src/standalone-projection.js'

const hash = id => createHash('sha256').update(id).digest('hex')
async function until(predicate) {
  for (let i = 0; i < 250; i++) { if (predicate()) return; await delay(12) }
  assert.fail('timed out waiting for DSH connector')
}

test('DSH connector: consent, exact same-title selection, mismatched receipt, progress and revoke', async t => {
  const root = await realpath(await mkdtemp('/tmp/ar-ui-'))
  const http = createServer((req, res) => {
    if (relay.route.resource && !['GET','HEAD'].includes(req.method)) { res.writeHead(405); res.end(); return }
    // Emulate DSH admission and Desktop's forwardWebRequest independently of the relay.
    const desktop = req.headers['x-test-forward']
    if (desktop) {
      if (desktop !== 'site-only') delete req.headers['sec-fetch-site']
      if (desktop !== 'origin-only') delete req.headers.origin
    }
    return relay.route.handler(req, res, desktop === 'unadmitted' ? undefined : { admitted: true })
  })
  await new Promise((resolve, reject) => http.once('error', reject).listen(0, '127.0.0.1', resolve))
  t.after(() => { http.closeAllConnections(); http.close() })
  const port = http.address().port, dir = join(root, String(port)), host = `127.0.0.1:${port}`
  const { mkdir, rename } = await import('node:fs/promises')
  await mkdir(dir, {mode:0o700})
  const relay = createRelay(join(dir, 'radar-ui-v1.sock'), port)
  await relay.listen()
  t.after(async () => { relay.close(); await rm(root, {force:true, recursive:true}) })
  const origin = `http://${host}`
  assert.equal(relay.route.auth, 'required')
  assert.equal(relay.route.kind, 'prefix')
  assert.equal(relay.route.path, '/agent-radar-ui-v1')
  const fetch = (url, init) => globalThis.fetch(origin + url, { ...init, headers: { origin, 'sec-fetch-site':'same-origin', ...init.headers } })
  const take = '/agent-radar-ui-v1/take'
  const headers = { 'content-type':'application/json', 'x-radar-ui':'1' }
  assert.equal((await fetch(take, {method:'GET'})).status, 405)
  assert.equal((await fetch(take, {method:'POST', headers:{...headers,origin:'https://other.invalid'}, body:'{}'})).status, 403)
  assert.equal((await fetch(take, {method:'POST', headers, body:'x'.repeat(65)})).status, 413)
  assert.equal((await fetch(take, {method:'POST', headers, body:'{}'})).status, 200)
  const forwarded = (kind, marker='1') => fetch(take, {method:'POST', headers:{...headers,'x-radar-ui':marker,'x-test-forward':kind}, body:'{}'})
  assert.equal((await forwarded('desktop')).status, 200)
  for (const kind of ['unadmitted','site-only','origin-only']) assert.equal((await forwarded(kind)).status, 403)
  assert.equal((await forwarded('desktop','0')).status, 403)
  const chunked = async function* (end) { yield '{'; yield end }
  assert.equal((await fetch(take, {method:'POST', headers, body:chunked('}'), duplex:'half'})).status, 200)
  assert.equal((await fetch(take, {method:'POST', headers, body:chunked(' '.repeat(64)+'}'), duplex:'half'})).status, 413)
  assert.equal((await fetch(take, {method:'POST', headers, body:'[]'})).status, 400)
  let time = Date.now(), mode = 'ok', selected, dispose, tick
  const a = 'session-test-a', b = 'session-test-b', ids = [a,b]
  const calls = [], notices = []
  const byId = Object.fromEntries(ids.map(id => [id, {id, title:'同名'}]))
  const tasks = [1,2,3,4].map(n => ({subject:'步骤'+n, status:n === 4 ? 'in_progress':'completed'}))
  const document = {visibilityState:'hidden',hasFocus:()=>mode!=='blur'}
  const marks = []
  const bindings = Object.fromEntries(ids.map(id=>[id,{
    session:{getSnapshot:()=>({sessionId:id,openState:mode === 'error' ? 'error':'open'})},
    eventSource:{getSnapshot:()=>({entries:marks})},
  }]))
  const services = {
    uiWorkspace:{openSession(id){ calls.push(id); selected = mode === 'wrong' ? a : id }},
    layout:{panelInfo:{getSnapshot:()=>({activePanelId: mode === 'panel' ? 'settings':null})}},
    sessions:{list:{getSnapshot:()=>({phase:'ready',ids,byId, projectionsBySession:{[b]:{values:{agentTeam:{tasks}}}}})},
      subagentAddress:()=>undefined, retainInfo:id=>({getSnapshot:()=>({retainedBy:{mainView:Number(selected===id)}})}),
      binding:id=>bindings[id]}
  }
  const window = { __ModuleLoader__:{ load({factory}) { factory().apply({get:key=>services[key],effect:fn=>{dispose=fn()}}) } } }
  window.top = window.self = window
  runInNewContext(await readFile(new URL('../../dsh-radar-connector/client.js',import.meta.url),'utf8'),{
    window, document, crypto:webcrypto, TextEncoder, AbortSignal, setTimeout, clearTimeout,
    requestAnimationFrame:fn=>setTimeout(fn,1), Date:class extends Date {static now(){return time}},
    fetch: (url, init) => fetch(url, {...init, headers:{...init.headers, 'x-test-forward':'desktop'}}), setInterval(fn){tick=fn;return setInterval(fn,8)}, clearInterval })
  t.after(()=>dispose())
  await tick()
  const save = async (name, value) => {
    await writeFile(join(dir,name+'.tmp'),JSON.stringify(value),{mode:0o600})
    await rename(join(dir,name+'.tmp'),join(dir,name))
  }
  await save('radar-url.json',{port,host:String(port),url:origin+'/x-radar/radar',updatedAt:time,standaloneFeed:'active-roots-v1'})
  async function publish(order) {
    await save('active-roots-v1.json',{ok:true,eventModel:'1.0.0',dsh:{port,url:origin},generatedAt:new Date(++time).toISOString(),
      sources:{sessions:'sessionController'},items:order.map(id=>({kind:'session',agent:'dsh',id:hash(id),status:'running',runningBy:'team',title:'同名'}))})
  }
  await publish(ids)
  const now=()=>time
  const adapter = createDshAdapter({hostsDirectory:root,now,pollMs:20,installedProbe:()=>({installed:true,running:true,version:'test'}),
    listenerProbe:()=>({pid:123,identity:hash('test host')})})
  const runtime = createRuntime({adapters:[adapter],now,projection:createStandaloneProjection({now}),onNotifications:n=>notices.push(...n)})
  t.after(()=>runtime.stop())
  const grant = async plan => (await runtime.connect([{src:'dsh',allow:true,planId:plan.planId}])).find(row=>row.src==='dsh')
  const rows = await runtime.start()
  await grant(rows.find(row=>row.src==='dsh').plan)
  const items = ()=>runtime.feed().items
  assert.equal(items().length,2)
  assert.ok(items().every(row=>!row.actions.length && !row.progress))
  const ref = id => hash(JSON.stringify([hash('test host'),'active-roots-v1',hash(id)]))
  const resume = id => runtime.invoke('dsh','resume',ref(id),clickTarget(items().find(r=>r.ref===ref(id)) ?? {id:'absent'}))
  await assert.rejects(resume(b))
  const preview = runtime.dshNavigationPreview()
  await runtime.connect([{src:'dsh',allow:false,planId:preview.planId}])
  assert.equal((await grant(preview)).navigationEnabled,false)
  assert.equal((await grant(runtime.dshNavigationPreview())).navigationEnabled,true)
  assert.equal((await grant(runtime.dshCompletionPreview())).completionEnabled,true)
  await publish([b,a])
  await until(()=>items().some(row=>row.progress))
  assert.deepEqual(items().find(row=>row.ref===ref(b)).progress,{done:3,total:4,current:'步骤4'})
  assert.equal(items().find(row=>row.ref===ref(a)).progress,undefined)
  for (const id of ids) assert.deepEqual(await resume(id),{invoked:true,selected:true,pid:123})
  assert.deepEqual(calls,ids)
  byId[b].parentId = a
  await assert.rejects(resume(b))
  assert.deepEqual(calls,ids,'newly parented target cannot navigate')
  delete byId[b].parentId
  for (mode of ['wrong','error','panel']) await assert.rejects(resume(b))
  assert.equal(calls.length,5)
  mode='ok'
  await save('radar-sessions.json',{finished:{[b]:time+1},finishedAt:{[b]:time+1},running:{[a]:time}})
  await publish([a])
  await until(()=>notices.length===1)
  assert.equal(items().find(row=>row.ref===ref(b)).progress.done,3)
  await resume(b)
  assert.equal(selected,b)
  const finish=time
  marks.push({event:{type:'turn/end',time:finish}})
  const step = async () => {
    time=Math.max(time,Date.now()-2)
    await publish([a])
    await until(()=>items().find(r=>r.ref===ref(a))?.updatedAt===time)
  }
  await step()
  assert.ok(items().some(r=>r.ref===ref(b)),'hidden open is not a read receipt')
  document.visibilityState='visible'
  for (mode of ['blur','panel','error']) {
    await step()
    assert.ok(items().some(r=>r.ref===ref(b)))
  }
  mode='ok'
  selected=a
  await step()
  assert.ok(items().some(r=>r.ref===ref(b)),'different same-title row')
  selected=b
  marks.push({event:{type:'turn/start',time:finish+1}})
  await step()
  assert.ok(items().some(r=>r.ref===ref(b)),'a later turn invalidates the proof')
  marks.pop()
  await step()
  await until(()=>!items().some(r=>r.ref===ref(b)))
  assert.equal(calls.length,6,'manual selection never dispatches navigation')
  await publish([a,b])
  await until(()=>items().some(r=>r.ref===ref(b)&&r.status==='running'))
  await runtime.revoke('dsh')
  await assert.rejects(resume(a))
  assert.equal(calls.length,6)
})


test('DSH foreground PID follows only the verified local desktop process family', async () => {
  const controller = new AbortController()
  const exe = '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness'
  const uid = process.getuid()
  const rows = new Map([[44,{uid,parent:33,exe}], [33,{uid,parent:1,exe}]])
  const lookup = id => rows.get(id)
  const owner = () => desktopOwner('44', controller.signal, lookup)
  assert.equal(await owner(),33)
  assert.equal(await desktopOwner(33,controller.signal,lookup),33)
  for (const change of [{uid:uid+1},{exe:'/tmp/DeepSeek Harness'},{parent:44}]) {
    rows.set(33,{uid,parent:1,exe,...change})
    await assert.rejects(owner(), {code:'OUTCOME_UNKNOWN'})
  }
  rows.delete(33)
  await assert.rejects(owner(), {code:'OUTCOME_UNKNOWN'})
  controller.abort()
  await assert.rejects(owner(), {name:'AbortError'})
})
