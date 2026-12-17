import assert from 'node:assert/strict'
import test from 'node:test'
import { day, type Mark } from '../src/index.ts'
import { backup, manifest, restore } from '../src/maintenance.ts'
import { add, allow, at, binding, draft, example, src } from './example.ts'
import { keyword } from './support.ts'

const spoken = day('2026-04-09') + 13 * 3600_000 + 789
const nextMonth = at('2026-05-09')
const mark = (value: string): Mark => ({
  ref: 'm1', quote: '我偏好' + value, shared: true,
  label: { subject: '本人', slot: '座位', value, polarity: 'positive' },
})

test('无日期偏好按说出时刻起算，迟录不改起点，检索、引用、档案都标明终点不确定', async () => {
  const { lab, memory: m } = example()
  lab.clock(spoken)
  lab.seed('own', binding.scope, [src('seat', '我偏好靠窗')])
  lab.clock(day('2026-04-27'))
  await m.grant(0, allow)
  const forged = { ...mark('靠窗'), spokenAt: 0, recordedAt: 0, validFrom: 0, validTo: 1 }
  const a = await add(m, 'seat', forged)
  const q = { ...nextMonth, validAt: spoken }
  assert.deepEqual(await m.visible({ ...q, validAt: spoken - 1 }), [])
  assert.deepEqual(await m.visible({ ...q, knownAt: a.at - 1 }), [])
  const record = await m.record(1, draft(a.ids[0]))
  const result = await m.replay(record)
  assert.ok(result && 'evidence' in result)
  for (const f of [(await m.visible(q))[0], (await m.visible(nextMonth))[0],
    (await m.search('座位', nextMonth, keyword))[0], await m.quote(a.ids[0], nextMonth),
    (await m.review())[0], result.evidence[0]]) {
    assert.ok(f)
    assert.equal(f.value, '靠窗')
    assert.equal(f.validFrom, spoken)
    assert.equal(f.recordedAt, a.at)
    assert.equal(f.validTo, null)
    assert.equal(f.validity, 'uncertain')
    assert.equal(f.endUncertain, true)
  }
})

test('终点未知也报冲突，定期更正只切中段，未指定日期的更正保留之前的有效期', async () => {
  const { memory: m, lab, driver } = example()
  lab.clock(spoken)
  lab.seed('own', binding.scope, [src('seat', '我偏好靠窗'), src('aisle', '我偏好靠过道'),
    src('other', '我偏好前排')])
  await m.grant(0, allow)
  const a = await add(m, 'seat', mark('靠窗'))
  const b = await add(m, 'aisle', mark('靠过道'))
  assert.equal(b.reason, 'conflict')
  assert.deepEqual((await m.visible(nextMonth)).map(f => f.conflicts), [b.ids, a.ids])
  assert.deepEqual((await m.quote(a.ids[0], nextMonth))?.conflicts, b.ids)
  const selected = mark('前排')
  selected.label!.dates = { from: '2026-05-01', until: '2026-06-01' }
  const c = await m.confirmCorrection(await m.select(['other']), selected, [...a.ids, ...b.ids])
  assert.equal(c.action, 'UPDATE')
  assert.deepEqual((await m.visible(nextMonth)).map(f => [f.value, f.endUncertain]), [['前排', false]])
  assert.equal((await m.visible({ ...nextMonth, knownAt: c.at - 1 })).length, 2)
  const june = await m.visible(at('2026-06-01'))
  assert.ok(june.length === 2 && june.every(f => f.endUncertain && f.conflicts.length === 1))
  lab.clock(day('2026-06-12'))
  lab.seed('own', binding.scope, [src('last', '我偏好后排')])
  const d = await m.confirmCorrection(await m.select(['last']), mark('后排'), june.map(f => f.id))
  assert.equal(d.action, 'UPDATE')
  assert.equal((await m.visible(at('2026-06-11'))).length, 2)
  const copy = await backup(driver)
  assert.deepEqual((await m.visible(at('2026-06-12'))).map(f => [f.value, f.endUncertain]), [['后排', true]])
  await m.deleteFact(1, d.ids[0], 'all')
  await restore(driver, copy, await manifest(driver))
  assert.deepEqual(await m.visible(at('2026-08-01')), [])
})

test('缺开始日、缺截止日、明确长期与无可靠来源时间分别处理', async () => {
  const { memory: m, lab } = example()
  lab.clock(spoken)
  lab.seed('own', binding.scope, [src('a1', '我偏好靠窗'), src('a2', '我偏好后排'),
    { ...src('legacy', '我偏好前排'), spokenAt: null }])
  await m.grant(0, allow)
  const bounded = mark('靠窗')
  bounded.label!.dates = { until: '2026-05-09' }
  await add(m, 'a1', bounded)
  const open = mark('后排')
  open.label!.dates = { until: 'open' }
  await add(m, 'a2', open)
  assert.deepEqual((await m.visible(nextMonth)).map(f => [f.validFrom, f.validity, f.endUncertain]),
    [[spoken, 'open', false]])
  const token = await m.select(['legacy'])
  assert.equal((await m.add(token, mark('前排'))).action, 'NOOP')
  const dated = mark('前排')
  dated.label!.dates = { from: '2026-07-01' }
  assert.equal((await m.add(token, dated)).action, 'ADD')
  assert.deepEqual((await m.visible(at('2026-07-01'))).map(f => f.endUncertain), [false, true])
})
