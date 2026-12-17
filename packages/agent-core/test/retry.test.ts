import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dailyBudget, newRunBudget, reserve, settle } from '../src/budget.ts'
import { modelCircuit, retryDelay, type RetryContext } from '../src/retry.ts'

const chat: RetryContext = {
  mode: 'chat', calls: 1, attempt: 1, remainingMs: 7_000, permitted: true, affordable: true,
  uncertain: false, planApproved: false,
}
const task = { ...chat, mode: 'task', calls: 7, planApproved: true } as const

test('429 优先使用供应商等待时间，否则与暂时性故障一样在 200–1000 ms 内退避', () => {
  assert.equal(retryDelay({ kind: 'rate_limit', retryAfterMs: 1_250 }, chat), 1_250)
  for (const kind of ['rate_limit', 'transient', 'network'] as const) {
    assert.equal(retryDelay({ kind }, chat, () => 0), 200)
    assert.equal(retryDelay({ kind }, chat, () => 0.99999), 1_000)
  }
  assert.equal(retryDelay({ kind: 'validation' }, chat), 0)
  for (const kind of ['bad_request', 'auth', 'balance', 'length', 'content_filter', 'cancelled', 'unknown'] as const) {
    assert.equal(retryDelay({ kind }, task), null)
  }
})

test('对话全轮共享一次重试，任务分步重新计算，等待后至少剩五秒且须有余额和许可', () => {
  for (const kind of ['validation', 'network', 'rate_limit'] as const) {
    assert.equal(retryDelay({ kind }, { ...chat, calls: 2 }), null)
    assert.equal(retryDelay({ kind }, { ...task, attempt: 2 }), null)
    assert.notEqual(retryDelay({ kind }, task), null)
    for (const override of [{ remainingMs: 4_999 }, { permitted: false }, { affordable: false }]) {
      assert.equal(retryDelay({ kind }, { ...chat, ...override }), null)
    }
  }
  assert.equal(retryDelay({ kind: 'rate_limit', retryAfterMs: 2_000 }, chat), 2_000)
  assert.equal(retryDelay({ kind: 'rate_limit', retryAfterMs: 2_001 }, chat), null)
})

test('付费结果不确定时，只有获批且仍有额度的任务可另开一次尝试', () => {
  const error = { kind: 'network' } as const
  assert.equal(retryDelay(error, { ...chat, uncertain: true }), null)
  assert.equal(retryDelay(error, { ...task, uncertain: true, planApproved: false }), null)
  assert.equal(retryDelay(error, { ...task, uncertain: true, affordable: false }), null)
  assert.equal(retryDelay(error, { ...task, uncertain: true }, () => 0), 200)
})

test('校验和网络失败的重试都要重新预留、计次和结算，不能再有第三次', () => {
  const time = { nowMs: 0, activeMs: 10, latest: null }
  const billing = { provider: 'fake', billingAccountRef: 'test' }
  const request = { ...billing, inputTokens: 100, inputLimit: 100, maxTokens: 10,
    quote: { version: 'v1', period: 'peak', miss: 200, hit: 4, output: 800 } }
  const receipt = { ...billing, usage: { inputMissTokens: 100, inputHitTokens: 0, outputTokens: 10 } }
  for (const kind of ['validation', 'network'] as const) {
    const run = newRunBudget('r', { mode: 'chat', funding: 'team' })
    const key = { runId: 'r', step: 1, attempt: 1 } as const
    const first = reserve({ run, daily: dailyBudget(0, 'team') }, key, request, time)
    assert.equal(first.kind, 'started')
    const failed = settle(first.accounts, first.charge, receipt, null)
    assert.notEqual(retryDelay({ kind }, chat), null)
    const snapshot = { ...time, latest: failed.charge }
    const next = reserve(failed.accounts, { ...key, attempt: 2 }, request, snapshot)
    assert.equal(next.kind, 'started')
    assert.equal(next.accounts.run.money.reserved, 280)
    const done = settle(next.accounts, next.charge, receipt, null)
    assert.equal(done.accounts.run.money.settled, 560)
    assert.equal(done.accounts.run.calls, 2)
    assert.deepEqual(reserve(done.accounts, { ...key, step: 2 }, request, time), { kind: 'denied', reason: 'conflict' })
    assert.deepEqual(reserve(failed.accounts, { ...key, attempt: 2 }, request, { ...snapshot, activeMs: 20_000 }),
      { kind: 'denied', reason: 'time' })
  }
})

test('按模型连续三次暂时失败才熔断，30 秒后只放行一个普通请求试探', () => {
  let now = 0
  const circuit = modelCircuit({ now: () => now })
  const enter = (at: number) => {
    now = at
    const release = circuit.enter('a')
    assert.ok(release)
    return release
  }
  enter(0)('transient')
  enter(1)('ok')
  const stale = enter(2)
  for (const ms of [3, 4, 5]) enter(ms)('transient')
  stale('ok')
  assert.ok(circuit.enter('b'))
  now = 30_004
  assert.equal(circuit.enter('a'), null)
  const probe = enter(30_005)
  assert.equal(circuit.enter('a'), null)
  now = 30_100
  probe('transient')
  now = 60_099
  assert.equal(circuit.enter('a'), null)
  enter(60_100)('ok')
  assert.ok(circuit.enter('a'))
})
