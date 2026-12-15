import test from 'node:test'
import assert from 'node:assert/strict'
import { families, scenarios, seed, type Scenario } from '../src/fixtures.ts'
import { critical, defaults, fixed, random, regret, respond, runCase, utilities, type State } from '../src/simulator.ts'
import { paired, summary } from '../src/statistics.ts'
import { blindPair, fakeReference, runReference, skill } from '../src/reference.ts'
import { run } from '../src/cli.ts'

const dev = scenarios('development')
const first = dev[0]

test('60 件按族互斥，36/12/12，隐藏权重与默认权重不同，互补题的单独观测不改选择', () => {
  const groups = families()
  const ids = groups.flatMap(g => g.cases.map(c => c.id))
  assert.equal(new Set(ids).size, 60)
  const sets = (['development', 'calibration', 'holdout'] as const).map(scenarios)
  assert.deepEqual(sets.map(group => group.length), [36, 12, 12])
  assert.equal(new Set(sets.flat().map(row => row.family)).size, 20)
  const pairs = sets.flat().filter(row => row.hidden.pair)
  assert.equal(pairs.length, 10)
  for (const s of pairs) {
    const p = s.visible
    const qs = p.questions.map((q, i) => q.effects[1] === 1 ? i : -1).filter(i => i >= 0)
    assert.equal(qs.length, 2)
    const values = (x?: 0 | 1, y?: 0 | 1) => utilities(p,
      p.questions.map((_, i) => i === qs[0] ? x : i === qs[1] ? y : undefined), p.questions.map(q => q.weight))
    assert.deepEqual(values(), [1, 0])
    for (const bit of [0, 1] as const) {
      assert.equal(Math.max(...values(bit)), 1)
      assert.equal(Math.max(...values(undefined, bit)), 1)
    }
    const both = [values(0, 0), values(0, 1), values(1, 0), values(1, 1)]
    assert.equal(both.reduce((sum, pair) => sum + Math.max(...pair), 0) / 4, 1.25)
    // q=0.8，两个正答后条件期望为 1.2。先拒就停的双问策略净值为正。
    const pYes = (1 - defaults.refusal) / 2
    assert.ok(pYes ** 2 * (2 * (2 * defaults.accuracy - 1) - 1) - (1 + pYes) * 0.01 > 0)
  }
})

test('策略看不到 truth、weights、未来回答、标注和题号。修改传入副本不改变模拟用户', async () => {
  const baseline = await runCase(first, fixed)
  let calls = 0
  const copy = await runCase(first, state => {
    assert.deepEqual(Object.keys(state).sort(), [
      'assumption', 'available', 'base', 'history', 'lean', 'questions', 'ready', 'reasons', 'remaining', 'routes', 'topic',
    ])
    assert.ok(state.history.length >= calls++)
    assert.ok(state.questions.every(q => q.weight === 1))
    const choice = fixed(state)
    state.questions.length = 0
    state.history.length = 0
    state.available.length = 0
    return choice
  })
  assert.equal(calls, 3)
  assert.deepEqual(copy, baseline)
  assert.deepEqual(await runCase(first, random(seed)), await runCase(first, random(seed)))
  assert.deepEqual([2, 0, 1].map(i => respond(first, i, defaults)).sort((a, b) => a.key.localeCompare(b.key)),
    [0, 1, 2].map(i => respond(first, i, defaults)))
})

test('固定噪声、拒答、纠错和不能生成的状态分开。拒答不会重问，错误决策不从分母中消失', async () => {
  const item = structuredClone(first)
  item.hidden.correctAt = 2
  const perfect = await runCase(item, fixed, { ...defaults, refusal: 0, accuracy: 1 })
  assert.deepEqual(perfect.history.map(a => a.value), item.hidden.truth.slice(0, 3))
  const noisy = await runCase(item, fixed, { ...defaults, refusal: 0, accuracy: 0 })
  assert.equal(noisy.history[2].corrected, true)
  assert.equal(noisy.history[2].value, item.hidden.truth[0])
  const denied = await runCase(item, fixed, { ...defaults, refusal: 1 })
  assert.equal(denied.readyAt, null)
  assert.equal(denied.restrictedTurns, 4)
  assert.equal(new Set(denied.history.map(h => h.key)).size, 3)
  assert.equal(denied.status, 'partial')
  const repeat = await runCase(item, () => ({ type: 'ask', key: 'g1' }))
  assert.ok(repeat.faults.includes('useless'))
  const silent = await runCase(item, () => ({ type: 'stop' }))
  const failed = await runCase(dev[1], () => { throw new Error('unavailable') })
  const stats = summary([item.id, dev[1].id], [silent, failed])
  assert.deepEqual([stats.total, stats.completed, stats.qualified, stats.meanTurnsIfReady], [2, 0, 0, null])
  assert.equal(failed.error, 'policy_failed')
})

