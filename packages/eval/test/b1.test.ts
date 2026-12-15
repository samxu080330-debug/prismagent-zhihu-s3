import assert from 'node:assert/strict'
import test from 'node:test'
import type { ModelRequest, Script } from '@prism/model/fake'
import { scenarios } from '../src/fixtures.ts'
import { fakeB1, replayB1 } from '../src/b1.ts'
import { runReference, skill } from '../src/reference.ts'

function script(value: unknown, bill = true): Script {
  return { events: [
    { type: 'text_delta', text: JSON.stringify(value) },
    ...(bill ? [{ type: 'usage' as const, usage: { inputMissTokens: 20, inputHitTokens: 0, outputTokens: 5 } }] : []),
    { type: 'done', stopReason: 'stop' },
  ] }
}
test('B1 只收到同一 skill、可见状态和空目录，选问接受 fake 输出并交回回执', async () => {
  const requests: ModelRequest[] = []
  const adapter = fakeB1({ scripts: [script({ type: 'ask', key: 'g3' }), script({ type: 'stop' })],
    observe: r => { requests.push(r) } })
  const row = await runReference(scenarios('development')[0], adapter)
  assert.equal(row.history[0].key, 'g3')
  assert.equal(requests[0].system, skill)
  assert.equal(requests[0].effort, 'low')
  assert.equal(requests[0].maxTokens, 2000)
  assert.deepEqual(requests[0].tools, [])
  assert.doesNotMatch(JSON.stringify(requests), /"hidden"|correctAt|truth|blocked|weight[s]"/)
  assert.ok(row.trace.events.some(e => e.type === 'attempt'))
})
test('B1 只纠错一次，拒绝伪造费用、越权代号；缺票计入失败分母', async () => {
  const cases = scenarios('development')
  const bad = await runReference(cases[0], fakeB1({ scripts: [
    script({ type: 'stop', microCny: 3 }), script({ type: 'ask', key: 'g999' }),
  ] }))
  assert.equal(bad.status, 'failed')
  assert.equal(bad.trace.events.filter(e => e.type === 'attempt').length, 2)
  const missing = await runReference(cases[1], fakeB1({ scripts: [script({ type: 'stop' }, false)] }))
  assert.equal(missing.status, 'failed')
  assert.ok(missing.trace.events.some(e => e.type === 'attempt' && e.pending))
  assert.equal(missing.costMicroCny, null)
})
test('默认 B1 只验证 fake 端口接线和用量回执，不输出效果比较', async () => {
  const result = await replayB1()
  assert.equal(result.scope, 'transport-only')
  assert.equal(result.cases, scenarios('development').length)
  assert.ok(result.profiles > 0)
  assert.ok(!('versusFixedFake' in result))
  assert.ok(result.attempts > 36)
  assert.equal(result.pending, 0)
})
