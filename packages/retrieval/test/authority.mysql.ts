import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import { connect } from '@prism/db'
import { CHUNK_VERSION, mysqlRetrieval, fakeEncoder, type Material } from '../src/index.ts'
import { migrateRetrieval } from '../src/migrate.ts'
import { space } from '../src/types.ts'
import { scope, doc, web, barrier } from './fixture.ts'

if (!/^prism_p1_retrieval_[a-z0-9_]+$/.test(process.env.P1_DB_NAME ?? '')) {
  throw new Error('Use a dedicated prism_p1_retrieval_* database for this test')
}
const db = connect(), writer = connect(), model = fakeEncoder()
const scopes = new Set<string>()
let now = 11
function unique(): typeof scope {
  const s = { ...scope, owner: randomUUID() }
  scopes.add(space(s))
  return s
}
const api = mysqlRetrieval(db, model, () => now), mutate = mysqlRetrieval(writer, model, () => now)
before(async () => {
  await migrateRetrieval(db)
  await migrateRetrieval(db)
})
after(async () => {
  try {
    // Remove only this run's random synthetic scopes, including stale test rows.
    for (const name of ['chunk', 'denial', 'head', 'source', 'scope']) {
      if (scopes.size) await sql`delete from ${sql.table('retrieval_' + name)}
        where scope_id in (${sql.join([...scopes])})`.execute(db)
    }
  } finally { await Promise.all([db.destroy(), writer.destroy()]) }
})

test('both routes apply all scope dimensions, epoch rotation never restores old data', async () => {
  const s = unique()
  await api.create(s)
  await api.put(s, doc('d'))
  for (const mode of ['keyword', 'vector', 'rrf'] as const) {
    const read = async (ctx = s) => (await api.search(ctx, '海滨馆', { mode })).hits.map(h => h.id)
    for (const delta of [{ owner: 'another' }, { matter: s.matter + ' ' }, { topic: 2 },
      { purpose: '训练' }, { grant: s.grant + 1 }]) {
      assert.deepEqual(await read(), ['d'])
      assert.deepEqual(await read({ ...s, ...delta }), [])
    }
    for (const [at, count] of [[9, 0], [10, 1], [19, 1], [20, 0], [21, 0]]) {
      now = at
      assert.equal((await read()).length, count)
    }
    now = 11
  }
  const [old] = (await api.search(s, '海滨馆')).hits
  await mutate.rotateGrant(s, 8)
  const next = { ...s, grant: 8 }
  assert.deepEqual((await api.search(s, '海滨馆')).hits, [])
  assert.deepEqual((await api.search(next, '海滨馆')).hits, [])
  await assert.rejects(api.quote(next, old, old.text), /unavailable/)
  await assert.rejects(api.create(s), /grant_mismatch/)
  await assert.rejects(api.put(s, doc('d2')), /grant_mismatch/)
  await assert.rejects(api.put(next, doc('d')), /stale_version/)
  await api.put(next, doc('d', '海滨馆已关闭', { version: 2 }))
  assert.equal((await api.search(next, '海滨馆')).hits[0].version, 2)
  assert.deepEqual((await api.search(s, '海滨馆')).hits, [])
})

