import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Accounts, AttemptKey, Clock, ModelCall, RunProfile, Receipt } from '@prism/agent-core/ports'
import {
  actionCost, available, beijingDay, costMicroCny, dailyBudget, deadline, limitsFor,
  newRunBudget, reserve, settle,
} from '../src/budget.ts'

const profile: RunProfile = { mode: 'task', tier: 'quick', funding: 'team' }
const key = { runId: 'r', step: 1, attempt: 1 } as const
const quote = { version: 'flash', period: 'peak', miss: 200, hit: 4, output: 800 }
const billing = { provider: 'fake', billingAccountRef: 'team-1' }
const call = { ...billing, inputTokens: 13_000, inputLimit: 13_000, maxTokens: 2_500, quote }
const receipt = {
  ...billing, providerRequestId: 'p1',
  usage: { inputMissTokens: 3_000, inputHitTokens: 10_000, outputTokens: 2_500 },
}
const nowMs = Date.parse('2026-12-15T15:59:59Z')
const time = { nowMs, activeMs: 100, latest: null }
const success = { actions: [{ kind: 'report', payload: {} }], activeMs: 100 } as const

function accounts(p: RunProfile = profile): Accounts {
  return { run: newRunBudget('r', p), daily: dailyBudget(nowMs, p.funding) }
}

function start(state = accounts(), attempt: AttemptKey = key, request: ModelCall = call) {
  const result = reserve(state, attempt, request, time)
  assert.equal(result.kind, 'started')
  return result
}

test('按输入上限和最大输出预留，按缓存命中回执一次取整，三层释放差额', () => {
  const initial = accounts()
  const started = start(initial, key, { ...call, inputTokens: 12_500 })
  assert.equal(started.charge.amount, 46_000)
  assert.equal(initial.run.money.reserved, 0)
  assert.equal(started.accounts.run.calls, 1)
  const { accounts: next, charge, advanced } = settle(started.accounts, started.charge, receipt, success)
  assert.equal(advanced, true)
  assert.equal(charge.state, 'settled')
  for (const balance of [next.run.money, next.daily.user, next.daily.team]) {
    assert.equal(balance.settled, 26_400)
    assert.equal(balance.reserved, 0)
    assert.equal(available(balance), balance.limit - 26_400)
  }
  assert.equal(next.run.actions, 1)
  assert.equal(costMicroCny({ ...quote, miss: 51, output: 7 }, {
    inputMissTokens: 1, inputHitTokens: 1, outputTokens: 1,
  }), 1)
})

test('三层按团队、个人、运行检查，任一不足都不动原账也不占次数', () => {
  const state = accounts()
  const layers = { team: state.daily.team, user: state.daily.user, run: state.run.money }
  for (const balance of Object.values(layers)) balance.settled = balance.limit - 45_999
  for (const reason of ['team', 'user', 'run'] as const) {
    const before = structuredClone(state)
    assert.deepEqual(reserve(state, key, call, time), { kind: 'denied', reason })
    assert.deepEqual(state, before)
    layers[reason].settled--
  }
  assert.equal(available(start(state).accounts.run.money), 0)
})

test('两路同时争最后一笔共享团队日额，内存事务仅放行一次', async () => {
  let team = { ...accounts().daily.team, limit: 46_000 }
  const sent: string[] = []
  async function dispatch(runId: string) {
    const state = accounts()
    state.run.runId = runId
    await Promise.resolve()
    // 模拟持锁区，读取最新余额到提交之间没有 await。
    const result = reserve({ ...state, daily: { ...state.daily, team } }, { ...key, runId }, call, time)
    if (result.kind === 'started') {
      team = result.accounts.daily.team
      sent.push(runId)
    }
    return result.kind
  }
  assert.deepEqual((await Promise.all([dispatch('left'), dispatch('right')])).sort(), ['denied', 'started'])
  assert.equal(sent.length, 1)
  assert.equal(available(team), 0)
})

