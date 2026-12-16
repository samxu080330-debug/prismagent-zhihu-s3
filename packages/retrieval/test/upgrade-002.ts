import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import { connect } from '@prism/db'
import { up as up001 } from '../../db/migrations/retrieval_001.ts'
import { CHUNK_VERSION, prepare } from '../src/chunk.ts'
import { fakeEncoder, mysqlRetrieval } from '../src/index.ts'
import { migrateRetrieval } from '../src/migrate.ts'
import { asBlob, sha256, space } from '../src/types.ts'
import { doc, scope } from './fixture.ts'

if (!/^prism_p1_retrieval_[a-z0-9_]+$/.test(process.env.P1_DB_NAME ?? '')) {
  throw new Error('Use a dedicated prism_p1_retrieval_* database for this test')
}

const db = connect(), model = fakeEncoder()
const s = { ...scope, owner: randomUUID() }
const sid = space(s)

after(async () => {
  try {
    for (const name of ['chunk', 'denial', 'head', 'source', 'scope']) {
      await sql`delete from ${sql.table('retrieval_' + name)} where scope_id = ${sid}`.execute(db)
    }
  } finally { await db.destroy() }
})

test('upgrading a populated retrieval_001 database to retrieval_002 purges legacy soft-deleted rows while keeping live and revoked data', async () => {
  const { rows: [existing] } = await sql<{ n: number }>`
    select count(*) as n from information_schema.tables
    where table_schema = database() and table_name like 'retrieval_%'`.execute(db)
  assert.equal(Number(existing.n), 0, 'upgrade test requires an empty dedicated prism_p1_retrieval_* database')

  // 1. Bootstrap legacy retrieval_001 schema (with retrieval_head -> retrieval_source FK).
  await up001(db)

  const activeIndex = randomUUID()
  const oldIndex = randomUUID()
  await sql`insert into retrieval_scope (scope_id, owner_id, matter_id, topic, purpose, grant_version,
    index_id, chunk_version, vector_version, revision)
    values (${sid}, ${s.owner}, ${s.matter}, ${s.topic}, ${s.purpose}, ${s.grant}, ${activeIndex},
      ${CHUNK_VERSION}, ${model.version}, 1)`.execute(db)

  async function seedVersion(src: ReturnType<typeof doc>, indexes: string[]) {
    await sql`insert into retrieval_source (scope_id, source_id, source_version, content_hash, original_text,
      valid_from, valid_to, recorded_at)
      values (${sid}, ${src.id}, ${src.version}, ${sha256(src.text)}, ${src.text},
        ${src.validFrom}, ${src.validTo}, ${src.recordedAt})`.execute(db)
    for (const idx of indexes) {
      const parts = await prepare(src, model, idx, CHUNK_VERSION)
      for (const c of parts) {
        await sql`insert into retrieval_chunk (chunk_id, scope_id, source_id, source_version, index_id,
          content_hash, grant_version, start_offset, end_offset, chunk_version, vector_version, body, anchors, embedding)
          values (${c.key}, ${sid}, ${c.id}, ${c.version}, ${c.index}, ${c.hash}, ${s.grant},
            ${c.start}, ${c.end}, ${c.chunkVersion}, ${c.vectorVersion}, ${c.body},
            ${JSON.stringify(c.anchors)}, ${asBlob(c.vector)})`.execute(db)
      }
    }
  }

  const live = doc('live-doc', '海滨馆现行公开指南。')
  const revoked = doc('revoked-doc', '已撤权但应保留正文的资料。')
  const deletedV1 = doc('legacy-deleted', '旧版已软删机密一。', { version: 1 })
  const deletedV2 = doc('legacy-deleted', '新版已软删机密二。', { version: 2 })

  await seedVersion(live, [activeIndex])
  await seedVersion(revoked, [activeIndex])
  await seedVersion(deletedV1, [oldIndex])
  await seedVersion(deletedV2, [oldIndex, activeIndex])

  await sql`insert into retrieval_head (scope_id, source_id, source_version, grant_version, revoked_at, deleted_at)
    values
      (${sid}, ${live.id}, 1, ${s.grant}, null, null),
      (${sid}, ${revoked.id}, 1, ${s.grant}, 10, null),
      (${sid}, ${deletedV2.id}, 2, ${s.grant}, null, 11)`.execute(db)

  // Confirm legacy retrieval_001 constraint references retrieval_source and blocks deleting it.
  const { rows: fksBefore } = await sql<{ target: string }>`
    select referenced_table_name as target from information_schema.referential_constraints
    where constraint_schema = database() and table_name = 'retrieval_head'`.execute(db)
  assert.deepEqual(fksBefore.map(f => f.target.toLowerCase()), ['retrieval_source'])
  await assert.rejects(
    sql`delete from retrieval_source where scope_id = ${sid} and source_id = 'legacy-deleted'`.execute(db),
    /foreign key constraint fails/i,
  )

  const count = async (table: 'retrieval_source' | 'retrieval_chunk', id: string) => {
    const { rows: [r] } = await sql<{ n: number }>`
      select count(*) as n from ${sql.table(table)} where scope_id = ${sid} and source_id = ${id}`.execute(db)
    return Number(r.n)
  }
  assert.equal(await count('retrieval_source', 'legacy-deleted'), 2)
  assert.ok(await count('retrieval_chunk', 'legacy-deleted') >= 3)

  // 2. Upgrade 001 -> 002 via migrateRetrieval, and verify re-entry idempotency.
  await migrateRetrieval(db)
  await migrateRetrieval(db)

  const { rows: fks } = await sql<{ target: string }>`
    select referenced_table_name as target from information_schema.referential_constraints
    where constraint_schema = database() and table_name = 'retrieval_head'`.execute(db)
  assert.deepEqual(fks.map(f => f.target.toLowerCase()), ['retrieval_scope'])

  // 3. Legacy soft-deleted source is physically purged across all versions and generations, tombstone kept.
  assert.equal(await count('retrieval_source', 'legacy-deleted'), 0)
  assert.equal(await count('retrieval_chunk', 'legacy-deleted'), 0)
  const { rows: [tombstone] } = await sql<{ source_version: number, revoked_at: number | null, deleted_at: number | null }>`
    select source_version, revoked_at, deleted_at from retrieval_head
    where scope_id = ${sid} and source_id = 'legacy-deleted'`.execute(db)
  assert.equal(Number(tombstone.source_version), 2)
  assert.equal(tombstone.revoked_at, null)
  assert.equal(Number(tombstone.deleted_at), 11)

  // 4. Revoked source keeps its original text and chunks; live source remains searchable.
  assert.equal(await count('retrieval_source', 'revoked-doc'), 1)
  assert.ok(await count('retrieval_chunk', 'revoked-doc') > 0)
  assert.equal(await count('retrieval_source', 'live-doc'), 1)
  assert.ok(await count('retrieval_chunk', 'live-doc') > 0)

  const api = mysqlRetrieval(db, model, () => 12)
  for (const mode of ['keyword', 'vector', 'rrf'] as const) {
    assert.deepEqual((await api.search(s, '海滨馆', { mode })).hits.map(h => h.id), ['live-doc'])
    assert.deepEqual((await api.search(s, '撤权', { mode })).hits.filter(h => h.id === 'revoked-doc'), [])
    assert.deepEqual((await api.search(s, '机密', { mode })).hits.filter(h => h.id === 'legacy-deleted'), [])
  }
  await assert.rejects(api.put(s, doc('legacy-deleted', '企图复活', { version: 3 })), /source_unavailable/)

  // 5. Post-upgrade delete physically purges live source as well.
  assert.equal(await api.invalidate(s, 'live-doc', 'delete'), true)
  assert.equal(await count('retrieval_source', 'live-doc'), 0)
  assert.equal(await count('retrieval_chunk', 'live-doc'), 0)
})
