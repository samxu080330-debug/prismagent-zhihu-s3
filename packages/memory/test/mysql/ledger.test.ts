import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import test from 'node:test'
import { sql } from 'kysely'
import { changeMatter, connect, createGuest, mysqlRunStore } from '@prism/db'
import { begin, bill, commit, firstMessage, report, start } from '@prism/api/testing/store-contract'
import { migrateMemory, mysqlMemory } from '../../src/mysql.ts'
import { allow, binding, draft } from '../example.ts'

test('MySQL · 档案引用 002 实际效果修订，另一人的同名事项不能借用', async t => {
  const db = connect()
  t.after(() => db.destroy())
  await migrateMemory(db)
  const matterId = binding.scope.matterId
  async function open() {
    const session = { tokenHash: randomBytes(32).toString('hex') }
    await createGuest(db, session)
    await changeMatter(db, session, 'new', { kind: 'open', matterId, messageId: firstMessage.id, text: firstMessage.text })
    const memory = mysqlMemory(db, session, binding)
    const { owner } = await memory.grant(0, allow)
    return { owner, memory, session }
  }
  const { owner, memory, session } = await open()
  const store = mysqlRunStore(db, session, { teamId: randomUUID() })
  const run = await start(store, { userId: owner, matterId, topicRevision: 1 })
  const attempt = begin(run)
  await store.beginAttempt(attempt)
  assert.equal((await store.finishAttempt(commit(attempt, bill(run.runId), report))).advanced, true)
  const { rows } = await sql<{ objectKey: string, revision: number }>`
    select object_key as objectKey, revision from ledger_revision where owner_id = ${owner} and run_id = ${run.runId}
  `.execute(db)
  assert.equal(rows.length, 1)
  const input = { ...draft(''), factIds: [], ledger: rows, shared: false }
  const ref = await memory.record(1, input)
  const result = await memory.replay(ref)
  assert.ok(result && 'decision' in result)
  assert.deepEqual(result.decision.ledger, rows)
  assert.equal(result.decision.matterVersion, 2)
  const other = await open()
  await assert.rejects(other.memory.record(1, input), /ledger/)
  assert.equal(await other.memory.replay(ref), null)
})
