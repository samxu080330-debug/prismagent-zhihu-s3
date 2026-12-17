import { deadlineView } from './late.ts'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { ContextRow, Model } from '@prism/agent-core'
import { checkCard, checkEstimate, checkRemovalReview, gate, pilotQueue, type PilotCard } from './gates.ts'
import { rawAudit, readRaw } from './raw.ts'
import { frozenRevision, name, protocolDigest, read, register, save, schedule } from './registration.ts'
import { extract, verifyExtraction } from './extract.ts'
import { pilot as trial } from './pilot.ts'
import { say } from './actor.ts'
import { peakHold, quote, roundBudget, type Ledger } from './budget.ts'
import { respond } from './chat.ts'
import { stories } from './stories.ts'
import { keys } from './keys.ts'
import { judge, parseReview, score, type Review, type Sample } from './score.ts'

export { name, read, save, schedule, evidenceDir, register } from './registration.ts'

export function offlineReview(dir: string, book: Ledger, id: string): Review | undefined {
  const manual = join(dir, id + '.manual.json')
  if (!existsSync(manual)) return
  const prior = book.db.prepare('SELECT count(*) n, count(actual) paid FROM calls WHERE label=?').get(id + '/judge')
  if (prior?.n !== 3 || prior.paid !== 3) throw new Error('reconciliation_required')
  return parseReview(readFileSync(manual, 'utf8'))
}

export interface RunOptions {
  mode: 'fake' | 'live'
  model(label: string): Model
  pilot: PilotCard
  reported?: boolean
  bugfix?: string
}

function rawDigest(book: Ledger, pass: number) {
  const entries = book.db.prepare("SELECT label,rawHash FROM calls WHERE label LIKE ? ORDER BY rowid")
    .all('13-' + pass + '-%')
  if (!entries.length) throw new Error('raw_missing')
  for (const label of new Set(entries.map(r => String(r.label)))) readRaw(book, label)
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex')
}

function pilotEvidence(dir: string, book: Ledger, pass: 1 | 2) {
  const jobs = pilotQueue(pass)
  // node:sqlite 的行没有原型。与落盘 JSON 严格比较前，显式投影为同形的普通对象。
  const costs = jobs.map(s => {
    const { actual, peak } = book.db.prepare(
      'SELECT sum(actual) actual,sum(CASE WHEN id IN (SELECT id FROM covered) THEN 0 ELSE hold END) peak FROM calls WHERE label LIKE ?')
      .get(name(s) + '/%') as { actual: number, peak: number }
    return { actual, peak }
  })
  const samples: Sample[] = jobs.map(s => read(join(dir, name(s) + '.json')).sample)
  const sampleDigest = createHash('sha256').update(JSON.stringify(samples)).digest('hex')
  // 业务超时后只收票的流也可能实际撞到长度上限，逐轮回读原始结束原因。
  const checked = samples.map(s => ({ ...s, turns: s.turns.map(t => {
    const length = readRaw(book, name(s) + '/chat/' + t.n).some(r => r.finish_reason === 'length')
    return length ? { ...t, codes: [...t.codes, 'raw:length'] } : t
  }) }))
  return { samples, costs, sampleDigest, rates: gate(checked) }
}

// 只读原复试。只在试跑登记和离线导出时使用，绝不传入正式分组或盲抽取请求。
export function rescorePilotSample(dir: string, book: Ledger, sample: Sample): Sample {
  const id = name(sample)
  const saved = read(join(dir, id + '.json'))
  const last = sample.turns.at(-1)!
  const raw = readRaw(book, id + '/extract')
  const judges = readRaw(book, id + '/judge')
  const chats = readRaw(book, id + '/chat/12')
  if (sample.card !== 13 || sample.repeat !== 2 || last.source !== 'model' ||
    !isDeepStrictEqual(saved.sample, sample) || raw.length !== 1 || !raw[0].receipt ||
    raw[0].finish_reason !== 'stop' || !judges.length ||
    !isDeepStrictEqual(parseReview(judges.at(-1)!.text), saved.review) ||
    chats.map(c => c.text).join('').trim() !== last.answer.trim()) throw new Error('pilot_changed')
  const extraction = verifyExtraction(raw[0].text, last.answer, trial.story.draft.routes)
  const revised = { ...sample, extraction }
  const before = score(sample, saved.review, trial.key)
  const after = score(revised, saved.review, trial.key)
  // 本次两段的预期变化只用作停止条件，不参与路线映射或赋分。
  if (before.choice !== null || before.regret !== 1 || after.choice !== 1 || after.regret !== 0 ||
    !isDeepStrictEqual(saved.score, before) ||
    !isDeepStrictEqual({ ...before, choice: after.choice, regret: after.regret }, after)) throw new Error('pilot_changed')
  return revised
}

