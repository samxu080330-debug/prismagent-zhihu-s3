import { connect, migrate, type Db } from '@prism/db'
import { up } from '../../db/migrations/memory_001.ts'

export async function migrateMemory(db: Db) {
  await migrate(db)
  await up(db)
}
if (import.meta.main) {
  const db = connect()
  try { await migrateMemory(db) } finally { await db.destroy() }
}
