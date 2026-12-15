import assert from 'node:assert/strict'
import test from 'node:test'
import { planDecision, sensitivity, utility, type Criterion, type Problem } from '../src/decision.ts'

const condition = (id: string, extra: Partial<Criterion> = {}): Criterion =>
  ({ id, effects: [[0, -1], [0, 1]], ...extra })
const pair: Problem = { base: [1, 0], criteria: [condition('a'), condition('b')] }
const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-10, a + ' != ' + b)

test('互补：单项完美信息也不能换路线，噪声与拒答下 DP 净增益仍为 0.018', () => {
  const greedy = planDecision(pair, { strategy: 'greedy', ready: true })
  assert.equal(greedy.stop, true)
  for (const a of greedy.ranked) { close(a.evppi, 0); close(a.evsi, 0) }
  const plan = planDecision(pair, { ready: true })
  close(plan.value, 1 + 0.4 ** 2 * 0.2 - 1.4 * 0.01)
  assert.equal(plan.next?.id, 'a')
  assert.equal(plan.stop, false)
  assert.equal(planDecision(pair, { remaining: 1, ready: true }).stop, true)
  assert.equal(planDecision(pair, { remaining: 0, ready: false }).stop, false)
})

test('MAUT 拒绝无效输入，默认等权，强调、倾向和用户明确的先验分别起作用', () => {
  const p = { base: [0, 0], criteria: [condition('c')] }
  assert.deepEqual(utility(p), [0, 0])
  assert.equal(sensitivity(p).unstable, true)
  assert.equal(sensitivity({ ...p, criteria: [condition('c', { prior: 0.2 })] }).unstable, false)
  close(utility({ ...p, criteria: [condition('c', { state: 1, important: true, supportsLean: true })] })[1], 3)
  for (const extra of [{ weight: -1 }, { q: NaN }, { prior: 2 }, { cost: -1 }, { refusal: Infinity }]) {
    assert.throws(() => planDecision({ ...p, criteria: [condition('c', extra)] }))
  }
  assert.throws(() => utility({ ...p, criteria: [condition('c', { effects: [[1], [0]] })] }))
  assert.throws(() => utility({ ...p, criteria: [condition('c', { effects: [[1, 2 as 1], [0, 1]] })] }))
})

test('EVSI 用后验，默认 0.8 正确、0.2 拒答，按净值排序；外部查询需要授权', () => {
  const p = { base: [0, 0], criteria: [condition('ask')] }
  const a = planDecision(p).ranked[0]
  close(a.evppi, 0.5); close(a.evsi, 0.24); close(a.net, 0.23)
  const criteria = [condition('tiny', { cost: 0.00001, weight: 0.001 }),
    condition('external', { channel: 'external', cost: 0.1, authorized: true }),
    condition('blocked', { channel: 'external' }), condition('passed', { state: 'declined' })]
  const ranked = planDecision({ ...p, criteria }, { strategy: 'greedy' }).ranked
  assert.deepEqual(ranked.map(a => [a.id, a.action]), [['external', 'search'], ['tiny', 'ask']])
  assert.equal(planDecision({ ...p, criteria: [condition('lab', { channel: 'experiment' })] }).next?.action, 'local')
  assert.deepEqual(planDecision({ ...p, criteria: [condition('x', { channel: 'assume' })] }).ranked, [])
})

test('联合场景与独立模型不同，获知一项也会更新另一项；纠正后按新真值重算', () => {
  const both: Problem = { ...pair, joint: [{ p: 0.5, values: [0, 0] }, { p: 0.5, values: [1, 1] }] }
  close(planDecision(both).ranked[0].evppi, 0.5)
  close(planDecision(both).ranked[0].evsi, 0.08)
  assert.deepEqual(utility({ ...both, criteria: [condition('a', { state: 1 }), condition('b')] }), [1, 2])
  close(utility({ ...both, criteria: [condition('a', { observed: 1 }), condition('b')] })[1], 1.2)
  assert.deepEqual(utility({ ...both, criteria: [condition('a', { state: 0 }), condition('b')] }), [1, -2])
})

