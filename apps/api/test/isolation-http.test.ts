import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { test, type TestContext } from 'node:test'
import { sql } from 'kysely'
import { hash } from '../src/isolation/access.ts'
import { startApi } from '../src/start.ts'
import type { ApiOptions } from '../src/routes/types.ts'
import { base, command, enter, http, pathFor, stream, task } from '../testing/beta-http.ts'
import { invite, isolated, origin } from '../testing/isolation.ts'
import { plan } from '../testing/pressure.ts'

const [first,second] = plan.erase.messages
function latch() {
  let resolve!: () => void
  const promise = new Promise<void>(r=>{resolve=r})
  return {promise,resolve}
}
const ip = () => '2001:db8::'+randomBytes(2).toString('hex')+':'+randomBytes(2).toString('hex')
async function fixture(t: TestContext, options: ApiOptions = {}) {
  const core = await isolated(t)
  const {env,tokens} = core
  const flags = {
    FEATURE_MEMORY_CHAT:'true',FEATURE_RETRIEVAL_CHAT:'true',FEATURE_TASK_MODE:'true',FEATURE_DECISIONS:'true',
  }
  const server = await startApi({...env,...flags},0,options)
  t.after(server.close)
  const host = server.origin, matter = randomUUID()
  const owner = await enter(host,tokens[0],ip())
  const root = pathFor(matter)
  const get = (suffix='') => http(host,root+suffix,owner)
  const post = (body:unknown,suffix='/commands') => http(host,root+suffix,{...owner,body})
  async function send(body:unknown) {
    const result = await post(body)
    assert.equal(result.status,200,result.body?.error)
    return result.body
  }
  return {...core,matter,server,host,owner,root,get,post,send,flags}
}

test('isolated HTTP requires a trusted origin, one invitation and a host-only cookie, including repeated visits',async t=>{
  const {tokens,control,host,owner,env,root} = await fixture(t)
  const session = base+'/session'
  const token = tokens[1], source = ip()
  assert.equal((await http(host,'/api/session',{method:'POST'})).status,404)
  assert.equal((await http(host,root,{cookie:'prism_guest='+invite()})).status,401)
  assert.equal((await http(host,root,{cookie:owner.cookie+'; '+owner.cookie})).status,401)
  assert.equal((await http(host,session,{token:invite()})).status,403)
  assert.equal((await http(host,session,{token,headers:{Origin:'https://example.test'}})).status,403)
  assert.equal((await http(host,session,{token,headers:{Host:'example.test'}})).status,403)
  assert.equal((await http(host,session,{token,headers:{'X-Forwarded-For':'192.0.2.1, 192.0.2.2'}})).status,403)
  const invited = await http(host,base+'/access')
  assert.equal(invited.body.mode,'invite')
  assert.deepEqual(invited.body.features,{memory:true,retrieval:true,taskMode:true,decisions:true})
  const response = await http(host,session,{token,ip:source})
  assert.equal(response.status,204)
  const cookie = response.headers['set-cookie']![0]
  assert.ok(/^__Host-prism_beta=[\w-]{43}; Path=\/; Secure; HttpOnly; SameSite=Strict$/.test(cookie))
  assert.equal((await http(host,session,{token,ip:source})).status,403)
  const again = await http(host,session,{...owner,method:'POST'})
  assert.equal(again.status,204)
  assert.equal(again.headers['set-cookie'],undefined)
  control({version:'v2'})
  const pinned = await http(host,base+'/access',owner)
  assert.equal(pinned.body.version,'v1')
  assert.equal(pinned.body.mode,'readonly')
  control({invites:[hash(token)],operators:[]})
  assert.equal((await http(host,base+'/access',owner)).status,403)
  await assert.rejects(startApi({...env,P2_ISOLATED:'false'},0),/isolated_mode_required/)
})

