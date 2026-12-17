import assert from 'node:assert/strict'
import test from 'node:test'
import { fakeModel, type Script } from '@prism/model/fake'
import type { ModelEvent, ModelRequest, NativeCall } from '@prism/model'
import { dailyBudget, newRunBudget, reserve, settle } from '../src/budget.ts'
import { memoryRead } from '../src/context.ts'
import type { Accounts, Clock, FinishAttempt, RunRecord } from '../src/ports.ts'
import { modelCircuit } from '../src/retry.ts'
import { runChat, type ChatEvent } from '../src/run-chat.ts'
import type { LoopPorts } from '../src/step.ts'
import { answer, ask, authority, call, message, options, scope } from './turn-fixture.ts'

const usage = { inputMissTokens: 100, inputHitTokens: 10, outputTokens: 20 }
const bill: ModelEvent = { type: 'usage', usage }
const done: ModelEvent = { type: 'done', stopReason: 'tool_calls' }
const complete = (...calls: NativeCall[]): Script => ({ events: [
  ...calls.map((c, index) => ({ ...c, index, callId: 'c' + index, type: 'tool_call' as const })), bill, done,
] })
const delta = (argsDelta: string, index = 0, name = 'answer'): ModelEvent =>
  ({ type: 'tool_call_delta', index, callId: 'c' + index, name, argsDelta })

