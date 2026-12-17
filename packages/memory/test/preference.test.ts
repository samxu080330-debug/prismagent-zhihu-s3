import assert from 'node:assert/strict'
import test from 'node:test'
import { day, type Tradeoff } from '../src/index.ts'
import { betaCDF, marginal, posterior } from '../src/beta.ts'
import { ballot } from '../src/weights.ts'
import { backup, manifest, restore } from '../src/maintenance.ts'
import { add, allow, draft, flag, src } from './example.ts'
import { approved, decision, initial, prior, schema, trade } from './preference-fixture.ts'

test('Beta 的共轭更新与等尾区间可复算，g 不读取别人的选择', () => {
  const beta = posterior(0.25, 3, 5)
  assert.deepEqual([beta.a, beta.b], [6, 11])
  assert.equal(beta.mean, 6 / 17)
  assert.ok(Math.abs(betaCDF(0.5, 2, 3) - 0.6875) < 1e-12)
  assert.ok(Math.abs(marginal(1, 1).low - 0.025) < 1e-12)
  for (const [a, b] of [[1.2, 10.8], [50, 80], [0.3, 2.2], [5000, 5000]]) {
    const { low, high } = marginal(a, b)
    assert.ok(Math.abs(betaCDF(low, a, b) - 0.025) < 1e-9)
    assert.ok(Math.abs(betaCDF(high, a, b) - 0.975) < 1e-9)
  }
  assert.throws(() => posterior(1, 2, 1))
})

test('相关维度按组归一，交换维度顺序不串位；未知列、缺列、重复组和非法权重拒绝', () => {
  const spec = { dimensions: ['时间', '距离', '待遇'], correlated: [['距离', '时间']] }
  const result = ballot(spec, { 待遇: 1, 时间: 1, 距离: 1 })
  assert.deepEqual(result, { 待遇: 0.5, 时间: 0.25, 距离: 0.25 })
  const invalid: Record<string, number>[] = [{ 待遇: 0, 时间: 0, 距离: 0 }, { 待遇: -1, 时间: 1, 距离: 4 },
    { 待遇: 1, 时间: NaN, 距离: 2 }, { 待遇: 1, 时间: 1 }, { 待遇: 1, 时间: 1, 薪资: 1 }]
  for (const scores of invalid) assert.throws(() => ballot(spec, scores))
  assert.throws(() => ballot({ ...spec, correlated: [['距离', '时间'], ['待遇', '距离']] }, result))
})

test('一项决定只产生一张候选，三条相关理由算一份；批准前无先验，重放不再投票', async () => {
  const { m } = await initial()
  const { ref } = await decision(m)
  const card = await m.proposePreference(1, ref, { ...trade, personal: { 通勤: 1, 待遇: 3 }, inconsistent: true })
  assert.ok(card)
  assert.match(card.prompt, /例外/)
  assert.deepEqual(card.evidence, [ref])
  assert.equal(card.after.通勤, 4 / 13)
  assert.deepEqual(await m.proposePreference(1, ref, trade), card)
  assert.equal((await prior(m)).fallbackReason, 'unconfirmed')
  assert.equal(await m.confirmPreference(1, card.id, 'approve'), 1)
  const result = await prior(m)
  assert.equal(result.fallbackReason, null)
  assert.equal(result.uncertainty.通勤.a, 4)
  assert.equal(result.uncertainty.通勤.b, 9)
  assert.deepEqual(result.factPriors, { 远程: 0.5, 周末: 1, 夜班: 0 })
  assert.equal((await prior(m, result.approvedAt! - 1)).fallbackReason, 'not-yet-approved')
  assert.equal(await m.proposePreference(1, ref, trade), null)
  await assert.rejects(m.confirmPreference(1, card.id, 'approve'), /stale/)
  result.weights.通勤 = 1
  assert.equal((await prior(m)).weights.通勤, 4 / 13)
})

test('终点不确定的证据经确认后可用于同域先验，出现另一条无日期的矛盾原话立即回退', async () => {
  const { m, lab, config } = await initial()
  const a = src('route', '我的通勤方式首选地铁')
  const b = src('change', '我的通勤方式首选公交')
  lab.seed('person', config.scope, [a])
  const mark = (quote: string) => ({ ref: 'm1', quote, shared: true })
  const change = await add(m, a.id, mark(a.text))
  const ref = await m.record(1, { ...draft(change.ids[0]), validAt: day('2026-04-10'), choice: '甲',
    conditions: ['交通方便'], confirmedReasons: ['地铁直达'] })
  const card = await m.proposePreference(1, ref, trade)
  assert.ok(card)
  assert.equal((await prior(m)).priorVersion, 0)
  await m.confirmPreference(1, card.id, 'approve')
  const later = day('2026-05-10')
  lab.clock(later)
  assert.equal((await prior(m, later)).priorVersion, 1)
  lab.seed('person', config.scope, [b])
  assert.equal((await add(m, b.id, mark(b.text))).reason, 'conflict')
  const current = await prior(m, later)
  assert.equal(current.fallbackReason, 'expired-or-ineligible')
  assert.equal(current.priorVersion, 0)
  assert.deepEqual(current.archiveRevisions, [])
})

