import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fakeModel } from '@prism/model/fake'
import { visibleTools } from '@prism/tools/registry'
import {
  bindReceipt, continuation, dailyBudget, newRunBudget, receiptKey, reserve, settle, toolScope,
  type AttemptKey, type BillingIdentity, type Model, type ModelEvent, type ModelRequest, type PolicyContext,
} from '@prism/agent-core'

const calls = [
  { index: 0, callId: 'x', name: 'read_source', argsJson: '{"ref":"s1"}' },
  { index: 1, callId: 'y', name: 'read_source', argsJson: '{"ref":"s2"}' },
]
const observations = [{ callId: 'y', text: '乙' }, { callId: 'x', text: '甲' }]
const usage = { inputMissTokens: 3, inputHitTokens: 2, outputTokens: 1 }

test('工具续传按 index 回填 assistant.calls 与 tool.callId，直接用 #7 的 fake 和嵌套回执', async () => {
  const messages = continuation([...calls].reverse(), observations)
  assert.deepEqual(messages, [
    { role: 'assistant', content: '', calls },
    { role: 'tool', callId: 'x', content: '甲' }, { role: 'tool', callId: 'y', content: '乙' },
  ])
  const req: ModelRequest = { system: 'test', messages, tools: [], maxTokens: 5, effort: 'low', timeoutMs: 1_000 }
  const events: ModelEvent[] = [
    { type: 'tool_call_delta', index: 0, name: 'answer', callId: 'z', argsDelta: '{}' },
    { type: 'usage', usage, providerRequestId: 'p' }, { type: 'done', stopReason: 'tool_calls' },
  ]
  const model: Model = fakeModel([{ events }])
  const actual: ModelEvent[] = []
  for await (const event of model.generate(req, new AbortController().signal)) actual.push(event)
  assert.deepEqual(actual, [events[0], { type: 'tool_call', index: 0, name: 'answer', callId: 'z', argsJson: '{}' }, ...events.slice(1)])
  model.discardReasoning()
})

test('续传缺失、重复、串入另一个 callId 或序号不连续一律拒绝', () => {
  for (const invalid of [observations.slice(1), [observations[1], observations[1]], [{ callId: 'z', text: '' }, observations[1]]]) {
    assert.throws(() => continuation(calls, invalid), /invalid_tool_continuation/)
  }
  assert.throws(() => continuation([calls[1]], [observations[0]]))
  assert.throws(() => continuation([calls[0], { ...calls[1], callId: 'x' }], observations))
})

test('policy 只投影已注册获准项和可读来源，expert 不获得主动作', () => {
  const context: PolicyContext = {
    role: 'expert', grantVersion: 1, allowedTools: ['locate_quote', 'unknown', 'report'], readableRefs: ['s1'],
    scope: { userId: 'u', matterId: 'm', topicRevision: 1 }, nowMs: 0, remainingActions: 4,
    canAffordSearch: false, canStartTask: false, purposes: [], denied: [], reopened: [], askable: [],
    ready: false, maxImpact: 1, continueRequested: false,
    tools: [{ name: 'locate_quote', kind: 'read' }, { name: 'unknown', kind: 'read' }, { name: 'report', kind: 'read' }],
  }
  const scope = toolScope({ mode: 'task', tier: 'quick', funding: 'team' }, context, 'c1', 'test',
    ['s1', 's2'].map(ref => ({ ref, kind: 'source', id: ref, version: 1 })))
  assert.deepEqual(scope.allowed, ['locate_quote'])
  assert.deepEqual(scope.readable.map(s => s.ref), ['s1'])
  assert.deepEqual(visibleTools(scope).map(t => t.function.name), ['locate_quote'])
})

const payer = { provider: 'a', billingAccountRef: 'b:c' }
function start(identity: BillingIdentity = payer, runId = 'a') {
  const run = newRunBudget(runId, { mode: 'chat', funding: 'team' })
  const result = reserve({ run, daily: dailyBudget(0, 'team') }, { runId, step: 1, attempt: 1 }, {
    ...identity, inputTokens: 5, inputLimit: 8, maxTokens: 10, quote: { version: '1', period: 'p', miss: 200, hit: 10, output: 800 },
  }, { activeMs: 0, latest: null, nowMs: 0 })
  assert.equal(result.kind, 'started')
  return result
}

test('三项键跨尝试去重，换供应商、换账号可同号，字段内允许分隔符', () => {
  const claimed = new Map<string, AttemptKey>()
  for (const [id, identity] of [payer, { ...payer, provider: 'b' }, { ...payer, billingAccountRef: 'c' },
    { provider: 'a:b', billingAccountRef: 'c' }, payer].entries()) {
    const { accounts, charge } = start(identity, String(id))
    const bill = bindReceipt(identity, { usage, providerRequestId: 'id' })
    const key = receiptKey(bill)!
    const result = settle(accounts, charge, bill, null, claimed.get(key))
    if (id < 4) {
      assert.equal(result.charge.state, 'settled')
      claimed.set(key, charge)
      const repeat = settle(result.accounts, result.charge, bill, null, claimed.get(key))
      assert.deepEqual(repeat, result)
    } else {
      assert.equal(result.charge.state, 'frozen')
      assert.equal(result.accounts.run.money.settled, 0)
      assert.equal(result.accounts.run.money.pending, charge.amount)
    }
  }
  assert.equal(claimed.size, 4)
})

test('无请求号按尝试核账，冒用账号、供应商、空请求号不释放占用', () => {
  const { accounts, charge } = start()
  const bill = bindReceipt(payer, { usage })
  assert.equal(receiptKey(bill), null)
  const first = settle(accounts, charge, bill, null)
  assert.deepEqual(settle(first.accounts, first.charge, bill, null), first)
  for (const invalid of [{ ...bill, provider: 'x' }, { ...bill, billingAccountRef: 'x' }, { ...bill, providerRequestId: '' }]) {
    assert.equal(settle(accounts, charge, invalid, null).charge.state, 'frozen')
  }
})
