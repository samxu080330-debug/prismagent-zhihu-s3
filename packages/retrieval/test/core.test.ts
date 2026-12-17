import test from 'node:test'
import assert from 'node:assert/strict'
import { fakeEncoder, chunks, withTemporaryIndex } from '../src/index.ts'
import { asBlob, fromBlob, sha256, unit } from '../src/types.ts'
import { byRank, fuse, bm25 } from '../src/rank.ts'
import { barrier, scope, web } from './fixture.ts'

const model = fakeEncoder()

test('UTF-16 keeps CRLF, title, list and table cell positions, no searchable header as evidence', async () => {
  const original = '# 行程\r\n计划🌵下周。\r\n- 一人一票\r\n| 地点 | 时间 |\r\n|---|---|\r\n| 青岛 | 🌊周四 |\r\n'
  const all = chunks(original)
  assert.deepEqual(all.map(c => c.anchors[0].kind), ['heading', 'paragraph', 'list', 'row', 'row'])
  const last = all.at(-1)!
  assert.ok(last.body.includes('地点') && last.body.includes('行程'))
  const cell = last.anchors[0].cells![1]
  assert.equal(original.slice(cell.start, cell.end), '🌊周四')
  assert.equal(cell.end - cell.start, 4)
  await withTemporaryIndex(scope, model, () => scope, async tmp => {
    await tmp.put(web('web', original))
    const result = await tmp.search(scope, '行程', { mode: 'vector', perSource: 8, limit: 8 })
    for (const value of ['一人一票', '🌵', '🌊周四']) {
      const hit = result.hits.find(h => h.text.includes(value))!
      const actual = await tmp.quote(scope, hit, value)
      assert.deepEqual(actual, { id: 'web', version: 1, hash: sha256(original),
        start: original.indexOf(value), end: original.indexOf(value) + value.length, quote: value })
    }
    const row = result.hits.find(h => h.text.includes('青岛'))!
    await assert.rejects(tmp.quote(scope, row, '地点'), /quote_not_found/)
    await assert.rejects(tmp.quote(scope, { ...row, start: 0 }, '行程'), /source_unavailable/)
    await assert.rejects(tmp.quote(scope, { ...row, hash: 'changed' }, '青岛'), /source_unavailable/)
    await assert.rejects(tmp.quote(scope, row, '\ud83c'), /quote_not_found/)
    await tmp.put(web('dup', '哈哈哈。'))
    const dup = (await tmp.search(scope, '哈哈')).hits.find(h => h.id === 'dup')!
    await assert.rejects(tmp.quote(scope, dup, '哈哈'), /quote_ambiguous/)
  }, () => 10)
})

test('sentence windows, bounded whole overlap, long Unicode sentences, table rows', () => {
  const sentence = '子'.repeat(19) + '。'
  const text = sentence.repeat(30)
  const parts = chunks(text)
  assert.equal(parts[0].start, 0)
  assert.equal(parts.at(-1)?.end, text.length)
  for (let i = 1; i < parts.length; i++) {
    assert.equal(text.slice(parts[i].start, parts[i - 1].end), sentence)
    assert.ok(parts[i - 1].body.length >= 128 && parts[i - 1].body.length <= 256)
  }
  const longer = chunks(('甲'.repeat(39) + '。').repeat(14))
  assert.equal(longer[0].end, longer[1].start)
  const long = '🍃'.repeat(520) + '。'
  const pieces = chunks(long)
  assert.equal(pieces.map(c => long.slice(c.start, c.end)).join(''), long)
  assert.ok(pieces.every(c => [...c.body].length <= 256 && !/[\uD800-\uDFFF]/u.test(c.body)))
  const table = '| 甲 | 乙 |\n|---|---|\n| ' + '床'.repeat(190) + ' | ' + '门'.repeat(190) + ' |'
  assert.equal(chunks(table).length, 3)
  assert.throws(() => chunks('坏\ud800'), /invalid_original/)
})

test('RRF one-based ranks, missing route=0, no duplicates, cap 20, lexical BM25 has positive and zero cases', () => {
  const row = (key: string) => ({ key, score: 1000 })
  const fused = fuse([['x', 'x', 'y'].map(row), ['y', 'z'].map(row)])
  assert.deepEqual(fused, [{ key: 'y', score: 1 / 62 + 1 / 61 }, { key: 'x', score: 1 / 61 },
    { key: 'z', score: 1 / 62 }])
  assert.equal(fuse([Array.from({ length: 21 }, (_, i) => row(String(i)))]).length, 20)
  const docs = [{ key: 'm', body: '冬，雪。' }, { key: 'n', body: '夏雨' }]
  assert.deepEqual(bm25('冬雪', docs), [{ key: 'm', score: Math.log(2) }])
  assert.deepEqual(bm25('晴天', docs), [])
  assert.ok(byRank(row('a'), row('b')) < 0)
})