test('丢回执转待核，重启后迟到回执仅结一次，不复用迟到结果', () => {
  const begun = start()
  const pending = settle(begun.accounts, begun.charge, null, null)
  assert.equal(pending.charge.state, 'pending')
  for (const balance of [pending.accounts.run.money, pending.accounts.daily.user, pending.accounts.daily.team]) {
    assert.equal(balance.reserved, 0)
    assert.equal(balance.pending, 46_000)
    assert.equal(available(balance), balance.limit - 46_000)
  }
  const restored = JSON.parse(JSON.stringify(pending)) as typeof pending
  assert.deepEqual(settle(restored.accounts, restored.charge, null, null), pending)
  const late = settle(restored.accounts, restored.charge, receipt, success)
  assert.equal(late.advanced, false)
  assert.equal(late.accounts.run.money.pending, 0)
  assert.equal(late.accounts.run.money.settled, 26_400)
  assert.equal(late.accounts.run.calls, 1)
  assert.equal(late.accounts.run.actions, 0)
  assert.deepEqual(settle(late.accounts, late.charge, structuredClone(receipt), success), late)
  const retried = reserve(late.accounts, { ...key, attempt: 2 }, call, { ...time, latest: late.charge })
  assert.equal(retried.kind, 'started')
  assert.equal(retried.accounts.run.calls, 2)
  assert.equal(available(retried.accounts.run.money), 300_000 - 26_400 - 46_000)
})

test('同一尝试不同用量或不同供应商请求号冻结核账，不重复提交业务', () => {
  const begun = start()
  const first = settle(begun.accounts, begun.charge, receipt, success)
  for (const other of [
    { ...receipt, usage: { ...receipt.usage, outputTokens: 1 } },
    { ...receipt, providerRequestId: 'p2' },
  ]) {
    const conflict = settle(first.accounts, first.charge, other, success)
    assert.equal(conflict.charge.state, 'frozen')
    assert.equal(conflict.advanced, false)
    assert.equal(conflict.accounts.run.money.settled, 26_400)
    assert.equal(conflict.accounts.run.actions, 1)
    assert.deepEqual(reserve(conflict.accounts, { ...key, step: 2 }, call, time), { kind: 'denied', reason: 'frozen' })
  }
})

test('北京时间跨日恢复查新日额，旧回执按原日冲销，运行余额跨日延续', () => {
  const begun = start()
  const tomorrow = { ...time, nowMs: nowMs + 1_000, activeMs: 1_100 }
  assert.equal(beijingDay(nowMs), '2026-12-15')
  assert.equal(beijingDay(tomorrow.nowMs), '2026-12-16')
  assert.throws(() => reserve(begun.accounts, { ...key, step: 2 }, call, tomorrow))
  const fresh = { run: begun.accounts.run, daily: dailyBudget(tomorrow.nowMs, 'team') }
  fresh.daily.user.limit = 10
  assert.deepEqual(reserve(fresh, { ...key, step: 2 }, call, tomorrow), { kind: 'denied', reason: 'user' })
  assert.throws(() => settle(fresh, begun.charge, receipt, null))
  fresh.daily.user.limit = 100_000
  const second = reserve(fresh, { ...key, step: 2 }, call, tomorrow)
  assert.equal(second.kind, 'started')
  const old = settle({ run: second.accounts.run, daily: begun.accounts.daily }, begun.charge, receipt, null)
  assert.equal(old.accounts.run.money.reserved, 46_000)
  assert.equal(old.accounts.daily.user.settled, 26_400)
  assert.equal(second.accounts.daily.user.settled, 0)
  assert.equal(second.accounts.daily.user.reserved, 46_000)
})

test('自带 Key 不占团队补贴，深入档不能使用团队资金', () => {
  const personal = accounts({ mode: 'task', tier: 'deep', funding: 'personal' })
  personal.daily.team.limit = 0
  const begun = start(personal)
  const done = settle(begun.accounts, begun.charge, receipt, success)
  assert.deepEqual(done.accounts.daily.team, personal.daily.team)
  assert.equal(done.accounts.daily.user.limit, 3_000_000)
  assert.equal(done.accounts.daily.user.settled, 26_400)
  // @ts-expect-error 持久化数据可能绕过类型检查，编译期和运行期都要拒绝。
  assert.throws(() => newRunBudget('r', { mode: 'task', tier: 'deep', funding: 'team' }))
})

