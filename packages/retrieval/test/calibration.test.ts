import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { learn } from '../../eval/src/retrieval/calibrate.ts'
import { choose, measuredEf, measuredPolicy, type Strategy } from '../src/ann/index.ts'

// Only numeric fields and the three fixed method names appear in this specific CSV.
const csv = readFileSync(new URL('../../eval/src/retrieval/reports/calibration.csv', import.meta.url), 'utf8')
const [header, ...lines] = csv.trim().split(/\r?\n/)
const trials = lines.map(row => {
  const [count, fraction, k, strategy, ef, p95, p50, recall] = row.split(',')
  return { count: +count, fraction: +fraction, k: +k, strategy: strategy as Strategy,
    ef: +ef, p95: +p95, p50: +p50, recall: +recall }
})

test('the frozen switching rules are reproducible from calibration observations alone', () => {
  assert.equal(header, 'count,fraction,k,strategy,ef,p95,p50,recall')
  assert.equal(trials.length, 224)
  const { choices, chosen } = learn(trials)
  assert.deepEqual(choices.map(t => t.wins), [1, 1, 6])
  assert.deepEqual(chosen.policy, measuredPolicy)
  assert.equal(chosen.efSearch, measuredEf)
  for (const [n, total, expected] of [
    [3999, 3999, 'exact'], [4000, 4000, 'graph'], [4999, 9998, 'exact'], [5000, 10000, 'graph'],
    [2999, 29990, 'exact'], [3000, 30000, 'graph'], [3000, 30001, 'exact'], [0, 0, 'exact'],
  ] as const) assert.equal(choose(chosen.policy, n, total), expected)
})

test('either k can veto routing and a larger failing point prevents accepting a smaller one', () => {
  for (const k of [10, 20]) {
    const low = trials.map(t => t.k === k && t.strategy !== 'exact' ? { ...t, recall: 0.94 } : t)
    const slow = trials.map(t => t.k === k && t.strategy !== 'exact' ? { ...t, p95: 1e6 } : t)
    assert.deepEqual(learn(low).chosen.policy.rules, [])
    assert.deepEqual(learn(slow).chosen.policy.rules, [])
  }
  const regression = trials.map(t => t.fraction === 0.5 && t.count === 100000 && t.strategy !== 'exact'
    ? { ...t, recall: 0.5 } : t)
  const { chosen } = learn(regression)
  assert.ok(chosen.policy.rules.length)
  assert.equal(chosen.policy.rules.some(r => r.fraction === 0.5), false)
})
