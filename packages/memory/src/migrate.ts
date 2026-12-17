import { connect, migrate, type Db } from '@prism/db'
import { up } from '../../db/migrations/memory_001.ts'
import { up as messageTime } from '../../db/migrations/memory_message_time.ts'
import { up as preferences } from '../../db/migrations/memory_002.ts'

export async function migrateMemory(db: Db) {
  await migrate(db)
  await messageTime(db)
  await up(db)
  await preferences(db)
}
if (import.meta.main) {
  const db = connect()
  try { await migrateMemory(db) } finally { await db.destroy() }
}