function fixture(script: Script[], userText = '做一个决定') {
  const model = fakeModel(script)
  const access = authority()
  const profile = { mode: 'chat', funding: 'team' } as const
  let now = 0
  const clock: Clock = {
    now: () => now,
    sleep: (ms, signal) => ms >= 5000 ? new Promise(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      : Promise.resolve().then(() => { now += ms }),
  }
  const run: RunRecord = {
    runId: 'run', scope, origin: { kind: 'user', requestId: 'request' }, budget: newRunBudget('run', profile),
    status: 'running', activeMs: 0, plan: [], notes: [], lease: { owner: 'worker', generation: 1, untilMs: 9000 },
    step: 1, version: 2, matterVersion: 1, grantVersion: 1, latest: null,
  }
  const accounts: Accounts = { run: run.budget, daily: dailyBudget(0, profile.funding) }
  let latest = run.latest
  const sent: ModelRequest[] = [], finishes: FinishAttempt[] = [], shown: ChatEvent[] = []
  const controller = new AbortController()
  const timeline: string[] = [], traces: unknown[] = []
  const hook = { onFrame: (_: ModelEvent) => {}, onSend: () => {}, stale: false }
  const ports: LoopPorts = {
    clock, read: memoryRead([message(userText)]), authority: () => access,
    trace: { emit(e) { traces.push(e) } }, circuit: modelCircuit(clock),
    model: {
      async *generate(req, signal) {
        sent.push(req)
        timeline.push('send')
        hook.onSend()
        for await (const e of model.generate(req, signal)) {
          timeline.push(e.type)
          hook.onFrame(e)
          yield e
        }
      },
      discardReasoning() { timeline.push('discard'); model.discardReasoning() },
    },
    pricing: { quote: () => ({ version: 'v', period: 'day', miss: 100, hit: 10, output: 200 }) },
    runs: {
      async beginAttempt(input) {
        timeline.push('reserve')
        const result = reserve(accounts, input, input.call, { latest, nowMs: now, activeMs: now })
        if (result.kind !== 'started') return result
        latest = result.charge
        Object.assign(accounts, result.accounts)
        return { kind: 'started', charge: latest, guard: { ...input.guard, runId: run.runId } }
      },
      async finishAttempt(input) {
        timeline.push('settle')
        finishes.push(input)
        const result = settle(accounts, latest!, input.receipt, input.kind === 'commit' && !hook.stale
          ? { activeMs: now, actions: input.update.actions } : null)
        latest = result.charge
        Object.assign(accounts, result.accounts)
        return { ...result, run: result.advanced ? { ...run, status: 'done', budget: accounts.run } : undefined }
      },
      async renew() { return run.lease! },
      async finish(_, status) { return { ...run, status } },
      async cancel() { return { ...run, status: 'cancelled' } },
    },
  }
  const execute = () => runChat(run, ports, { ...options, billing: { provider: 'fake', billingAccountRef: 'test' },
    modelId: 'fake', signal: controller.signal, publish: e => { shown.push(e); timeline.push(e.type) } })
  return { execute, sent, shown, traces, timeline, finishes, accounts, controller, hook, access, ports,
    advance: (ms: number) => { now += ms } }
}

test('多段正文按句流出，旧式 answer 的转义和代理对完整，首段早于 usage，最后确实提交', async () => {
  const f = fixture([{ events: [{ type: 'text_delta', text: '先说一句。' },
    delta('{"cites":["m1"],"text":"首段\\ud83d'), delta('\\ude00\\n'), delta('尾段","next":[]}'), bill, done] }])
  const result = await f.execute()
  assert.equal(result.source, 'model')
  assert.deepEqual(f.shown.flatMap(e => e.type === 'answer_delta' ? [e.text] : []), ['先说一句。'])
  assert.ok('reply' in result && result.reply.name === 'answer')
  assert.equal(result.reply.args.text, '先说一句。\n首段😀\n尾段\n你正在比较哪些选择？')
  assert.ok(f.timeline.indexOf('answer_delta') < f.timeline.indexOf('usage'))
  assert.ok(f.timeline.indexOf('reply') > f.timeline.indexOf('settle'))
  assert.equal(f.sent.length, 1)
  assert.equal(f.sent[0].effort, 'low')
  assert.equal(f.accounts.run.money.settled, 141)
  assert.equal(f.accounts.run.money.reserved, 0)
  assert.equal(f.timeline.at(-1), 'discard')
  assert.doesNotMatch(JSON.stringify([f.shown, f.traces]), /内部|argsJson|billingAccountRef/)
})

test('E07、E08 已说清路线与倾向时程序另选问题，偏题只记未命中，标准问法随本次提交交付', async () => {
  for (const text of ['做访谈还是发问卷，我倾向访谈', '读研还是就业，我没有倾向']) {
    for (const question of ['你更倾向哪条路线？', '你正在比较哪些选择？']) {
      const bad = ask('g1', question)
      const f = fixture([{ events: [delta(bad.argsJson.slice(0, 26), 0, 'ask_user'),
        delta(bad.argsJson.slice(26), 0, 'ask_user'), bill, done] }, complete(ask('g1', '有哪些不能突破的限制？'))], text)
      const result = await f.execute()
      assert.equal(result.source, 'model')
      assert.equal(f.sent.length, 1)
      assert.equal(f.shown.length, 1)
      assert.ok(!JSON.stringify(f.shown).includes(question))
      assert.equal(result.reply.name, 'answer')
      assert.equal(result.reply.args.text, '有哪些不能突破的限制？')
      assert.equal(result.delivery.standardQuestion, true)
      assert.equal(result.delivery.afterFallback, true)
      assert.match(JSON.stringify(f.finishes), /有哪些不能突破的限制/)
      assert.equal(result.delivery.choice?.key, 'limit')
      assert.equal(result.delivery.followed, false)
      assert.doesNotMatch(JSON.stringify(f.sent[0]), /fills|可问代号|\bg\d+\b/)
      assert.deepEqual(f.finishes.map(a => a.kind), ['commit'])
      assert.equal(f.accounts.run.money.settled, 141)
    }
  }
})

test('同轮提案和问句一次完成。多个结束动作合并为单次交付，重复正文只展示一次', async () => {
  const p = call('propose', { ops: [{ op: 'add_route', label: '访谈', from: { ref: 'm1', quote: '访谈' } }] })
  const good = fixture([complete(p, ask('g2', '你倾向哪个？'))], '访谈')
  assert.equal((await good.execute()).source, 'model')
  assert.equal(good.accounts.run.actions, 2)
  const invalid = complete(p, answer(), answer())
  const bad = fixture([invalid, invalid], '访谈')
  assert.equal((await bad.execute()).source, 'model')
  assert.equal(bad.accounts.run.actions, 2)
  assert.equal(bad.accounts.run.calls, 1)
  assert.equal(JSON.stringify(bad.shown).match(/收到/g)?.length, 1)

})

test('无回执只保留待核，截断、过滤、等待超限均不再发', async () => {
  const f = fixture([{ events: [{ type: 'tool_call', ...answer() }, done] }])
  assert.equal((await f.execute()).source, 'program')
  assert.equal(f.sent.length, 1)
  assert.equal(f.accounts.run.money.pending, 12000)
  for (const stopReason of ['length', 'content_filter'] as const) {
    const blocked = fixture([{ events: [bill, { type: 'done', stopReason }] }])
    assert.equal((await blocked.execute()).source, 'program')
    assert.equal(blocked.sent.length, 1)
  }
  const late = fixture([complete(call('answer', {}))])
  // 完整工具调用已触发首字。用整轮上限验证确实不重发。
  late.hook.onFrame = e => { if (e.type === 'usage') late.advance(20001) }
  await late.execute()
  assert.equal(late.sent.length, 1)
})

test('取消、超时、失去授权和提交丢租约均不能发布迟到正文，收到的票照结', async () => {
  for (const scenario of ['cancel', 'timeout', 'permission', 'lost']) {
    const f = fixture([complete(answer())])
    f.hook.onFrame = e => {
      if (e.type !== 'usage') return
      if (scenario === 'cancel') f.controller.abort()
      if (scenario === 'timeout') f.advance(20000)
      if (scenario === 'permission') Object.assign(f.access, { grantVersion: 2 })
      if (scenario === 'lost') f.hook.stale = true
    }
    const result = await f.execute()
    assert.equal(result.source, scenario === 'cancel' ? 'cancelled' : scenario === 'timeout' ? 'program' : 'stale')
    assert.equal(f.accounts.run.money.settled, 141)
    assert.equal(f.accounts.run.actions, 0)
    assert.doesNotMatch(JSON.stringify(f.shown), /收到/)
  }
})

test('429 等待 730 ms 后第二次参数错误，重试机会已用完，不发第三次', async () => {
  const f = fixture([{ events: [bill, done] }, complete(call('answer', {})), complete(answer())])
  f.hook.onFrame = e => {
    if (e.type === 'done' && f.sent.length === 1) throw Object.assign(new Error('429'), { status: 429, retryAfterMs: 730 })
  }
  assert.equal((await f.execute()).source, 'program')
  assert.equal(f.ports.clock.now(), 730)
  assert.deepEqual(f.finishes.map(x => [x.step, x.attempt, x.kind]), [[1, 1, 'charge_only'], [1, 2, 'charge_only']])
  assert.equal(f.accounts.run.calls, 2)
  assert.equal(f.accounts.run.money.settled, 282)
})

test('无效参数纠正一次，第二次仍需读取新权限和额度', async () => {
  const bad = complete(call('answer', { text: 12 }))
  const recovery: Script = { events: [{ type: 'text_delta', text: '正文。' }, bill, { type: 'done', stopReason: 'stop' }] }
  const f = fixture([bad, recovery])
  assert.equal((await f.execute()).source, 'model')
  assert.equal(f.sent.length, 2)
  assert.deepEqual(f.sent[1].tools, [])
  assert.match(f.sent[1].system, /禁用工具/)
  assert.equal(f.accounts.run.actions, 1)
  const limited = fixture([bad, recovery])
  limited.accounts.daily.team.limit = 12000
  assert.equal((await limited.execute()).source, 'program')
  assert.equal(limited.sent.length, 1)
})

test('取消信号和计时器在 fake 等待下一帧时中断，保留已交付票和待核状态', async () => {
  for (const user of [true, false]) {
    const f = fixture([{ events: [user ? bill : delta('{"cites":[],'), done], intervalMs: 1000 }])
    let expire: () => void = () => {}
    f.ports.clock.sleep = ms => new Promise(resolve => {
      if (ms === 20_000) expire = () => { f.advance(ms); resolve() }
    })
    f.hook.onFrame = () => queueMicrotask(() => user ? f.controller.abort() : expire())
    assert.equal((await f.execute()).source, user ? 'cancelled' : 'program')
    assert.equal(f.finishes.length, 1)
    assert.equal(f.accounts.run.money.settled, user ? 141 : 0)
    assert.equal(f.accounts.run.money.pending, user ? 0 : 12000)
    assert.equal(f.sent.length, 1)
  }
})

test('旧式答复仅交最终消息，无效前置提案或引用都不牵连正文，残缺工具参数不外发', async () => {
  const invalid = delta('{"ops":[{"op":"add_note","from":{"ref":"m1","quote":"伪造"},"text":"伪造"}]}', 0, 'propose')
  const payload = '{"cites":[],"text":"不应提前发","next":[]}'
  for (const events of [[invalid, delta(payload, 1)], [delta('{"cites":["m99"],"text":"无效","next":[]}')],
    [delta('{"text":"缓冲","cites":[],"next":[]}')]]) {
    const f = fixture([{ events: [...events, bill, done] }, complete(answer())])
    assert.equal((await f.execute()).source, 'model')
    assert.equal(f.sent.length, 1)
    assert.equal(f.accounts.run.actions, 1)
    assert.equal(f.shown.some(e => e.type === 'answer_delta'), false)
  }
  const valid = delta('{"ops":[{"op":"add_note","from":{"ref":"m1","quote":"决定"},"text":"决定"}]}', 0, 'propose')
  const f = fixture([{ events: [valid, delta(payload, 1), bill, done] }])
  assert.equal((await f.execute()).source, 'model')
  assert.equal(f.shown[0].type, 'reply')
  assert.equal(f.accounts.run.actions, 2)
  const partial = fixture([{ events: [delta('{"cites":[],"text":"半段'), bill] }, complete(answer())])
  await partial.execute()
  assert.deepEqual(partial.shown.map(e => e.type), ['reply'])
  assert.doesNotMatch(JSON.stringify(partial.shown), /半段/)
  assert.match(JSON.stringify(partial.traces), /stream_interrupted/)
})

test('重复引文无法唯一定位，只剔除候选，答复仍交付', async () => {
  const p = call('propose', { ops: [{ op: 'add_note', text: '访谈', from: { ref: 'm1', quote: '访谈' } }] })
  const f = fixture([complete(p, answer()), complete(p, answer())], '访谈，访谈')
  const result = await f.execute()
  assert.equal(result.source, 'model')
  assert.match(JSON.stringify(f.shown), /收到/)
  assert.equal(result.delivery.disposition, 'partial')
  assert.equal(f.accounts.run.actions, 1)
  assert.equal(f.sent.length, 1)
})

test('本轮授权失效时按领取版本终止对话，不再发布正文', async () => {
  const f = fixture([complete(answer())])
  let closed = 0
  const cancel = f.ports.runs.cancel
  f.ports.runs.cancel = async target => { closed++; assert.equal(target.expectedVersion, 2); return cancel(target) }
  f.hook.onFrame = e => { if (e.type === 'usage') Object.assign(f.access, { grantVersion: 2 }) }
  assert.equal((await f.execute()).source, 'stale')
  assert.equal(closed, 1)
  assert.deepEqual(f.shown, [])
})
