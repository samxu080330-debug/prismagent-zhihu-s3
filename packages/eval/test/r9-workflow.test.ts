import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { Model, ModelRequest } from '@prism/model'
import { fakeModel } from '@prism/model/fake'
import { ledger } from '../src/real/budget.ts'
import { checkCard, type PilotCard } from '../src/real/gates.ts'
import { exportResults } from '../src/real/results.ts'
import { name, read, register, requirePilot, run, save, schedule, type RunOptions } from '../src/real/run.ts'
import { stories } from '../src/real/stories.ts'

// 只为验证排程构造的占位输入。没有试跑卡内容，也不参与任何实测。
const fixture: PilotCard = {
  story: { title: 'fixture', premise: 'fixture', life: 'test-only', draft: {
    routes: ['测试选项甲', '测试选项乙'], reasons: ['理由甲', '理由乙'], doubts: ['通勤需要多久', '每月预算上限'] },
    initial: '条件待定。', refusal: '不想谈姓名。', correction: '更正一条信息。', tomorrow: '隔天再聊。' },
  key: { loss: [0, 1], stale: '占位', denied: '姓名', why: 'fixture' },
}
const req: ModelRequest = { messages: [], system: '', tools: [], effort: 'low', maxTokens: 200, timeoutMs: 3000 }
function scripted(label: string, miss: boolean): Model {
  return { discardReasoning() {}, async *generate(request, signal) {
    const topic = request.messages[0]?.content.match(/"本轮提问事项":"「([^」]+)」/)?.[1]
    const text = label.endsWith('/actor') || label.includes('/actor/') ? '暂时还没想好。'
      : label.endsWith('/judge') ? JSON.stringify({ rows: Array(12).fill([[], 0, 0, 0, 0]), ready: 6, qualified: 1 })
        : label.endsWith('/extract') ? JSON.stringify({ route: 1, quote: '现有证据更支持第一条路线。' })
          : topic && !miss ? topic + '，能再确认吗？' : '现有证据更支持第一条路线。'
    const model = fakeModel([{ events: [{ type: 'text_delta', text },
      { type: 'usage', usage: { inputMissTokens: 15, inputHitTokens: 5, outputTokens: 10 } },
      { type: 'done', stopReason: 'stop' }] }])
    yield* model.generate(request, signal)
  } }
}
async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'r9-workflow-'))
  const book = ledger(join(dir, 'budget.sqlite'))
  t.after(() => { book.db.close(); rmSync(dir, { recursive: true }) })
  book.db.exec('PRAGMA synchronous=OFF') // 仅临时 fake 库
  const options: RunOptions = { mode: 'fake', pilot: fixture, model: label => scripted(label, false) }
  await assert.rejects(run(dir, book, 'pilot', options), /probe_required/)
  for await (const _ of book.wrap(scripted('probe', false), 'probe').generate(req, new AbortController().signal)) { /* drain */ }
  save(join(dir, 'probe.json'), { mode: 'fake', valid: true })
  return { dir, book, options }
}
test('先过两组门槛，再检查报告、原文复核、预登记和费用，试跑不生成盲评也不进入正式排程', async t => {
  const { dir, book, options } = await setup(t)
  assert.throws(() => checkCard({ ...fixture, story: stories[0] }), /pilot_must_be_new/)
  assert.equal(schedule.length, 72)
  assert.ok(schedule.every(s => s.card <= 12))
  assert.equal(new Set(schedule.map(name)).size, 72)
  for (let card = 1; card <= 12; card++) for (const arm of ['P', 'B1']) {
    assert.deepEqual(schedule.filter(s => s.card === card && s.arm === arm).map(s => s.repeat), [1, 2, 3])
  }
  const run1 = await run(dir, book, 'pilot', options)
  assert.ok(run1?.numericPass)
  assert.equal(run1.projectedPeak, run1.totals.exposure + 72 * Math.max(...run1.costs.map(c => c.peak)))
  assert.equal(run1.P.instructed, 2)
  assert.equal(run1.P.followed, 2)
  assert.equal(run1.B1.effectiveness, null)
  assert.equal(book.totals().calls, 1 + (12 + 7 + 1 + 1) * 2)
  assert.equal(readdirSync(book.raw!).length, book.totals().calls)
  assert.equal(existsSync(join(dir, '登记.json')), false)
  assert.equal(exportResults(dir, book, true, fixture).repetitions, 0)
  for (const label of ['probe', '13-1-B1/actor/3', '13-1-P/judge']) {
    const row = book.db.prepare('SELECT id FROM calls WHERE label=?').get(label)!
    const file = join(book.raw!, row.id + '.json'), before = readFileSync(file)
    writeFileSync(file, '{}')
    assert.throws(() => exportResults(dir, book, true, fixture), /raw_changed/)
    writeFileSync(file, before)
  }
  assert.equal(existsSync(join(dir, '试跑1盲评.html')), false)
  await assert.rejects(run(dir, book, 'pilot', options), /pilot_finished/)
  await assert.rejects(run(dir, book, 'pilot', { ...options, bugfix: 'unneeded' }), /invalid_bugfix/)
  await assert.rejects(run(dir, book, 'full', options), /pilot_required/)
  options.reported = true
  await assert.rejects(run(dir, book, 'full', options), /raw_review_required/)
  save(join(dir, 'pilot-review.1.json'), { reviewed: true, rawDigest: run1.rawDigest, findings: 'fake-only', pMistaken: 0, pPartial: [] })
  assert.equal(requirePilot(dir, book, true).pass, 1)
  assert.throws(() => requirePilot(dir, book, true, 'live'), /protocol_changed/)
  const pilotFile = join(dir, 'pilot.1.json')
  save(pilotFile, { ...run1, projectedPeak: 1 })
  assert.throws(() => requirePilot(dir, book, true), /pilot_changed/)
  save(pilotFile, run1)
  const record = join(dir, '13-1-P.json'), snapshot = read(record)
  save(record, { ...snapshot, sample: { ...snapshot.sample, turns: snapshot.sample.turns.map((t: object) =>
    ({ ...t, answer: '被改过的答案。' })) } })
  assert.throws(() => requirePilot(dir, book, true), /pilot_changed/)
  save(record, snapshot)
  await assert.rejects(run(dir, book, 'full', options), /freeze_required/)
  assert.equal(book.totals().calls, 43)
})

