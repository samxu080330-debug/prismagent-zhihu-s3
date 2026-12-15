import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { before, test, type TestContext } from 'node:test'
import { sql } from 'kysely'
import { changeMatter, connect, migrate, mysqlRunStore, type Db, type Session } from '@prism/db'
import type { RecoverableRunStore, StoreOptions } from '@prism/agent-core/run-store'
import {
  begin, bill, commit, firstMessage, only, op, report, start, startMs, storeContract,
} from '../../../packages/agent-core/test/store-contract.ts'
import type { RunTables } from '../../../packages/db/src/run/schema.ts'
import { up } from '../../../packages/db/migrations/002.ts'
import { sessionFor } from '../src/session/index.ts'

before(async () => {
  const db = connect()
  try { await migrate(db) } finally { await db.destroy() }
})

// 每个参与者使用自己的池。只在测试连接上设置数据库会话时间，生产接口无法传入时间戳。
async function fixture(t: TestContext, options?: StoreOptions) {
  let ms = startMs
  const teamId = randomUUID()
  const pools = new Set<Db>()
  function pool() {
    const db = connect()
    pools.add(db)
    return db
  }
  t.after(async () => { await Promise.all([...pools].map(db => db.destroy())) })
  const first = pool(), second = pool()
  const { session } = await sessionFor(first)
  const { session: another } = await sessionFor(second)
  async function open(db: Db, binding: Session, matterId: string) {
    const { owner_id } = await db.selectFrom('guest_session').select('owner_id')
      .where('token_hash', '=', binding.tokenHash).executeTakeFirstOrThrow()
    await changeMatter(db, binding, 'open-' + matterId, {
      kind: 'open', matterId, messageId: firstMessage.id, text: firstMessage.text,
    })
    return { userId: owner_id, matterId, topicRevision: 1 }
  }
  const a = await open(first, session, 'same')
  const b = await open(second, another, 'same')
  await open(first, session, 'second')
  function client(db: Db, binding: Session): RecoverableRunStore {
    function withClock<T>(fn: (store: RecoverableRunStore) => Promise<T>) {
      return db.connection().execute(async connection => {
        await sql`set timestamp = ${ms / 1000}`.execute(connection)
        return fn(mysqlRunStore(connection, binding, { ...options, teamId }))
      })
    }
    return {
      create: (...args) => withClock(s => s.create(...args)),
      get: (...args) => withClock(s => s.get(...args)),
      claim: (...args) => withClock(s => s.claim(...args)),
      renew: (...args) => withClock(s => s.renew(...args)),
      beginAttempt: (...args) => withClock(s => s.beginAttempt(...args)),
      finishAttempt: (...args) => withClock(s => s.finishAttempt(...args)),
      resume: (...args) => withClock(s => s.resume(...args)),
      cancel: (...args) => withClock(s => s.cancel(...args)),
      finish: (...args) => withClock(s => s.finish(...args)),
      expire: (...args) => withClock(s => s.expire(...args)),
      setGrantVersion: (...args) => withClock(s => s.setGrantVersion(...args)),
      unsettled: (...args) => withClock(s => s.unsettled(...args)),
      recoverable: (...args) => withClock(s => s.recoverable(...args)),
    }
  }
  return {
    a, b, first, second, teamId, session, client,
    left: client(first, session), peer: client(second, session), other: client(second, another),
    advance(amount: number) { ms += amount },
    async restart() {
      await first.destroy()
      pools.delete(first)
      return client(pool(), session)
    },
    async edit(topic: number) {
      await first.updateTable('matter').set({ topic, version: 2 }).where('owner_id', '=', a.userId)
        .where('matter_id', '=', a.matterId).execute()
    },
  }
}

storeContract('MySQL', fixture)

test('MySQL 8.4 争抢测试使用两条不同的数据库连接', async t => {
  const { first, second } = await fixture(t)
  const probe = (db: Db) => sql<{ pid: number, version: string }>`select connection_id() pid, version() version`.execute(db)
  const [a, b] = await Promise.all([probe(first), probe(second)])
  assert.match(a.rows[0].version, /^8\.4\./)
  assert.notEqual(a.rows[0].pid, b.rows[0].pid)
})

test('002 重跑保留已有运行、原日三层占用和未结算索引', async t => {
  const { first, left, a } = await fixture(t)
  const run = await start(left, a)
  await left.beginAttempt(begin(run))
  await up(first)
  assert.equal((await left.unsettled(a)).length, 1)
  const rows = await first.withTables<RunTables>().selectFrom('attempt_hold').selectAll().where('run_id', '=', run.runId).execute()
  assert.equal(rows.length, 3)
  assert.ok(rows.every(row => row.reserved === 46_000 && row.original === 46_000))
})

