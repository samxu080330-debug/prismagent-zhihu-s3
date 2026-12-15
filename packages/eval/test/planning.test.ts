import test from 'node:test'
import assert from 'node:assert/strict'
import { planDecision } from '@prism/agent-core'
import { scenarios } from '../src/fixtures.ts'
import { runCase, defaults, type State } from '../src/simulator.ts'
import { asProblem, planner, comparePlanners, repeats } from '../src/planning.ts'

test('十件互补题只验公开结构，不在校准或留出运行策略', () => {
  const all = (['development', 'calibration', 'holdout'] as const).flatMap(scenarios)
  const pairs = all.filter(s => s.hidden.pair)
  assert.equal(pairs.length, 10)
  for (const { visible } of pairs) {
    const p = asProblem({ ...visible, remaining: 2, ready: true, history: [], available: visible.questions.map(q => q.id) })
    const dp = planDecision(p, { remaining: 2, ready: true })
    const greedy = planDecision(p, { remaining: 2, ready: true, strategy: 'greedy' })
    assert.equal(greedy.stop, true)
    assert.ok(Math.abs(dp.value - greedy.value - 0.018) < 1e-10)
  }
})

test('同一 ID 只读最后一次更正，拒答保留未知且不能再问，重问计数有阳性对照', async () => {
  const item = scenarios('development')[0]
  const [first, other] = item.visible.questions
  const state: State = { ...item.visible, remaining: 1, ready: false, available: [],
    history: [{ key: first.id, value: 1 }, { key: first.id, value: 0, corrected: true }, { key: other.id, value: 'refused' }] }
  const p = asProblem(state)
  assert.equal(p.criteria[0].state, 0)
  assert.equal(p.criteria[1].state, 'declined')
  for (const strategy of ['impact', 'greedy', 'dp'] as const) {
    const denied = await runCase(item, planner(strategy), { ...defaults, refusal: 1 })
    assert.equal(repeats(denied), 0)
    assert.equal(denied.readyAt, null)
  }
  const repeat = await runCase(item, () => ({ type: 'ask', key: first.id }), { ...defaults, refusal: 1 })
  assert.equal(repeats(repeat), 1)
})

test('开发集五策略共享 36 件、三问上限与评分，按 12 个题族等权配对', async () => {
  const report = await comparePlanners()
  assert.deepEqual(Object.keys(report.summaries), ['fixed', 'random', 'impact', 'greedy', 'dp'])
  for (const group of Object.values(report.summaries)) {
    assert.equal(group.total, 36)
    assert.equal(group.afterRefusal, 0)
    assert.equal(group.policyErrors, 0)
  }
  assert.equal(report.dpMinus.greedy.families, 12)
  assert.equal(report.dpMinus.greedy.metrics.regret.ci95.length, 2)
  assert.equal(report.dpMinus.greedy.repetitions, 2000)
})

test('压力组策略只读可见参数，单步法不能透过真值选择，消融和拒答路径可复现', async () => {
  const { policyTable, runStudy, arms } = await import('../src/study.ts')
  const family = { weights: [0.4, 0.3, 0.2, 0.1], alternative: 0.58 }
  const scenario = { truth: [[1, 0, 0, 1] as const], real: [family.weights],
    refused: [[true, true, true, true]], correct: [[true, true, true, true]], shuffle: [[3, 2, 1, 0]], pair: false }
  const world = { ...scenario, truth: scenario.truth.map(x => [...x]) }
  const left = runStudy(family, { base: world, pair: { ...world, pair: true } })
  for (const sums of Object.values(left)) {
    assert.equal(sums.length, arms.length)
    for (const metrics of sums) {
      assert.equal(metrics[1], metrics[5])
      assert.equal(metrics[7], 0)
    }
  }
  for (const style of arms) {
    const table = policyTable(family, style)
    for (const [code, i] of table.choices.entries()) {
      if (i >= 0) assert.equal((code >> (2 * i)) & 3, 0)
    }
  }
})

test('消融只改变选问。注入重复的随机顺序能记录拒答后重问', async () => {
  const { arms, policyTable, runStudy } = await import('../src/study.ts')
  const f = { weights: [0.5, 0.25, 0.15, 0.1], alternative: 0.58 }
  const base = policyTable(f, 'dp')
  for (const name of ['flat', 'perfect'] as const) {
    const other = policyTable(f, name)
    assert.deepEqual(other.decisions, base.decisions)
    assert.notDeepEqual(other.choices, base.choices)
  }
  const stats = runStudy(f, { broken: { truth: [[1, 1, 1, 1]], real: [f.weights], refused: [[true, false, false, false]],
    correct: [[true, true, true, true]], shuffle: [[0, 0, 0]], pair: false } })
  assert.deepEqual(stats.broken[arms.indexOf('random')].slice(6, 8), [2, 2])
})
