import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  createModel, type Frame, type Model, type ModelEvent, type ModelEventStream, type ModelMessage,
  type ModelReceipt, type ModelRequest, type ToolSpec,
} from '@prism/model'
import { fakeModel } from '@prism/model/fake'

const request: ModelRequest = { system: '测试', messages: [], tools: [], effort: 'low', maxTokens: 200, timeoutMs: 5000 }
const usage = { inputMissTokens: 5, inputHitTokens: 3, outputTokens: 10 }
const bill = { type: 'usage', usage } as const
const end = { type: 'done', stopReason: 'tool_calls' } as const
const text = { type: 'text_delta', text: '片段' } as const
const call = { type: 'tool_call', name: 'ask_user', callId: 'first', index: 0, argsJson: '{"fills":"g1"}' } as const
const signal = new AbortController().signal
function fromFrames(...frames: Frame[]) {
  return createModel(async function* () { yield* frames })
}
async function collect(model: Model, req = request, events: ModelEvent[] = []) {
  for await (const event of model.generate(req, signal)) events.push(event)
  return events
}

test('交错分片按索引拼接，未知动作和坏 JSON 均原样交出。末帧先交用量再结束', async () => {
  const parts = [
    { type: 'tool_call_delta', index: 0, name: 'unknown', callId: 'a', argsDelta: '{' },
    { type: 'tool_call_delta', index: 1, name: 'answer', callId: 'b', argsDelta: '{"cites":[],' },
    { type: 'tool_call_delta', index: 0, argsDelta: 'x' },
    { type: 'tool_call_delta', index: 1, argsDelta: '"text":"好"}' },
  ] as const
  const model = fromFrames({ sequence: 0, parts: [text, ...parts], usage: { ...usage, promptTokens: 8, totalTokens: 18 }, finish: 'tool_calls' })
  assert.deepEqual(await collect(model), [
    text, ...parts, { type: 'tool_call', index: 0, name: 'unknown', callId: 'a', argsJson: '{x' },
    { type: 'tool_call', index: 1, name: 'answer', callId: 'b', argsJson: '{"cites":[],"text":"好"}' }, bill, end,
  ])
})

test('结束原因、先结束后回执、无回执、断流均独立处理，不从正文猜用量', async () => {
  for (const finish of ['stop', 'length', 'tool_calls', 'content_filter', 'insufficient_system_resource', 'aborted', 'future']) {
    const values = await collect(fromFrames({ sequence: 0, finish }, { sequence: 1, usage }))
    assert.deepEqual(values, [bill, { type: 'done', stopReason: finish === 'future' ? 'unknown' : finish }])
  }
  assert.deepEqual(await collect(fromFrames({ sequence: 0, finish: 'stop' })), [{ type: 'done', stopReason: 'stop' }])
  const received: ModelEvent[] = []
  await assert.rejects(collect(fromFrames({ sequence: 0, parts: [{ ...text, text: JSON.stringify(bill) }] }), request, received), /interrupted/)
  assert.deepEqual(received.map(v => v.type), ['text_delta'])
  const interrupted: ModelEvent[] = []
  await assert.rejects(collect(fromFrames({ sequence: 0, usage }), request, interrupted), /interrupted/)
  assert.deepEqual(interrupted, [bill])
})

test('拒绝帧缺号、调用号冲突、参数分片与全文矛盾、超大帧、非法用量和伪造金额', async () => {
  for (const frame of [
    { sequence: 1 }, { sequence: 0, parts: [{ ...call, index: 1 }] },
    { sequence: 0, parts: [call, { ...call, index: 1 }] },
    { sequence: 0, parts: [call, call] }, { sequence: 0, parts: [{ ...call, callId: '' }] },
    { sequence: 0, parts: [{ type: 'tool_call_delta', index: 0, argsDelta: 'bad' }, call] },
    { sequence: 0, parts: [{ type: 'tool_call_delta', index: 0, argsDelta: 'x' }] },
    { sequence: 0, parts: [{ ...text, text: '大'.repeat(400000) }] },
    ...[-1, 1.1, Infinity, Number.MAX_SAFE_INTEGER].map(outputTokens => ({ sequence: 0, usage: { ...usage, outputTokens } })),
    { sequence: 0, usage: { ...usage, promptTokens: 7 } }, { sequence: 0, usage: { ...usage, totalTokens: 20 } },
    { sequence: 0, usage: { ...usage, simulatedMicroCny: 1 } },
  ]) await assert.rejects(collect(fromFrames({ ...frame, finish: 'tool_calls' } as Frame)), /invalid|large|incomplete/)
  assert.deepEqual(await collect(fakeModel([{ events: [bill, bill, end] }])), [bill, end])
  const received: ModelEvent[] = []
  await assert.rejects(collect(fakeModel([{ events: [bill, { ...bill, usage: { ...usage, inputHitTokens: 2 } }, end] }]), request, received), /conflicting/)
  assert.deepEqual(received, [bill])
})

test('同一实例依次回放问已知项和改问，独立实例并发不串段，用完报错', async () => {
  const rewrite = { ...call, callId: 'second', argsJson: '{"fills":"g2"}' }
  const script = [{ events: [call, bill, end] }, { events: [rewrite, bill, end] }]
  const a = fakeModel(script)
  const b = fakeModel(script)
  assert.deepEqual(await Promise.all([collect(a), collect(b)]), [script[0].events, script[0].events])
  const retry: ModelRequest = { ...request, messages: [{ role: 'tool', callId: 'first', content: 'already_answered' }] }
  assert.deepEqual(await collect(a, retry), script[1].events)
  await assert.rejects(collect(a), /script_exhausted/)
  assert.deepEqual(await collect(b), script[1].events)
})

