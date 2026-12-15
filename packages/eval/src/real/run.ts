import { deadlineView } from './late.ts'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import type { ContextRow } from '@prism/agent-core'
import { deepSeekModel } from '@prism/model/deepseek'
import { say } from './actor.ts'
import { cap, type Ledger } from './budget.ts'
import { respond, type Arm } from './chat.ts'
import { stories } from './stories.ts'
import { judge, parseReview, score, type Review, type Sample } from './score.ts'

export const schedule = [1, 2].flatMap(repeat => stories.flatMap((_, index) =>
  ((index + repeat) % 2 ? ['P', 'B1'] : ['B1', 'P']).map(arm => ({ card: index + 1, repeat, arm: arm as Arm }))))
export const name = (s: Omit<Sample, 'turns'>) => [s.card, s.repeat, s.arm].join('-')
export const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'))
export function evidenceDir() {
  const path = process.env.R8_DIR
  if (!path || !isAbsolute(path)) throw new Error('external_directory_required')
  const dir = realpathSync(path)
  const rel = relative(join(import.meta.dirname, '../../../..'), dir)
  if (!rel.startsWith('..' + sep)) throw new Error('external_directory_required')
  return dir
}
export function save(file: string, value: unknown) {
  const tmp = file + '.' + randomUUID()
  writeFileSync(tmp, JSON.stringify(value, null, 2))
  renameSync(tmp, file)
}
export function register(dir: string, create = false) {
  const protocol = readFileSync(join(import.meta.dirname, 'protocol.md'), 'utf8')
  const hash = createHash('sha256')
  for (const file of ['stories.ts', 'keys.ts', 'protocol.md', 'actor.ts', 'chat.ts', 'score.ts']) {
    hash.update(readFileSync(join(import.meta.dirname, file)))
  }
  const digest = hash.digest('hex')
  const file = join(dir, '登记.json'), report = join(dir, '报告.md')
  if (create && !existsSync(file)) {
    writeFileSync(report, protocol, { flag: 'wx' })
    save(file, { digest, time: new Date().toISOString(), schedule })
  }
  const registered = read(file)
  if (registered.digest !== digest || JSON.stringify(schedule) !== JSON.stringify(registered.schedule) ||
    !readFileSync(report, 'utf8').startsWith(protocol)) throw new Error('protocol_changed')
}

export function offlineReview(dir: string, book: Ledger, id: string): Review | undefined {
  const manual = join(dir, id + '.manual.json')
  if (!existsSync(manual)) return
  const prior = book.db.prepare('SELECT count(*) n, count(actual) paid FROM calls WHERE label=?').get(id + '/judge')
  if (prior?.n !== 3 || prior.paid !== 3) throw new Error('reconciliation_required')
  return parseReview(readFileSync(manual, 'utf8'))
}

