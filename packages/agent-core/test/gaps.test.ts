import test from 'node:test'
import assert from 'node:assert/strict'
import { assess, conditionImpact, reasonImpact, changeFact, addGaps, type GapRecord } from '../src/gaps.ts'
import type { ContextRow } from '../src/context.ts'

const row = { scope: { userId: 'u', matterId: 'm', topicRevision: 1 }, version: 1 }
const setup: ContextRow[] = [
  { ...row, id: 'ra', kind: 'route', text: '甲' }, { ...row, id: 'rb', kind: 'route', text: '乙' },
  { ...row, id: 'a', kind: 'reason', text: '有导师指导', routeId: 'ra', specific: true },
  { ...row, id: 'b', kind: 'reason', text: '可远程参与', routeId: 'rb', specific: true },
  { ...row, id: 'lean', kind: 'fact', slot: 'lean', state: 'none', text: '没有倾向' },
  { ...row, id: 'hyp', kind: 'assumption', text: '先假设均可申请' },
  { ...row, id: 'cond', kind: 'condition', reasonIds: ['a'], text: '时间', criterion: { effects: { ra: [0, 1], rb: [1, 0] } } },
]
test('结构缺口阻塞生成，已有回复和待确认项不再问，倾向拒答不能当作没有倾向', () => {
  assert.deepEqual(assess([]).blockers, ['routes', 'lean'])
  assert.ok(assess(setup.filter(r => r.id !== 'b')).blockers.includes('reason:rb'))
  assert.equal(assess(setup).ready, true)
  for (const state of ['declined', 'unsure', 'dismissed', 'pending'] as const) {
    const current = changeFact(setup, { ...row, kind: 'fact', id: 'lean', version: 2, slot: 'lean', text: '略', state })
    const review = assess(current)
    assert.equal(review.ready, false)
    assert.ok(!review.askable.some(g => g.key === 'lean'))
    assert.ok(review.risks.some(g => g.key === 'lean'))
    assert.ok(!JSON.stringify(current).includes('没有倾向'))
  }
  const pending = assess([{ ...row, id: 'p', kind: 'candidate', text: '候选路线', slot: 'routes' }])
  assert.ok(!pending.askable.some(g => g.key === 'routes'))
  assert.ok(pending.blockers.includes('routes'))
})

test('五层原料分开检查。两个关卡通过才可生成，正的净收益允许继续，零净收益建议停', () => {
  for (const [id, missing] of [['hyp', 'assumptions'], ['cond', 'variables']]) {
    assert.ok(assess(setup.filter(r => r.id !== id)).missing.includes(missing))
  }
  assert.ok(assess(setup.map(r => r.kind === 'reason' ? { ...r, specific: false } : r)).missing.includes('evidence'))
  const positive = assess(setup)
  assert.equal(positive.ready, true)
  assert.equal(positive.stop, false)
  assert.equal(positive.askable[0].key, 'condition:cond')
  assert.equal(positive.unstable, true)
  const expensive = setup.map(r => r.kind === 'condition' ? { ...r, criterion: { ...r.criterion!, cost: 3 } } : r)
  assert.equal(assess(expensive).stop, true)
  assert.equal(assess(expensive, { continueRequested: true }).stop, false)
})

test('§7.11 保留换领先路线、翻转倾向支撑及理由占比，依赖图按明确权重计', () => {
  assert.equal(conditionImpact(true, false, 0.2), 1)
  assert.equal(conditionImpact(false, true, 0.5), 0.7)
  assert.equal(conditionImpact(false, false, 0.5), 0.15)
  const reasons = [{ id: 'x', routeId: 'ra', important: true }, { id: 'y', routeId: 'rb' }, { id: 'z', routeId: 'rb' }]
  assert.equal(reasonImpact(reasons, ['x'], 'ra'), 6 / 8)
  assert.equal(reasonImpact(reasons, ['rb'], 'ra'), 2 / 8)
  const noMatrix = assess(setup.map(r => r.kind === 'condition' ? { ...r, criterion: undefined } : r))
  assert.equal(noMatrix.strategy, 'heuristic')
})

test('疑问按稳定对象关闭。语义疑问需逐字依据，每轮最多 2 条，总量 8 条，最多 3 条可问', () => {
  const basis = { id: 'm', version: 1, quote: '因为喜欢' }
  const initial: ContextRow[] = [...setup, { ...row, id: 'm', text: '因为喜欢', kind: 'message', role: 'user' }]
  const gap = (id: string): GapRecord => ({ ...row, id, text: '具体原因' + id, kind: 'gap', about: ['a'],
    gapKind: 'vague', key: id, basis, status: 'open' })
  assert.throws(() => addGaps(initial, [gap('1'), gap('2'), gap('3')]), /gap_limit/)
  assert.throws(() => addGaps(initial, [{ ...gap('1'), basis: { ...basis, quote: '猜的' } }]), /quote_not_found/)
  const more = addGaps(addGaps(initial, [gap('1'), gap('2')]), [gap('3'), gap('4')])
  assert.throws(() => addGaps(more, [gap('5')]), /gap_limit/)
  assert.equal(assess(more).open.length, 8)
  assert.equal(assess(more).askable.length, 3)
  const closed = more.map(r => r.kind === 'gap' ? { ...r, status: 'declined' as const } : r)
  assert.ok(assess(closed).open.every(g => g.source === 'rule'))
  assert.ok(assess(closed).risks.some(g => g.key === '1'))
})

test('总进度不因一般疑问回落，关键疑问改变时说明原因', () => {
  const base = setup.map(r => r.kind === 'condition' ? { ...r, criterion: undefined } : r)
  const prev = assess(base)
  const current = assess(setup, { previousImpact: prev.maxImpact })
  assert.ok(current.progress < prev.progress)
  assert.ok(current.reason)
  assert.equal(assess(setup, { previousImpact: current.maxImpact }).reason, undefined)
})

test('联合世界确定的条件、待确认与拒答均不提供重复提问入口', () => {
  const review = assess(setup, { joint: [{ p: 1, values: [1] }] })
  assert.equal(review.stop, true)
  const denied = assess(setup.map(r => r.kind === 'condition'
    ? { ...r, criterion: { ...r.criterion!, state: 'declined' } } : r))
  assert.ok(denied.risks.some(g => g.key === 'condition:cond'))
  assert.ok(denied.askable.every(g => g.key !== 'condition:cond'))
})