test('privacy HTTP checks the owner and version, deletes while streaming and never re-emits a late result',async t=>{
  const pending = latch(), release = latch()
  let paused = false,deleted = false,after = 0,bodySignal:AbortSignal|undefined
  const {owner,host,root,get,post,send,matter,tokens,db} = await fixture(t,{
    async beforeModel({lane,signal}) {
      if (!paused) return
      if (deleted) after++
      if (lane==='body') { bodySignal=signal; pending.resolve(); await release.promise }
    },
  })
  const other = await enter(host,tokens[1],ip())
  const original = command('chat',0,{text:first})
  const answer = await send(original)
  assert.equal(answer.source,'model')
  const detail = await get('/privacy')
  assert.equal(detail.status,200)
  assert.equal(detail.body.version,1)
  assert.equal(detail.body.counts.messages,1)
  assert.equal(detail.body.retention.matterDays,30)
  const file = await get('/export')
  assert.equal(file.status,200)
  assert.ok(file.headers['content-disposition']?.startsWith('attachment'))
  assert.equal(file.body.messages[0].text,first)
  assert.equal((await post({approved:false},'/evaluation')).status,400)
  assert.equal((await post({approved:true},'/evaluation')).status,204)
  const audit = base+'/internal/traces?matterId='+matter
  assert.equal((await http(host,audit,other)).status,403)
  assert.equal((await http(host,audit,owner)).body.reviews.length,1)
  assert.equal((await http(host,root+'/export',other)).status,404)
  const del = {requestId:randomUUID(),expectedVersion:2,confirm:true}
  assert.equal((await post(del,'/delete')).status,409)
  assert.equal((await post({...del,expectedVersion:1,extra:true},'/delete')).status,400)
  assert.equal((await post('{"requestId":"a","requestId":"b","expectedVersion":1,"confirm":true}','/delete')).status,400)
  assert.equal((await http(host,root+'/delete',{...other,body:{...del,expectedVersion:1}})).status,404)
  const events = await stream(host,root+'/events',owner)
  assert.equal(events.statusCode,200)
  const chunks: string[] = []
  events.on('data',part=>chunks.push(String(part)))
  const ended = once(events,'end')
  paused = true
  const running = post(command('chat',1,{text:second}))
  await Promise.race([pending.promise,running.then(()=>assert.fail('no model start'))])
  try {
    assert.equal((await post(del,'/delete')).status,204)
    deleted = true
    await ended
  } finally { release.resolve() }
  const final = await running
  assert.notEqual(final.status,200)
  assert.equal(after,0)
  assert.equal(bodySignal?.aborted,true)
  assert.ok(chunks.every(s=>!s.includes('answer_delta') && !s.includes('reply')))
  assert.equal((await post(del,'/delete')).status,204)
  for (const suffix of ['','/privacy','/export','/events']) assert.equal((await get(suffix)).status,404)
  assert.equal((await http(host,audit,owner)).status,404)
  assert.equal((await post(original)).status,404)
  assert.equal((await post(command('chat',0,{text:'再次打开'}))).status,404)
  const {rows} = await sql`select 1 from matter_message where matter_id=${matter}
    union all select 1 from agent_run where matter_id=${matter}
    union all select 1 from isolation_trace where matter_id=${matter}`.execute(db)
  assert.equal(rows.length,0)
})

test('an atomic read-only switch preserves a paused task, a committed edit and an earlier deletion',async t=>{
  let calls = 0
  const {send,get,host,post,control,owner,tokens,env,db,matter} = await fixture(t,{async beforeModel(){calls++}})
  const firstRequest = command('chat',0,{text:first})
  await send(firstRequest)
  const edit = command('edit',1,{messageId:firstRequest.requestId,sourceVersion:1,text:second})
  await send(edit)
  const job = task(2)
  const waiting = await send(job)
  assert.equal(waiting.status,'paused')
  const old = pathFor(randomUUID())
  const deleted = await http(host,old+'/commands',{...owner,body:command('chat',0,{text:first})})
  assert.equal(deleted.status,200)
  assert.equal((await http(host,old+'/delete',{...owner,body:{requestId:randomUUID(),expectedVersion:1,confirm:true}})).status,204)
  const before = calls
  control({enabled:false})
  const visitor = await http(host,base+'/access')
  assert.equal(visitor.body.mode,'legacy')
  assert.equal(visitor.body.legacyOrigin,env.P2_LEGACY_ORIGIN)
  assert.equal((await http(host,base+'/access',owner)).body.mode,'readonly')
  assert.equal((await http(host,base+'/session',{token:tokens[1]})).status,503)
  assert.equal((await post(command('chat',2,{text:'关闭后不应派发'}))).body.error,'read_only')
  assert.equal((await post(command('task_resume',2,{runId:waiting.runId,runVersion:waiting.runVersion,approved:true}))).status,503)
  assert.equal((await send(job)).runId,waiting.runId)
  assert.equal((await send(edit)).replayed,true)
  assert.equal((await get()).body.messages[0].text,second)
  assert.equal((await get('/export')).body.readonly,true)
  assert.equal((await get('/task/'+waiting.runId)).body.status,'paused')
  assert.equal((await http(host,old,owner)).status,404)
  assert.equal(calls,before)
  const {rows} = await sql`select 1 from prism_p1.matter where matter_id=${matter}`.execute(db)
  assert.equal(rows.length,0)
  control()
  assert.equal((await http(host,base+'/access',owner)).body.mode,'open')
  assert.equal((await get()).body.activeTask.runId,waiting.runId)
  assert.equal((await send(command('task_resume',2,{runId:waiting.runId,runVersion:waiting.runVersion,approved:true}))).status,'done')
  assert.ok(calls>before)
})
