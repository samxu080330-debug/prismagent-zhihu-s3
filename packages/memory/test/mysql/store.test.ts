import assert from 'node:assert/strict'
import { before, test } from 'node:test'
import { changeMatter, connect, type Db } from '@prism/db'
import { sql } from 'kysely'
import { deleted } from '../../src/index.ts'
import { backup, manifest, restore } from '../../src/maintenance.ts'
import { migrateMemory, mysqlMemory } from '../../src/mysql.ts'
import { add, allow, at, binding, draft, first, flag, may, rows } from '../example.ts'
import { fixture } from './shared.ts'

const q = at('2026-05-07')
before(async () => {
  const db = connect()
  try { await migrateMemory(db) } finally { await db.destroy() }
})

test('MySQL 8.4 · 两个连接并发保存、独立复盘、重跑迁移和重建连接', async t => {
  const { left, right, db, peer, client, open } = await fixture(t)
  const probe = (db: Db) => sql<{ pid: number, v: string }>`select connection_id() pid, version() v`.execute(db)
  const [one, two] = await Promise.all([probe(db), probe(peer)])
  assert.notEqual(one.rows[0].pid, two.rows[0].pid)
  assert.match(one.rows[0].v, /^8\.4\./)
  await left.grant(0, allow)
  const [s, u] = await Promise.all([left.select(['a']), right.select(['a'])])
  const both = await Promise.all([left.add(s, first), right.add(u, first)])
  assert.deepEqual(both.map(r => r.action).sort(), ['ADD', 'NOOP'])
  const saved = both.find(r => r.action === 'ADD')!
  const ref = await left.record(1, draft(saved.ids[0]))
  const before = await right.replay(ref)
  assert.equal((await right.confirmCorrection(await right.select(['b']), may, saved.ids)).action, 'UPDATE')
  await migrateMemory(db)
  const fresh = client(open())
  assert.deepEqual(await fresh.replay(ref), before)
  assert.equal((await fresh.visible(q))[0].value, '周末、周三')
  assert.equal((await fresh.visible({ ...q, knownAt: saved.at }))[0].value, '周末')
  assert.deepEqual(await fresh.visible(at('2026-07-01')), [])
  const dependencies = await sql`select target_key from memory_effect_dependency
    where dependent_key = ${ref.id + '@1'} and target_kind = 'fact'`.execute(db)
  assert.deepEqual(dependencies.rows, [{ target_key: saved.ids[0] }])
})

for (const action of ['delete', 'revoke'] as const) test('MySQL · ' + action + ' 先提交屏障，再通知；另一连接迟到写入及历史读取均失效', async t => {
  const { db, driver, right, session, client, open } = await fixture(t)
  const ready = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const left = mysqlMemory(db, session, binding, async () => { ready.resolve(); await resume.promise })
  await left.grant(0, allow)
  const a = await add(left)
  const ref = await left.record(1, draft(a.ids[0]))
  const copy = await backup(driver)
  const late = await right.select(['c'])
  const work = action === 'delete' ? left.deleteFact(1, a.ids[0], 'all') : left.grant(1, { ...allow, retain: false })
  await Promise.race([ready.promise, work.then(() => { throw new Error('未触发通知') })])
  try {
    assert.equal((await right.add(late, flag('周五'))).action, 'NOOP')
    assert.deepEqual(await right.visible({ ...q, knownAt: a.at }), [])
    assert.equal(await right.quote(a.ids[0], q), null)
    assert.deepEqual(await right.replay(ref), action === 'delete' ? { ...ref, removed: deleted } : null)
  } finally { resume.resolve(); await work }
  await restore(driver, copy, await manifest(driver))
  assert.deepEqual(await client(open()).visible(q), [])
  if (action === 'delete') {
    const { rows } = await sql`select row_key from memory_fact where root_id = ${a.ids[0]}`.execute(db)
    assert.deepEqual(rows, [])
    assert.doesNotMatch(JSON.stringify(await backup(driver)), /周末|能到岗/)
  }
})

test('MySQL · 版本更新、同名访客、会话失效与跨事项账本', async t => {
  const { db, left, session, create } = await fixture(t)
  await left.grant(0, allow)
  const token = await left.select(['a'])
  const a = await add(left)
  await assert.rejects(left.record(1, { ...draft(a.ids[0]), ledger: [{ objectKey: 'unknown', revision: 1 }] }), /ledger/)
  const other = mysqlMemory(db, await create(), binding)
  await other.grant(0, allow)
  assert.deepEqual(await other.visible(q), [])
  assert.equal((await other.deleteFact(1, a.ids[0], 'all')).action, 'NOOP')
  await changeMatter(db, session, 'edit', {
    kind: 'edit', matterId: 'spring', topic: 1, expectedVersion: rows.length, messageId: 'a', sourceVersion: 1, text: '周五',
  })
  assert.equal((await left.add(token, first)).action, 'NOOP')
  const changed = await add(left, 'a', flag('周五'))
  assert.equal((await left.review()).find(f => f.id === changed.ids[0])?.sourceVersion, 2)
  await db.deleteFrom('guest_session').where('token_hash', '=', session.tokenHash).execute()
  await assert.rejects(left.visible(q), /unauthenticated/)
})

test('MySQL · 强制中断失效事件的写入，删除清单和内容一起回滚', async t => {
  const { db, left, client } = await fixture(t)
  await left.grant(0, allow)
  const a = await add(left)
  const failing = client(db.withPlugin({
    transformQuery({ node }) {
      if (node.kind === 'RawNode' && JSON.stringify(node).includes('memory_outbox') &&
        node.sqlFragments[0].startsWith('insert')) throw new Error('injected')
      return node
    },
    async transformResult({ result }) { return result },
  }))
  await assert.rejects(failing.deleteFact(1, a.ids[0], 'all'), /injected/)
  assert.deepEqual((await left.visible(q)).map(f => f.id), a.ids)
  assert.equal((await left.context()).consentVersion, 1)
})

test('MySQL · 只删副本再确认补充，另一事项和重连后的查询都不能重新看见原条件', async t => {
  const { db, driver, left, session, peer, open } = await fixture(t)
  await left.grant(0, allow)
  const a = await add(left)
  const config = { ...binding, scope: { ...binding.scope, matterId: 'autumn' } }
  await changeMatter(db, session, 'open-autumn', {
    kind: 'open', matterId: 'autumn', messageId: 'autumn-start', text: '下一项实习',
  })
  const target = mysqlMemory(peer, session, config)
  await target.grant(1, allow)
  assert.equal((await target.visible(q)).length, 1)
  const late = await left.select(['b'])
  await left.deleteFact(2, a.ids[0], 'copies')
  assert.equal((await left.confirmCorrection(late, may, a.ids)).action, 'NOOP')
  const b = await left.confirmCorrection(await left.select(['b']), may, a.ids)
  assert.equal(b.action, 'UPDATE')
  assert.equal((await left.quote(b.ids[0], q))?.value, '周末、周三')
  assert.deepEqual(await target.visible(q), [])
  assert.deepEqual(await target.visible({ ...q, knownAt: a.at }), [])
  await restore(driver, await backup(driver), await manifest(driver))
  const fresh = mysqlMemory(open(), session, config)
  assert.deepEqual(await fresh.visible(q), [])
  assert.equal(await fresh.quote(b.ids[0], q), null)
  assert.equal((await left.quote(b.ids[0], q))?.shared, false)
})
