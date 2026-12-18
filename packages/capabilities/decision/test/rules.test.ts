import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import type { Config, Version } from '@prism/contracts/decision'
import { adjust, blank, calculate, compare, configure, freeze, gate, parseDecision, undo } from '../src/index.ts'

const raw = readFileSync(new URL('../../../../eval/fixtures/phase2/decisions.json',import.meta.url))
assert.equal(createHash('sha256').update(raw).digest('hex'),'140bebc21a0410dbf43aac3163f0bdf89b768542e3a53c7c69b76c65468dfb48')
const {scenarios} = JSON.parse(raw.toString()) as {scenarios:{id:string,config:Config,expectedWeeks:number[]}[]}
const scope = {userId:'u',matterId:'m',topicRevision:1}
const msg = {id:'m1',version:1}
for (const {id,config,expectedWeeks} of scenarios) {
  const [a,b] = config.conditions.map(c => c.id)
  test(id+' · 两关不能被进度、拒答或旧原话替代', () => {
    const current = {...config,basis:{messageId:msg.id,version:msg.version}}
    assert.equal(gate(scope,current,msg).ready,true)
    assert.equal(gate(scope,{...current,lean:'declined'},msg).ready,false)
    assert.equal(gate(scope,{...current,lean:'unsure'},msg).ready,false)
    assert.equal(gate(scope,{...current,assumption:''},msg).ready,false)
    assert.equal(gate(scope,current,{...msg,version:2}).stale,true)
    assert.equal(gate(scope,{...current,routes:config.routes.map(x=>({...x,accepted:false}))},msg).ready,false)
  })
  test(id+' · 未知影响、试算、锁定、撤销和修订各自隔离', () => {
    const s = blank()
    configure(s,config)
    adjust(s,a,0)
    adjust(s,b,0)
    const snapshot = freeze(s,'s')
    assert.equal(snapshot.result[0].weeks?.total,expectedWeeks[0])
    assert.equal(snapshot.result[0].weeks?.state,'fits')
    assert.ok(snapshot.result.some(r => r.lines.some(l => l.effect === null)))
    adjust(s,a,1)
    assert.equal(calculate(config,s.values)[0].weeks?.total,expectedWeeks[1])
    assert.equal(calculate(config,s.values)[0].weeks?.state,'over')
    adjust(s,a,null)
    assert.equal(calculate(config,s.values)[0].weeks?.total,null)
    assert.equal(snapshot.result[0].weeks?.total,expectedWeeks[0])
    adjust(s,a,1,'c1')
    adjust(s,a,0,'c2')
    assert.throws(()=>undo(s,'c1'))
    assert.throws(()=>adjust(s,a,1))
    undo(s,'c2')
    assert.equal(s.values[0].verified,1)
    undo(s,'c1')
    assert.equal(s.values[0].verified,null)
    assert.equal(s.values[0].value,null)
    const free = {...config,weekLimit:undefined,conditions:config.conditions.map(x => ({...x,weeks:undefined}))}
    assert.equal(calculate(free,s.values)[0].weeks,undefined)
  })
  test(id+' · 比较只取冻结结果，差异代号固定，反转端点后不可复用',()=>{
    const s = blank()
    configure(s,config)
    const draft = {stance:'暂缓',reason:'',next:'',declined:false}
    const first:Version = {...freeze(s,'a'),draft,number:1}
    const second:Version = {...freeze(s,'b'),draft,number:2}
    assert.deepEqual(compare(first,second,'v').diffs,[])
    second.draft = {...draft,stance:'确定'}
    const diff = compare(first,second,'v').diffs[0]
    assert.deepEqual(diff,compare(first,second,'new').diffs[0])
    assert.notEqual(diff.id,compare(second,first,'v').diffs[0].id)
    assert.equal(first.draft.stance,'暂缓')
  })
}
test('命令只接受结构明确的本人输入',()=>{
  const config = scenarios[0].config
  const valid = {kind:'decision_init',config,text:'开始',topic:1,expectedVersion:0,requestId:'x'}
  assert.deepEqual(parseDecision(valid),valid)
  for (const bad of [
    {owner:'x'}, {config:{...config,extra:1}},
    {config:{...config,conditions:config.conditions.map(x=>({...x,options:['甲','甲 ']}))}},
    {config:{...config,routes:[config.routes[0],config.routes[0]]}},
    {config:{...config,conditions:config.conditions.map(x=>({...x,reasonIds:['wrong']}))}},
    {kind:'decision_run',purpose:'changes',authorize:false},
  ]) assert.throws(()=>parseDecision({...valid,...bad}))
})