test('k 超过 10 不分配指数表，按实际可问数回退并累计', () => {
  const counters = { fallbacks: 0 }
  for (const k of [11, 12, 50]) {
    const problem = { base: [0, 0], criteria: Array.from({ length: k }, (_, i) => condition(String(i))) }
    const result = planDecision(problem, { counters })
    assert.equal(result.strategy, 'greedy')
    assert.equal(result.memoBytes, 0)
    assert.deepEqual(result.ranked, planDecision(problem, { strategy: 'greedy' }).ranked)
  }
  assert.equal(counters.fallbacks, 3)
})

// 独立枚举全部真值和答案树。没有复用编码、转移、后验或 DP 缓存。
function exhaustive(p: Problem, steps: number) {
  const n = p.criteria.length
  const worlds = Array.from({ length: 2 ** n }, (_, m) => {
    const bits = p.criteria.map((_, i) => (m >> i & 1) as 0 | 1)
    const prob = p.criteria.reduce((p, c, i) => p * (bits[i] ? c.prior! : 1 - c.prior!), 1)
    const u = p.base.map((b, r) => p.criteria.reduce((u, c, i) => u + c.effects[bits[i]][r] * c.weight!, b))
    return { bits, prob, u }
  })
  function solve(w: typeof worlds, open: number[], remaining: number) {
    const mass = w.reduce((s, x) => s + x.prob, 0)
    let best = Math.max(...p.base.map((_, i) => w.reduce((s, x) => s + x.u[i] * x.prob, 0))) / mass
    let pick = -1
    if (remaining) for (const i of open) {
      const c = p.criteria[i]
      const rest = open.filter(j => j !== i)
      let value = -c.cost! + c.refusal! * solve(w, rest, remaining - 1).value
      for (const bit of [0, 1]) {
        const next = w.map(x => ({ ...x, prob: x.prob * (x.bits[i] === bit ? c.q! : 1 - c.q!) }))
        const chance = next.reduce((s, x) => s + x.prob, 0) / mass
        value += (1 - c.refusal!) * chance * solve(next, rest, remaining - 1).value
      }
      if (value > best + 1e-12) { best = value; pick = i }
    }
    return { value: best, pick }
  }
  return solve(worlds, p.criteria.map((_, i) => i), steps)
}

test('四个以下条件、非对称先验、多路线与拒答，逐棵树与独立穷举的动作和值一致', () => {
  for (let n = 1; n <= 4; n++) for (let h = 1; h <= n; h++) for (const x of [0.2, 0.5, 0.8]) {
    const p: Problem = { base: [x, 0.1, 0.15], criteria: Array.from({ length: n }, (_, i) => ({
      id: String(i), prior: i % 2 ? x : 0.56, weight: 0.33 + i / 4, cost: 0.018 + i * 0.01, q: i % 2 ? 0.9 : 0.73,
      refusal: 0.14 * (i + 1), effects: i % 2 ? [[1, 0, -1], [-1, 0, 1]] : [[0, -1, 0], [0, 1, 0]],
    })) }
    const expected = exhaustive(p, h)
    const plan = planDecision(p, { remaining: h, ready: true })
    close(plan.value, expected.value)
    assert.equal(plan.next?.id, p.criteria[expected.pick]?.id)
  }
})

test('完全相关和确定的联合世界不会构造不可能的分支，先验为 1 也可停止', () => {
  const certain: Problem = { ...pair, joint: [{ p: 1, values: [1, 1] }] }
  const plan = planDecision(certain, { ready: true })
  assert.equal(plan.stop, true)
  close(plan.value, 2)
  for (const item of plan.ranked) { close(item.evppi, 0); close(item.evsi, 0) }
  for (const prior of [0, 1]) {
    assert.equal(planDecision({ base: [0, 0], criteria: [condition('x', { prior, q: 1 })] }, { ready: true }).stop, true)
  }
})
