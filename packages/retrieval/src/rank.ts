import type { Ranked } from './types.ts'

export function byRank(a: Ranked, b: Ranked) {
  const x = a.tie ?? a.key, y = b.tie ?? b.key
  return b.score - a.score || (x < y ? -1 : x > y ? 1 : 0)
}

export function fuse(paths: Ranked[][], compare = byRank) {
  const scores = new Map<string, number>()
  const ties = new Map<string, string>()
  for (const path of paths) {
    const seen = new Set<string>()
    for (const { key, tie } of path) {
      if (seen.has(key)) continue
      if (tie !== undefined) ties.set(key, tie)
      seen.add(key)
      scores.set(key, (scores.get(key) ?? 0) + 1 / (60 + seen.size))
      if (seen.size === 20) break
    }
  }
  return [...scores].map(([key, score]) => ties.has(key)
    ? { key, score, tie: ties.get(key) } : { key, score }).sort(compare)
}

function bigrams(text: string) {
  const chars = Array.from(text.toLowerCase().replace(/[^\p{L}\p{N}_]/gu, ''))
  return chars.slice(1).map((c, i) => chars[i] + c)
}

// Temporary sources and the §3.3 reproduction only. MySQL uses its own ngram relevance.
export function bm25(query: string, docs: { key: string, body: string }[], compare = byRank) {
  const words = [...new Set(bigrams(query))].sort()
  const df = new Map<string, number>()
  let total = 0
  const bags = docs.map(({ key, body }) => {
    const terms = bigrams(body), freq = new Map<string, number>()
    total += terms.length
    for (const t of terms) freq.set(t, 1 + (freq.get(t) ?? 0))
    for (const w of freq.keys()) df.set(w, 1 + (df.get(w) ?? 0))
    return { key, length: terms.length, freq }
  })
  if (!total) return []
  const avg = total / bags.length
  return bags.map(({ key, length, freq }) => {
    let score = 0
    for (const w of words) {
      const f = freq.get(w)
      if (!f) continue
      const n = df.get(w)!
      score += Math.log(1 + (docs.length - n + 0.5) / (n + 0.5)) * 2.2 * f /
        (f + 1.2 * (0.25 + 0.75 * length / avg))
    }
    return { key, score }
  }).filter(r => r.score > 0).sort(compare).slice(0, 20)
}