test('float32 LE, dimension, NaN, missing batch and fake determinism', async () => {
  const a = await model.query('计算'), b = await model.query('计算')
  assert.deepEqual(a, b)
  assert.deepEqual(fromBlob(asBlob(a), a.length), b)
  assert.equal(asBlob(new Float32Array([1])).toString('hex'), '0000803f')
  assert.throws(() => fromBlob(Buffer.alloc(3), 1), /invalid_blob/)
  assert.throws(() => unit(a, 1), /dimension/)
  assert.throws(() => unit(new Float32Array([NaN]), 1), /unit_vector/)
  await withTemporaryIndex(scope, { ...model, documents: async () => [] }, () => scope, async tmp => {
    await assert.rejects(tmp.put(web('f')), /partial_index/)
  })
})

test('temporary index rejects other owners, topics, matters, purposes, grants, old and expired rows', async () => {
  let now = 10, auth = { ...scope }
  const retained = await withTemporaryIndex(scope, model, () => auth, async tmp => {
    await tmp.put(web('a', '最新公告', { kind: 'zhihu' }))
    const list = async (s = scope) => (await tmp.search(s, '最新公告')).hits
    const [first] = await list()
    assert.equal(first.id, 'a')
    for (const change of [{ owner: '甲' }, { matter: '甲' }, { topic: 2 }, { purpose: '甲' }, { grant: 2 }]) {
      assert.deepEqual(await list({ ...scope, ...change }), [])
      assert.deepEqual(await list(), [first])
    }
    for (const [at, length] of [[9, 0], [10, 1], [19, 1], [20, 0]]) {
      now = at
      assert.equal((await list()).length, length)
    }
    now = 11
    await tmp.put(web('a', '更正公告', { version: 2 }))
    await assert.rejects(tmp.quote(scope, first, first.text), /unavailable/)
    await assert.rejects(tmp.put(web('a')), /stale_version/)
    assert.deepEqual((await list()).map(h => h.version), [2])
    auth = { ...auth, grant: 9 }
    assert.deepEqual(await list(), [])
    return tmp
  }, () => now)
  auth = scope
  assert.deepEqual((await retained.search(scope, '公告')).hits, [])
  await assert.rejects(retained.put(web('b')), /unavailable/)
})

test('overlapping windows merge on original, independent rows limited per source', async () => {
  await withTemporaryIndex(scope, model, () => scope, async tmp => {
    const text = ('车票确认。'.repeat(120))
    await tmp.put(web('a', text))
    const hits = (await tmp.search(scope, '车票确认')).hits
    assert.equal(hits.length, 1)
    assert.ok(hits[0].keys.length > 1)
    assert.equal(hits[0].text, text)
    await tmp.put(web('list', '- 车票一\n- 车票二\n- 车票三'))
    const r = await tmp.search(scope, '车票', { perSource: 2 })
    assert.equal(r.hits.filter(h => h.id === 'list').length, 2)
  }, () => 12)
})

test('off by default, rerank success, timeout cancels, invalid logits fall back, re-read after revoke', async () => {
  await withTemporaryIndex(scope, model, () => scope, async tmp => {
    for (const id of ['a', 'b', 'c']) await tmp.put(web(id, id + '换票'))
    const baseline = await tmp.search(scope, '换票')
    assert.equal(baseline.rerank, 'off')
    const reversed = await tmp.search(scope, '换票', { rerank: async () => [1, 2, 3] })
    assert.deepEqual(reversed.hits, [...baseline.hits].reverse())
    let aborted = false
    const slow = await tmp.search(scope, '换票', { timeoutMs: 10, rerank: (_q, _t, signal) =>
      new Promise(resolve => signal.addEventListener('abort', () => { aborted = true; resolve([]) })) })
    assert.equal(aborted, true)
    assert.deepEqual(slow, { ...baseline, rerank: 'timeout' })
    for (const bad of [async () => [0, NaN, 1], async () => [], async () => { throw Error('down') }]) {
      assert.deepEqual(await tmp.search(scope, '换票', { rerank: bad }), { ...baseline, rerank: 'error' })
    }
    const result = await tmp.search(scope, '换票', {
      rerank: async () => { tmp.invalidate('b'); return [1, 2, 3] },
    })
    assert.deepEqual(result.hits, reversed.hits.filter(h => h.id !== 'b'))
    await assert.rejects(tmp.put(web('b', '复活', { version: 2 })), /source_unavailable/)
  }, () => 10)
})

test('revocation wins during async indexing and disposal wins even on errors', async () => {
  const gate = barrier()
  const encoder = { ...model, async documents(t: string[]) { await gate.wait; return model.documents(t) } }
  await withTemporaryIndex(scope, encoder, () => scope, async tmp => {
    const pending = tmp.put(web('pending'))
    tmp.invalidate('pending')
    gate.open()
    await assert.rejects(pending, /source_unavailable/)
    assert.deepEqual((await tmp.search(scope, '海滨馆')).hits, [])
  }, () => 15)
  let probe!: () => Promise<number>
  await assert.rejects(withTemporaryIndex(scope, model, () => scope, async tmp => {
    await tmp.put(web('a'))
    probe = async () => (await tmp.search(scope, '海滨馆')).hits.length
    throw Error('test')
  }, () => 15))
  assert.equal(await probe(), 0)
})