test('三层流水能独立复算每层占用，异值原票分开，实付只记一份', async t => {
  const { first, left, a, advance } = await fixture(t)
  const db = first.withTables<RunTables>()
  const run = await start(left, a)
  const attempt = begin(run)
  await left.beginAttempt(attempt)
  await left.finishAttempt(only(attempt, null))
  advance(6_000)
  const receipt = bill(run.runId)
  await left.finishAttempt(only(attempt, receipt))
  await left.finishAttempt(only(attempt, receipt))
  await left.finishAttempt(only(attempt, { ...receipt, usage: { ...receipt.usage, outputTokens: 2 } }))
  const paid = await db.selectFrom('attempt_receipt').select('paid').where('run_id', '=', run.runId).execute()
  assert.deepEqual(paid, [{ paid: 26_400 }])
  const conflict = await db.selectFrom('attempt_conflict').select('incoming').where('run_id', '=', run.runId).executeTakeFirstOrThrow()
  assert.equal(JSON.parse(conflict.incoming).usage.outputTokens, 2)
  const holds = await db.selectFrom('attempt_hold').selectAll().where('run_id', '=', run.runId).execute()
  const events = await db.selectFrom('budget_event').selectAll().where('run_id', '=', run.runId).execute()
  assert.deepEqual(holds.map(h => h.layer).sort(), ['run', 'team', 'user'])
  for (const h of holds) {
    const { layer, payer, subject_key, period } = h
    const bucket = await db.selectFrom('budget_bucket').selectAll()
      .where(e => e.and({ layer, payer, subject_key, period })).executeTakeFirstOrThrow()
    assert.equal(period, layer === 'run' ? 'all' : '2026-12-15')
    assert.deepEqual([h.original, h.released, h.settled, h.state, bucket.frozen], [46_000, 19_600, 26_400, 'frozen', 1])
    const ledger = events.filter(e => e.layer === layer)
    assert.deepEqual(ledger.map(e => e.kind).sort(), ['freeze', 'pending', 'release', 'reserve', 'settle'])
    for (const field of ['reserved', 'pending', 'settled'] as const) {
      const sum = ledger.reduce((value, row) => value + row[`${field}_delta`], 0)
      assert.equal(sum, h[field])
      assert.equal(sum, bucket[field])
    }
  }
})

test('分别中断预留和效果写入都完整回滚，再投同一回执仅应用获准部分', async t => {
  const { first, left, session, client, a } = await fixture(t)
  const db = first.withTables<RunTables>()
  const run = await start(left, a)
  const attempt = begin(run)
  function failOn(table: 'budget_event' | 'ledger_head') {
    return client(first.withPlugin({
      transformQuery({ node }) {
        if (node.kind === 'InsertQueryNode' && node.into?.table.identifier.name === table) {
          throw new Error('injected interruption')
        }
        return node
      },
      async transformResult({ result }) { return result },
    }), session)
  }
  await assert.rejects(failOn('budget_event').beginAttempt(attempt), /injected interruption/)
  assert.deepEqual(await left.unsettled(a), [])
  assert.deepEqual((await left.get(a, run.runId)).budget, run.budget)
  assert.equal((await left.beginAttempt(attempt)).kind, 'started')
  const reason = {
    ...op, op: 'add_reason', route: 'east-campus',
    effects: [...op.effects, { part: 'assignment', mode: 'confirm' }],
  }
  const input = commit(attempt, bill(run.runId), {
    ...report, actions: [{ kind: 'propose', ops: [reason] }, report.actions[1]],
  })
  await assert.rejects(failOn('ledger_head').finishAttempt(input), /injected interruption/)
  assert.equal((await left.get(a, run.runId)).latest?.state, 'started')
  assert.deepEqual(await db.selectFrom('attempt_receipt').selectAll().where('run_id', '=', run.runId).execute(), [])
  assert.deepEqual(await db.selectFrom('matter_op').selectAll().where('run_id', '=', run.runId).execute(), [])
  assert.equal((await left.finishAttempt(input)).advanced, true)
  assert.equal((await left.finishAttempt(input)).advanced, false)
  const effects = await db.selectFrom('op_effect').select(['part', 'state']).where('run_id', '=', run.runId).orderBy('part').execute()
  assert.deepEqual(effects, [{ part: 'assignment', state: 'pending' }, { part: 'content', state: 'applied' }])
  const revisions = await db.selectFrom('ledger_revision').select('part').where('run_id', '=', run.runId).execute()
  assert.deepEqual(revisions, [{ part: 'content' }])
  const source = await db.selectFrom('op_source').select(['message_id', 'start_offset', 'end_offset', 'quote'])
    .where('run_id', '=', run.runId).execute()
  assert.deepEqual(source, [{ message_id: 'first', start_offset: 4, end_offset: 8, quote: '只有半天' }])
})
