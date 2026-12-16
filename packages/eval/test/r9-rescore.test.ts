import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { ledger } from '../src/real/budget.ts'
import { pilot } from '../src/real/pilot.ts'
import { verifyExtraction } from '../src/real/extract.ts'
import { readRaw, externalDir } from '../src/real/raw.ts'
import { read, rescorePilotSample } from '../src/real/run.ts'
import { score } from '../src/real/score.ts'
import { paired, type Measured } from '../src/real/results.ts'
import { protocolDigest } from '../src/real/registration.ts'

// 原始对话和盲抽回包不进 Git。普通 CI 用 delivery.test.ts 中两种合成句式。
// 本地复核需显式指定独立证据目录，缺失或变更的输入不能算通过。
const source = process.env.R9_RESCORE_DIR
if (source) {
  const dir = externalDir(source)
  const hash = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex')
  const trial = read(join(dir, 'pilot.2.json'))
  const prior = read(join(dir, '试跑2跑分.json'))
  const prev = prior.rows as Measured[]
  const rows: Measured[] = []
  const baseline = ['P', 'B1'].map(arm => read(join(dir, '13-2-' + arm + '.json')))
  for (const { sample } of baseline) {
    test('本机电影夜完整末轮和原始盲抽回包离线重评 ' + sample.arm, t => {
      const book = ledger(join(dir, 'budget.sqlite'))
      t.after(() => book.db.close())
      const before = book.totals()
      assert.equal(trial.digest, protocolDigest(false, join(dir, 'before-rescore')))
      assert.equal(hash(baseline.map(s => s.sample)), trial.sampleDigest)
      const calls = book.db.prepare("SELECT label,rawHash FROM calls WHERE label LIKE '13-2-%' ORDER BY rowid").all()
      assert.equal(hash(calls), trial.rawDigest)
      for (const label of new Set(calls.map(c => String(c.label)))) readRaw(book, label)
      const first = read(join(dir, '13-1-' + sample.arm + '.json')).sample
      const extract = readRaw(book, '13-1-' + sample.arm + '/extract')[0]
      assert.equal(verifyExtraction(extract.text, first.turns.at(-1).answer, pilot.story.draft.routes).choice, 1)
      const snap = hash(sample)
      const next = rescorePilotSample(dir, book, sample)
      const old = prev.find(r => r.arm === sample.arm)!
      const review = baseline.find(s => s.sample.arm === sample.arm)!.review
      const item = { ...old, ...score(next, review, pilot.key) }
      assert.deepEqual(item, { ...old, choice: 1, regret: 0 })
      rows.push(item)
      assert.equal(snap, hash(sample))
      assert.equal(hash(next.turns), hash(sample.turns))
      assert.deepEqual(book.totals(), before)
    })
  }
  test('复试 27 项汇总只允许判断是否可读和后悔值的派生项变化', () => {
    assert.deepEqual(paired(prev, true).table, prior.table)
    const revised = paired(rows, true).table
    assert.equal(revised.length, 27)
    assert.deepEqual(revised.filter((row, i) => hash(row) !== hash(prior.table[i])).map(r => r.metric),
      ['regret', 'readableRegret', 'readable', 'noDecision'])
  })
}
