import test from 'node:test'
import assert from 'node:assert/strict'
import {
  Kysely, MysqlAdapter, MysqlIntrospector, MysqlQueryCompiler,
  type CompiledQuery, type DatabaseConnection, type Driver, type QueryResult,
} from 'kysely'
import type { Database } from '@prism/db'
import { fakeEncoder, mysqlRetrieval } from '../src/index.ts'
import { migrateRetrieval } from '../src/migrate.ts'
import { space } from '../src/types.ts'
import { doc, scope } from './fixture.ts'

interface Recorded { sql: string, params: readonly unknown[], inTx: boolean }

function fakeDb(handler: (q: CompiledQuery, inTx: boolean) => QueryResult<unknown>) {
  const log: Recorded[] = []
  let inTx = false
  const connection: DatabaseConnection = {
    async executeQuery<R>(q: CompiledQuery): Promise<QueryResult<R>> {
      log.push({ sql: q.sql.replace(/\s+/g, ' ').trim(), params: q.parameters, inTx })
      return handler(q, inTx) as QueryResult<R>
    },
    async *streamQuery() { throw new Error('not_implemented') },
  }
  const driver: Driver = {
    async init() {},
    async acquireConnection() { return connection },
    async beginTransaction() { inTx = true },
    async commitTransaction() { inTx = false },
    async rollbackTransaction() { inTx = false },
    async releaseConnection() {},
    async destroy() {},
  }
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new MysqlAdapter(),
      createDriver: () => driver,
      createIntrospector: inst => new MysqlIntrospector(inst),
      createQueryCompiler: () => new MysqlQueryCompiler(),
    },
  })
  return { db, log }
}

const model = fakeEncoder()

test('delete purges all versions and generations in one transaction and bumps revision', async () => {
  const { db, log } = fakeDb(q => {
    const text = q.sql.toLowerCase()
    if (text.includes('from retrieval_scope')) {
      return { rows: [{ index: 'idx-1', chunkVersion: 'v1', vectorVersion: model.version, revision: 4 }] }
    }
    if (text.includes('select 1 from retrieval_head')) return { rows: [{ 1: 1 }] }
    if (text.startsWith('update retrieval_head')) return { rows: [], numAffectedRows: 1n }
    return { rows: [] }
  })
  const api = mysqlRetrieval(db, model, () => 12345)
  assert.equal(await api.invalidate(scope, 'doc-1', 'delete'), true)

  assert.ok(log.every(entry => entry.inTx))
  const chunkDelete = log.findIndex(e => e.sql.toLowerCase().startsWith('delete from retrieval_chunk'))
  const sourceDelete = log.findIndex(e => e.sql.toLowerCase().startsWith('delete from retrieval_source'))
  const revUpdate = log.findIndex(e => e.sql.toLowerCase().startsWith('update retrieval_scope set revision = revision + 1'))
  assert.ok(chunkDelete > 0 && sourceDelete === chunkDelete + 1 && revUpdate === sourceDelete + 1)
  assert.equal(log[chunkDelete].sql.toLowerCase(), 'delete from retrieval_chunk where scope_id = ? and source_id = ?')
  assert.deepEqual(log[chunkDelete].params, [space(scope), 'doc-1'])
  assert.equal(log[sourceDelete].sql.toLowerCase(), 'delete from retrieval_source where scope_id = ? and source_id = ?')
  assert.deepEqual(log[sourceDelete].params, [space(scope), 'doc-1'])
  const headUpdate = log.find(e => e.sql.toLowerCase().startsWith('update retrieval_head'))!
  assert.ok(!headUpdate.sql.toLowerCase().includes('grant_version'))
})

test('delete before first write commits records denial tombstone, runs purge deletes, and bumps revision', async () => {
  const { db, log } = fakeDb(q => {
    const text = q.sql.toLowerCase()
    if (text.includes('from retrieval_scope')) {
      return { rows: [{ index: 'idx-1', chunkVersion: 'v1', vectorVersion: model.version, revision: 4 }] }
    }
    return { rows: [] }
  })
  const api = mysqlRetrieval(db, model, () => 12345)
  assert.equal(await api.invalidate(scope, 'inflight', 'delete'), true)

  assert.ok(log.every(e => e.inTx))
  assert.ok(log.some(e => e.sql.toLowerCase().startsWith('insert into retrieval_denial')))
  const chunkDelete = log.findIndex(e => e.sql.toLowerCase().startsWith('delete from retrieval_chunk'))
  const sourceDelete = log.findIndex(e => e.sql.toLowerCase().startsWith('delete from retrieval_source'))
  const revUpdate = log.findIndex(e => e.sql.toLowerCase().startsWith('update retrieval_scope set revision = revision + 1'))
  assert.ok(chunkDelete > 0 && sourceDelete === chunkDelete + 1 && revUpdate === sourceDelete + 1)
})

