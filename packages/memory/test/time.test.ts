import assert from 'node:assert/strict'
import test from 'node:test'
import { day } from '../src/index.ts'
import { add, allow, at, binding, draft, example, first, flag, may, src } from './example.ts'

test('原例 · 4 月只周末，5 月增加周三，更正前的 5 月判断仍只知周末，7 月到期', async () => {
  const { memory: m, lab } = example()
  await m.grant(0, allow)
  const a = await add(m)
  const ref = await m.record(1, draft(a.ids[0]))
  const before = await m.replay(ref)
  lab.clock(day('2026-05-06'))
  const b = await m.confirmCorrection(await m.select(['b']), may, a.ids)
  assert.equal(b.action, 'UPDATE')
  const values = async (date: string, knownAt?: number) => (await m.visible({ ...at(date), knownAt })).map(f => f.value)
  assert.deepEqual(await values('2026-04-30'), ['周末'])
  assert.deepEqual(await values('2026-05-01'), ['周末、周三'])
  assert.deepEqual(await values('2026-05-01', b.at - 1), ['周末'])
  assert.deepEqual(await values('2026-05-01', b.at), ['周末、周三'])
  assert.deepEqual(await values('2026-05-01', a.at - 1), [])
  assert.deepEqual(await values('2026-07-01'), [])
  assert.deepEqual(await m.replay(ref), before)
  assert.ok(before && 'evidence' in before)
  assert.deepEqual(before.evidence[0].exactSpan, { start: 2, end: 12, quote: first.quote })
  assert.equal(before.evidence[0].value, '周末')
})

test('部分相交只切中段，两边延续；同值重放 NOOP，过期目标不能覆盖', async () => {
  const { memory: m } = example()
  await m.grant(0, allow)
  const a = await add(m)
  const mark = flag('周五')
  const s = await m.select(['c'])
  const c = await m.confirmCorrection(s, mark, a.ids)
  assert.equal(c.action, 'UPDATE')
  assert.equal((await m.add(s, mark)).action, 'NOOP')
  assert.equal((await m.confirmCorrection(s, mark, a.ids)).action, 'NOOP')
  for (const [date, expected] of [['2026-04-01', '周末'], ['2026-04-02', '周五'], ['2026-05-01', '周五'],
    ['2026-05-02', '周末']]) {
    assert.deepEqual((await m.visible(at(date))).map(f => f.value), [expected])
  }
  assert.deepEqual((await m.visible({ ...at('2026-04-05'), knownAt: a.at })).map(f => f.value), ['周末'])
})

test('不信任 confirmed 或其他提议字段。先并存，选中后更正，可选已有冲突的一边', async () => {
  const { memory: m } = example()
  await m.grant(0, allow)
  const a = await add(m)
  const s = await m.select(['c'])
  const mark = { ...flag('周五'), confirmed: true, recordedAt: 123, owner: 'other', sourceVersion: 7, start: 9 }
  const b = await m.add(s, mark)
  assert.equal(b.action, 'ADD')
  assert.equal(b.reason, 'conflict')
  const q = at('2026-04-05')
  const found = await m.visible(q)
  assert.deepEqual(found.map(r => r.conflicts), [b.ids, a.ids])
  assert.equal(found[1].owner, 'own')
  assert.equal(found[1].sourceVersion, 1)
  assert.equal(found[1].exactSpan.start, 2)
  assert.notEqual(found[1].recordedAt, mark.recordedAt)
  assert.equal((await m.confirmCorrection(s, mark, a.ids)).action, 'UPDATE')
  assert.deepEqual((await m.visible(q)).map(f => f.value), ['周五'])
})

test('没有截止日仍能查阅；重叠文本、未命中、无基句、非法日期不能臆测', async () => {
  const { memory: m } = example()
  await m.grant(0, allow)
  const unknown = flag('换城市')
  delete unknown.label!.dates
  await add(m, 'f', unknown)
  assert.equal((await m.visible(at('2026-04-04')))[0].endUncertain, true)
  assert.equal((await m.review())[0].validity, 'uncertain')
  assert.equal((await m.review())[0].validTo, null)
  for (const [source, mark] of [['e', flag('周末')], ['c', flag('周六')], ['b', may]] as const) {
    assert.equal((await m.add(await m.select([source]), mark)).action, 'NOOP')
  }
  await assert.rejects(m.add(await m.select(['d']), flag('周六', '2026-02-30')), /date/)
  await assert.rejects(m.add(await m.select(['d']), flag('周六', '2026-05-02')), /date/)
  assert.equal((await m.review()).length, 1)
})

test('来源按版本重查，只接收本人原话；同名他人、用途、领域、题目和本次引用隔离', async () => {
  const { memory: m, lab } = example()
  await m.grant(0, allow)
  const stale = await m.select(['a'])
  lab.seed('own', binding.scope, [src('a', first.quote, 2), { ...src('x', first.quote), role: 'third-party' }])
  assert.deepEqual((await m.select(['x'])).sources, [])
  assert.equal((await m.add(stale, first)).action, 'NOOP')
  assert.equal((await m.add({ ...await m.select(['a']) }, first)).action, 'NOOP')
  const a = await add(m)
  const q = at('2026-05-01')
  assert.equal((await m.visible(q))[0].sourceVersion, 2)
  assert.deepEqual(await m.visible({ ...q, selected: [] }), [])
  assert.equal(await lab.open('own', { ...binding, turn: 'other' }).quote(a.ids[0], q), null)
  for (const [owner, patch] of [['other', {}], ['own', { domain: '选课' }], ['own', { purpose: '规划' }],
    ['own', { topic: 2 }]] as const) {
    const scope = { ...binding.scope, ...patch }
    lab.seed(owner, scope, [src('a', first.quote)])
    const another = lab.open(owner, { ...binding, scope })
    assert.deepEqual(await another.visible(q), [])
    assert.equal(await another.quote(a.ids[0], q), null)
  }
})