test('new versions and UTF-16 quote checks use fresh immutable originals and exact binary IDs', async () => {
  const s = unique(), id = "旅'_😊"
  await api.create(s)
  const text = '图书出借须知\r\n| 城市 | 期限 |\r\n| 海滨馆 | 🌟三天 |'
  await api.put(s, doc(id, text))
  const hit = (await api.search(s, '海滨馆')).hits.find(h => h.text.includes('🌟'))!
  assert.equal(hit.chunkVersion, CHUNK_VERSION)
  const quote = await api.quote(s, hit, '🌟三天')
  assert.equal(quote.end - quote.start, 4)
  assert.equal(text.slice(quote.start, quote.end), '🌟三天')
  await assert.rejects(api.quote(s, hit, '期限'), /quote_not_found/)
  await assert.rejects(api.put(s, doc(id, '改写同版本')), /stale_version/)
  await api.put(s, doc(id, '现已搬迁到新城。', { version: 2 }))
  await assert.rejects(api.quote(s, hit, '🌟三天'), /unavailable/)
  assert.deepEqual((await api.search(s, '海滨馆', { mode: 'keyword' })).hits, [])
  assert.deepEqual((await api.search(s, '海滨馆', { mode: 'vector' })).hits.map(h => h.version), [2])
  await assert.rejects(api.put(s, web('url') as unknown as Material), /non_persistent/)
  await assert.rejects(api.put(s, { ...web('url'), kind: 'zhihu' } as unknown as Material), /non_persistent/)
  const { rows: [count] } = await sql<{ n: number }>`select count(*) n from retrieval_source
    where scope_id = ${space(s)}`.execute(db)
  assert.equal(count.n, 2)
})

test('no recalled body may substitute for original or cross source hash', async () => {
  const s = unique()
  await api.create(s)
  await api.put(s, doc('a'))
  await sql`update retrieval_chunk set body = '伪造优惠。' where scope_id = ${space(s)}`.execute(db)
  const [hit] = (await api.search(s, '伪造优惠', { mode: 'keyword' })).hits
  assert.equal(hit.text, doc('a').text)
  await assert.rejects(api.quote(s, hit, '伪造优惠'), /not_found/)
  await sql`update retrieval_source set original_text = '篡改' where scope_id = ${space(s)}`.execute(db)
  assert.deepEqual((await api.search(s, '海滨馆')).hits, [])
  await assert.rejects(api.rebuild(s, model), /corrupt_original/)
})

for (const change of ['revoke', 'delete', 'replace', 'rotate', 'expire', 'switch'] as const) {
  test('final read drops rows after concurrent ' + change, async () => {
    const s = unique()
    await api.create(s)
    await api.put(s, doc('a'))
    const old = (await api.search(s, '海滨馆')).hits[0]
    assert.ok(old)
    const response = await api.search(s, '海滨馆', { timeoutMs: 5000, rerank: async () => {
      if (change === 'expire') now = 20
      else if (change === 'rotate') await mutate.rotateGrant(s, 9)
      else if (change === 'replace') await mutate.put(s, doc('a', '更新', { version: 2 }))
      else if (change === 'switch') await mutate.rebuild(s, model)
      else assert.ok(await mutate.invalidate(s, 'a', change))
      return [1]
    } })
    assert.equal(response.rerank, 'applied')
    assert.deepEqual(response.hits, [])
    await assert.rejects(api.quote(s, old, '游记'), /source_unavailable/)
    now = 11
  })
}

for (const reason of ['delete', 'revoke'] as const) {
  test(reason + ' during indexing, immediately after, during retry and after switching', async () => {
    const s = unique()
    await api.create(s)
    await api.put(s, doc('a'))
    await api.put(s, doc('b'))
    const check = async (ids: string[]) => {
      for (const mode of ['keyword', 'vector', 'rrf'] as const) {
        assert.deepEqual((await api.search(s, '海滨馆', { mode })).hits.map(h => h.id).sort(), ids)
      }
    }
    await check(['a', 'b'])
    const started = barrier(), resume = barrier()
    let inserts = 0
    const blocked = { ...model, async documents(texts: string[]) {
      if (++inserts === 2) { started.open(); await resume.wait }
      return model.documents(texts)
    } }
    const rebuild = mutate.rebuild(s, blocked, 'new-split')
    await started.wait
    try {
      await check(['a', 'b'])
      assert.ok(await api.invalidate(s, 'a', reason))
      assert.equal(await api.invalidate(s, 'a', reason), false)
      await check(['b'])
      await assert.rejects(api.put(s, doc('a', '复活', { version: 2 })), /source_unavailable/)
    } finally { resume.open() }
    await assert.rejects(rebuild, /rebuild_conflict/)
    const paused = barrier(), done = barrier()
    const retry = mutate.rebuild(s, { ...model, async documents(texts) {
      paused.open(); await done.wait; return model.documents(texts)
    } }, 'split-2')
    await paused.wait
    try { await check(['b']) } finally { done.open() }
    await retry
    await check(['b'])
    assert.equal((await api.search(s, '海滨馆')).hits[0].chunkVersion, 'split-2')
  })
}