test('等待时取消、超时和提前取消均抛约定异常，不影响新实例', async () => {
  const script = [{ events: [text, bill, end], intervalMs: 80 }]
  const controller = new AbortController()
  const stream = fakeModel(script).generate(request, controller.signal)[Symbol.asyncIterator]()
  assert.deepEqual((await stream.next()).value, text)
  const pending = stream.next()
  controller.abort('用户停止')
  await assert.rejects(pending, { name: 'AbortError' })
  await assert.rejects(fakeModel(script).generate(request, controller.signal)[Symbol.asyncIterator]().next(), { name: 'AbortError' })
  await assert.rejects(collect(fakeModel(script), { ...request, timeoutMs: 2 }), { name: 'TimeoutError' })
  await assert.rejects(collect(fakeModel(script), { ...request, timeoutMs: -1 }), /invalid_timeout/)
  assert.deepEqual(await collect(fakeModel([{ events: [text, bill, end] }])), [text, bill, end])
})

test('末帧中途取消或等待时超时，用量只交出一次，随后抛错', async () => {
  const providerRequestId = 'provider-interrupted'
  const receipt = { ...bill, providerRequestId }
  for (const cancelAfterUsage of [true, false]) {
    const model = fromFrames({ sequence: 0, parts: [call], usage, providerRequestId, finish: 'tool_calls' })
    const ctl = new AbortController()
    const stream = model.generate(request, ctl.signal)[Symbol.asyncIterator]()
    assert.deepEqual((await stream.next()).value, call)
    if (!cancelAfterUsage) ctl.abort()
    assert.deepEqual((await stream.next()).value, receipt)
    ctl.abort()
    await assert.rejects(stream.next(), { name: 'AbortError' })
  }
  const events: ModelEvent[] = []
  await assert.rejects(collect(fakeModel([{ events: [receipt, end], intervalMs: 200 }]), { ...request, timeoutMs: 40 }, events),
    { name: 'TimeoutError' })
  assert.deepEqual(events, [receipt])
})

test('从包根导入端口，首帧请求号与尾帧用量组成一份嵌套回执，独立于工具调用号', async () => {
  const messages: ModelMessage[] = [{ role: 'user', content: '核对原文' }]
  const tools: ToolSpec[] = []
  const model = fromFrames(
    { sequence: 0, providerRequestId: 'vendor-1', parts: [call] },
    { sequence: 1, finish: 'tool_calls' },
    { sequence: 2, usage: { ...usage, totalTokens: 18 }, providerRequestId: 'vendor-1' },
    { sequence: 3, usage },
  )
  const stream: ModelEventStream = model.generate({ ...request, messages, tools }, signal)
  const rows: ModelEvent[] = []
  for await (const event of stream) rows.push(event)
  const receipt: ModelReceipt = { usage, providerRequestId: 'vendor-1' }
  assert.deepEqual(rows, [call, { type: 'usage', ...receipt }, end])
})

test('fake 请求号不跨段。相同回执只交一次，矛盾或伪造回执拒绝', async () => {
  const signed = { ...bill, providerRequestId: 'vendor-A' }
  const model = fakeModel([{ events: [signed, signed, end] }, { events: [bill, end] }])
  assert.deepEqual(await collect(model), [signed, end])
  assert.deepEqual(await collect(model), [bill, end])
  const received: ModelEvent[] = []
  await assert.rejects(collect(fakeModel([{ events: [signed, { ...signed, providerRequestId: 'vendor-B' }, end] }]),
    request, received), /conflicting_provider_request_id/)
  assert.deepEqual(received, [signed])
  for (const invalid of [
    { type: 'usage', ...usage }, { ...bill, providerRequestId: ' ' }, { ...bill, providerRequestId: 4 },
    { ...bill, simulatedMicroCny: 1 }, { ...bill, usage: { ...usage, providerRequestId: 'wrong-level' } },
  ]) await assert.rejects(collect(fakeModel([{ events: [invalid as ModelEvent, end] }])), /invalid/)
})

test('推理只随本运行已引用的工具回执续传，不进入公开事件，重启和收权后丢弃', async () => {
  const seen: (string | undefined)[] = []
  const secret = '仅限内存的测试片段'
  function instance() {
    return createModel(async function* (_, __, prior) {
      seen.push(prior('first'))
      yield { sequence: 0, reasoning_content: secret, parts: [call], finish: 'tool_calls', usage }
    })
  }
  const req: ModelRequest = { ...request, messages: [{ role: 'tool', callId: 'first', content: 'ok' }] }
  const model = instance()
  assert.deepEqual(await collect(model), [call, bill, end])
  await collect(model)
  await collect(model, req)
  model.discardReasoning()
  await collect(model, req)
  await collect(instance(), req)
  assert.deepEqual(seen, [undefined, undefined, secret, undefined, undefined])
  const stream = model.generate(req, signal)[Symbol.asyncIterator]()
  await stream.next()
  model.discardReasoning()
  assert.deepEqual((await stream.next()).value, bill)
  await assert.rejects(stream.next(), { name: 'AbortError' })
})
