import assert from 'node:assert/strict'
import test from 'node:test'
import { connect } from '@prism/db'
import { sql } from 'kysely'
import { migrateMemory, mysqlMemory } from '../../src/mysql.ts'
import { add, allow, binding, draft, flag } from '../example.ts'
import { schema, trade } from '../preference-fixture.ts'
import { fixture } from './shared.ts'

test('MySQL · 同一候选只有一次确认成功；重连读出后更正，旧先验和反向边立即失效', async t => {
  const bootstrap = connect()
  try { await migrateMemory(bootstrap) } finally { await bootstrap.destroy() }
  const { db, peer, session, open } = await fixture(t)
  const config = { ...binding, preference: schema }
  const a = mysqlMemory(db, session, config), b = mysqlMemory(peer, session, config)
  const ctx = await a.grant(0, allow)
  const fact = await add(a, 'c', flag('周五', '2025-01-01', 'open'))
  const d = await a.record(1, { ...draft(fact.ids[0]), choice: '甲', confirmedReasons: ['通勤'] })
  const card = await a.proposePreference(1, d, trade)
  assert.ok(card)
  assert.deepEqual(await b.pendingPreference(), card)
  const attempts = await Promise.allSettled([a, b].map(m => m.confirmPreference(1, card.id, 'approve')))
  assert.equal(attempts.filter(a => a.status === 'fulfilled' && a.value === 1).length, 1)
  assert.equal(attempts.filter(a => a.status === 'rejected').length, 1)
  const fresh = mysqlMemory(open(), session, config)
  const read = () => fresh.readDecisionPrior(ctx.owner, ctx.matterVersion, ctx.domain, ctx.purpose, Date.now() + 1000, 1)
  const snapshot = await read()
  assert.equal(snapshot.weights.通勤, 7 / 13)
  assert.equal(snapshot.factPriors.远程, 0.5)
  const links = async () => (await sql`select target_revision from memory_effect_dependency
    where owner_id = ${ctx.owner} and target_kind = 'archive' and target_key = ${d.id}`.execute(db)).rows
  assert.deepEqual(await links(), [{ target_revision: 1 }])
  const corrected = flag('周六', '2025-01-01', 'open')
  assert.equal((await b.confirmCorrection(await b.select(['d']), corrected, fact.ids)).action, 'UPDATE')
  assert.equal((await read()).fallbackReason, 'withdrawn')
  assert.deepEqual(await links(), [])
  assert.equal(await a.pendingPreference(), null)
  const { rows } = await sql<{ payload: string }>`select payload from memory_profile where owner_id = ${ctx.owner}`.execute(db)
  assert.ok(!rows[0].payload.includes(d.id))
  assert.ok(!rows[0].payload.includes(fact.ids[0]))
})
