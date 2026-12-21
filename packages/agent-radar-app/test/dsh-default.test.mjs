import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createRuntime } from '../src/runtime.js'
import { createDshAdapter } from '../src/providers/dsh.js'
import { createStandaloneProjection } from '../../radar-core/src/standalone-projection.js'

test('DSH default storage: installed and running does not mean authorized or connected', async t => {
  const base = await realpath(await mkdtemp('/tmp/ar-default-dsh-'))
  const sessionsDirectory = join(base,'sessions')
  const dir = join(sessionsDirectory,'_no-cwd','fixture')
  await mkdir(dir,{recursive:true})
  await writeFile(join(dir,'session.v4.jsonl.zstd'),'synthetic placeholder',{mode:0})
  await writeFile(join(dir,'session.lock'),'')
  const adapter = createDshAdapter({sessionsDirectory,hostsDirectory:join(base,'absent'),
    installedProbe:()=>({installed:true,running:true,version:'0.3.0-rc.2'}),
    listenerProbe:()=>assert.fail('no listener descriptor'),ownerProbe:()=>assert.fail('no authorized SQLite'),
    fetchFeed:()=>assert.fail('no host requests')})
  const notices=[]
  const runtime = createRuntime({adapters:[adapter],projection:createStandaloneProjection(),onNotifications:batch=>notices.push(...batch)})
  t.after(async()=>{await runtime.stop();await rm(base,{recursive:true})})
  const source = (await runtime.start()).find(row=>row.src==='dsh')
  assert.equal(source.running,true)
  assert.equal(source.authorized,false)
  assert.equal(source.reason,'UNSUPPORTED')
  assert.equal(source.state,'unsupported')
  assert.equal(source.plan,undefined)
  assert.deepEqual(source.actions,[])
  assert.equal(source.completionAvailable,false)
  assert.equal(runtime.feed().ok,false)
  assert.equal(runtime.feed().code,'NO_CONNECTED_SOURCE')
  const retry=(await runtime.discover()).find(row=>row.src==='dsh')
  assert.equal(retry.state,'unsupported')
  assert.equal(runtime.feed().ok,false)
  assert.equal(adapter.navigationPlan(),null)
  assert.equal(adapter.completionPlan(),null)
  await assert.rejects(adapter.subscribe(undefined,()=>assert.fail('published data'),{signal:new AbortController().signal}),{code:'NOT_AUTHORIZED'})
  assert.deepEqual(notices,[])
})
