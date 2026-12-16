import { sql, type Kysely } from 'kysely'

// This migration has a private entry point in packages/retrieval. Do not add a
// record to the application's fixed 000–002 migration chain.
const id = 'varchar(128) not null'
const key = 'char(64) character set ascii collate ascii_bin not null'
const uid = 'char(36) character set ascii collate ascii_bin not null'
const n = 'int unsigned not null'
const ms = 'bigint unsigned'
const source = 'scope_id, source_id, source_version'
const tables = {
  retrieval_scope: {
    columns: {
      scope_id: key, owner_id: id, matter_id: id, topic: n, purpose: id, grant_version: n,
      index_id: uid, chunk_version: id, vector_version: id, revision: ms + ' not null',
    },
    keys: ['primary key (scope_id)', 'unique key scope_identity (owner_id, matter_id, topic, purpose)',
      'check (grant_version > 0)'],
  },
  retrieval_source: {
    columns: {
      scope_id: key, source_id: id, source_version: n, content_hash: key,
      original_text: 'mediumtext not null', valid_from: ms + ' not null',
      valid_to: ms, recorded_at: ms + ' not null',
    },
    keys: [`primary key (${source})`,
      'foreign key (scope_id) references retrieval_scope(scope_id)',
      'check (source_version > 0)', 'check (valid_to is null or valid_from < valid_to)'],
  },
  retrieval_head: {
    columns: {
      scope_id: key, source_id: id, source_version: n, grant_version: n,
      revoked_at: ms, deleted_at: ms,
    },
    keys: ['primary key (scope_id, source_id)',
      `foreign key (${source}) references retrieval_source(${source})`,
      'key visible (scope_id, grant_version, revoked_at, deleted_at)'],
  },
  // This key may be revoked while the very first embedding is in flight. There
  // is no source row to reference yet, so keep the denial under the scope.
  retrieval_denial: {
    columns: { scope_id: key, source_id: id, grant_version: n, revoked_at: ms, deleted_at: ms },
    keys: ['primary key (scope_id, source_id)', 'foreign key (scope_id) references retrieval_scope(scope_id)',
      'check (revoked_at is not null or deleted_at is not null)'],
  },
  retrieval_chunk: {
    columns: {
      chunk_id: key, scope_id: key, source_id: id, source_version: n,
      index_id: uid, content_hash: key, grant_version: n, start_offset: n, end_offset: n,
      chunk_version: id, vector_version: id, body: 'text not null',
      anchors: 'json not null', embedding: 'blob not null',
    },
    keys: ['primary key (chunk_id)', `foreign key (${source}) references retrieval_source(${source})`,
      'key generation (scope_id, index_id, grant_version, source_id, source_version)',
      'check (start_offset < end_offset)', 'check (octet_length(embedding) > 0 and octet_length(embedding) % 4 = 0)',
      'fulltext key retrieval_ngram (body) with parser ngram'],
  },
}

export async function up<DB>(db: Kysely<DB>) {
  const { rows: [config] } = await sql<{ v: string, size: number }>`
    select version() as v, @@ngram_token_size as size`.execute(db)
  if (!/^8\.4\./.test(config.v) || config.size !== 2) throw new Error('need_mysql_84_ngram_2')
  for (const [name, table] of Object.entries(tables)) {
    const cols = Object.entries(table.columns).map(([key, type]) => sql`${sql.id(key)} ${sql.raw(type)}`)
    const fields = sql.join([...cols, ...table.keys.map(k => sql.raw(k))])
    await sql`create table if not exists ${sql.table(name)} (${fields})
      engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin`.execute(db)
    // DDL autocommits. Re-entry after interruption must not silently accept a partial schema.
    const { rows: [row] } = await sql<Record<string, string>>`show create table ${sql.table(name)}`.execute(db)
    const ddl = row['Create Table'].replaceAll('`', '').replaceAll(', ', ',').toLowerCase()
    const incomplete = Object.keys(table.columns).some(c => !ddl.includes('\n  ' + c + ' ')) ||
      table.keys.some(k => !k.startsWith('check ') &&
        !ddl.includes(k.replaceAll(', ', ',').replace(/references (\w+)\(/, 'references $1 (')
          .replace(' with parser ngram', ''))) ||
      (ddl.match(/ check \(/g) ?? []).length < table.keys.filter(k => k.startsWith('check ')).length
    if (incomplete || !ddl.includes('engine=innodb') || !ddl.includes('utf8mb4_0900_bin') ||
        (name === 'retrieval_chunk' && !ddl.includes('with parser ngram'))) throw new Error('incomplete_' + name)
  }
}
