import assert from 'node:assert/strict'
import test from 'node:test'
import { sql } from 'kysely'
import { connect, migrate } from '@prism/db'
import { isHealth } from '@prism/contracts/health'
import { assertFakeOnly } from '../src/config.ts'
import { startApi } from '../src/start.ts'

test('默认模拟供应商，显式选择真实模式或传入密钥时拒绝启动，不回显值', () => {
  assert.doesNotThrow(() => assertFakeOnly({}))
  assert.doesNotThrow(() => assertFakeOnly({ MODEL_MODE: 'fake', ZHIHU_MODE: 'fake' }))
  for (const name of ['MODEL_MODE', 'ZHIHU_MODE', 'PRISM_UPSTREAM_MODE', 'DEEPSEEK_API_KEY', 'ZHIHU_ACCESS_SECRET']) {
    assert.throws(() => assertFakeOnly({ [name]: 'private-value' }), (error: Error) =>
      error.message.includes(name) && !error.message.includes('private-value'))
  }
})

test('缺库时在监听端口前退出，并给出恢复命令', async () => {
  await assert.rejects(startApi({ ...process.env, P1_DB_NAME: 'prism_p1_missing' }, 0), /MySQL.*db:p1.*migrate:p1/)
  await assert.rejects(startApi({ ...process.env, MODEL_MODE: 'live' }, 0), /MODEL_MODE/)
})

test('同一 MySQL 库可以重复迁移，健康检查实际访问数据库', async (t) => {
  const db = connect()
  t.after(() => db.destroy())
  await migrate(db)
  await migrate(db)
  const { rows: [row] } = await sql<{
    version: string, engine: string, charset: string, zone: string, mode: string
  }>`select version() as version, @@default_storage_engine as engine,
     @@character_set_database as charset, @@session.time_zone as zone, @@session.sql_mode as mode`.execute(db)
  assert.match(row.version, /^8\.4\./)
  assert.deepEqual([row.engine, row.charset, row.zone], ['InnoDB', 'utf8mb4', '+00:00'])
  assert.match(row.mode, /STRICT_(TRANS|ALL)_TABLES/)
  const api = await startApi(process.env, 0)
  t.after(api.close)
  const response = await fetch(api.origin + '/api/health')
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { status: 'ok', database: 'ready', providers: 'fake' })
  assert.equal((await fetch(api.origin + '/unknown')).status, 404)
  await api.db.destroy()
  assert.equal((await fetch(api.origin + '/api/health')).status, 503)
  assert.equal(isHealth({ status: 'ok', database: 'ready', providers: 'live' }), false)
})