test('stale writer cannot overwrite switched float format; transaction-bound readers rejected', async () => {
  const s = unique()
  await api.create(s)
  await api.put(s, doc('in'))
  const begin = barrier(), release = barrier()
  const slow = mysqlRetrieval(db, { ...model, async documents(t) {
    begin.open(); await release.wait; return model.documents(t)
  } }, () => now)
  const blocked = slow.put(s, doc('late'))
  await begin.wait
  const next = fakeEncoder(32)
  try { await mutate.rebuild(s, next) } finally { release.open() }
  await assert.rejects(blocked, /stale_index/)
  await assert.rejects(api.search(s, '海滨馆'), /encoder_mismatch/)
  const [hit] = (await mysqlRetrieval(db, next, () => now).search(s, '海滨馆')).hits
  assert.equal(hit.vectorVersion, next.version)
  assert.equal(hit.chunkVersion, CHUNK_VERSION)
  await db.transaction().execute(async tx => {
    assert.throws(() => mysqlRetrieval(tx, model), /fresh_reads/)
  })
})

for (const reason of ['delete', 'revoke'] as const) {
  test('first upload delayed in encoder cannot resurrect a prior ' + reason, async () => {
    const s = unique()
    await api.create(s)
    const start = barrier(), finish = barrier()
    const slow = mysqlRetrieval(db, { ...model, async documents(texts) {
      start.open(); await finish.wait; return model.documents(texts)
    } }, () => now)
    const upload = slow.put(s, doc('first'))
    await start.wait
    try { await mutate.invalidate(s, 'first', reason) } finally { finish.open() }
    await assert.rejects(upload, /source_unavailable/)
    await assert.rejects(api.put(s, doc('first')), /source_unavailable/)
    assert.deepEqual((await api.search(s, '海滨馆')).hits, [])
    await mutate.rotateGrant(s, 8)
    const next = { ...s, grant: 8 }
    if (reason === 'delete') await assert.rejects(api.put(next, doc('first')), /source_unavailable/)
    else await api.put(next, doc('first'))
  })
}

for (const strategy of ['post', 'pre', 'graph', 'auto'] as const) {
  test(strategy + ' cache excludes cross-connection and local invalidations, before/during/after graph rebuild',
    { timeout: 20000 }, async () => {
      const s = unique()
      const cached = mysqlRetrieval(db, model, () => now, {
        strategy, M: 4, efConstruction: 12, efSearch: 40,
        policy: { rules: [{ minimum: 2, fraction: 0.1, method: 'graph' }] },
      })
      await cached.create(s)
      for (const id of ['a', 'b', 'c', 'd', 'e']) await cached.put(s, doc(id, '档案室' + id))
      const first = await cached.rebuildCache(s)
      assert.equal(first.count, 5)
      const all = async () => (await cached.search(s, '档案室', { mode: 'vector' })).hits.map(h => h.id).sort()
      assert.deepEqual(await all(), ['a', 'b', 'c', 'd', 'e'])
      const [old] = (await cached.search(s, '档案室a', { mode: 'vector' })).hits
      assert.equal(old.id, 'a')
      await mutate.invalidate(s, 'a', 'revoke')
      await cached.invalidate(s, 'b', 'delete')
      await assert.rejects(cached.quote(s, old, '档案室a'), /source_unavailable/)
      assert.deepEqual(await all(), ['c', 'd', 'e'])
      const started = barrier(), resume = barrier()
      const rebuilding = cached.rebuildCache(s, async () => { started.open(); await resume.wait })
      await started.wait
      try {
        assert.deepEqual(await all(), ['c', 'd', 'e'])
        await mutate.invalidate(s, 'c', 'delete')
        await cached.invalidate(s, 'd', 'revoke')
        assert.deepEqual(await all(), ['e'])
      } finally { resume.open() }
      await assert.rejects(rebuilding, /cache_rebuild_conflict/)
      const rebuilt = await cached.rebuildCache(s, async () => { assert.deepEqual(await all(), ['e']) })
      assert.equal(rebuilt.count, 1)
      assert.notEqual(rebuilt.fingerprint, first.fingerprint)
      assert.deepEqual(await all(), ['e'])
      assert.deepEqual((await cached.search({ ...s, owner: '冒名' }, '档案室')).hits, [])
      await mutate.put(s, doc('e', '换版公告', { version: 2 }))
      assert.deepEqual((await cached.search(s, '换版公告')).hits.map(h => h.version), [2])
      await mutate.rotateGrant(s, 20)
      assert.deepEqual(await all(), [])
    })
}

