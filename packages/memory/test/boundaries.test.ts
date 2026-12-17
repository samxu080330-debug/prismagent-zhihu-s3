import assert from 'node:assert/strict'
import test from 'node:test'
import { day } from '../src/index.ts'
import { backup, manifest, restore } from '../src/maintenance.ts'
import { allow, binding, example, src } from './example.ts'
import { approved, decision, initial, prior, schema, trade } from './preference-fixture.ts'

test('缺维度时显式回退，已知事实、本次获准的明确概率和权重各自独立', async () => {
  const { memory } = example()
  assert.equal((await prior(memory)).fallbackReason, 'missing-schema')
  const { m, lab, config } = await initial()
  await approved(m)
  const p = lab.open('person', { ...config, preference: { ...schema, confirmedProbabilities: { 远程: 0.2, 周末: 0.3 } } })
  const a = await prior(p)
  assert.deepEqual(a.factPriors, { 远程: 0.2, 周末: 1, 夜班: 0 })
  assert.deepEqual(a.weights, (await prior(m)).weights)
  const bad = lab.open('person', { ...config, preference: { ...schema, confirmedProbabilities: { 加班: 0.2 } } })
  await assert.rejects(prior(bad), /fact-probability/)
})

test('同域跨事项只复用本人已授权的共享项，撤掉来源后其他事项不能回读', async () => {
  const { m, lab, config } = await initial()
  const a = await approved(m)
  const scope = { ...config.scope, matterId: 'another' }
  lab.seed('person', scope, [src('extra', '其他事项')])
  const target = lab.open('person', { ...config, scope })
  assert.equal((await prior(target)).fallbackReason, 'denied')
  await target.grant(1, allow)
  assert.equal((await prior(target)).priorVersion, 1)
  assert.ok(await target.replay(a.ref))
  const b = await decision(m, 2)
  const card = await m.proposePreference(2, b.ref, trade)
  assert.ok(card)
  await assert.rejects(target.confirmPreference(2, card.id, 'approve'), /stale/)
  await m.grant(2, { ...allow, recommend: false })
  assert.equal((await prior(target)).priorVersion, 0)
  assert.equal(await target.replay(a.ref), null)
  assert.equal(await target.pendingPreference(), null)
  await m.grant(3, allow)
  assert.equal((await prior(target)).priorVersion, 0)
  assert.equal(await target.replay(a.ref), null)
  assert.equal(await target.quote(a.id, { validAt: day('2026-04-10') }), null)
})

test('只删除一份档案后去掉其个人基线，其他观测重放仅保留同域仍授权的部分', async () => {
  const { m } = await initial()
  const a = await approved(m, 1, { ...trade, personal: { 通勤: 1, 待遇: 2 } })
  const b = await approved(m, 2)
  await m.deleteDecision(1, a.ref.id)
  assert.equal((await prior(m)).fallbackReason, 'withdrawn')
  const card = await m.pendingPreference()
  assert.ok(card)
  assert.equal(card.checkpoint, 0)
  assert.deepEqual(card.evidence, [b.ref])
  assert.equal(card.after.通勤, 7 / 13)
  assert.equal(await m.confirmPreference(2, card.id, 'approve'), 3)
  assert.equal((await prior(m)).priorVersion, 3)
})

test('恢复到空测试库时独立清单先于内容生效，重新授权也不能复活已删来源', async () => {
  const origin = await initial()
  const a = await approved(origin.m)
  const saved = await backup(origin.driver)
  await origin.m.deleteFact(1, a.id, 'all')
  const gate = await manifest(origin.driver)
  const target = await initial()
  await restore(target.driver, saved, gate)
  assert.equal((await prior(target.m)).priorVersion, 0)
  assert.deepEqual(await target.m.review(), [])
  assert.deepEqual((await target.m.select(['src1'])).sources, [])
  const fresh = await approved(target.m, 2)
  assert.equal(fresh.version, 2)
  assert.equal(await target.m.quote(a.id, { validAt: day('2026-04-15') }), null)
  const { lab } = target
  const other = lab.open('another', { ...binding, preference: schema })
  assert.equal((await prior(other)).priorVersion, 0)
})

test('已更正的档案不能再投票；回访必须有结果、单独确认和新版本', async () => {
  const { m } = await initial()
  const a = await approved(m)
  const update = { ...a.data, followUp: { dueAt: null, visitedAt: day('2026-04-10'), outcome: 'unsatisfied' as const } }
  const ref = await m.record(1, update, a.ref)
  assert.equal((await prior(m)).priorVersion, 0)
  assert.equal(await m.proposePreference(1, a.ref, trade), null)
  const follow = await m.proposePreference(1, ref, { ...trade, source: 'confirmed-follow-up', scores: { 通勤: 0, 待遇: 1 } })
  assert.ok(follow)
  assert.deepEqual(follow.evidence, [ref])
  assert.equal((await prior(m)).priorVersion, 0)
  assert.equal(await m.confirmPreference(1, follow.id, 'approve'), 2)
  assert.equal((await prior(m)).weights.通勤, 6 / 13)
})
