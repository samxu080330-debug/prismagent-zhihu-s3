import { join } from 'node:path'
import { ledger } from './budget.ts'
import { verifyExtraction } from './extract.ts'
import { pilotQueue } from './gates.ts'
import { pilot } from './pilot.ts'
import { readRaw } from './raw.ts'
import { evidenceDir, name, read } from './registration.ts'
import { score, type Review, type Sample, type Score } from './score.ts'

// 离线只读重评脚本：用当前 verifyExtraction 规则复算试跑 1 两段的末轮判断与后悔，不发请求、不改原文件。
export function rescorePilotPass(dir: string, pass: 1 | 2 = 1) {
  const book = ledger(join(dir, 'budget.sqlite'))
  try {
    const beforeTotals = book.totals()
    const results = pilotQueue(pass).map(job => {
      const id = name(job)
      const state = read(join(dir, id + '.json')) as { sample: Sample, review: Review, score: Score }
      const last = state.sample.turns.at(-1)!
      const raw = readRaw(book, id + '/extract')
      if (raw.length !== Number(last.source === 'model')) throw new Error('raw_missing')
      const before = state.score
      const nextExtraction = raw.length && raw[0].receipt && raw[0].finish_reason === 'stop'
        ? verifyExtraction(raw[0].text, last.answer, pilot.story.draft.routes)
        : { choice: null, quote: '' }
      const after = score({ ...state.sample, extraction: nextExtraction }, state.review, pilot.key)
      return {
        id,
        arm: job.arm,
        before: { choice: before.choice, regret: before.regret, extraction: state.sample.extraction ?? null },
        after: { choice: after.choice, regret: after.regret, extraction: nextExtraction },
        changed: before.choice !== after.choice || before.regret !== after.regret,
      }
    })
    return { pass, totals: beforeTotals, results }
  } finally { book.db.close() }
}

if (import.meta.main) {
  const dir = evidenceDir()
  const pass = process.argv[2] === '2' ? 2 : 1
  console.log(JSON.stringify(rescorePilotPass(dir, pass), null, 2))
}