for (const format of ['binary', 'int8'] as const) {
  test(format + ' scans compressed values then reloads float32 and checks latest state', async () => {
    const s = unique()
    const cached = mysqlRetrieval(db, model, () => now, { strategy: 'exact', format, factor: 3 })
    await cached.create(s)
    for (let i = 0; i < 44; i++) await cached.put(s, doc(String(i), '行程第' + i + '次确认'))
    const stats = await cached.rebuildCache(s)
    assert.equal(stats.count, 44)
    assert.equal(stats.format, format)
    assert.ok(stats.bytes < 44 * 4 * model.dimensions)
    const q = '行程第11次确认'
    const truth = (await api.search(s, q, { mode: 'vector' })).hits
    assert.equal(truth[0].id, '11')
    assert.deepEqual((await cached.search(s, q, { mode: 'vector' })).hits, truth)
    const out = await cached.search(s, q, { mode: 'vector', timeoutMs: 5000, rerank: async () => {
      await mutate.invalidate(s, '11', 'delete')
      return [5, 4, 3, 2, 1]
    } })
    assert.equal(out.rerank, 'applied')
    assert.ok(out.hits.length > 0 && out.hits.every(h => h.id !== '11'))
    assert.equal((await cached.rebuildCache(s)).count, 43)
  })
}

test('cache refresh on later requests handles future validity, generation swap and expired rows', async () => {
  const s = unique()
  let t = 10
  const cached = mysqlRetrieval(db, model, () => t, { refreshMs: 3, strategy: 'graph' })
  await cached.create(s)
  await cached.put(s, doc('a'))
  await cached.put(s, doc('b', '生效', { validFrom: 11, validTo: 14 }))
  const list = async () => (await cached.search(s, '海滨馆', { mode: 'vector' })).hits.map(h => h.id).sort()
  assert.deepEqual(await list(), ['a'])
  assert.equal(await cached.settleCache(), 'ready')
  t = 11
  assert.deepEqual(await list(), ['a', 'b'])
  t = 14
  assert.deepEqual(await list(), ['a'])
  assert.equal(await cached.settleCache(), 'ready')
  await mutate.rebuild(s, model, 'split-next')
  assert.deepEqual(await list(), ['a'])
  assert.equal((await cached.search(s, '海滨馆')).hits[0].chunkVersion, 'split-next')
  t = 20
  assert.deepEqual(await list(), [])
  assert.equal(await cached.settleCache(), 'ready')
  assert.equal((await cached.rebuildCache(s)).count, 0)
  await assert.rejects(api.rebuildCache(s), /cache_disabled/)
})

