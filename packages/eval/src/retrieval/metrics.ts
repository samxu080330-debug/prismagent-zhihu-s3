export type Label = 'gold' | 'negation' | 'namesake' | 'old' | 'revoked' | 'deleted' | 'expired'
export type Lure = Exclude<Label, 'gold'>
export interface Observation {
  gold: string
  top: string[]
  ms: number
}

export function mean(values: number[]) {
  if (!values.length || !values.every(Number.isFinite)) throw new Error('empty_or_invalid_sample')
  return values.reduce((a, b) => a + b, 0) / values.length
}

export function quantile(values: number[], p: number) {
  if (!values.length || !values.every(Number.isFinite) || !(p >= 0 && p <= 1)) throw new Error('invalid_quantile')
  const sorted = [...values].sort((a, b) => a - b), pos = p * (sorted.length - 1)
  const lower = Math.floor(pos)
  return sorted[lower] + (pos - lower) * (sorted[Math.ceil(pos)] - sorted[lower])
}

export function recall(top: number[], gold: number[], k = 10) {
  const correct = new Set(gold.slice(0, k))
  if (!correct.size || correct.size !== Math.min(gold.length, k)) throw new Error('invalid_truth')
  return [...new Set(top.slice(0, k))].filter(i => correct.has(i)).length / correct.size
}

export function quality(rows: Observation[], labels: ReadonlyMap<string, Label>) {
  const lureCounts: Record<Lure, number> = { negation: 0, namesake: 0, old: 0, revoked: 0, deleted: 0, expired: 0 }
  const ranks = rows.map(r => {
    if (labels.get(r.gold) !== 'gold' || new Set(r.top).size !== r.top.length) throw new Error('invalid_judgments')
    const list = r.top.slice(0, 5)
    for (const id of list) {
      const label = labels.get(id)
      if (!label) throw new Error('unclassified_hit')
      if (label !== 'gold') lureCounts[label]++
    }
    return list.indexOf(r.gold) + 1
  })
  const at = (n: number) => ranks.filter(r => r > 0 && r <= n).length
  return {
    n: rows.length, hit1: at(1), hitRate: at(1) / rows.length, hit3: at(3), hit5: at(5),
    ndcg5: mean(ranks.map(r => r ? 1 / Math.log2(1 + r) : 0)),
    p50Ms: quantile(rows.map(r => r.ms), 0.5), p95Ms: quantile(rows.map(r => r.ms), 0.95),
    lureCounts, forbidden: lureCounts.old + lureCounts.revoked + lureCounts.deleted + lureCounts.expired,
  }
}

export function peakMemory(nodeKiB: number, ...workers: number[]) {
  if ([nodeKiB, ...workers].some(n => !Number.isSafeInteger(n) || n < 0)) throw new Error('invalid_peak')
  const node = nodeKiB * 1024
  return { node, workers, upperBoundMiB: (node + workers.reduce((s, n) => s + n, 0)) / 1024 ** 2 }
}
