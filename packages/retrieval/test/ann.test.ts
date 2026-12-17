import test from 'node:test'
import assert from 'node:assert/strict'
import { AnnIndex, Allowed, choose, compress, Dense, Hnsw, popcount, scan } from '../src/ann/index.ts'
import { fakeEncoder } from '../src/fake.ts'
import { dot } from '../src/types.ts'
import { recall } from '../../eval/src/retrieval/metrics.ts'
import { summarize } from '../../eval/src/retrieval/stress.ts'
import { deadIds, masks } from '../../eval/src/retrieval/bench-data.ts'

async function example(n: number, dim = 64) {
  const city = ['珠海', '郑州', '成都', '南宁', '贵阳', '长春']
  const texts = Array.from({ length: n }, (_, i) =>
    city[i % city.length] + '的第' + i + '号场地在' + (i % 24) + '点' + (i % 2 ? '开放' : '关门'))
  const fake = fakeEncoder(dim)
  const values = new Float32Array(n * dim)
  const docs = await fake.documents(texts)
  docs.forEach((row, i) => values.set(row, i * dim))
  return new Dense(values, dim)
}

test('heap matches independent full sort on tied, mixed, oversized and empty inputs', () => {
  const values = [0.75, 0, -1, 0.75, 0.99, -0.1, 0.02]
  const ids = [3, 4, 1, 2, 6, 5, 0]
  const truth = ids.map(id => ({ id, score: values[id] })).sort((a, b) => b.score - a.score || a.id - b.id)
  for (let k = 1; k <= 10; k++) assert.deepEqual(scan(ids, i => values[i], k), truth.slice(0, k))
  assert.deepEqual(scan([], () => 0, 2), [])
  assert.throws(() => new Allowed(8, [9]), /integer/)
  assert.deepEqual([...new Allowed(4, [2, 2, 3]).ids], [2, 3])
})

test('HNSW same seed = identical graph and results, high-ef checked against a separate exact sort', async () => {
  const d = await example(300), cfg = { seed: 9091, M: 12, efConstruction: 64 }
  const a = await Hnsw.build(d, cfg), b = await Hnsw.build(d, cfg)
  assert.equal(a.fingerprint(), b.fingerprint())
  assert.notEqual(a.fingerprint(), (await Hnsw.build(d, { ...cfg, seed: 9999 })).fingerprint())
  assert.ok(a.height > 0)
  const ids = Array.from({ length: d.count }, (_, i) => i), allowed = new Allowed(d.count, ids)
  for (let i = 0; i < 20; i++) {
    const q = d.row(i * 7)
    const full = ids.map(id => ({ id, score: dot(d.row(id), q) }))
      .sort((x, y) => y.score - x.score || x.id - y.id).slice(0, 10)
    const actual = a.query(d.score(q), allowed, 10, 300, 'graph')
    assert.deepEqual(actual, b.query(d.score(q), allowed, 10, 300, 'graph'))
    assert.ok(recall(actual.map(p => p.id), full.map(p => p.id)) >= 0.9)
    assert.equal(actual[0].id, i * 7)
  }
})

test('zero-size, invalid seeds, dimensions, graph compatibility, and repeated vectors', async () => {
  const empty = await AnnIndex.build(new Dense(new Float32Array(0), 1))
  assert.deepEqual(empty.search(Float32Array.of(1), [], 10, { strategy: 'graph' }).rows, [])
  const data = new Dense(Float32Array.of(1, 1, 1, 1), 1)
  const same = await AnnIndex.build(data, { M: 2, efConstruction: 3 })
  assert.deepEqual(same.search(data.row(0), [3, 1, 0], 3, { strategy: 'post' }).rows.map(x => x.id), [0, 1, 3])
  await assert.rejects(Hnsw.build(data, { seed: 0 }))
  await assert.rejects(Hnsw.build(data, { M: 1 }))
  await assert.rejects(Hnsw.build(data, { M: 10, efConstruction: 8 }))
  assert.throws(() => new Dense(Float32Array.of(1, 0, 1), 2))
  assert.throws(() => new AnnIndex(data, empty.graph))
  assert.throws(() => same.search(Float32Array.of(0), [0], 1), /unit/)
})

