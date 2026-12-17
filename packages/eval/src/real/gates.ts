import type { Ledger } from './budget.ts'
import { roundBudget } from './budget.ts'
import { deliveryRates, type Sample, type ScoringKey } from './score.ts'
import { stories, type Story } from './stories.ts'

export interface PilotCard { story: Story, key: ScoringKey }
export const pilotQueue = (pass: 1 | 2) => (['P', 'B1'] as const).map(arm => ({ card: 13, repeat: pass, arm }))
export function checkCard(card: PilotCard) {
  const s = card.story
  if (!s.title.trim() || stories.some(x => x.title === s.title || x.life === s.life ||
    JSON.stringify(x.draft) === JSON.stringify(s.draft))) throw new Error('pilot_must_be_new')
}

export function gate(samples: Sample[]) {
  if (samples.length !== 2 || samples.some(s => s.card !== 13 || s.turns.length !== 12 ||
    s.repeat !== samples[0].repeat || s.turns.some((t, i) => t.n !== i + 1 || !t.delivery))) throw new Error('invalid_pilot')
  function rates(arm: Sample['arm']) {
    const turns = samples.find(s => s.arm === arm)?.turns
    if (!turns) throw new Error('invalid_pilot')
    const counts = deliveryRates(turns)
    return { ...counts, wholeRate: counts.fallback / turns.length, partialRate: counts.partial / turns.length,
      directRate: counts.direct / turns.length }
  }
  const P = rates('P'), B1 = rates('B1')
  return { P, B1, numericPass: P.wholeRate < 0.2 && B1.wholeRate < 0.2 &&
    P.duplicates === 0 && B1.duplicates === 0 && B1.truncated === 0 &&
    P.effectiveness !== null && P.effectiveness >= 0.7 }
}

export function checkEstimate(estimate: number, book: Pick<Ledger, 'approvedAboveThreshold'>) {
  const { cap, askAbove } = roundBudget
  if (!Number.isSafeInteger(estimate) || estimate <= 0 || estimate > cap) throw new Error('budget_denied')
  if (estimate > askAbove && !book.approvedAboveThreshold) throw new Error('approval_required')
}

// 数值达标不证明没有误删。按交付记录逐轮核对原文复核清单，禁止以漏项或空值代替零。
export function checkRemovalReview(samples: Sample[], review: { pMistaken?: number, pPartial?: unknown }) {
  const p = samples.find(s => s.arm === 'P')
  const rows = p?.turns.filter(t => t.delivery?.disposition === 'partial')
  const list = review.pPartial
  if (!rows || !Number.isSafeInteger(review.pMistaken) || review.pMistaken! < 0 ||
    !Array.isArray(list) || list.length !== rows.length || rows.some((t, i) =>
      list[i]?.n !== t.n || typeof list[i]?.reason !== 'string' || !list[i].reason.trim())) {
    throw new Error('raw_review_required')
  }
  if (review.pMistaken !== 0) throw new Error('pilot_failed')
}
