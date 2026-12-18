import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { createModel, type ModelRequest } from '@prism/model'
import { decisionOptions } from '../src/decision/index.ts'
import { localModel } from '../src/adapters/local-model.ts'
import { deliveryProbes, fixture, scenarios } from '../testing/decisions.ts'

function answer(req:ModelRequest,text:string) {
  const end=req.tools.find(t=>t.function.name==='ask_user') ?? req.tools.find(t=>t.function.name==='answer')!
  const segments=[{text,cites:['s1']}]
  const name=end.function.name
  if (name==='answer') return {name,body:{segments,next:[]}}
  const props=end.function.parameters.properties as {target:{enum:string[]}}
  const input=req.messages.find(m=>m.content.startsWith('<turn_state>'))!.content
  const question=JSON.parse(input.split('<turn_state>')[1].split('<')[0]).本轮提问事项
  return {name,body:{target:props.target.enum[0],segments,question:question ?? '还有什么需要补充？'}}
}

test('H 默认关，通过 J3 交付挂点仅按本段引证核对；伪引不先发流、不存正文',async t=>{
  assert.equal(decisionOptions({}).claimChecker,undefined)
  const verify=decisionOptions({FEATURE_CLAIM_CHECK:'true'}).claimChecker!
  const probes=new Map<string,typeof deliveryProbes[number]>()
  const checked:string[]=[], sent:string[]=[]
  const f=await fixture(t,{},{
    async claimChecker(input) {
      assert.equal(input.evidences.length,1)
      const [original]=input.evidences
      assert.equal(original.ref,'s1')
      assert.equal(original.sourceId,'s1')
      assert.equal(original.version,1)
      assert.ok(deliveryProbes.some(p=>p.source===original.text))
      checked.push(input.segment.text)
      return verify(input)
    },
    modelFor(ctx) {
      if (ctx.lane!=='body') return localModel(ctx,{},'',1,false)
      let reads=0
      const {claim,source}=probes.get(ctx.scope.matterId)!
      return createModel(async function* (req) {
        const {name,body}=reads++===0?{name:'search_materials',body:{query:source.slice(0,3)}}:answer(req,claim)
        sent.push(name)
        yield {sequence:0,providerRequestId:randomUUID(),usage:{inputHitTokens:0,inputMissTokens:100,outputTokens:50},
          finish:'tool_calls',parts:[{type:'tool_call',index:0,callId:randomUUID(),name,argsJson:JSON.stringify(body)}]}
      })
    },
  })
  for (const p of deliveryProbes) {
    const m=f.matter()
    probes.set(m.id,p)
    checked.length=sent.length=0
    await m.init(scenarios[0])
    await m.send({kind:'material_add',text:p.source})
    const stream=(await m.get('/events')).body!.pipeThrough(new TextDecoderStream()).getReader()
    const raw=await m.post({kind:'chat',text:'核对材料中的陈述'})
    assert.equal(raw.status,200)
    const result=await raw.json()
    let visible=''
    const timer=setTimeout(()=>void stream.cancel(),3000)
    try {
      for (;;) {
        const {done,value}=await stream.read()
        if (done) break
        visible+=value
        if (visible.includes('"type":"reply"')) break
      }
    } finally {clearTimeout(timer);await stream.cancel()}
    assert.ok(visible.includes('reading_material'))
    assert.equal(sent[0],'search_materials')
    assert.deepEqual(checked,p.claim.match(/[^。]+。/gu))
    assert.equal(result.source==='model',p.allowed)
    assert.equal(visible.includes(p.claim),p.allowed)
    const snapshot=await m.snapshot()
    assert.equal(snapshot.answers.some((r:{reply:unknown})=>JSON.stringify(r.reply).includes(p.claim)),p.allowed)
    if (!p.allowed) assert.ok(!visible.includes('answer_delta'))
  }
})
