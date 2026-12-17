import assert from 'node:assert/strict'
import test from 'node:test'
import { day } from '../../../memory/src/index.ts'
import { laboratory } from '../../../memory/test/support.ts'
import { revision } from './corpus.ts'

const spoken = day('2026-04-09') + 13 * 3600_000 + 789
const month = day('2026-05-09') + 13 * 3600_000 + 789
const otherAt = day('2026-05-10')
const rights = { excerpt: true, retain: true, recommend: true, cite: true, crossDomain: false }

for (const sample of revision().undated) {
  test(sample.domain + '无日期原话，迟录、一个月、冲突、回放与撤权共六次查询', async () => {
    const { domain, original, other, slot, values } = sample
    const scope = { matterId: 'example', topic: 1, domain, purpose: '决策' }
    const lab = laboratory(spoken)
    const m = lab.open('owner', { scope, turn: 'test' })
    const seed = (id: string, text: string) => lab.seed('owner', scope, [{ id, text, version: 1, role: 'user' }])
    const add = async (id: string, quote: string) => m.add(await m.select([id]), { ref: 'm1', quote })
    const read = async (validAt: number, knownAt?: number) => (await m.visible({ validAt, knownAt, use: 'recommend' }))
      .map(f => [f.slot, f.value, f.validFrom, f.validTo, f.endUncertain, f.conflicts])
    seed('a', original)
    lab.clock(day('2026-04-27'))
    await m.grant(0, rights)
    const a = await add('a', original)
    assert.equal(a.action, 'ADD')
    const first = [slot, values[0], spoken, null, true]
    assert.deepEqual(await read(spoken - 1), [])
    assert.deepEqual(await read(spoken), [[...first, []]])
    assert.deepEqual(await read(month), [[...first, []]])
    lab.clock(otherAt)
    seed('b', other)
    const b = await add('b', other)
    assert.equal(b.reason, 'conflict')
    assert.deepEqual(await read(otherAt), [[...first, b.ids], [slot, values[1], otherAt, null, true, a.ids]])
    assert.deepEqual(await read(otherAt, b.at - 1), [[...first, []]])
    await m.grant(1, { ...rights, retain: false })
    assert.deepEqual(await read(otherAt, b.at - 1), [])
  })
}