test('revoke stays logical and never deletes from retrieval_chunk or retrieval_source', async () => {
  const { db, log } = fakeDb(q => {
    const text = q.sql.toLowerCase()
    if (text.includes('from retrieval_scope')) {
      return { rows: [{ index: 'idx-1', chunkVersion: 'v1', vectorVersion: model.version, revision: 4 }] }
    }
    if (text.includes('select 1 from retrieval_head')) return { rows: [{ 1: 1 }] }
    if (text.startsWith('update retrieval_head')) return { rows: [], numAffectedRows: 1n }
    return { rows: [] }
  })
  const api = mysqlRetrieval(db, model, () => 12345)
  assert.equal(await api.invalidate(scope, 'doc-1', 'revoke'), true)

  assert.ok(log.every(e => !e.sql.toLowerCase().startsWith('delete from')))
  const headUpdate = log.find(e => e.sql.toLowerCase().startsWith('update retrieval_head'))!
  assert.ok(headUpdate.sql.toLowerCase().includes('grant_version'))
  assert.ok(log.some(e => e.sql.toLowerCase().startsWith('update retrieval_scope set revision = revision + 1')))
})

test('rebuild rechecks revision inside insertChunks transaction so deleted rows cannot be staged', async () => {
  const { sha256 } = await import('../src/types.ts')
  const d = doc('a'), hash = sha256(d.text)
  let scopeReads = 0
  const { db, log } = fakeDb(q => {
    const text = q.sql.toLowerCase()
    if (text.includes('from retrieval_scope') && !text.includes('join retrieval_head')) {
      scopeReads++
      return { rows: [{ index: 'idx-1', chunkVersion: 'v1', vectorVersion: model.version, revision: scopeReads === 1 ? 4 : 5 }] }
    }
    if (text.includes('join retrieval_head')) {
      return { rows: [{
        id: d.id, version: d.version, text: d.text, hash,
        validFrom: d.validFrom, validTo: d.validTo, recordedAt: d.recordedAt,
      }] }
    }
    return { rows: [] }
  })
  const api = mysqlRetrieval(db, model, () => 11)
  await assert.rejects(api.rebuild(scope, model), /rebuild_conflict/)
  assert.ok(log.every(e => !e.sql.toLowerCase().startsWith('insert into retrieval_chunk')))
})

