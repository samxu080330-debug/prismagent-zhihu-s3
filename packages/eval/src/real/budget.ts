import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { bindReceipt, dailyBudget, newRunBudget, reserve, settle, type Quote } from '@prism/agent-core'
import type { Model, ModelReceipt } from '@prism/model'
import { costMicroCny, PRICE_VERSION, pricePeriodAt } from '../../../../worker/src/ops/deepseek-price.ts'

export const cap = 20_000_000
export const billing = { provider: 'deepseek', billingAccountRef: 'local-r8' }
export const peak: Quote = { version: PRICE_VERSION, period: 'peak', miss: 200, hit: 4, output: 800 }
export function quote(now: number) {
  const period = pricePeriodAt(new Date(now + 8 * 3600_000))
  if (!period) throw new Error('unknown_price')
  return period === 'peak' ? peak : { ...peak, period, miss: 100, hit: 2, output: 400 }
}

// 跨进程、跨日共享同一个实验上限。内层仍保留 chat 的 8s / 两次尝试。
// 外层每笔使用个人 deep 档容纳 Flash 完整上下文，以峰价封顶。缺票、崩溃均不释放。
export function ledger(file: string) {
  const db = new DatabaseSync(file)
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS statement(requests INTEGER, tokens INTEGER, displayedFen INTEGER,
      missing INTEGER, extra INTEGER, bound INTEGER);
    CREATE TABLE IF NOT EXISTS covered(id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS calls(id TEXT PRIMARY KEY, label TEXT, at INTEGER, hold INTEGER,
      state TEXT, actual INTEGER, period TEXT, providerId TEXT UNIQUE, usage TEXT, ms INTEGER, status INTEGER)`)
  function totals() {
    return db.prepare(`WITH adjusted AS (
        SELECT actual,CASE WHEN id IN (SELECT id FROM covered) THEN 0 ELSE hold END hold FROM calls
      ), batch AS (SELECT coalesce(sum(bound),0) FROM statement)
      SELECT count(*) calls, coalesce(sum(hold),0) + (SELECT * FROM batch) exposure,
        coalesce(sum(actual),0) actual, count(*)-count(actual) uncertain,
        coalesce(sum(CASE WHEN actual IS NULL THEN hold ELSE 0 END),0) + (SELECT * FROM batch) pending
      FROM adjusted`).get() as { calls: number, exposure: number, actual: number, uncertain: number, pending: number }
  }
  // collect 会把异常作为结果交给循环。总账拒绝不应被误当作模型兜底样本。
  let failure: 'budget_denied' | 'reconciliation_required' | undefined
  function verify() { if (failure) throw new Error(failure) }
  function wrap(model: Model, label: string): Model {
    return {
      discardReasoning: () => model.discardReasoning(),
      async *generate(req, signal) {
        verify()
        signal.throwIfAborted()
        const runId = randomUUID(), nowMs = Date.now()
        const period = quote(nowMs).period === 'peak' ? 'peak' : 'offPeak'
        const run = newRunBudget(runId, { mode: 'task', tier: 'deep', funding: 'personal' })
        const daily = dailyBudget(nowMs, 'personal')
        const call = { ...billing, quote: peak, inputLimit: 1_048_576,
          inputTokens: Buffer.byteLength(JSON.stringify(req)), maxTokens: req.maxTokens }
        db.exec('BEGIN IMMEDIATE')
        let start
        try {
          if (db.prepare("SELECT 1 FROM calls WHERE state='frozen'").get()) {
            failure = 'reconciliation_required'
            throw new Error(failure)
          }
          run.money.limit = Math.min(run.money.limit, cap - totals().exposure)
          start = reserve({ run, daily }, { runId, step: 1, attempt: 1 }, call, { nowMs, activeMs: 0, latest: null })
          if (start.kind !== 'started') { failure = 'budget_denied'; throw new Error(failure) }
          db.prepare('INSERT INTO calls(id,label,at,hold,state,period) VALUES (?,?,?,?,?,?)')
            .run(runId, label, nowMs, start.charge.amount, 'started', period)
          db.exec('COMMIT')
        } catch (error) { db.exec('ROLLBACK'); throw error }
        let bill: ModelReceipt | null = null
        let status = 0
        try {
          for await (const e of model.generate(req, signal)) {
            if (e.type === 'usage') bill = { usage: { ...e.usage }, providerRequestId: e.providerRequestId }
            yield e
          }
        } catch (error) {
          status = Number((error as { status?: number })?.status) || 0
          throw error
        } finally {
          const duplicate = bill?.providerRequestId && db.prepare('SELECT id FROM calls WHERE providerId=?').get(bill.providerRequestId)
          const end = settle(start.accounts, start.charge, bill && bindReceipt(call, bill), null,
            duplicate ? { runId: String(duplicate.id), step: 1, attempt: 1 } : null)
          const u = end.charge.receipt?.usage
          const actual = u ? costMicroCny(PRICE_VERSION, period, u.inputMissTokens, u.inputHitTokens, u.outputTokens) : null
          db.prepare('UPDATE calls SET state=?, hold=?, actual=?, providerId=?, usage=?, ms=?, status=? WHERE id=?')
            .run(end.charge.state, actual === null ? start.charge.amount : end.accounts.run.money.settled,
              actual, duplicate ? null : bill?.providerRequestId ?? null, u ? JSON.stringify(u) : null, Date.now() - nowMs, status, runId)
          if (end.charge.state === 'frozen') { failure = 'reconciliation_required'; throw new Error(failure) }
        }
      },
    }
  }
  return { totals, wrap, verify, db }
}
export type Ledger = ReturnType<typeof ledger>