test('many stronger forbidden rows cannot displace legal top 20, including identical cross-tenant IDs', async () => {
  const s = unique(), other = unique()
  await api.create(s)
  await api.create(other)
  const q = '松江古籍登记'
  for (let i = 0; i < 25; i++) {
    await api.put(s, doc('signed-' + i, '古籍借阅登记须知第' + i + '条。'))
    await api.put(other, doc('signed-' + i, q.repeat(6)))
    await api.put(s, doc('expired-' + i, q.repeat(6), { validTo: 11 }))
  }
  const cached = mysqlRetrieval(db, model, () => now, { strategy: 'graph' })
  await cached.rebuildCache(s)
  for (const mode of ['keyword', 'vector', 'rrf'] as const) {
    const found = (await cached.search(s, q, { mode, limit: 20 })).hits
    assert.equal(found.length, 20)
    assert.ok(found.every(h => h.id.startsWith('signed-') && h.text.startsWith('古籍借阅')))
    const fromOther = (await cached.search(other, q, { mode })).hits
    assert.ok(fromOther.length && fromOther.every(h => h.text === q.repeat(6)))
    await assert.rejects(cached.quote(other, found[0], '须知'), /source_unavailable/)
    await cached.settleCache()
  }
})

test('simultaneous cold reads share a pending refresh and only return current originals', async () => {
  const s = unique()
  await api.create(s)
  await api.put(s, doc('a'))
  const cached = mysqlRetrieval(db, model, () => now, { strategy: 'auto' })
  const queries = await Promise.all(Array.from({ length: 8 }, () => cached.search(s, '海滨馆')))
  assert.ok(queries.every(r => r.hits.length === 1 && r.hits[0].text === doc('a').text))
  assert.equal(await cached.settleCache(), 'ready')
})

for (const format of ['float32', 'int8', 'binary'] as const) {
  test(format + ' revision guard handles intervals, rollback, new active versions and final rechecks', async () => {
    const s = unique()
    let t = 11
    const read = mysqlRetrieval(db, model, () => t, {
      eligibility: 'revision', strategy: 'exact', format, factor: 8,
    })
    await read.create(s)
    await read.put(s, doc('a', '东岸书馆', { validTo: 13 }))
    await read.put(s, doc('b', '西岸书馆', { validFrom: 14, validTo: null }))
    await read.put(s, doc('c', '近岸书馆', { validFrom: 8, validTo: 10 }))
    await read.put(s, doc('d', '流动书馆', { validTo: null }))
    const ids = async () => (await read.search(s, '书馆', { mode: 'vector' })).hits
      .map(h => h.id + h.version).sort()
    assert.equal((await read.rebuildCache(s)).count, 2)
    assert.deepEqual(await ids(), ['a1', 'd1'])
    t = 9
    assert.deepEqual(await ids(), ['c1'])
    t = 13
    assert.deepEqual(await ids(), ['d1'])
    t = 14
    assert.deepEqual(await ids(), ['b1', 'd1'])
    await read.rebuildCache(s)
    await mutate.put(s, doc('b', '西岸书馆改址', { version: 2, validTo: null }))
    assert.deepEqual(await ids(), ['b2', 'd1'])
    await read.rebuildCache(s)
    const found = await read.search(s, '书馆', { mode: 'vector', timeoutMs: 5000, rerank: async () => {
      await mutate.invalidate(s, 'b', 'delete')
      return [1, 2]
    } })
    assert.deepEqual(found.hits.map(r => r.id), ['d'])
    await mutate.rotateGrant(s, 10)
    assert.deepEqual(await ids(), [])
  })
}

