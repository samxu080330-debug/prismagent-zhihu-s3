import assert from 'node:assert/strict'
import test from 'node:test'
import { sql } from 'kysely'
import { changeMatter, connect } from '@prism/db'
import { day, type Mark } from '../../src/index.ts'
import { migrateMemory, mysqlMemory } from '../../src/mysql.ts'
import { allow, at, binding } from '../example.ts'
import { fixture } from './shared.ts'

test('MySQL · 消息每版独立计时，延迟摘录、编辑、重连、重跑迁移都不改变起点', async t => {
  const db = connect()
  t.after(() => db.destroy())
  await migrateMemory(db)
  const { session, peer } = await fixture(t)
  const matterId = 'dated'
  const config = { ...binding, scope: { ...binding.scope, matterId } }
  const times = [day('2026-04-01') + 43200123, day('2026-04-06') + 12345678]
  await db.connection().execute(async conn => {
    const memory = mysqlMemory(conn, session, config)
    const clock = (n: number) => sql`set timestamp = ${n / 1000}`.execute(conn)
    const message = { matterId, messageId: 'seat' }
    const mark = (value: string): Mark => ({ ref: 'm1', quote: value,
      label: { subject: '本人', slot: '座位', polarity: 'positive', value } })
    try {
      await clock(times[0])
      await changeMatter(conn, session, 'timed-open', { ...message, kind: 'open', text: '靠窗' })
      await clock(day('2026-04-04'))
      await memory.grant(0, allow)
      const first = await memory.select(['seat'])
      assert.equal((await memory.add(first, mark('靠窗'))).action, 'ADD')
      await clock(times[1])
      await changeMatter(conn, session, 'timed-edit', {
        ...message, kind: 'edit', topic: 1, expectedVersion: 1, sourceVersion: 1, text: '靠走廊',
      })
      await clock(day('2026-04-20'))
      assert.equal((await memory.add(first, mark('靠窗'))).action, 'NOOP')
      const second = await memory.add(await memory.select(['seat']), mark('靠走廊'))
      assert.equal(second.reason, 'conflict')
      assert.equal(second.at, day('2026-04-20'))
    } finally { await sql`set timestamp = default`.execute(conn) }
  })
  await migrateMemory(db)
  const client = mysqlMemory(peer, session, config)
  const q = at('2026-05-06')
  assert.deepEqual(await client.visible({ ...q, validAt: times[0] - 1 }), [])
  assert.equal((await client.visible({ ...q, validAt: times[0] })).length, 1)
  assert.equal((await client.visible({ ...q, validAt: times[1] - 1 })).length, 1)
  const both = await client.visible(q)
  assert.deepEqual(both.map(f => [f.sourceVersion, f.validFrom, f.endUncertain, f.conflicts.length]),
    [[1, times[0], true, 1], [2, times[1], true, 1]])
  assert.equal((await client.visible({ ...q, knownAt: times[1] })).length, 1)
})
