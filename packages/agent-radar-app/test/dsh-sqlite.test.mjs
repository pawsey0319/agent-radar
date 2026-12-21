import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createDshAdapter } from '../src/providers/dsh.js'
import { createRuntime } from '../src/runtime.js'
import { createStandaloneProjection } from '../../radar-core/src/standalone-projection.js'

async function until(predicate) {
  for (let i=0; i<150; i++) { if (predicate()) return; await delay(10) }
  assert.fail('timed out waiting for isolated DSH provider')
}

async function fixture(t) {
  const home = await realpath(await mkdtemp('/tmp/ar-dsh-db-'))
  const root = join(home,'sessions'), hostsDirectory = join(home,'absent')
  const dir = join(root,'.segments'), path = join(dir,'sessions.sqlite')
  await mkdir(dir,{recursive:true})
  const db = new DatabaseSync(path)
  const locks = new Set(), lock = id => join(root,'_no-cwd',id,'session.lock')
  const state = {now:Date.now(), owner:'process-1', probes:0}
  const now = () => state.now
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE events(session_id TEXT, seq INTEGER, time INTEGER, type TEXT, data TEXT, codec INTEGER);
    CREATE VIEW session_events AS SELECT * FROM events;
    CREATE VIEW session_summary AS SELECT session_id,1000 AS created_at,NULL AS cwd,NULL AS parent_session,
      CASE WHEN session_id='child' THEN 'subagent' END AS origin,0 AS inherited_count,
      COUNT(*) AS event_count, MAX(time) AS last_event_time FROM events GROUP BY session_id;`)
  function append(id,type,data,{time=++state.now,codec=0}={}) {
    db.prepare('INSERT INTO events SELECT ?,count(*),?,?,?,? FROM events WHERE session_id=?').run(id,time,type,codec===0 ? JSON.stringify(data) : Buffer.from('opaque'),codec,id)
  }
  for (const id of ['first','second','child']) {
    await mkdir(join(root,'_no-cwd',id),{recursive:true})
    await writeFile(lock(id),'')
    locks.add(lock(id))
    append(id,'session/title',{source:{kind:'user'},title:'同名'})
    append(id,'user/message',{content:'unrelated conversation'})
  }
  const adapter = createDshAdapter({hostsDirectory,sessionsDirectory:root,now,pollMs:15,
    installedProbe:()=>({installed:true,running:true,version:'fixture'}),
    listenerProbe:()=>assert.fail('no connector'), fetchFeed:()=>assert.fail('no http'),
    ownerProbe:async()=>{state.probes++;return {id:state.owner,since:1,names:locks}}})
  const notices = []
  const runtime = createRuntime({adapters:[adapter],now,projection:createStandaloneProjection({now,ttlBySource:{dsh:{staleMs:20_000}}}),onNotifications:batch=>notices.push(...batch)})
  t.after(async()=>{await runtime.stop();db.close();await rm(home,{recursive:true})})
  return {home,path,state,adapter,locks,lock,runtime,notices,append}
}

test('DSH without a bridge: explicit scope, root activity, silence, loss of one writer, turn outcomes and revoke',async t=>{
  const {state,locks,lock,runtime,notices,append,adapter}=await fixture(t)
  append('first','turn/start',{turn:1})
  const rows=await runtime.start()
  const plan=rows.find(row=>row.src==='dsh').plan
  assert.equal(state.probes,0)
  assert.equal(plan.reads.length,4)
  assert.deepEqual(plan.writes,[])
  assert.equal(adapter.navigationPlan(),null)
  assert.equal(adapter.completionPlan(),null)
  assert.deepEqual(adapter.capabilities(),[])
  assert.throws(()=>adapter.apply({...plan,reads:[]},{src:'dsh',allow:true},{signal:new AbortController().signal}),{code:'NOT_AUTHORIZED'})
  await runtime.connect([{src:'dsh',allow:true,planId:plan.planId}])
  const feed=()=>runtime.feed()
  assert.equal(feed().counts.running,0)
  append('first','turn/end',{turn:1,reason:{kind:'completed'}})
  for (const id of ['first','second','child']) append(id,'turn/start',{turn:2})
  append('first','team/task',{teamId:'t',version:2,task:{id:'one',status:'completed'}})
  append('first','team/task',{teamId:'t',version:2,task:{id:'two',status:'in_progress'}})
  await until(()=>feed().counts.running===2)
  assert.equal(notices.length,0)
  assert.equal(feed().items.length,2)
  assert.deepEqual(feed().items.find(r=>r.progress).progress,{done:1,total:2})
  assert.ok(feed().items.every(r=>r.title==='同名' && !r.actions.length))
  assert.doesNotMatch(JSON.stringify(feed()),/unrelated conversation|first|second/)
  const times=feed().items.map(r=>r.updatedAt)
  state.now+=25_000
  const tick=state.probes
  await until(()=>state.probes>tick+1)
  assert.equal(feed().counts.running,2,'verified per-session writers preserve silent activity')
  assert.deepEqual(feed().items.map(r=>r.updatedAt),times)
  append('first','step/start',{turn:2,step:2})
  append('second','step/start',{turn:2,step:2})
  await until(()=>feed().counts.running===2 && feed().items.every(r=>r.updatedAt>times[0]))
  locks.delete(lock('second'))
  await until(()=>feed().counts.running===1)
  assert.equal(notices.length,0)
  append('first','turn/end',{turn:2,reason:{kind:'completed'}})
  await until(()=>notices.length===1)
  assert.equal(notices[0].target.status,'done')
  append('first','turn/start',{turn:3})
  append('first','turn/end',{turn:3,reason:{kind:'error'}})
  await until(()=>notices.length===2)
  assert.equal(notices[1].target.status,'failed')
  append('first','turn/start',{turn:4})
  append('first','tool/call',{input:'ignored'})
  await until(()=>feed().items.some(r=>r.status==='unknown'&&r.updatedAt===state.now))
  assert.equal(feed().counts.running,0)
  append('first','step/start',{turn:4,step:2})
  await until(()=>feed().counts.running===1)
  append('first','turn/end',{turn:4,reason:{kind:'aborted'}})
  await until(()=>feed().items.some(r=>r.status==='canceled'))
  await runtime.revoke('dsh')
  const probes=state.probes
  await delay(60)
  assert.equal(state.probes,probes)
  assert.equal(feed().items.length,0)
})

test('DSH without a bridge: refuse a changed writer, ignore old compressed JSONL and refuse linked stores',async t=>{
  const {state,runtime,adapter,home,path,append}=await fixture(t)
  const plan=(await runtime.start()).find(r=>r.src==='dsh').plan
  await runtime.connect([{src:'dsh',allow:true,planId:plan.planId}])
  append('first','turn/start',{turn:1})
  await until(()=>runtime.feed().counts.running===1)
  state.owner='process-2'
  await until(()=>runtime.feed().counts.running===0)
  const sessionsDirectory=join(home,'other')
  await mkdir(join(sessionsDirectory,'.segments'),{recursive:true})
  await writeFile(join(sessionsDirectory,'session.v4.jsonl.zstd'),'not a public database')
  const isolated=createDshAdapter({hostsDirectory:join(home,'absent'),sessionsDirectory})
  const signal=new AbortController().signal
  await assert.rejects(isolated.plan({signal}),{code:'UNSUPPORTED'})
  await symlink(path,join(sessionsDirectory,'.segments','sessions.sqlite'))
  await assert.rejects(isolated.plan({signal}),{code:'PERMISSION_DENIED'})
  adapter.revoke()
})

test('DSH ignores an expired end for another turn, but retires an expired end of the current turn',async t=>{
  const {state,runtime,notices,append}=await fixture(t)
  const plan=(await runtime.start()).find(r=>r.src==='dsh').plan
  await runtime.connect([{src:'dsh',allow:true,planId:plan.planId}])
  append('first','turn/start',{turn:1})
  const oldTime=state.now
  await until(()=>runtime.feed().counts.running===1)
  append('first','turn/end',{turn:1,reason:{kind:'aborted'}})
  await until(()=>runtime.feed().items.some(r=>r.status==='canceled'))
  append('first','turn/start',{turn:2})
  await until(()=>runtime.feed().counts.running===1)
  state.now+=25_000
  let tick=state.probes
  await until(()=>state.probes>tick+1)
  append('first','turn/end',{turn:1,reason:{kind:'completed'}},{time:oldTime})
  tick=state.probes
  await until(()=>state.probes>tick+1)
  assert.equal(runtime.feed().counts.running,1,'an expired end from turn 1 cannot retract turn 2')
  append('first','turn/end',{turn:2,reason:{kind:'completed'}},{time:oldTime+2})
  await until(()=>runtime.feed().counts.running===0)
  assert.ok(runtime.feed().items.some(r=>r.status==='unknown'))
  assert.deepEqual(notices.map(n=>n.target.status),['canceled'], 'neither expired end emits a result')
})

test('DSH an unreadable end withdraws writer proof until a new verified turn, without guessing a result',async t=>{
  const {state,runtime,notices,append}=await fixture(t)
  const plan=(await runtime.start()).find(r=>r.src==='dsh').plan
  await runtime.connect([{src:'dsh',allow:true,planId:plan.planId}])
  append('first','turn/start',{turn:1})
  await until(()=>runtime.feed().counts.running===1)
  append('first','turn/end',null,{codec:1})
  await until(()=>runtime.feed().counts.running===0)
  assert.ok(runtime.feed().items.some(r=>r.status==='unknown'))
  assert.deepEqual(notices,[])
  append('first','step/start',{turn:1})
  const tick=state.probes
  await until(()=>state.probes>tick+1)
  assert.equal(runtime.feed().counts.running,0)
  append('first','turn/start',{turn:2})
  await until(()=>runtime.feed().counts.running===1)
  append('first','turn/end',{turn:2,reason:{kind:'completed'}})
  await until(()=>notices.length===1)
  assert.equal(notices[0].target.status,'done')
})