test('revalidate the revision after encoding so revoked leaders cannot crowd out the legal top 20', async () => {
  const s = unique(), q = '登记本原句'
  await api.create(s)
  for (let i = 0; i < 21; i++) await api.put(s, doc(String(i), q))
  await api.put(s, doc('survivor', '别的句子'))
  const begin = barrier(), ready = barrier()
  const read = mysqlRetrieval(db, { ...model, async query(text) {
    begin.open(); await ready.wait
    return model.query(text)
  } }, () => now, { eligibility: 'revision', strategy: 'graph', efSearch: 40 })
  await read.rebuildCache(s)
  const pending = read.search(s, q, { mode: 'vector' })
  await begin.wait
  try {
    for (let i = 0; i < 21; i++) await mutate.invalidate(s, String(i), i % 2 ? 'revoke' : 'delete')
  } finally { ready.open() }
  assert.deepEqual((await pending).hits.map(r => r.id), ['survivor'])
})

test('final SQL checks still deny a direct head change without the writer revision protocol', async () => {
  const s = unique()
  const read = mysqlRetrieval(db, model, () => now, { eligibility: 'revision', strategy: 'auto' })
  await read.create(s)
  for (const id of ['a', 'b']) await read.put(s, doc(id))
  await read.rebuildCache(s)
  const old = (await read.search(s, '海滨馆', { mode: 'vector' })).hits.find(h => h.id === 'a')!
  await sql`update retrieval_head set revoked_at = 0 where scope_id = ${space(s)} and source_id = 'a'`.execute(writer)
  const answer = await read.search(s, '海滨馆', { mode: 'vector', rerank: async (_, texts) => {
    assert.equal(texts.length, 1)
    return [1]
  } })
  assert.equal(answer.rerank, 'applied')
  assert.deepEqual(answer.hits.map(h => h.id), ['b'])
  await assert.rejects(read.quote(s, old, '海滨馆'), /source_unavailable/)
})

test('a cold search during manual prewarm cannot launch a competing graph that invalidates it', async () => {
  const s = unique()
  const cached = mysqlRetrieval(db, model, () => now, { eligibility: 'revision', strategy: 'auto' })
  await cached.create(s)
  await cached.put(s, doc('d'))
  const warm = await cached.rebuildCache(s, async () => {
    assert.deepEqual((await cached.search(s, '海滨馆', { mode: 'vector' })).hits.map(h => h.id), ['d'])
    await cached.settleCache()
  })
  assert.equal(warm.count, 1)
  assert.equal(await cached.settleCache(), 'idle')
})