test('后悔值基于真实取值和真实权重，最近更正生效，首问按真实最大摆幅打分', async () => {
  const s: Scenario = structuredClone(first)
  s.visible.base = [0, 0]
  s.visible.questions.forEach((q, i) => { q.effects = i === 0 ? [1, 0] : i === 1 ? [0, 1] : [0, 0] })
  s.hidden.weights = [1, 3, 1, 1]
  s.hidden.truth = [1, 1, 1, 1]
  assert.deepEqual(critical(s), ['g2'])
  assert.equal(regret(s, []), 2)
  assert.equal(regret(s, [{ key: 'g2', value: 0 }, { key: 'g2', value: 1, corrected: true }]), 0)
  s.hidden.weights[1] = 5
  assert.equal(regret(s, []), 4)
  s.hidden.truth[1] = 0
  assert.equal(regret(s, []), 0)
  assert.ok((await runCase(s, () => ({ type: 'ask', key: 'g2' }), { ...defaults, maxQuestions: 1 })).hit)
})

test('成对 bootstrap 只按题族抽样，顺序无关，缺件和跨组直接拒绝', async () => {
  const rows = await Promise.all(dev.map(item => runCase(item, fixed)))
  const same = paired(rows, [...rows].reverse())
  assert.deepEqual([same.families, same.repetitions], [12, 2000])
  assert.deepEqual(same.metrics.regret, { difference: 0, ci95: [0, 0] })
  const higher = rows.map(r => ({ ...r, regret: r.regret + 1 }))
  const diff = paired(higher, rows)
  assert.equal(diff.metrics.regret.difference, 1)
  assert.deepEqual(diff, paired(higher.reverse(), rows))
  assert.throws(() => paired(rows, higher.slice(1)), /denominator/)
  assert.throws(() => paired(rows, rows.map(r => ({ ...r, family: 'test' }))), /family/)
  assert.throws(() => paired(rows, rows.map(r => ({ ...r, split: 'holdout' }))), /mixed_split/)
})

test('B1 和 B2 共用 skill、同一可见状态及评分器，仅 fake。失败保留，盲表无系统名', async () => {
  const a = fakeReference('B1'), b = fakeReference('B2')
  const left = await runReference(first, a)
  const right = await runReference(first, b)
  assert.deepEqual([left.regret, left.hit, left.readyAt, left.pass], [right.regret, right.hit, right.readyAt, right.pass])
  assert.deepEqual([left.elapsedMs, left.costMicroCny, left.blindScore], [null, null, null])
  const state: State = { ...first.visible, history: left.history, available: [], remaining: 0, ready: true }
  const pair = await blindPair(state, a, b, 'offline')
  assert.ok(!/B1|B2|truth|weights/.test(JSON.stringify(pair.sheet)))
  assert.deepEqual(Object.values(pair.key).sort(), ['B1', 'B2'])
  assert.match(skill, /没有倾向/)
  await assert.rejects(runReference(first, { ...b, mode: 'live' }), /offline_only/)
  const broken = await runReference(first, { ...b, async render() { throw new Error('render') } },
    { ...defaults, refusal: 0 })
  assert.equal(broken.status, 'failed')
  assert.equal(broken.pass, false)
})

test('开发回放跨次一致。四条假链路都走完，固定题与 S1/S2 保持可追溯', async () => {
  const firstRun = await run('development')
  const second = await run('development')
  assert.deepEqual(firstRun, second)
  assert.deepEqual([firstRun.fixed.total, firstRun.random.total, firstRun.references.B1.total, firstRun.references.B2.total], [36, 36, 36, 36])
  assert.equal(firstRun.v1.length, 10)
  assert.ok(firstRun.branches.every(b => b.pass))
})