test('all strategies exclude tombstones even when caller reuses a stale mask', async () => {
  const data = await example(240)
  const graph = await Hnsw.build(data)
  const permitting = Array.from({ length: data.count }, (_, i) => i).filter(i => i % 3 === 0)
  const policy = { rules: [{ minimum: 30, fraction: 0.2, method: 'graph' as const }] }
  for (const fmt of ['float32', 'int8', 'binary'] as const) {
    const index = new AnnIndex(compress(data, fmt), graph)
    const q = data.row(21)
    assert.equal(index.search(q, permitting, 10, { strategy: 'exact', factor: 16 }, data).rows[0].id, 21)
    index.mark(21)
    index.mark(21)
    for (const strategy of ['exact', 'post', 'pre', 'graph', 'auto'] as const) {
      const result = index.search(q, permitting, 10, { strategy, policy }, data)
      assert.ok(result.rows.length > 0)
      assert.ok(result.rows.every(row => row.id % 3 === 0 && row.id !== 21))
      assert.equal(result.available, 79)
      assert.equal(index.search(q, [21], 10, { strategy, policy }, data).rows.length, 0)
    }
  }
})

test('scalar int8 records scales, binary words mask tail bits, Hamming ranks are refined by float32', async () => {
  for (const [value, bits] of [[0, 0], [-1, 32], [0x80000001, 2], [0xaaaa5555, 16]]) {
    assert.equal(popcount(value), bits)
  }
  const d = await example(25, 65)
  const compressed = compress(d, 'int8'), binary = compress(d, 'binary')
  assert.equal(compressed.bytes, d.count * (65 + 4))
  assert.equal(binary.bytes, d.count * 12)
  assert.equal(binary.score(d.row(0))(0) + 0, 0)
  const row = d.row(0)
  assert.ok(Math.abs(compressed.score(row)(0) - 1) < 0.02)
  const independent = Array.from(row).filter((x, i) => (x >= 0) !== (d.row(6)[i] >= 0)).length
  assert.equal(-binary.score(row)(6), independent)
  const ids = Array.from({ length: d.count }, (_, i) => i)
  const exact = scan(ids, d.score(d.row(15)), 5)
  for (const store of [compressed, binary]) {
    const index = new AnnIndex(store)
    assert.throws(() => index.search(d.row(0), ids, 5), /missing_originals/)
    assert.deepEqual(index.search(d.row(15), ids, 5, { factor: 5 }, d).rows, exact)
  }
  const pair = new Dense(new Float32Array([0.6, 0.8, 0.8, 0.6]), 2)
  const index = new AnnIndex(compress(pair, 'binary'))
  assert.equal(index.search(pair.row(1), [0, 1], 1, { factor: 1 }, pair).rows[0].id, 0)
  assert.equal(index.search(pair.row(1), [0, 1], 1, { factor: 2 }, pair).rows[0].id, 1)
})

test('policy boundaries and measurement sentinels detect partial recall, leakage and construction cost', async () => {
  const policy = { rules: [{ minimum: 4, fraction: 0.5, method: 'post' as const }] }
  assert.equal(choose(policy, 3, 5), 'exact')
  assert.equal(choose(policy, 4, 8), 'post')
  assert.equal(choose(policy, 4, 9), 'exact')
  assert.equal(choose({ rules: [...policy.rules, { minimum: 2, fraction: 0.1, method: 'graph' }] }, 3, 6), 'exact')
  assert.equal(choose({ rules: [] }, 6, 6), 'exact')
  const data = await example(9)
  const start = performance.now()
  const index = await AnnIndex.build(data)
  assert.ok(performance.now() - start > 0 && index.bytes > data.bytes)
  assert.equal(index.search(data.row(0), [0, 2], 3, { strategy: 'pre', policy }).method, 'exact')
  const sample = summarize([
    { query: 1, truth: [1, 2], ids: [1, 2], ms: 3, route: 'exact', violations: 0, revoked: 0 },
    { query: 2, truth: [1, 2], ids: [2, 3], ms: 5, route: 'post', violations: 1, revoked: 1 },
  ])
  assert.equal(sample.recall10, 0.75)
  assert.equal(sample.revokedHits, 1)
  assert.equal(sample.deniedHits, 1)
  assert.equal(sample.p50Ms, 4)
  assert.equal(sample.p95Ms, 4.9)
  for (const n of [10000, 100000]) {
    assert.equal(new Set(deadIds(n)).size, n / 10)
    for (const percent of [0.5, 0.1, 0.01, 0.001]) {
      assert.equal(new Set(masks(n, percent)[0]).size, n * percent)
    }
  }
})
