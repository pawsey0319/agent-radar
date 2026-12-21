import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'
import { createRuntime } from '../src/runtime.js'
import { runWorker } from '../src/worker.js'
import { projectionFixture, select, sourceFixture } from './fixtures/providers.mjs'

const src = 'codex', ref = 'shared', action = 'resume'
const I = { id:'codex:@one', instanceId:'I', turnKey:'first' }
const J = { id:'codex:@two', instanceId:'J', turnKey:'first' }
const row = target => ({ src, ref, title:'同名', status:'done', actions:['resume'], ...target })
const blocker = row({id:'other',ref:'other'})
const gate = {id:'other',instanceId:null,turnKey:null}
const unavailable = {code:'ACTION_UNAVAILABLE'}

function fixture() {
  const adapter = sourceFixture(src), projection = projectionFixture()
  const state = { items:[row(I),blocker], calls:[], ok:true }
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  projection.snapshot = () => ({ok:state.ok,items:state.items,counts:{doneUnread:state.items.length}})
  adapter.invoke = async (method, key) => {
    state.calls.push([method,key,state.items.find(x=>x.ref===key)?.instanceId])
    if (key === 'other') { entered.resolve(); await release.promise }
  }
  return {options:{adapters:[adapter],projection},state,entered,release}
}

for (const [label, change] of Object.entries({
  'same ref changed from I to J': state => {state.items=[row(J),blocker]},
  'same ref and id but different instance': state => {state.items[0].instanceId='J'},
  'same instance, different id': state => {state.items[0].id='changed'},
  'next turn': state => {state.items[0].turnKey='second'},
  'disappeared': state => {state.items.shift()},
  'no longer actionable': state => {state.items[0].actions=[]},
  'stale with leftover action': state => {state.items[0].status='stale'},
  'projection failure': state => {state.ok=false},
  'reordered with ambiguous ref': state => {state.items=[blocker,row(J),row(I)]},
  'duplicate even if second row is disabled': state => {state.items.push({...row(J),actions:[]})},
  'caller mutates expected to match replacement': (state,target) => {state.items[0]=row(J);Object.assign(target,J)},
})) test('queued click rejects '+label,async t=>{
  const {options,state,entered,release}=fixture()
  const runtime=createRuntime(options)
  t.after(runtime.stop)
  await runtime.connect([select(await runtime.start(),src)])
  const first=runtime.invoke(src,action,'other',gate)
  await entered.promise
  const target={...I}
  const queued=runtime.invoke(src,action,ref,target)
  change(state,target)
  const before=runtime.feed()
  release.resolve()
  await first
  const outcome = await queued.then(()=> 'invoked',error=>error.code)
  assert.deepEqual({outcome,calls:state.calls},{outcome:'ACTION_UNAVAILABLE',calls:[[action,'other',undefined]]})
  assert.deepEqual(runtime.feed(),before,'rejecting a click must not acknowledge the result')
})

test('dispatch rechecks after serial admission and the run microtask boundary',async t=>{
  const {options,state}=fixture()
  const runtime=createRuntime(options)
  t.after(runtime.stop)
  await runtime.connect([select(await runtime.start(),src)])
  const click=runtime.invoke(src,action,ref,I)
  queueMicrotask(()=>{state.items[0]=row(J)})
  await assert.rejects(click,unavailable)
  assert.deepEqual(state.calls,[])
})

test('pre-queue mismatch cannot become valid by dequeue time; stable target survives unrelated reorder',async t=>{
  const {options,state,entered,release}=fixture()
  const runtime=createRuntime(options)
  t.after(runtime.stop)
  await runtime.connect([select(await runtime.start(),src)])
  const first=runtime.invoke(src,action,'other',gate)
  await entered.promise
  state.items[0]=row(J)
  const invalid=assert.rejects(runtime.invoke(src,action,ref,I),unavailable)
  state.items[0]=row(I)
  const target={...I}
  const stable=runtime.invoke(src,action,ref,target)
  Object.assign(target,J)
  state.items.reverse()
  release.resolve()
  await Promise.all([invalid,first])
  assert.deepEqual(await stable,{invoked:true})
  assert.deepEqual(state.calls,[[action,'other',undefined],[action,ref,'I']])
  assert.equal(runtime.feed().counts.doneUnread,2)
})

test('worker pipe: malformed, incomplete or stale targets never dispatch; nullable fields must be explicit',async t=>{
  const {options,state}=fixture()
  const input=new PassThrough(), output=new PassThrough()
  const replies=new Map()
  const lines=createInterface({input:output})
  lines.on('line',line=>{ const message=JSON.parse(line); if(message.id) replies.get(message.id)?.(message) })
  let seq=0
  function ask(method,params) {
    const id=++seq
    return new Promise(resolve=>{replies.set(id,resolve);input.write(JSON.stringify({id,method,params})+'\n')})
  }
  const worker=runWorker({...options,input,output,sourceOpenOptions:{platform:'linux'}})
  t.after(async()=>{await worker.close();lines.close()})
  await ask('connect',{selections:[select(await worker.ready,src)]})
  const invoke=expected=>ask('invoke',{src,action,ref,expected})
  for(const expected of [undefined,null,[],1,'I',{}, {id:I.id,turnKey:I.turnKey}, {id:I.id,instanceId:'I'},
    {instanceId:'I',turnKey:I.turnKey}, {...I,other:'ignored'}, {...I,instanceId:1}, {...I,instanceId:null},
    {...I,turnKey:null}, {...I,id:' '}, {...I,turnKey:'next'},J]) {
    const result=await invoke(expected)
    assert.deepEqual([result.ok,result.code,state.calls.length],[false,'ACTION_UNAVAILABLE',0])
  }
  assert.equal((await invoke(I)).ok,true)
  state.items=[row({id:'bare'})]
  assert.equal((await invoke({id:'bare'})).code,'ACTION_UNAVAILABLE')
  assert.equal((await invoke({id:'bare',instanceId:null,turnKey:null})).ok,true)
  assert.deepEqual(state.calls,[[action,ref,'I'],[action,ref,undefined]])
  assert.equal((await ask('feed')).result.counts.doneUnread,1)
})