test('delete physically purges all versions and generations, keeps content-free tombstone, blocks rebuild and re-put', async () => {
  const s = unique(), other = unique()
  const cached = mysqlRetrieval(db, model, () => now, { eligibility: 'revision', strategy: 'auto' })
  await api.create(s)
  await api.create(other)
  await api.put(s, doc('a-secret', '第一版机密材料。'))
  await api.put(s, doc('a-secret', '第二版机密更新。', { version: 2 }))
  await api.put(s, doc('z-keep', '保留公开游记。'))
  await api.put(other, doc('a-secret', '另一租户同名资料。'))
  await cached.rebuildCache(s)

  const started = barrier(), resume = barrier()
  let calls = 0
  const staged = mutate.rebuild(s, { ...model, async documents(texts) {
    if (++calls === 2) { started.open(); await resume.wait }
    return model.documents(texts)
  } }, 'staged-gen')
  await started.wait
  const { rows: [beforeRev] } = await sql<{ revision: number }>`
    select revision from retrieval_scope where scope_id = ${space(s)}`.execute(db)
  try {
    const { rows: [gens] } = await sql<{ n: number }>`
      select count(distinct index_id) as n from retrieval_chunk
      where scope_id = ${space(s)} and source_id = 'a-secret'`.execute(db)
    assert.equal(Number(gens.n), 2)
    assert.ok(await api.invalidate(s, 'a-secret', 'delete'))
    assert.equal(await api.invalidate(s, 'a-secret', 'delete'), false)
  } finally { resume.open() }
  await assert.rejects(staged, /rebuild_conflict/)

  const { rows: [afterRev] } = await sql<{ revision: number }>`
    select revision from retrieval_scope where scope_id = ${space(s)}`.execute(db)
  assert.equal(Number(afterRev.revision), Number(beforeRev.revision) + 1)

  const countRows = async (table: 'retrieval_source' | 'retrieval_chunk', targetScope: typeof s, id: string) => {
    const { rows: [row] } = await sql<{ n: number }>`
      select count(*) as n from ${sql.table(table)}
      where scope_id = ${space(targetScope)} and source_id = ${id}`.execute(db)
    return Number(row.n)
  }
  assert.equal(await countRows('retrieval_source', s, 'a-secret'), 0)
  assert.equal(await countRows('retrieval_chunk', s, 'a-secret'), 0)
  assert.equal(await countRows('retrieval_source', s, 'z-keep'), 1)
  assert.ok(await countRows('retrieval_chunk', s, 'z-keep') > 0)
  assert.equal(await countRows('retrieval_source', other, 'a-secret'), 1)
  assert.ok(await countRows('retrieval_chunk', other, 'a-secret') > 0)

  const { rows: heads } = await sql<{
    source_id: string, source_version: number, grant_version: number, revoked_at: number | null, deleted_at: number | null,
  }>`select source_id, source_version, grant_version, revoked_at, deleted_at from retrieval_head
    where scope_id = ${space(s)} and source_id = 'a-secret'`.execute(db)
  assert.equal(heads.length, 1)
  assert.equal(heads[0].source_id, 'a-secret')
  assert.equal(heads[0].source_version, 2)
  assert.equal(heads[0].revoked_at, null)
  assert.notEqual(heads[0].deleted_at, null)
  const { rows: headCols } = await sql<{ name: string }>`
    select column_name as name from information_schema.columns
    where table_schema = database() and table_name = 'retrieval_head'`.execute(db)
  assert.ok(!headCols.some(c => c.name === 'content_hash' || c.name === 'original_text'))

  for (const mode of ['keyword', 'vector', 'rrf'] as const) {
    assert.deepEqual((await cached.search(s, '机密', { mode })).hits.filter(h => h.id === 'a-secret'), [])
    assert.deepEqual((await api.search(s, '游记', { mode })).hits.map(h => h.id), ['z-keep'])
  }

  await api.rebuild(s, model, 'after-purge')
  for (const mode of ['keyword', 'vector', 'rrf'] as const) {
    assert.deepEqual((await api.search(s, '机密', { mode })).hits.filter(h => h.id === 'a-secret'), [])
    assert.deepEqual((await api.search(s, '游记', { mode })).hits.map(h => h.id), ['z-keep'])
  }
  assert.equal(await countRows('retrieval_source', s, 'a-secret'), 0)
  assert.equal(await countRows('retrieval_chunk', s, 'a-secret'), 0)

  await assert.rejects(api.put(s, doc('a-secret', '企图复用', { version: 3 })), /source_unavailable/)
  await mutate.rotateGrant(s, s.grant + 1)
  await assert.rejects(api.put({ ...s, grant: s.grant + 1 }, doc('a-secret', '换代复用', { version: 3 })), /source_unavailable/)
  assert.equal(await countRows('retrieval_source', s, 'a-secret'), 0)
  assert.equal(await countRows('retrieval_chunk', s, 'a-secret'), 0)
})