test('试跑不达标立即停，明确修复后仅允许重做一遍，保留两份记录，不能循环调到过线', async t => {
  const { dir, book, options } = await setup(t)
  options.model = label => scripted(label, true)
  const one = await run(dir, book, 'pilot', options)
  assert.equal(one?.numericPass, false)
  await assert.rejects(run(dir, book, 'full', { ...options, reported: true }), /pilot_failed/)
  assert.equal(book.totals().calls, 43)
  const original = readFileSync(join(dir, 'pilot.1.json'))
  await assert.rejects(run(dir, book, 'pilot', { ...options, bugfix: 'test-only' }), /invalid_bugfix/)
  const retry = { ...options, reported: true, bugfix: 'test-only' }
  await assert.rejects(run(dir, book, 'pilot', { ...retry, pilot: { ...fixture,
    story: { ...fixture.story, title: '换一张卡' } } }), /invalid_bugfix/)
  const two = await run(dir, book, 'pilot', retry)
  assert.equal(two?.pass, 2)
  assert.equal(two?.numericPass, false)
  assert.deepEqual(readFileSync(join(dir, 'pilot.1.json')), original)
  await assert.rejects(run(dir, book, 'pilot', retry), /pilot_finished/)
  assert.equal(book.totals().calls, 85)
})

test('纯 fake 全链路覆盖 72 段，核验原始输出、成本、盲评和恢复后零重发', async t => {
  const { dir, book, options } = await setup(t)
  const estimate = await run(dir, book, 'pilot', options)
  assert.ok(estimate?.numericPass)
  save(join(dir, 'pilot-review.1.json'), { reviewed: true, rawDigest: estimate.rawDigest, findings: 'fake-only', pMistaken: 0, pPartial: [] })
  options.reported = true
  register(dir, true)
  await run(dir, book, 'full', options)
  const stats = exportResults(dir, book, false)
  assert.equal(stats.clusters, 12)
  assert.equal(stats.repetitions, 2000)
  const report = readFileSync(join(dir, '报告.md'), 'utf8')
  assert.match(report, /第八轮实验无效（交付失败）/)
  assert.match(report, /模拟测试/)
  assert.match(report, /全量明细/)
  assert.doesNotMatch(report, /fake-only|现有证据更支持第一条路线|fixture/)
  const results = read(join(dir, '全量跑分.json'))
  assert.equal(results.rows.length, 72)
  assert.ok(results.rows.every((r: { card: number, latency: number[] }) => r.card !== 13 && r.latency.length === 12))
  assert.equal(results.table.find((x: { metric: string }) => x.metric === 'whole').P, 0)
  assert.equal(results.table.find((x: { metric: string }) => x.metric === 'effectiveness').B1, null)
  assert.equal(read(join(dir, '全量盲评.html.key.json')).length, 5)
  const page = readFileSync(join(dir, '全量盲评.html'), 'utf8')
  assert.doesNotMatch(page, /B1|fake-only|fixture/)
  assert.equal(page.match(/<article>/g)?.length, 120)
  const before = book.totals()
  assert.equal(before.calls, 1 + 74 * 21)
  assert.equal(before.pending, 0)
  assert.equal(readdirSync(book.raw!).length, before.calls)
  await run(dir, book, 'full', options)
  assert.deepEqual(book.totals(), before)
})
