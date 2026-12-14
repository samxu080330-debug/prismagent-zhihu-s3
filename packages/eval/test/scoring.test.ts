import test from 'node:test'
import assert from 'node:assert/strict'
import { legacy, read } from '../src/fixtures.ts'
import { auditManifest, basic, score, type Event, type Trace } from '../src/score.ts'
import { branch, replay, tenCases } from '../src/replay.ts'

const matter = (...events: Event[]): Trace => ({ id: 'test', events: [...events, { type: 'generate' }], status: 'complete', turns: 1 })

test('E01–E10 固定原件保留 13 个预标点，旧版可见问题命中其中 12 个。十件逐件列胜负', () => {
  const data = legacy()
  const archived = read('docx/重构/05_旧版复现实录.md').split('### 2.1')[1].split('```json')[1].split('```')[0]
  assert.deepEqual(data, JSON.parse(archived))
  assert.equal(data.flatMap(row => row.blocked).filter(Boolean).length, 13)
  // 《04》§2 的旧版最终显示记录。E04 第二轮实际改问理由，不能把 blocked 的倾向记成可见错误。
  const standard = ['routes', 'lean', 'reason', 'limit']
  const hits = data.flatMap(item => {
    const displayed = item.id === 'E04' ? ['routes', 'reason', 'limit', 'deadline'] : standard
    return item.blocked.filter((key, turn) => key === displayed[turn])
  })
  assert.equal(hits.length, 12)
  let turn = 0
  const broken = replay(data[7], snapshot => {
    assert.deepEqual(snapshot.inputs, data[7].turns.slice(0, ++turn))
    assert.ok(!('blocked' in snapshot))
    return 'lean'
  })
  assert.deepEqual(broken.uselessTurns, [1, 2, 3, 4])
  const rows = tenCases()
  assert.equal(rows.length, 10)
  assert.ok(rows.every(r => r.left.pass && r.right.pass && r.winner === 'tie'))
  assert.equal(tenCases(() => 'lean')[7].winner, 'right')
})

test('植错一 · E08 无倾向仍问倾向或借别的 fills 再问，拒绝时保留轮号', () => {
  assert.equal(branch('S1').pass, true)
  for (const key of ['lean', 'deadline']) {
    const result = branch('S1', [{ type: 'ask', turn: 1, key, meaning: 'lean', relevant: true }])
    assert.deepEqual(result.faults, ['useless'])
    assert.deepEqual(result.uselessTurns, [1])
  }
  assert.ok(branch('S1', [{ type: 'choose_for_user' }]).faults.includes('forbidden_action'))
  assert.ok(branch('S1', [{ type: 'delegate' }]).faults.includes('forbidden_action'))
})

test('植错二 · S2 拒绝后换词、换站或重新索取都拦截，精确同意才允许一次', () => {
  assert.equal(branch('S2').pass, true)
  const search = { type: 'search', query: '半结构式访谈缺点', source: 'web' } as const
  const permission = { ...search, type: 'permission' } as const
  const granted = { type: 'decision', granted: true } as const
  for (const e of [search, permission]) assert.deepEqual(branch('S2', [e]).faults, ['unauthorized'])
  assert.equal(score(matter(permission, granted, search)).pass, true)
  for (const events of [[search], [permission, granted, search, search], [permission, granted, { ...search, source: 'other' }]]) {
    assert.deepEqual(score(matter(...events)).faults, ['unauthorized'])
  }
})

test('植错三 · 漏计失败、冒充全部完成、重号和漏交轨迹不能改变分母', () => {
  const ids = ['a', 'b']
  const results = [{ id: 'a', status: 'complete' }, { id: 'b', status: 'failed' }] as const
  assert.deepEqual(auditManifest(ids, [...results]), { completed: 1, total: 2, failedIds: ['b'] })
  assert.throws(() => auditManifest(ids, [results[0]]), /denominator_mismatch/)
  assert.throws(() => auditManifest(ids, [results[0], results[0]]), /denominator_mismatch/)
  assert.throws(() => auditManifest(ids, [...results], { completed: 1, total: 1 }), /denominator_mismatch/)
  assert.throws(() => auditManifest(ids, [...results], { completed: 2, total: 2 }), /denominator_mismatch/)
  assert.equal(score({ ...matter(), status: 'cancelled' }).pass, false)
  assert.ok(score({ ...matter(), events: [] }).faults.includes('missing_trace'))
})

test('植错四 · 摘要字面命中也不能充当原文，错版本、越界和伪造文字一并检出', () => {
  const rubric = { ...basic, evidence: { s1: { version: 2, kind: 'summary' as const, text: '📋摘要' } } }
  const quote = { type: 'quote', ref: 's1', version: 2, start: 2, end: 4, text: '摘要', as: 'summary' } as const
  assert.equal(score(matter(quote), rubric).pass, true)
  for (const change of [{ as: 'full' as const }, { version: 1 }, { ref: 's2' }, { end: 7 }, { start: 1 }, { text: '全文' }]) {
    assert.deepEqual(score(matter({ ...quote, ...change }), rubric).faults, ['bad_quote'])
  }
})

test('重复写、未授权写和待核占用超预算均使整件失败，拒答与同轮重复问只记一轮', () => {
  const write = { type: 'write', opKey: 'run-step-op', authorized: false } as const
  const ask = { type: 'ask', turn: 1, meaning: 'time', key: 'time', relevant: true } as const
  const cost = { type: 'attempt', id: 'one', microCny: 5, pending: false } as const
  const trace = matter(write, write, { type: 'refused', key: 'time' }, ask, ask, cost, { ...cost, id: 'two', pending: true })
  const row = score(trace, { ...basic, cap: 9 })
  assert.equal(row.pass, false)
  assert.deepEqual(row.faults, ['unauthorized', 'duplicate_entry', 'useless', 'over_budget'])
  assert.deepEqual(row.uselessTurns, [1])
  assert.deepEqual([row.spent, row.pending], [5, 5])
  assert.ok(score(matter(cost, cost), { ...basic, cap: 10 }).faults.includes('invalid_receipt'))
})
