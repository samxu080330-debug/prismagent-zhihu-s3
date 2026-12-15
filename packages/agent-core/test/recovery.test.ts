import assert from 'node:assert/strict'
import test from 'node:test'
import { extras, matrix } from './recovery-matrix.ts'

test('十个断点 × 三种回执 × 两种租约 × 十次重建，逐件核对效果、尝试与三层余额', async () => {
  const result = await matrix()
  assert.equal(result.storage, 'memory')
  assert.equal(result.scenarios, 60)
  assert.equal(result.repetitions, 10)
  assert.equal(result.cases, result.scenarios * result.repetitions)
  assert.equal(result.done, 560)
  assert.equal(result.partial, 40)
  assert.equal(result.pending, 280)
  assert.equal(result.pendingMicroCny, 4_480_000)
  assert.equal(result.moreThanBaseline, 80)
  assert.equal(result.rows.filter(r => r.effects > 1).length, 0)
  assert.ok(result.baseline.every(b => b.status === 'done' && b.effects === 1))
})

test('重复读取、取消竞态、预留泄漏各两种顺序，各运行十次', async () => {
  const rows = await extras()
  assert.equal(rows.length, 60)
  assert.equal(new Set(rows.map(r => r.order)).size, 6)
})
