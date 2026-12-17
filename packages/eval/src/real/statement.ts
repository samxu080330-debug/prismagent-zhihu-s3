import { costMicroCny } from '@prism/agent-core'
import { peak, roundBudget, type Ledger } from './budget.ts'

// 仅在人工核对覆盖范围后导入整批账单。保留逐笔状态、原预留和已知回执，不分摊未知用量。
export function reconcilePilot(book: Ledger, evidence: { requests: number, tokens: number, displayedFen: number }) {
  const db = book.db
  db.exec('BEGIN IMMEDIATE')
  try {
    const { requests, tokens, displayedFen } = evidence
    const rows = db.prepare('SELECT label,state,usage FROM calls').all()
    if (![requests, tokens, displayedFen].every(x => Number.isSafeInteger(x) && x > 0) ||
      rows.length !== requests || rows.some(r => !['settled', 'pending'].includes(String(r.state))) ||
      rows.some(r => !/^(probe$|13-[12]-(P|B1)\/)/.test(String(r.label))) ||
      db.prepare('SELECT 1 FROM statement').get()) throw new Error('inconsistent_statement')
    let known = 0, missing = 0
    for (const row of rows) {
      if (row.state === 'pending') { missing++; continue }
      const u = JSON.parse(String(row.usage))
      known += u.inputMissTokens + u.inputHitTokens + u.outputTokens
    }
    const extra = tokens - known
    if (!missing || extra <= 0 || extra > missing * (roundBudget.inputLimit + roundBudget.maxOutput)) {
      throw new Error('inconsistent_tokens')
    }
    // 即便所有差额都是最贵的输出。每笔再加 1 微元覆盖独立取整。
    const bound = costMicroCny(peak,
      { inputMissTokens: 0, inputHitTokens: 0, outputTokens: extra }) + missing
    const before = book.totals()
    if (displayedFen * 10_000 < before.actual - 10_000 || displayedFen * 10_000 > before.actual + bound + 10_000 ||
      bound >= before.pending) throw new Error('inconsistent_cost')
    db.prepare('INSERT INTO statement(requests,tokens,displayedFen,missing,extra,bound) VALUES (?,?,?,?,?,?)')
      .run(requests, tokens, displayedFen, missing, extra, bound)
    db.exec("INSERT INTO covered SELECT id FROM calls WHERE state='pending'")
    db.exec('COMMIT')
    return { before, after: book.totals(), extra, bound }
  } catch (error) { db.exec('ROLLBACK'); throw error }
}
