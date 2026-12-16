import { capture, rawDirectory } from './raw.ts'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { bindReceipt, dailyBudget, newRunBudget, reserve, settle, type Quote } from '@prism/agent-core'
import type { Model, ModelReceipt } from '@prism/model'
import { costMicroCny, PRICE_VERSION, pricePeriodAt } from '../../../../worker/src/ops/deepseek-price.ts'

export const cap = 16_000_000
export const askAbove = 9_000_000
export const fullCap = 11_000_000
export const billing = { provider: 'deepseek', billingAccountRef: 'local-r9' }
export const peak: Quote = { version: PRICE_VERSION, period: 'peak', miss: 200, hit: 4, output: 800 }
export function quote(now: number) {
  const period = pricePeriodAt(new Date(now + 8 * 3600_000))
  if (!period) throw new Error('unknown_price')
  return period === 'peak' ? peak : { ...peak, period, miss: 100, hit: 2, output: 400 }
}

// 跨进程、跨日共享同一个实验上限。两臂使用产品循环，禁用工具补答也单独占用总账。
// 外层每笔使用个人 deep 档容纳 Flash 完整上下文，以峰价封顶。缺票、崩溃均不释放。
export function ledger(file: string, approvedAboveNine = false) {
  const raw = file === ':memory:' ? undefined : rawDirectory(file)
  const db = new DatabaseSync(file)
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS statement(requests INTEGER, tokens INTEGER, displayedFen INTEGER,
      missing INTEGER, extra INTEGER, bound INTEGER);
    CREATE TABLE IF NOT EXISTS covered(id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS calls(id TEXT PRIMARY KEY, label TEXT, at INTEGER, hold INTEGER,
      state TEXT, actual INTEGER, period TEXT, providerId TEXT UNIQUE, usage TEXT, ms INTEGER, status INTEGER, rawHash TEXT)`)
  function totals() {
    return db.prepare(`WITH adjusted AS (
        SELECT actual,CASE WHEN id IN (SELECT id FROM covered) THEN 0 ELSE hold END hold FROM calls
      ), batch AS (SELECT coalesce(sum(bound),0) FROM statement)
      SELECT count(*) calls, coalesce(sum(hold),0) + (SELECT * FROM batch) exposure,
        coalesce(sum(actual),0) actual, count(*)-count(actual) uncertain,
        coalesce(sum(CASE WHEN actual IS NULL THEN hold ELSE 0 END),0) + (SELECT * FROM batch) pending
      FROM adjusted`).get() as { calls: number, exposure: number, actual: number, uncertain: number, pending: number }
  }
  // 正式实验的新增额度独立于探针和两次试跑。并发中和缺票的请求保留峰价预留，
  // 已结算按回执计算。原总账仍以峰价占用限制 16 元。重启后从同一张表恢复。
  const spent = db.prepare("SELECT coalesce(sum(coalesce(actual,hold)),0) n FROM calls WHERE label <> 'probe' AND label NOT LIKE '13-%'")
  function fullRemaining() { return fullCap - Number(spent.get()!.n) }
  // collect 会把异常作为结果交给循环。总账拒绝不应被误当作模型兜底样本。
  let failure: 'budget_denied' | 'reconciliation_required' | 'approval_required' | undefined
  function verify() { if (failure) throw new Error(failure) }
  function wrap(model: Model, label: string): Model {
    return {
      discardReasoning: () => model.discardReasoning(),
      async *generate(req, signal, first) {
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
          const held = totals()
          const available = !approvedAboveNine || label === 'probe' || label.startsWith('13-') ? cap : fullRemaining()
          run.money.limit = Math.max(0, Math.min(run.money.limit, cap - held.exposure, available))
          start = reserve({ run, daily }, { runId, step: 1, attempt: 1 }, call, { nowMs, activeMs: 0, latest: null })
          if (start.kind !== 'started') { failure = 'budget_denied'; throw new Error(failure) }
          // 逐笔核准时计入并发占用和本次预留，不能等到下一次调用才发现已经越线。
          if (!approvedAboveNine && held.exposure + start.charge.amount > askAbove) {
            failure = 'approval_required'
            throw new Error(failure)
          }
          db.prepare('INSERT INTO calls(id,label,at,hold,state,period) VALUES (?,?,?,?,?,?)')
            .run(runId, label, nowMs, start.charge.amount, 'started', period)
          db.exec('COMMIT')
        } catch (error) { db.exec('ROLLBACK'); throw error }
        const captureOutput = capture(runId, label, !req.tools.length, nowMs, req.effort)
        let bill: ModelReceipt | null = null
        let status = 0
        try {
          for await (const e of model.generate(req, signal, kind => {
            captureOutput.arrived(kind)
            first?.(kind)
          })) {
            captureOutput.record(e)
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
          // 保存失败仍按真实票结算，然后停止，不因核验文件缺失而重发。
          let hash: string | null = null
          try { if (raw) hash = captureOutput.save(raw, status) } catch { failure = 'reconciliation_required' }
          db.prepare('UPDATE calls SET state=?, hold=?, actual=?, providerId=?, usage=?, ms=?, status=?, rawHash=? WHERE id=?')
            .run(end.charge.state, actual === null ? start.charge.amount : end.accounts.run.money.settled,
              actual, duplicate ? null : bill?.providerRequestId ?? null, u ? JSON.stringify(u) : null, Date.now() - nowMs, status, hash, runId)
          if (end.charge.state === 'frozen' || raw && !hash) { failure = 'reconciliation_required'; throw new Error(failure) }
        }
      },
    }
  }
  return { totals, fullRemaining, wrap, verify, db, raw, approvedAboveNine }
}
export type Ledger = ReturnType<typeof ledger>