test('migrateRetrieval upgrades retrieval_001 to retrieval_002 and is idempotent on re-run', async () => {
  const ddl: Record<string, string> = {
    retrieval_scope: [
      'CREATE TABLE `retrieval_scope` (',
      '  `scope_id` char(64) NOT NULL,',
      '  `owner_id` varchar(128) NOT NULL,',
      '  `matter_id` varchar(128) NOT NULL,',
      '  `topic` int unsigned NOT NULL,',
      '  `purpose` varchar(128) NOT NULL,',
      '  `grant_version` int unsigned NOT NULL,',
      '  `index_id` char(36) NOT NULL,',
      '  `chunk_version` varchar(128) NOT NULL,',
      '  `vector_version` varchar(128) NOT NULL,',
      '  `revision` bigint unsigned NOT NULL,',
      '  PRIMARY KEY (`scope_id`),',
      '  UNIQUE KEY `scope_identity` (`owner_id`,`matter_id`,`topic`,`purpose`),',
      '  CONSTRAINT `c1` CHECK ((`grant_version` > 0))',
      ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin',
    ].join('\n'),
    retrieval_source: [
      'CREATE TABLE `retrieval_source` (',
      '  `scope_id` char(64) NOT NULL,',
      '  `source_id` varchar(128) NOT NULL,',
      '  `source_version` int unsigned NOT NULL,',
      '  `content_hash` char(64) NOT NULL,',
      '  `original_text` mediumtext NOT NULL,',
      '  `valid_from` bigint unsigned NOT NULL,',
      '  `valid_to` bigint unsigned DEFAULT NULL,',
      '  `recorded_at` bigint unsigned NOT NULL,',
      '  PRIMARY KEY (`scope_id`,`source_id`,`source_version`),',
      '  CONSTRAINT `fk_src_scope` FOREIGN KEY (`scope_id`) REFERENCES `retrieval_scope` (`scope_id`),',
      '  CONSTRAINT `c1` CHECK ((`source_version` > 0)),',
      '  CONSTRAINT `c2` CHECK (((`valid_to` is null) or (`valid_from` < `valid_to`)))',
      ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin',
    ].join('\n'),
    retrieval_head: '',
    retrieval_denial: [
      'CREATE TABLE `retrieval_denial` (',
      '  `scope_id` char(64) NOT NULL,',
      '  `source_id` varchar(128) NOT NULL,',
      '  `grant_version` int unsigned NOT NULL,',
      '  `revoked_at` bigint unsigned DEFAULT NULL,',
      '  `deleted_at` bigint unsigned DEFAULT NULL,',
      '  PRIMARY KEY (`scope_id`,`source_id`),',
      '  CONSTRAINT `fk_den_scope` FOREIGN KEY (`scope_id`) REFERENCES `retrieval_scope` (`scope_id`),',
      '  CONSTRAINT `c1` CHECK (((`revoked_at` is not null) or (`deleted_at` is not null)))',
      ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin',
    ].join('\n'),
    retrieval_chunk: [
      'CREATE TABLE `retrieval_chunk` (',
      '  `chunk_id` char(64) NOT NULL,',
      '  `scope_id` char(64) NOT NULL,',
      '  `source_id` varchar(128) NOT NULL,',
      '  `source_version` int unsigned NOT NULL,',
      '  `index_id` char(36) NOT NULL,',
      '  `content_hash` char(64) NOT NULL,',
      '  `grant_version` int unsigned NOT NULL,',
      '  `start_offset` int unsigned NOT NULL,',
      '  `end_offset` int unsigned NOT NULL,',
      '  `chunk_version` varchar(128) NOT NULL,',
      '  `vector_version` varchar(128) NOT NULL,',
      '  `body` text NOT NULL,',
      '  `anchors` json NOT NULL,',
      '  `embedding` blob NOT NULL,',
      '  PRIMARY KEY (`chunk_id`),',
      '  KEY `generation` (`scope_id`,`index_id`,`grant_version`,`source_id`,`source_version`),',
      '  FULLTEXT KEY `retrieval_ngram` (`body`) /*!50100 WITH PARSER `ngram` */ ,',
      '  CONSTRAINT `fk_chk_src` FOREIGN KEY (`scope_id`, `source_id`, `source_version`) REFERENCES `retrieval_source` (`scope_id`, `source_id`, `source_version`),',
      '  CONSTRAINT `c1` CHECK ((`start_offset` < `end_offset`)),',
      '  CONSTRAINT `c2` CHECK (((octet_length(`embedding`) > 0) and ((octet_length(`embedding`) % 4) = 0)))',
      ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin',
    ].join('\n'),
  }
  let created = 0
  let headHasLegacyFk = false
  let headHasScopeFk = false
  const renderHead = () => [
    'CREATE TABLE `retrieval_head` (',
    '  `scope_id` char(64) NOT NULL,',
    '  `source_id` varchar(128) NOT NULL,',
    '  `source_version` int unsigned NOT NULL,',
    '  `grant_version` int unsigned NOT NULL,',
    '  `revoked_at` bigint unsigned DEFAULT NULL,',
    '  `deleted_at` bigint unsigned DEFAULT NULL,',
    '  PRIMARY KEY (`scope_id`,`source_id`),',
    '  KEY `visible` (`scope_id`,`grant_version`,`revoked_at`,`deleted_at`),',
    ...(headHasLegacyFk ? ['  CONSTRAINT `retrieval_head_ibfk_1` FOREIGN KEY (`scope_id`, `source_id`, `source_version`) REFERENCES `retrieval_source` (`scope_id`, `source_id`, `source_version`)'] : []),
    ...(headHasScopeFk ? ['  CONSTRAINT `retrieval_head_ibfk_2` FOREIGN KEY (`scope_id`) REFERENCES `retrieval_scope` (`scope_id`)'] : []),
    ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin',
  ].join('\n')

  const { db, log } = fakeDb(q => {
    const text = q.sql.toLowerCase()
    if (text.includes('information_schema.tables')) {
      return { rows: [{ tables: created, legacyFk: headHasLegacyFk ? 1 : 0 }] }
    }
    if (text.includes('select version()')) return { rows: [{ v: '8.4.13', size: 2 }] }
    if (text.startsWith('create table if not exists')) {
      created = 5
      if (text.includes('`retrieval_head`')) headHasLegacyFk = true
      return { rows: [] }
    }
    if (text.includes('information_schema.referential_constraints')) {
      const rows = [
        ...(headHasLegacyFk ? [{ name: 'retrieval_head_ibfk_1', target: 'retrieval_source' }] : []),
        ...(headHasScopeFk ? [{ name: 'retrieval_head_ibfk_2', target: 'retrieval_scope' }] : []),
      ]
      return { rows }
    }
    if (text.startsWith('alter table retrieval_head')) {
      if (text.includes('drop foreign key')) headHasLegacyFk = false
      if (text.includes('references retrieval_scope')) headHasScopeFk = true
      return { rows: [] }
    }
    if (text.startsWith('show create table')) {
      const match = q.sql.match(/`(\w+)`/)!
      const name = match[1]
      return { rows: [{ 'Create Table': name === 'retrieval_head' ? renderHead() : ddl[name] }] }
    }
    return { rows: [] }
  })

  await migrateRetrieval(db)
  assert.equal(headHasLegacyFk, false)
  assert.equal(headHasScopeFk, true)
  const alters1 = log.filter(e => e.sql.toLowerCase().startsWith('alter table retrieval_head'))
  assert.equal(alters1.length, 1)
  assert.ok(alters1[0].sql.toLowerCase().includes('drop foreign key `retrieval_head_ibfk_1`'))
  assert.ok(alters1[0].sql.toLowerCase().includes('add foreign key (scope_id) references retrieval_scope(scope_id)'))

  const beforeSecond = log.length
  await migrateRetrieval(db)
  const secondRun = log.slice(beforeSecond)
  assert.ok(secondRun.every(e => !e.sql.toLowerCase().startsWith('create table')))
  assert.ok(secondRun.every(e => !e.sql.toLowerCase().startsWith('alter table')))
})
