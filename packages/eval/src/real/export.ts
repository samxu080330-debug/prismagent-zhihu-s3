import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { evidenceDir, register } from './run.ts'
import { ledger } from './budget.ts'
import { exportResults } from './results.ts'

if (import.meta.main) {
  process.umask(0o077)
  const dir = evidenceDir()
  if (!existsSync(join(dir, 'budget.sqlite')) || !['pilot', 'full'].includes(process.argv[2])) throw new Error('usage')
  register(dir)
  const book = ledger(join(dir, 'budget.sqlite'))
  try { exportResults(dir, book, process.argv[2] === 'pilot') } finally { book.db.close() }
}
