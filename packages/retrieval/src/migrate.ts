import { connect } from '@prism/db'
import { up } from '../../db/migrations/retrieval_001.ts'

export { up as migrateRetrieval }

if (import.meta.main) {
  const db = connect()
  try {
    await up(db)
    console.log('retrieval_001 已检查，MySQL 8.4 / ngram 2')
  } finally { await db.destroy() }
}