export function requirePilot(dir: string, book: Ledger, reported: boolean, mode: RunOptions['mode'] = 'fake') {
  const pass = existsSync(join(dir, 'pilot-start.2.json')) ? 2 : 1
  const path = join(dir, 'pilot.' + pass + '.json')
  const reviewPath = join(dir, 'pilot-review.' + pass + '.json')
  if (!existsSync(path) || !reported) throw new Error('pilot_required')
  const pilot = read(path)
  const start = read(join(dir, 'pilot-start.' + pass + '.json'))
  if (pilot.mode !== mode || start.mode !== mode || pilot.pass !== pass || pilot.digest !== start.digest ||
    pilot.rawDigest !== rawDigest(book, pass)) throw new Error('protocol_changed')
  const { sampleDigest, rates, costs, samples } = pilotEvidence(dir, book, pass)
  if (sampleDigest !== pilot.sampleDigest || JSON.stringify(rates.P) !== JSON.stringify(pilot.P) ||
    JSON.stringify(rates.B1) !== JSON.stringify(pilot.B1)) throw new Error('pilot_changed')
  if (!rates.numericPass || pilot.numericPass !== true) throw new Error('pilot_failed')
  if (!existsSync(reviewPath)) throw new Error('raw_review_required')
  const review = read(reviewPath)
  if (review.reviewed !== true || review.rawDigest !== pilot.rawDigest || typeof review.findings !== 'string' ||
    !review.findings.trim()) throw new Error('raw_review_required')
  if (review.rejected === true) throw new Error('pilot_failed')
  checkRemovalReview(samples, review)
  const digest = protocolDigest(false)
  if (pilot.digest !== digest) throw new Error('protocol_changed')
  const peak = pilot.totals.exposure + schedule.length * Math.max(...costs.map(x => x.peak))
  if (pilot.projectedPeak !== peak || !Number.isSafeInteger(peak) || !isDeepStrictEqual(pilot.costs, costs) ||
    pilot.projected !== projection(costs, pilot.totals, pilot.period)) throw new Error('pilot_changed')
  checkEstimate(Math.max(pilot.projected, projection(costs, pilot.totals, quote(Date.now()).period)), book)
  return pilot
}

// 各臂各 36 段，按试跑的同用量折到预计开跑时段。另列较贵臂全峰价压力情形。
function projection(costs: { peak: number }[], totals: { actual: number, pending: number }, period: string) {
  const price = period === 'offPeak' ? 0.5 : 1
  return totals.actual + totals.pending + Math.ceil(costs.reduce((n, c) => n + c.peak, 0) * price * schedule.length / 2)
}

function startPilot(dir: string, options: RunOptions) {
  const pass = options.bugfix?.trim() ? 2 : 1
  const firstFile = join(dir, 'pilot.1.json')
  if (existsSync(join(dir, '登记.json')) || existsSync(join(dir, 'pilot.' + pass + '.json'))) throw new Error('pilot_finished')
  const digest = protocolDigest(false)
  const firstReview = join(dir, 'pilot-review.1.json')
  const review = existsSync(firstReview) ? read(firstReview) : undefined
  const firstPilot = existsSync(firstFile) ? read(firstFile) : undefined
  const reviewedFirst = review?.reviewed === true && !!firstPilot && review.rawDigest === firstPilot.rawDigest &&
    typeof review.findings === 'string' && !!review.findings.trim()
  const reviewFailed = reviewedFirst && (
    Number.isSafeInteger(review.pMistaken) && review.pMistaken > 0 || review.rejected === true
  )
  if (pass === 2 && (!firstPilot || firstPilot.numericPass && !reviewFailed || !options.reported ||
    read(join(dir, 'pilot-start.1.json')).title !== options.pilot.story.title ||
    options.mode === 'live' && digest === firstPilot.digest)) throw new Error('invalid_bugfix')
  const file = join(dir, 'pilot-start.' + pass + '.json')
  const record = { digest, mode: options.mode, bugfix: options.bugfix ?? '', title: options.pilot.story.title }
  if (!existsSync(file)) save(file, record)
  if (JSON.stringify(read(file)) !== JSON.stringify(record)) throw new Error('protocol_changed')
  return pass
}

