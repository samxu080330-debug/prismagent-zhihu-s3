import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { frozenRevision } from './registration.ts'
import { evidenceDir, register } from './run.ts'
import { ledger } from './budget.ts'
import { exportResults } from './results.ts'

if (import.meta.main) {
  process.umask(0o077)
  const dir = evidenceDir()
  if (!existsSync(join(dir, 'budget.sqlite')) || !['pilot', 'full'].includes(process.argv[2])) throw new Error('usage')
  if (process.argv[2] === 'full') register(dir, false, frozenRevision())
  const book = ledger(join(dir, 'budget.sqlite'))
  try {
    const pilot = process.argv[2] === 'pilot' ? (await import(new URL('./pilot.ts', import.meta.url).href)).pilot : undefined
    exportResults(dir, book, !!pilot, pilot)
  } finally { book.db.close() }
}
