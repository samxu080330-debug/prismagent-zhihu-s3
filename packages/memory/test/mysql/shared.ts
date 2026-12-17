import { randomBytes } from 'node:crypto'
import type { TestContext } from 'node:test'
import { changeMatter, connect, createGuest, type Db } from '@prism/db'
import { mysqlDriver, mysqlMemory } from '../../src/mysql.ts'
import { binding, rows } from '../example.ts'

export async function fixture(t: TestContext) {
  const pools = new Set<Db>()
  function open() {
    const db = connect()
    pools.add(db)
    return db
  }
  t.after(async () => { await Promise.all([...pools].map(db => db.destroy())) })
  const db = open()
  const peer = open()
  async function create() {
    const s = { tokenHash: randomBytes(32).toString('hex') }
    await createGuest(db, s)
    const matterId = binding.scope.matterId
    for (const [i, row] of rows.entries()) {
      const message = { matterId, messageId: row.id, text: row.text }
      await changeMatter(db, s, 'input-' + i, i === 0 ? { ...message, kind: 'open' } :
        { ...message, kind: 'append', topic: 1, expectedVersion: i })
    }
    return s
  }
  const session = await create()
  const driver = mysqlDriver(db, session, binding)
  const client = (db: Db) => mysqlMemory(db, session, binding)
  return { driver, db, peer, session, left: client(db), right: client(peer), client, open, create }
}
