import assert from 'node:assert/strict'
import test from 'node:test'
import { day, type Window } from '../src/index.ts'
import { end, overlaps, remainder } from '../src/rules.ts'
import { add, allow, at, example, first, flag, may } from './example.ts'

test('穷举相交、相接、包含、明确长期与终点未知的区间，在每个边界核对差集', () => {
  const windows: Window[] = []
  for (let from = 0; from < 10; from++) {
    windows.push({ validFrom: from, validTo: null, validity: 'open' })
    windows.push({ validFrom: from, validTo: null, validity: 'uncertain' })
    for (let until = from + 1; until <= 10; until++) windows.push({ validFrom: from, validTo: until, validity: 'bounded' })
  }
  for (const one of windows) for (const two of windows) {
    const parts = overlaps(one, two) ? remainder(one, two) : [one]
    for (let t = -1; t <= 11; t++) {
      const active = (w: Window) => w.validFrom! <= t && t < end(w)
      assert.equal(parts.filter(active).length, Number(active(one) && !active(two)))
    }
  }
})

test('更正后禁止旧提议重放；查询过去看不到后来的更正时间', async () => {
  const { memory: m } = example()
  await m.grant(0, allow)
  const token = await m.select(['a'])
  const a = await m.add(token, first)
  const latest = await m.confirmCorrection(await m.select(['b']), may, a.ids)
  assert.equal(latest.action, 'UPDATE')
  assert.equal((await m.add(token, first)).action, 'NOOP')
  assert.equal((await m.add(await m.select(['a']), first)).action, 'NOOP')
  const historical = await m.visible({ ...at('2026-05-01'), knownAt: a.at })
  assert.equal(historical.length, 1)
  assert.equal(historical[0].supersededAt, null)
})

test('相同主题但不相交的时段为 ADD，单位、否定、无截止与有效边界相互独立', async () => {
  const { memory: m } = example()
  await m.grant(0, allow)
  await add(m)
  const negative = flag('周三', '2026-07-01', 'open')
  negative.label!.polarity = 'negative'
  negative.quote = '周三不行'
  const b = await add(m, 'g', negative)
  const query = at('2027-07-01')
  assert.deepEqual((await m.visible(query)).map(f => [f.id, f.polarity]), [[b.ids[0], 'negative']])
  const altered = flag('周五', '2026-07-01', 'open')
  altered.label!.unit = '其他'
  await add(m, 'c', altered)
  assert.deepEqual((await m.visible(query)).map(f => f.conflicts), [[], []])
  assert.deepEqual(await m.visible({ ...query, validAt: day('2026-01-01') }), [])
})

test('同一原句的重叠摘录随原件清除，不能借其他槽位取回已删片段', async () => {
  const { memory: m } = example()
  await m.grant(0, allow)
  const a = await add(m)
  const other = flag('周末')
  other.label!.slot = '安排'
  await add(m, 'a', other)
  assert.equal((await m.review()).length, 2)
  await m.deleteFact(1, a.ids[0], 'original')
  assert.deepEqual(await m.review(), [])
})
