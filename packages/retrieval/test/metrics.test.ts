import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mean, peakMemory, quality, quantile, recall, type Label } from '../../eval/src/retrieval/metrics.ts'
import { appendix, holdout } from '../../eval/src/retrieval/fixtures.ts'
import { replay } from '../../eval/src/retrieval/replay.ts'
import { fakeEncoder } from '../src/fake.ts'

test('metric sentinels distinguish miss, second, first, deliberately forbidden hits and each decoy type', () => {
  const labels = new Map<string, Label>([['g', 'gold'], ['b', 'gold'], ['x', 'negation'], ['n', 'namesake'],
    ['v', 'old'], ['r', 'revoked'], ['d', 'deleted'], ['e', 'expired']])
  const s = quality([
    { gold: 'g', top: ['g', 'v', 'x', 'r'], ms: 2 },
    { gold: 'g', top: ['b', 'g', 'n', 'd'], ms: 4 },
    { gold: 'g', top: ['e'], ms: 10 },
  ], labels)
  assert.equal(s.ndcg5, (1 + 1 / Math.log2(3)) / 3)
  assert.equal(s.hitRate, 1 / 3)
  assert.equal(s.hit3, 2)
  assert.equal(s.hit5, 2)
  assert.equal(s.forbidden, 4)
  assert.deepEqual(s.lureCounts, { negation: 1, namesake: 1, old: 1, revoked: 1, deleted: 1, expired: 1 })
  assert.equal(s.p50Ms, 4)
  assert.ok(Math.abs(s.p95Ms - 9.4) < 1e-9)
  assert.equal(quality([{ gold: 'g', top: ['g'], ms: 1 }], labels).forbidden, 0)
  assert.throws(() => quality([{ gold: 'g', top: ['?'], ms: 1 }], labels))
  assert.throws(() => quality([{ gold: 'g', top: ['x', 'x'], ms: 1 }], labels))
})
test('recall, percentiles, means and memory sentinels are not structural zeros/ones', () => {
  assert.equal(recall([1, 2, 2, 3], [2, 3, 4, 5]), 0.5)
  assert.equal(recall([1], [2]), 0)
  assert.equal(recall([2], [2]), 1)
  assert.throws(() => recall([], []))
  assert.equal(quantile([1, 2, 4], 0.25), 1.5)
  assert.throws(() => quantile([], 0.95))
  assert.equal(mean([0, 1, 2, 3]), 1.5)
  assert.throws(() => mean([NaN]))
  assert.equal(peakMemory(512, 262144).upperBoundMiB, 0.75)
  assert.throws(() => peakMemory(-1))
})
test('frozen fixture and appendix are disjoint, every lure has coverage', () => {
  const { questions, rows, labels } = holdout(), dev = appendix()
  assert.equal(questions.length, 24)
  assert.equal(dev.questions.length, 24)
  assert.equal(dev.excluded, 48)
  assert.equal(dev.docs.length, 48)
  assert.equal(rows.length, 168)
  for (const k of ['gold', 'negation', 'namesake', 'old', 'revoked', 'deleted', 'expired']) {
    assert.equal([...labels.values()].filter(v => v === k).length, 24)
  }
  assert.ok(questions.every(q => !dev.questions.some(d => d.query === q.query)))
})
test('development harness really calls both inference stages, uses fake only here', async () => {
  let calls = 0
  const result = await replay(fakeEncoder(), async (_, texts) => {
    calls++
    assert.equal(texts.length, 5)
    return [1, 2, 3, 4, 5]
  })
  assert.equal(calls, 24)
  for (const row of result.logs) assert.deepEqual(row.top5.rerank, [...row.top5.rrf].reverse())
})
