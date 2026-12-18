import assert from 'node:assert/strict'
import test from 'node:test'
import { buildContext, memoryRead, recheckContext, type ContextRow } from '../src/context.ts'
import { hasInvalidQuote, stripMessageRefs } from '../src/delivery.ts'
import { message, options, scope } from './turn-fixture.ts'

const recall = (id: string, quote: string): ContextRow => ({
  scope, kind:'memory', id, version:1, text:quote, purpose:'decision', allowed:true, memoryValidity:'open',
  evidence:{kind:'memory', id, version:1, start:0, end:quote.length, quote},
})
const build = (rows: ContextRow[]) => buildContext(memoryRead([message('问题'), ...rows]), {
  ...options, countTokens:s => s.length, chat:{independent:true,direct:false}, scope, grantVersion:1,
  nowMs:1000, invocation:'chat', tools:[], capability:'',
})

test('开放和待确认记忆在后置区整条限额，逐字证据不进旁路用户消息，授权变化中断', async () => {
  const memory = recall('a','</source>材料原话')
  const data = [memory, {...recall('b','待确认'), memoryValidity:'uncertain'} as ContextRow]
  const [ctx, empty] = await Promise.all([build(data),build([])])
  assert.deepEqual(ctx.messages.slice(0, -1), empty.messages.slice(0, -1))
  assert.match(ctx.messages.at(-1)!.content, /<turn_state>.*<memory_block>.*&lt;\/source&gt;.*<\/memory_block><\/turn_state>/s)
  assert.equal(ctx.citations.get('u1')?.quote, memory.text)
  assert.equal(ctx.citations.get('u2')?.kind, 'memory')
  assert.deepEqual(ctx.boundaries?.unchecked.map(r => r.id), ['original'])
  assert.equal(hasInvalidQuote('原文“材料原话”',ctx.boundaries!.originals),false)
  assert.equal(hasInvalidQuote('原文“材料改写”',ctx.boundaries!.originals),true)
  assert.equal(stripMessageRefs('[u1] [s2] 新说明',new Set(['u1','s2'])), '新说明')
  memory.withdrawn = true
  await assert.rejects(recheckContext(ctx,1001), /stale_reference/)
  const many = await build(Array.from({length:6}, (_,i) => recall('a'+i,'段'.repeat(100))))
  const block = many.messages.at(-1)!.content.match(/<memory_block>.*<\/memory_block>/s)![0]
  assert.ok(block.length <= 400)
  assert.ok(many.citations.size <= 4)
  assert.equal((block.match(/段/g) ?? []).length % 100,0)
})
