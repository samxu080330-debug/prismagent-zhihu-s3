import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { migrateMemory } from '@prism/memory/mysql'
import { migrateRetrieval } from '@prism/retrieval'
import { connect } from '@prism/db'
import { startApi } from '../src/start.ts'
import type { ApiOptions } from '../src/routes/types.ts'

async function fixture(t:TestContext,options:ApiOptions={},enabled=true) {
  const env = {...process.env,FEATURE_MEMORY_CHAT:String(enabled),FEATURE_RETRIEVAL_CHAT:String(enabled),FEATURE_TASK_MODE:String(enabled)}
  const db = connect()
  try { await migrateMemory(db); await migrateRetrieval(db) } finally { await db.destroy() }
  const server = await startApi(env,0,options)
  t.after(server.close)
  const base = server.origin + '/api/p1', matterId = randomUUID()
  const root = base + '/matters/' + matterId
  const session = async () => {
    const response = await fetch(base+'/session',{method:'POST'})
    assert.equal(response.status,204)
    return response.headers.get('set-cookie')!.split(';')[0]
  }
  const cookie = await session()
  const get = (path='',as=cookie) => fetch(root+path,{headers:{cookie:as}})
  const snapshot = async () => { const r = await get(); assert.equal(r.status,200); return r.json() }
  const post = (input:object,as=cookie) => fetch(root+'/commands',{method:'POST',
    headers:{cookie:as,'content-type':'application/json'},body:JSON.stringify({requestId:randomUUID(),topic:1,...input})})
  const send = async (input:object) => {
    const r = await post(input)
    const body = await r.json()
    assert.equal(r.status,200,JSON.stringify(body))
    return body
  }
  return {server,root,env,cookie,session,get,snapshot,post,send}
}
const first = {kind:'chat',text:'我喜欢清晨',expectedVersion:0,requestId:'start'}
const job = {kind:'task_start',tier:'quick',funding:'team',plan:['核资料','写报告'],approvedCostLimit:300_000,expectedVersion:1}

test('真实 API 与 MySQL 同源、访客隔离、幂等重放、默认开关及任务关闭',async t => {
  const {root,cookie,send,get,post,snapshot,session} = await fixture(t,{},false)
  assert.equal((await fetch(root)).status,401)
  assert.equal((await fetch(root+'/events',{headers:{cookie,origin:'https://different.example'}})).status,403)
  const reply = await send(first)
  assert.equal(reply.source,'model')
  assert.deepEqual(await send(first),reply)
  assert.equal((await post({...first,text:'改过'})).status,409)
  assert.equal((await get('',await session())).status,404)
  const view = await snapshot()
  assert.deepEqual(view.features,{memory:false,retrieval:false,taskMode:false})
  assert.equal(view.answers.length,1)
  assert.equal(view.answers[0].requestId,'start')
  assert.equal(view.answers[0].citations[0].quote,first.text)
  assert.equal((await post(job)).status,503)
  assert.equal((await post({kind:'material_add',text:'资料',expectedVersion:1})).status,503)
  assert.equal((await post({kind:'memory_grant',expectedVersion:1})).status,503)
  assert.equal((await post({...first,requestId:'__prism_something'})).status,400)
})

test('任务核准后读材料、暂停、恢复、只读和限流；深档拒绝团队资金',async t => {
  const {env,send,post,get,snapshot} = await fixture(t)
  await send(first)
  await send({kind:'material_add',text:'资料载明清晨开放。',expectedVersion:1})
  assert.equal((await post({...job,tier:'deep'})).status,400)
  const pending = await send(job)
  assert.equal(pending.status,'paused')
  assert.equal(pending.pause.action,'request_permission')
  assert.ok(pending.progress.some((p:{actions:string[]}) => p.actions.includes('read_source')))
  const key = {runId:pending.runId,runVersion:pending.runVersion}
  assert.equal((await snapshot()).activeTask.runId,pending.runId)
  assert.equal((await post({kind:'task_resume',...key,expectedVersion:1,approved:false})).status,403)
  const command = {kind:'task_resume',...key,expectedVersion:1,approved:true,requestId:'resume-once'}
  const result = await send(command)
  assert.equal(result.status,'done')
  assert.deepEqual(await send(command),result)
  const second = await send(job)
  assert.equal((await post(job)).status,429)
  env.FEATURE_TASK_MODE='false'
  assert.equal((await post(job)).status,503)
  assert.equal((await send({kind:'task_cancel',runId:second.runId})).status,'cancelled')
  assert.equal((await (await get('/task/'+pending.runId)).json()).report.summary,result.report.summary)
})

const rights = {retain:true,excerpt:true,recommend:true,cite:true,crossDomain:false}
const grant = {kind:'memory_grant',expectedConsentVersion:0,rights,expectedVersion:1}
const save = {kind:'memory_save',expectedConsentVersion:1,messageId:'start',sourceVersion:1,quote:first.text,expectedVersion:1}

test('回读按当前授权重建所有引用，撤权后重放与 GET 都剔除派生回答',async t => {
  const {send,snapshot} = await fixture(t)
  await send(first)
  await send(grant)
  assert.equal((await send(save)).action,'ADD')
  const remembered = (await snapshot()).memories[0]
  assert.equal(remembered.owner,undefined)
  const second = {...first,requestId:'second',text:'清晨开放吗',expectedVersion:1}
  const answer = await send(second)
  assert.equal(answer.citations[0].ref,'memory:'+remembered.id)
  assert.deepEqual((await snapshot()).answers.at(-1),answer)
  await send({...grant,expectedVersion:2,expectedConsentVersion:1,rights:{...rights,recommend:false}})
  assert.equal((await snapshot()).answers.length,1)
  assert.equal((await send(second)).source,'stale')
  await send({kind:'material_add',text:'开放时间为清晨。',expectedVersion:2,requestId:'paper'})
  const read = await send({...second,requestId:'third',expectedVersion:2})
  assert.equal(read.citations[0].messageId,'paper')
  assert.deepEqual((await snapshot()).answers.at(-1),read)
  await send({kind:'material_delete',id:'paper',expectedVersion:3})
  const after = await snapshot()
  assert.deepEqual(after.materials,[])
  assert.equal(after.answers.length,1)
})