export async function run(dir: string, book: Ledger, phase: 'pilot' | 'full') {
  if (!existsSync(join(dir, 'probe.json'))) throw new Error('probe_required')
  if (book.db.prepare("SELECT 1 FROM calls WHERE state IN ('started','frozen')").get()) throw new Error('reconciliation_required')
  register(dir, phase === 'pilot')
  const pilot = join(dir, 'pilot.json')
  if (phase === 'full') {
    const projection = existsSync(pilot) && read(pilot).projectedPeak
    if (!Number.isSafeInteger(projection) || projection <= 0 || projection >= cap || !process.argv.includes('--reported')) {
      throw new Error('pilot_required')
    }
  } else if (book.db.prepare("SELECT 1 FROM calls WHERE label != 'probe' AND label NOT GLOB '[12]-1-*'").get()) {
    throw new Error('pilot_finished')
  }
  const queue = phase === 'pilot' ? schedule.slice(0, 4) : schedule.slice()
  // 先给已完成的对话评分，未完成的从最后一个原子保存点接续。
  if (phase === 'pilot') queue.sort((a, b) => {
    const length = (s: typeof a) => {
      const file = join(dir, name(s) + '.json')
      return existsSync(file) ? read(file).sample.turns.length : 0
    }
    return length(b) - length(a)
  })
  const needsReview: string[] = []
  let stopped = false
  let workers = phase === 'pilot' ? 1 : 4
  // 按未结算的并发请求数调节下一批并行度。保留一段运行余量，
  // 真正派发前仍由总账在同一事务内逐笔核准。
  function take() {
    if (stopped || !queue.length) return
    const active = book.db.prepare("SELECT coalesce(sum(hold),0) n FROM calls WHERE state='started'").get()
    const available = cap - book.totals().exposure + Number(active?.n)
    if (workers > 1 && available < workers * 2_320_000) { workers--; return }
    return queue.shift()
  }
  const worker = async () => {
    for (let job; (job = take());) {
      const id = name(job), file = join(dir, id + '.json')
      const story = stories[job.card - 1]
      const rows: ContextRow[] = []
      const sample: Sample = { ...job, turns: [] }
      const state = existsSync(file) ? read(file) : { sample, rows }
      if (name(state.sample) !== id) throw new Error('reconciliation_required')
      const turns = state.sample.turns as Sample['turns']
      for (let n = turns.length + 1; n <= 12; n++) {
        if (stopped || book.totals().exposure > cap - 2_120_000) throw new Error('budget_denied')
        const actorLabel = id + '/actor/' + n
        const chatLabel = id + '/chat/' + n
        // 已派发但未保存的轮次不能在重启时自动重发。
        if (book.db.prepare('SELECT 1 FROM calls WHERE label=? OR label=?').get(actorLabel, chatLabel)) {
          throw new Error('reconciliation_required')
        }
        const user = await say(book.wrap(deepSeekModel({ thinking: false }), actorLabel), story, turns)
        const view = deadlineView(book.wrap(deepSeekModel(), chatLabel))
        const reply = await respond(job.arm, story.draft, turns, user, view.model, state.rows)
        await view.drain()
        book.verify()
        turns.push(reply)
        save(file, state)
        const status = book.db.prepare('SELECT status FROM calls WHERE label=? ORDER BY at DESC LIMIT 1').get(id + '/chat/' + n)
        if (status?.status) throw new Error('check_budget_or_http')
      }
      if (!state.review) {
        let review: Review | undefined
        const label = id + '/judge'
        const prior = book.db.prepare('SELECT count(*) n, count(actual) paid FROM calls WHERE label=?').get(label)
        if (prior?.n !== prior?.paid) throw new Error('reconciliation_required')
        for (let attempt = Number(prior?.n); attempt < 3; attempt++) {
          try {
            review = await judge(book.wrap(deepSeekModel({ thinking: false }), label), turns)
            break
          } catch (e) {
            // 仅重试有票但输出格式无法解析的评审，不能因判分内容重抽。
            if (!(e instanceof SyntaxError || e instanceof Error && e.message === 'invalid_review')) throw e
          }
        }
        if (!review) {
          review = offlineReview(dir, book, id)
          if (!review) { needsReview.push(id); continue }
          state.manual = true
        }
        state.review = review
        state.score = score(state.sample, review)
        save(file, state)
        console.log(id, 'done', state.score.fallback, 'fallbacks')
      }
    }
  }
  const jobs = await Promise.allSettled(Array.from({ length: workers }, async () => {
    try { await worker() } catch (e) { stopped = true; throw e }
  }))
  for (const j of jobs) if (j.status === 'rejected') throw j.reason
  if (needsReview.length) { console.log({ needsReview }); throw new Error('review_required') }
  if (phase === 'pilot') {
    const costs = schedule.slice(0, 4).map(s => book.db.prepare(
      'SELECT sum(actual) actual,sum(CASE WHEN id IN (SELECT id FROM covered) THEN 0 ELSE hold END) peak FROM calls WHERE label LIKE ?').get(name(s) + '/%') as { actual: number, peak: number })
    const totals = book.totals()
    const statement = book.db.prepare('SELECT * FROM statement').get()
    // 整批对账时不将未知用量分配给单段。保留 50% 余量，逐笔预算另行硬拦截。
    const estimate = { costs, totals, statement, mean: costs.reduce((a, x) => a + x.actual, 0) / 4,
      projectedPeak: statement ? Math.ceil(totals.exposure * 12 * 1.5) : totals.exposure + 44 * Math.max(...costs.map(x => x.peak)) }
    save(pilot, estimate)
    console.log(estimate)
  }
}