test('金额、用量和价格必须安全，溢出和异常回执不能释放额度', () => {
  for (const n of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => costMicroCny(quote, { ...receipt.usage, inputMissTokens: n }))
    assert.throws(() => costMicroCny({ ...quote, hit: n }, receipt.usage))
    assert.throws(() => available({ ...accounts().run.money, settled: n }))
  }
  assert.throws(() => costMicroCny(quote, { ...receipt.usage, outputTokens: Number.MAX_SAFE_INTEGER }))
  assert.throws(() => start(accounts(), key, { ...call, quote: { ...quote, hit: 201 } }))
  for (const outputTokens of [-1, 0.5, 2_501]) {
    const begun = start()
    const invalid: Receipt = { ...billing, usage: { ...receipt.usage, outputTokens } }
    const result = settle(begun.accounts, begun.charge, invalid, success)
    assert.equal(result.advanced, false)
    assert.equal(available(result.accounts.run.money), 254_000)
  }
})

test('对话和三档任务上限，先耗尽次数、时间或动作即停', () => {
  const profiles: RunProfile[] = [
    { mode: 'chat', funding: 'team' }, profile,
    { mode: 'task', tier: 'standard', funding: 'team' }, { mode: 'task', tier: 'deep', funding: 'personal' },
  ]
  assert.deepEqual(profiles.map(limitsFor), [
    { calls: 5, actions: 17, costMicroCny: 80_000, deadlineMs: 20_000 },
    { calls: 8, actions: 32, costMicroCny: 300_000, deadlineMs: 120_000 },
    { calls: 30, actions: 120, costMicroCny: 1_000_000, deadlineMs: 480_000 },
    { calls: 100, actions: 400, costMicroCny: 3_000_000, deadlineMs: 1_500_000 },
  ])
  for (const p of profiles) {
    const state = accounts(p)
    const limits = limitsFor(p)
    const request = { ...call, inputTokens: 8_000, inputLimit: 8_000, maxTokens: 2_000 }
    for (const name of ['calls', 'actions'] as const) {
      state.run[name] = limits[name]
      assert.deepEqual(reserve(state, key, request, time), { kind: 'denied', reason: name })
      state.run[name] = 0
    }
    assert.deepEqual(reserve(state, key, request, { ...time, activeMs: limits.deadlineMs }), { kind: 'denied', reason: 'time' })
  }
})

test('完整输入超过上限先裁剪或停止，不能把样例 13,000 当作所有任务的上界', () => {
  const long = { ...call, inputTokens: 18_426 }
  assert.deepEqual(reserve(accounts(), key, long, time), { kind: 'denied', reason: 'input' })
  assert.equal(start(accounts(), key, { ...long, inputLimit: 19_000, maxTokens: 3_000 }).charge.amount, 62_000)
  const chat = accounts({ mode: 'chat', funding: 'team' })
  for (const request of [
    { ...call, inputTokens: 8_000, inputLimit: 8_001, maxTokens: 2_000 },
    { ...call, inputTokens: 8_000, inputLimit: 8_000, maxTokens: 2_001 },
  ]) assert.deepEqual(reserve(chat, key, request, time), { kind: 'denied', reason: 'input' })
})

test('读工具也算动作，每批最多四个动作，单个 propose 最多八项，累计超限只结算', () => {
  const read = { kind: 'tool', callId: 't', name: 'read_source', args: {} } as const
  const propose = { kind: 'propose', ops: Array(8).fill({}) } as const
  assert.equal(actionCost([read, read, read, propose]), 4)
  assert.equal(actionCost(Array(5).fill(read)), null)
  assert.equal(actionCost([{ ...propose, ops: Array(9).fill({}) }]), null)
  const state = accounts()
  state.run.actions = 31
  const begun = start(state)
  const done = settle(begun.accounts, begun.charge, receipt, { ...success, actions: [read, propose] })
  assert.equal(done.advanced, false)
  assert.equal(done.accounts.run.actions, 31)
  assert.equal(done.accounts.run.money.settled, 26_400)
})

