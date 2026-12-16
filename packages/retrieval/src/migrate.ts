import { sql, type Kysely } from 'kysely'
import { connect } from '@prism/db'
import { up as up001 } from '../../db/migrations/retrieval_001.ts'
import { up as up002 } from '../../db/migrations/retrieval_002.ts'

export async function migrateRetrieval<DB>(db: Kysely<DB>) {
  const { rows: [state] } = await sql<{ tables: number, legacyFk: number }>`
    select
      (select count(*) from information_schema.tables
        where table_schema = database()
          and table_name in ('retrieval_scope', 'retrieval_source', 'retrieval_head',
            'retrieval_denial', 'retrieval_chunk')) as tables,
      (select count(*) from information_schema.referential_constraints
        where constraint_schema = database()
          and table_name = 'retrieval_head'
          and lower(referenced_table_name) = 'retrieval_source') as legacyFk`.execute(db)
  if (Number(state.tables) < 5 || Number(state.legacyFk) > 0) await up001(db)
  await up002(db)
}

if (import.meta.main) {
  const db = connect()
  try {
    await migrateRetrieval(db)
    console.log('retrieval_001–002 已检查，MySQL 8.4 / ngram 2')
  } finally { await db.destroy() }
}
