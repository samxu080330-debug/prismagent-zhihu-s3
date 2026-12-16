import { sql, type Kysely } from 'kysely'

// This migration has a private entry point in packages/retrieval. Do not add a
// record to the application's fixed 000–002 migration chain.
// Detach retrieval_head from retrieval_source so physical deletion can purge all
// source and chunk rows while keeping a content-free tombstone in retrieval_head.
const source = 'scope_id, source_id, source_version'
const expected = {
  retrieval_scope: {
    columns: ['scope_id', 'owner_id', 'matter_id', 'topic', 'purpose', 'grant_version',
      'index_id', 'chunk_version', 'vector_version', 'revision'],
    keys: ['primary key (scope_id)', 'unique key scope_identity (owner_id, matter_id, topic, purpose)',
      'check (grant_version > 0)'],
  },
  retrieval_source: {
    columns: ['scope_id', 'source_id', 'source_version', 'content_hash', 'original_text',
      'valid_from', 'valid_to', 'recorded_at'],
    keys: [`primary key (${source})`, 'foreign key (scope_id) references retrieval_scope(scope_id)',
      'check (source_version > 0)', 'check (valid_to is null or valid_from < valid_to)'],
  },
  retrieval_head: {
    columns: ['scope_id', 'source_id', 'source_version', 'grant_version', 'revoked_at', 'deleted_at'],
    keys: ['primary key (scope_id, source_id)', 'foreign key (scope_id) references retrieval_scope(scope_id)',
      'key visible (scope_id, grant_version, revoked_at, deleted_at)'],
  },
  retrieval_denial: {
    columns: ['scope_id', 'source_id', 'grant_version', 'revoked_at', 'deleted_at'],
    keys: ['primary key (scope_id, source_id)', 'foreign key (scope_id) references retrieval_scope(scope_id)',
      'check (revoked_at is not null or deleted_at is not null)'],
  },
  retrieval_chunk: {
    columns: ['chunk_id', 'scope_id', 'source_id', 'source_version', 'index_id', 'content_hash',
      'grant_version', 'start_offset', 'end_offset', 'chunk_version', 'vector_version', 'body',
      'anchors', 'embedding'],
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

  const { rows: fks } = await sql<{ name: string, target: string }>`
    select constraint_name as name, referenced_table_name as target
    from information_schema.referential_constraints
    where constraint_schema = database() and table_name = 'retrieval_head'`.execute(db)
  const sourceFks = fks.filter(fk => fk.target.toLowerCase() === 'retrieval_source')
  const hasScopeFk = fks.some(fk => fk.target.toLowerCase() === 'retrieval_scope')
  if (sourceFks.length || !hasScopeFk) {
    const actions = [
      ...sourceFks.map(fk => sql`drop foreign key ${sql.id(fk.name)}`),
      ...(hasScopeFk ? [] : [sql`add foreign key (scope_id) references retrieval_scope(scope_id)`]),
    ]
    await sql`alter table retrieval_head ${sql.join(actions)}`.execute(db)
  }

  // Purge any rows that were soft-deleted under retrieval_001 before this migration.
  const purge = async (conn: Kysely<DB>) => {
    await sql`delete c from retrieval_chunk c
      join retrieval_head h on h.scope_id = c.scope_id and h.source_id = c.source_id
      where h.deleted_at is not null`.execute(conn)
    await sql`delete d from retrieval_source d
      join retrieval_head h on h.scope_id = d.scope_id and h.source_id = d.source_id
      where h.deleted_at is not null`.execute(conn)
  }
  await (db.isTransaction ? purge(db) : db.transaction().execute(purge))

  for (const [name, table] of Object.entries(expected)) {
    const { rows: [row] } = await sql<Record<string, string>>`show create table ${sql.table(name)}`.execute(db)
    const ddl = row['Create Table'].replaceAll('`', '').replaceAll(', ', ',').toLowerCase()
    const incomplete = table.columns.some(c => !ddl.includes('\n  ' + c + ' ')) ||
      table.keys.some(k => !k.startsWith('check ') &&
        !ddl.includes(k.replaceAll(', ', ',').replace(/references (\w+)\(/, 'references $1 (')
          .replace(' with parser ngram', ''))) ||
      (ddl.match(/ check \(/g) ?? []).length < table.keys.filter(k => k.startsWith('check ')).length
    if (incomplete || !ddl.includes('engine=innodb') || !ddl.includes('utf8mb4_0900_bin') ||
        (name === 'retrieval_head' && (ddl.includes('references retrieval_source') || ddl.includes('\n  content_hash '))) ||
        (name === 'retrieval_chunk' && !ddl.includes('with parser ngram'))) throw new Error('incomplete_' + name)
  }
}
