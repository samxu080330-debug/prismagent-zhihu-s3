import { connect, migrate } from '@prism/db'
import { assertFakeOnly, dbHelp } from './config.ts'

assertFakeOnly()
const db = connect()
try {
  await migrate(db)
  console.log('MySQL 8.4 迁移完成')
} catch (error) {
  const code = (error as NodeJS.ErrnoException).code
  console.error(dbHelp, code ?? '请核对数据库版本、严格模式和迁移记录')
  process.exitCode = 1
} finally {
  await db.destroy()
}
