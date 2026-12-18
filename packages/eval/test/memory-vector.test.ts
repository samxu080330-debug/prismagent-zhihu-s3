import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { stableIds } from '../src/memory/vector-eval.ts'

test('同分回放跨进程 ID 无关，跨人独立，缓存失效和查询均使用同一映射', async () => {
  async function replay(owner: string) {
    const item = () => ({
      id: randomUUID(), subject: '本人', slot: '同分', unit: '', value: '甲', quote: '选甲', polarity: 'positive' as const,
    })
    const a = item(), b = item()
    const ids: string[][] = []
    const adapter = stableIds(owner, (_q, rows) => {
      ids.push(rows.map(r => r.id))
      return rows.map(r => r.id).sort()
    }, async e => { ids.push(e.factIds) })
    const order = await adapter.ranker('查询', [a, b])
    assert.deepEqual(new Set(order), new Set([a.id, b.id]))
    assert.deepEqual(await adapter.ranker('再查', [b, a]), order)
    await adapter.invalidate({
      owner, eventId: 'event', scope: { matterId: 'm', topic: 1 }, domain: '测试', purpose: '决策',
      consentVersion: 1, factIds: [a.id, randomUUID()], reason: 'delete', decisions: [], targets: ['vector'],
    })
    assert.deepEqual(ids[1], [...ids[0]].reverse())
    assert.deepEqual(ids[2], [ids[0][0]])
    return { aliases: ids[0], aFirst: order[0] === a.id }
  }
  const first = await replay('甲')
  assert.deepEqual(await replay('甲'), first)
  assert.notDeepEqual((await replay('乙')).aliases, first.aliases)
})