test('截止时间发出中止信号，迟到结果只结算，提前结束释放定时器', async () => {
  let wake!: () => void
  let timer!: AbortSignal
  const clock: Clock = {
    now: () => nowMs,
    sleep(ms, signal) {
      assert.equal(ms, 100)
      timer = signal
      return new Promise(resolve => { wake = resolve })
    },
  }
  const running = deadline(clock, nowMs + 100)
  assert.equal(running.signal.aborted, false)
  wake()
  await Promise.resolve()
  assert.equal(running.signal.reason.name, 'TimeoutError')
  assert.equal(deadline(clock, nowMs).signal.aborted, true)
  const begun = start()
  const late = settle(begun.accounts, begun.charge, receipt, { ...success, activeMs: 120_000 })
  assert.equal(late.advanced, false)
  assert.equal(late.accounts.run.money.settled, 26_400)
  const early = deadline(clock, nowMs + 100)
  early.dispose()
  assert.equal(timer.aborted, true)
  assert.equal(early.signal.aborted, false)
})

test('相同尝试重放不另扣，前次未结束不能并发重试，不能跳过首次尝试', () => {
  const begun = start()
  const inFlight = { ...time, latest: begun.charge }
  assert.deepEqual(reserve(begun.accounts, key, call, inFlight), { kind: 'replay', charge: begun.charge })
  const second = { ...key, attempt: 2 } as const
  for (const snapshot of [time, inFlight]) {
    assert.deepEqual(reserve(begun.accounts, second, call, snapshot), { kind: 'denied', reason: 'conflict' })
  }
  assert.equal(begun.accounts.run.calls, 1)
  assert.equal(begun.accounts.run.money.reserved, 46_000)
})

test('对话丢回执不能自动重发，也不能换步骤绕开限制', () => {
  const chat = accounts({ mode: 'chat', funding: 'team' })
  const request = { ...call, inputTokens: 8_000, inputLimit: 8_000, maxTokens: 2_000 }
  const begun = start(chat, key, request)
  const missing = settle(begun.accounts, begun.charge, null, null)
  const retry = reserve(missing.accounts, { ...key, attempt: 2 }, request, { ...time, latest: missing.charge })
  assert.equal(retry.kind, 'denied')
  assert.equal(reserve(missing.accounts, { ...key, step: 2 }, request, time).kind, 'denied')
})

test('资金来源不能串用日账，损坏的运行余额不能突破档位', () => {
  const state = accounts()
  assert.throws(() => reserve({ ...state, daily: dailyBudget(nowMs, 'personal') }, key, call, time))
  state.run.money.limit = 1_000_000
  assert.throws(() => reserve(state, key, call, time))
})

test('预留后更换价格不影响已发出的请求，手动取消和重复回执都不推进', async () => {
  const controller = new AbortController()
  const timer = deadline({
    now: () => nowMs,
    sleep: (_, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
  }, nowMs + 100, controller.signal)
  const request = structuredClone(call)
  const begun = start(accounts(), key, request)
  request.quote.output = 0
  controller.abort()
  await Promise.resolve()
  assert.equal(timer.signal.reason.name, 'AbortError')
  const cancelled = settle(begun.accounts, begun.charge, receipt, null)
  assert.equal(cancelled.accounts.run.money.settled, 26_400)
  assert.equal(cancelled.advanced, false)
  assert.deepEqual(settle(cancelled.accounts, cancelled.charge, receipt, success), cancelled)
})

test('无效资金来源和不存在的任务档不能绕过团队额度', () => {
  // @ts-expect-error 模拟反序列化时传入的未知资金来源
  assert.throws(() => newRunBudget('r', { mode: 'chat', funding: 'other' }))
  // @ts-expect-error 非法档位
  assert.throws(() => newRunBudget('r', { mode: 'task', tier: 'chat', funding: 'personal' }))
})