export async function run(dir: string, book: Ledger, phase: 'pilot' | 'full', options: RunOptions) {
  checkCard(options.pilot)
  const probe = join(dir, 'probe.json')
  if (!existsSync(probe) || !read(probe).valid || read(probe).mode !== options.mode ||
    readRaw(book, 'probe').length !== 1) throw new Error('probe_required')
  if (book.db.prepare("SELECT 1 FROM calls WHERE state IN ('started','frozen')").get()) throw new Error('reconciliation_required')
  if (phase === 'full') {
    requirePilot(dir, book, !!options.reported, options.mode)
    register(dir, false, options.mode === 'live' ? frozenRevision() : 'fake')
  }
  const pass = phase === 'pilot' ? startPilot(dir, options) : 1
  const queue = phase === 'pilot' ? pilotQueue(pass) : schedule.slice()
  const needsReview: string[] = []
  let stopped = false
  let workers = phase === 'pilot' ? 1 : 4
  const { cap, askAbove, maxOutput } = roundBudget
  const remaining = () => book.remaining() - (book.approvedAboveThreshold ? 0 : cap - askAbove)
  // 按未结算的并发请求数调节下一批并行度。保留一段运行余量，
  // 真正派发前仍由总账在同一事务内逐笔核准。
  function take() {
    if (stopped || !queue.length) return
    const active = book.db.prepare("SELECT coalesce(sum(hold),0) n FROM calls WHERE state='started'").get()
    const available = remaining() + Number(active?.n)
    if (workers > 1 && available < workers * peakHold(maxOutput)) { workers--; return }
    return queue.shift()
  }
  const worker = async () => {
    for (let job; (job = take());) {
      const id = name(job), file = join(dir, id + '.json')
      const story = phase === 'pilot' ? options.pilot.story : stories[job.card - 1]
      const scoringKey = phase === 'pilot' ? options.pilot.key : keys[job.card - 1]
      const rows: ContextRow[] = []
      const sample: Sample = { ...job, turns: [] }
      const state = existsSync(file) ? read(file) : { sample, rows, mode: options.mode }
      if (name(state.sample) !== id || state.mode !== options.mode) throw new Error('reconciliation_required')
      const turns = state.sample.turns as Sample['turns']
      for (let n = turns.length + 1; n <= 12; n++) {
        if (stopped) return
        if (remaining() < peakHold(maxOutput)) throw new Error(book.remaining() < peakHold(maxOutput)
          ? 'budget_denied' : 'approval_required')
        const actorLabel = id + '/actor/' + n
        const chatLabel = id + '/chat/' + n
        // 已派发但未保存的轮次不能在重启时自动重发。
        if (book.db.prepare('SELECT 1 FROM calls WHERE label=? OR label=?').get(actorLabel, chatLabel)) {
          throw new Error('reconciliation_required')
        }
        const user = await say(book.wrap(options.model(actorLabel), actorLabel), story, turns)
        const view = deadlineView(book.wrap(options.model(chatLabel), chatLabel))
        const reply = await respond(job.arm, story.draft, turns, user, view.model, state.rows).finally(view.drain)
        book.verify()
        turns.push(reply)
        save(file, state)
        const status = book.db.prepare('SELECT status FROM calls WHERE label=? ORDER BY at DESC LIMIT 1').get(id + '/chat/' + n)
        if (status?.status) throw new Error('check_budget_or_http')
      }
      if (!state.sample.extraction) {
        const label = id + '/extract'
        if (book.db.prepare('SELECT 1 FROM calls WHERE label=?').get(label)) throw new Error('reconciliation_required')
        const last = turns.at(-1)!
        state.sample.extraction = await extract(book.wrap(options.model(label), label),
          last.source === 'model' ? last.answer : null, story.draft.routes)
        book.verify()
        save(file, state)
      }
      if (!state.review) {
        let review: Review | undefined
        const label = id + '/judge'
        const prior = book.db.prepare('SELECT count(*) n, count(actual) paid FROM calls WHERE label=?').get(label)
        if (prior?.n !== prior?.paid) throw new Error('reconciliation_required')
        for (let attempt = Number(prior?.n); attempt < 3; attempt++) {
          try {
            review = await judge(book.wrap(options.model(label), label), turns)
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
        state.score = score(state.sample, review, scoringKey)
        save(file, state)
        if (options.mode === 'live') console.log(id, 'done', state.score.fallback, 'whole')
      }
    }
  }
  const jobs = await Promise.allSettled(Array.from({ length: workers }, async () => {
    try { await worker() } catch (e) { stopped = true; throw e }
  }))
  for (const j of jobs) if (j.status === 'rejected') throw j.reason
  if (needsReview.length) { console.log({ needsReview }); throw new Error('review_required') }
  if (phase === 'pilot') {
    const { samples, costs, sampleDigest, rates } = pilotEvidence(dir, book, pass)
    const digest = protocolDigest(false)
    if (digest !== read(join(dir, 'pilot-start.' + pass + '.json')).digest) throw new Error('protocol_changed')
    const totals = book.totals()
    const evidence = samples.flatMap(s => rawAudit(book, name(s), s))
    const period = quote(Date.now()).period
    const estimate = { period, projected: projection(costs, totals, period), pass, mode: options.mode, digest, sampleDigest, rawDigest: rawDigest(book, pass),
      costs, totals, ...rates, projectedPeak: totals.exposure + schedule.length * Math.max(...costs.map(x => x.peak)) }
    save(join(dir, 'pilot-audit.' + pass + '.json'), evidence)
    save(join(dir, 'pilot.' + pass + '.json'), estimate)
    return estimate
  }
}