test('跳过、未选、拒答、停留、点选、沉默、第三方与未单独允许的学习不更新权重', async () => {
  const { m } = await initial()
  const { ref, data } = await decision(m)
  for (const source of ['refusal', 'dwell', 'click', 'silence', 'third-party', 'confirmed-follow-up']) {
    assert.equal(await m.proposePreference(1, ref, { ...trade, source } as Tradeoff), null)
  }
  assert.equal(await m.proposePreference(1, ref, { ...trade, learn: false } as unknown as Tradeoff), null)
  const blank = await m.record(1, { ...data, choice: null })
  assert.equal(await m.proposePreference(1, blank, trade), null)
  const card = await m.proposePreference(1, ref, trade)
  assert.ok(card)
  assert.equal(await m.confirmPreference(1, card.id, 'skip'), 0)
  assert.equal(await m.proposePreference(1, ref, trade), null)
  assert.equal((await prior(m)).priorVersion, 0)
})

test('更正中间一项立即下架，从最近可信前缀重放剩余两项，再次批准才从 3 升到 4', async () => {
  const { m } = await initial()
  const a = await approved(m)
  const b = await approved(m, 2, { ...trade, scores: { 待遇: 1, 通勤: 0 } })
  const c = await approved(m, 3)
  assert.equal((await prior(m)).priorVersion, 3)
  const mark = flag('证据4', '2026-04-01', 'open')
  mark.label!.slot = '限制2'
  assert.equal((await m.confirmCorrection(await m.select(['src4']), mark, [b.id])).action, 'UPDATE')
  assert.equal((await prior(m)).fallbackReason, 'withdrawn')
  const replay = await m.pendingPreference()
  assert.ok(replay)
  assert.equal(replay.checkpoint, 1)
  assert.equal(replay.basedOn, 3)
  assert.deepEqual(replay.evidence, [a.ref, c.ref])
  assert.equal(replay.after.通勤, 8 / 14)
  assert.deepEqual(await m.pendingPreference(), replay)
  assert.equal(await m.confirmPreference(1, replay.id, 'approve'), 4)
  assert.equal((await prior(m)).priorVersion, 4)
  assert.deepEqual((await prior(m)).archiveRevisions, [a.ref, c.ref])
})

test('按主体、领域、授权代次与题目隔离；本次陈述和高不确定回退', async () => {
  const { m, lab, config } = await initial()
  await approved(m)
  const ctx = await m.context()
  const read = (o: string, v: number, d: string, u: string, c: number) =>
    m.readDecisionPrior(o, v, d, u, day('2026-04-15'), c)
  for (const p of [read('another', 1, ctx.domain, ctx.purpose, 1), read(ctx.owner, 2, ctx.domain, ctx.purpose, 1),
    read(ctx.owner, 1, '教育', ctx.purpose, 1), read(ctx.owner, 1, ctx.domain, '教学', 1),
    read(ctx.owner, 1, ctx.domain, ctx.purpose, 2)]) {
    const result = await p
    assert.equal(result.fallbackReason, 'denied')
    assert.deepEqual(result.archiveRevisions, [])
    assert.equal(result.factPriors.周末, 0.5)
  }
  const another = lab.open('another', config)
  await another.grant(0, allow)
  assert.equal((await prior(another)).priorVersion, 0)
  const otherDomain = lab.open('person', { ...config, scope: { ...config.scope, domain: '教育' } })
  await otherDomain.grant(0, { ...allow, crossDomain: true })
  assert.equal((await prior(otherDomain)).priorVersion, 0)
  const strict = lab.open('person', { ...config, preference: { ...schema, maxSd: 0.01 } })
  assert.equal((await prior(strict)).fallbackReason, 'uncertain')
  const current = lab.open('person', { ...config, preference: { ...schema, currentWeights: { 待遇: 3, 通勤: 1 } } })
  assert.equal((await prior(current)).weights.通勤, 0.25)
  assert.equal((await prior(current)).fallbackReason, 'current-statement')
  const reverse = lab.open('person', { ...config, preference: { ...schema, dimensions: ['待遇', '通勤'] } })
  assert.equal((await prior(reverse)).weights.通勤, 7 / 13)
})

test('不回写过期、删除、撤权或恢复前的旧先验和待确认卡', async () => {
  for (const reason of ['delete', 'revoke', 'expire']) {
    const { m, lab, driver } = await initial()
    const { ref, id } = await decision(m, 1, '2026-04-20')
    const card = await m.proposePreference(1, ref, trade)
    assert.ok(card)
    await m.confirmPreference(1, card.id, 'approve')
    const copy = await backup(driver)
    const b = await decision(m, 2)
    const pending = await m.proposePreference(1, b.ref, trade)
    assert.ok(pending)
    assert.equal((await prior(m)).priorVersion, 1)
    if (reason === 'delete') await m.deleteFact(1, id, 'all')
    if (reason === 'revoke') await m.grant(1, { ...allow, recommend: false })
    if (reason === 'expire') lab.clock(day('2026-04-20'))
    await assert.rejects(m.confirmPreference(1, pending.id, 'approve'), /stale/)
    const fallback = await prior(m)
    assert.equal(fallback.priorVersion, 0)
    assert.deepEqual(fallback.archiveRevisions, [])
    await restore(driver, copy, await manifest(driver))
    assert.equal((await prior(m)).priorVersion, 0)
    assert.equal(await m.pendingPreference(), null)
  }
})