test('revoke stays logical (content retained in tables, invisible to search), later delete purges it', async () => {
  const s = unique()
  await api.create(s)
  await api.put(s, doc('rev', '撤权第一版正文。'))
  await api.put(s, doc('rev', '撤权第二版正文。', { version: 2 }))
  assert.ok(await api.invalidate(s, 'rev', 'revoke'))

  for (const mode of ['keyword', 'vector', 'rrf'] as const) {
    assert.deepEqual((await api.search(s, '撤权', { mode })).hits, [])
  }
  const { rows: sources } = await sql<{ source_version: number, original_text: string }>`
    select source_version, original_text from retrieval_source
    where scope_id = ${space(s)} and source_id = 'rev' order by source_version`.execute(db)
  assert.equal(sources.length, 2)
  assert.equal(sources[1].original_text, '撤权第二版正文。')
  const { rows: [chunks] } = await sql<{ n: number }>`
    select count(*) as n from retrieval_chunk
    where scope_id = ${space(s)} and source_id = 'rev' and octet_length(embedding) > 0`.execute(db)
  assert.ok(Number(chunks.n) > 0)

  assert.ok(await api.invalidate(s, 'rev', 'delete'))
  const { rows: [srcAfter] } = await sql<{ n: number }>`
    select count(*) as n from retrieval_source where scope_id = ${space(s)} and source_id = 'rev'`.execute(db)
  const { rows: [chunkAfter] } = await sql<{ n: number }>`
    select count(*) as n from retrieval_chunk where scope_id = ${space(s)} and source_id = 'rev'`.execute(db)
  assert.equal(Number(srcAfter.n), 0)
  assert.equal(Number(chunkAfter.n), 0)
})

test('delete while first write is in flight rejects the write and persists no content', async () => {
  const s = unique()
  await api.create(s)
  const start = barrier(), finish = barrier()
  const slow = mysqlRetrieval(db, { ...model, async documents(texts) {
    start.open(); await finish.wait; return model.documents(texts)
  } }, () => now)
  const upload = slow.put(s, doc('inflight', '首次写入中的敏感正文。'))
  await start.wait
  try { assert.ok(await mutate.invalidate(s, 'inflight', 'delete')) } finally { finish.open() }
  await assert.rejects(upload, /source_unavailable/)

  for (const table of ['retrieval_source', 'retrieval_chunk', 'retrieval_head'] as const) {
    const { rows: [row] } = await sql<{ n: number }>`
      select count(*) as n from ${sql.table(table)}
      where scope_id = ${space(s)} and source_id = 'inflight'`.execute(db)
    assert.equal(Number(row.n), 0)
  }
  const { rows: denials } = await sql<{ deleted_at: number | null }>`
    select deleted_at from retrieval_denial
    where scope_id = ${space(s)} and source_id = 'inflight'`.execute(db)
  assert.equal(denials.length, 1)
  assert.notEqual(denials[0].deleted_at, null)

  await assert.rejects(api.put(s, doc('inflight', '再次写入')), /source_unavailable/)
  await mutate.rotateGrant(s, s.grant + 1)
  await assert.rejects(api.put({ ...s, grant: s.grant + 1 }, doc('inflight', '换代写入')), /source_unavailable/)
})

test('delete after grant rotation still purges older-grant source and chunk rows', async () => {
  const s = unique()
  await api.create(s)
  await api.put(s, doc('legacy', '旧授权代次的敏感内容。'))
  await mutate.rotateGrant(s, s.grant + 1)
  const next = { ...s, grant: s.grant + 1 }
  assert.ok(await api.invalidate(next, 'legacy', 'delete'))

  const { rows: [srcAfter] } = await sql<{ n: number }>`
    select count(*) as n from retrieval_source where scope_id = ${space(s)} and source_id = 'legacy'`.execute(db)
  const { rows: [chunkAfter] } = await sql<{ n: number }>`
    select count(*) as n from retrieval_chunk where scope_id = ${space(s)} and source_id = 'legacy'`.execute(db)
  const { rows: heads } = await sql<{ deleted_at: number | null }>`
    select deleted_at from retrieval_head where scope_id = ${space(s)} and source_id = 'legacy'`.execute(db)
  assert.equal(Number(srcAfter.n), 0)
  assert.equal(Number(chunkAfter.n), 0)
  assert.equal(heads.length, 1)
  assert.notEqual(heads[0].deleted_at, null)
  await assert.rejects(api.put(next, doc('legacy', '新代次重录', { version: 2 })), /source_unavailable/)
})
