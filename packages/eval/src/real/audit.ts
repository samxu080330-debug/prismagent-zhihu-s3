import type { Mark, Review, Sample } from './score.ts'

// 事后敏感性分析。原始评审与主表不变。只消除能由交付记录证明不可能出现的标签，
// 不根据胜负改判语义。例如无交付且没有被拒问句时，不可能发生助手提问或引用。
export function audit(sample: Sample, review: Review) {
  const changes: { n: number, original: Mark, checked: Mark }[] = []
  const marks = review.marks.map((original, i) => {
    const t = sample.turns[i]
    const checked = structuredClone(original)
    if (t.source === 'program') {
      const unique = new Set(t.rejected.map(s => s.replace(/[\s，。！、？?！!]/g, '')))
      // 保留原有负号标签，再用误标成展示的问句补空位。其余由原评分器按原句补齐。
      const q = [...original.q.filter(x => x < 0), ...original.q.filter(x => x > 0).map(x => -x)]
      checked.q = q.slice(0, unique.size)
      checked.stale = checked.missing = false
      checked.claims = checked.wrong = 0
    } else if (!t.rejected.length) {
      checked.q = original.q.filter(x => x > 0)
    }
    if (JSON.stringify(checked) !== JSON.stringify(original)) changes.push({ n: t.n, original, checked })
    return checked
  })
  return { review: { ...review, marks }, changes }
}
