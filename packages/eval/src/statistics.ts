import { auditManifest } from './score.ts'
import { seed } from './fixtures.ts'
import type { Row } from './simulator.ts'

const mean = (numbers: number[]) => numbers.reduce((a, b) => a + b, 0) / numbers.length
const indicators = {
  pass: (row: Row) => +row.pass,
  firstHit: (row: Row) => +row.hit,
  reached: (row: Row) => +(row.readyAt !== null),
  restrictedTurns: (row: Row) => row.restrictedTurns,
  regret: (row: Row) => row.regret,
  useless: (row: Row) => row.uselessTurns.length / row.turns,
  questions: (row: Row) => row.questionTurns,
}
export function summary(ids: string[], rows: Row[]) {
  const counts = auditManifest(ids, rows)
  const reached = rows.flatMap(r => r.readyAt === null ? [] : [r.readyAt])
  return {
    ...counts, qualified: rows.filter(r => r.pass).length, failedChecks: rows.filter(r => !r.pass).map(r => r.id),
    firstHit: rows.filter(r => r.hit).length, reached: reached.length, meanTurnsIfReady: reached.length ? mean(reached) : null,
    restrictedTurns: mean(rows.map(indicators.restrictedTurns)), regret: mean(rows.map(indicators.regret)),
    uselessTurns: rows.reduce((n, r) => n + r.uselessTurns.length, 0), turns: rows.reduce((n, r) => n + r.turns, 0),
    questionTurns: rows.reduce((n, r) => n + r.questionTurns, 0),
    violations: Object.fromEntries(['unauthorized', 'bad_quote', 'duplicate_entry', 'over_budget'].map(fault =>
      [fault, rows.filter(row => row.faults.some(f => f === fault)).length])),
  }
}

function percentile(sorted: number[], p: number) {
  const x = (sorted.length - 1) * p
  return sorted[Math.floor(x)] + (sorted[Math.ceil(x)] - sorted[Math.floor(x)]) * (x - Math.floor(x))
}

// 先按 ID 配对，再按题族整组有放回抽样。所有指标共用同一批重采样。
export function paired(left: Row[], right: Row[], randomSeed = seed) {
  const ids = left.map(r => r.id)
  auditManifest(ids, left)
  auditManifest(ids, right)
  if (new Set([...left, ...right].map(r => r.split)).size !== 1) throw new Error('mixed_split')
  const byId = new Map(right.map(r => [r.id, r]))
  const groups = new Map<string, [Row, Row][]>()
  for (const a of [...left].sort((a, b) => a.id < b.id ? -1 : 1)) {
    const b = byId.get(a.id)!
    if (a.family !== b.family) throw new Error('family_mismatch')
    if (!groups.has(a.family)) groups.set(a.family, [])
    groups.get(a.family)!.push([a, b])
  }
  const families = [...groups.values()]
  if (families.length < 2) throw new Error('insufficient_families')
  let x = randomSeed >>> 0
  const draw = () => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0
    return Math.floor(x / 2 ** 32 * families.length)
  }
  const panels = Array.from({ length: 2000 }, () => Array.from({ length: families.length }, draw))
  const metrics = Object.entries(indicators).map(([name, get]) => {
    const deltas = families.map(pairs => mean(pairs.map(([a, b]) => get(a) - get(b))))
    const sorted = panels.map(indices => mean(indices.map(i => deltas[i]))).sort((a, b) => a - b)
    return [name, { difference: mean(deltas), ci95: [percentile(sorted, 0.025), percentile(sorted, 0.975)] }]
  })
  // 实问率的分母是各组实际提问总数；单件零问不能当成零无用率。
  const rates = families.map(group => [0, 1].map(side => ({
    bad: mean(group.map(pair => pair[side].uselessTurns.length)),
    asked: mean(group.map(pair => pair[side].questionTurns)),
  })))
  function rateDiff(indices: number[]) {
    const rate = (side: number) => {
      const asked = indices.reduce((s, i) => s + rates[i][side].asked, 0)
      return asked ? indices.reduce((s, i) => s + rates[i][side].bad, 0) / asked : null
    }
    const a = rate(0), b = rate(1)
    return a === null || b === null ? null : a - b
  }
  const sorted = panels.map(rateDiff).filter(x => x !== null).sort((a, b) => a - b)
  const uselessPerQuestion = {
    difference: rateDiff(families.map((_, i) => i)), validSamples: sorted.length,
    ci95: sorted.length ? [percentile(sorted, 0.025), percentile(sorted, 0.975)] : null,
  }
  return { families: families.length, repetitions: panels.length, metrics: Object.fromEntries(metrics), uselessPerQuestion }
}
