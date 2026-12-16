import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { AnnIndex, defaults, Hnsw, scan, type Strategy, type Policy } from '../../../retrieval/src/ann/index.ts'
import { calibrationSize, fractions, loadCorpus, machine, masks, sizes } from './bench-data.ts'
import { mean, quantile, recall } from './metrics.ts'

const efValues = [40, 80, 160]
const contenders = ['post', 'graph'] as const
const acceptance = { recall: 0.95, p95Ratio: 0.8 }
interface Trial {
  count: number
  fraction: number
  k: number
  strategy: Strategy
  ef: number
  p95: number
  p50: number
  recall: number
}

async function bench(dir: string, count: number) {
  const { data, queries, meta } = loadCorpus(dir, count)
  const start = performance.now()
  const graph = await Hnsw.build(data)
  const buildMs = performance.now() - start
  const index = new AnnIndex(data, graph)
  const trials: Trial[] = []
  for (const fraction of fractions(count)) {
    const permissions = masks(count, fraction)
    for (const k of [10, 20]) {
      const truth = Array.from({ length: calibrationSize }, (_, i) =>
        scan(permissions[i % 12], data.score(queries.row(i)), k).map(r => r.id))
      for (const strategy of ['exact', ...contenders] as const) {
        for (const ef of strategy === 'exact' ? [0] : efValues) {
          const ms = [], hits = []
          for (let i = -3; i < calibrationSize; i++) {
            const j = Math.max(0, i), q = queries.row(j), ids = permissions[j % 12]
            const t = performance.now()
            const rows = index.search(q, ids, k, { strategy, efSearch: ef || 80 }).rows
            const elapsed = performance.now() - t
            if (i < 0) continue
            ms.push(elapsed)
            hits.push(recall(rows.map(r => r.id), truth[i], k))
          }
          trials.push({ count, fraction, k, strategy, ef, p95: quantile(ms, 0.95),
            p50: quantile(ms, 0.5), recall: mean(hits) })
        }
      }
    }
  }
  return { count, buildMs, fingerprint: graph.fingerprint(), trials, vectorHash: meta.vectorHash }
}

export function learn(trials: Trial[]) {
  const groups = trials.filter(t => t.strategy === 'exact')
  if (!groups.length) throw Error('empty_calibration')
  // Select one common ef and only admit observed count/selectivity combinations for which
  // BOTH k values meet the recall and P95 requirements. No test queries enter selection.
  const choices = efValues.map(ef => {
    const policy: Policy = { rules: [] }
    const rules: Policy['rules'][number][] = []
    let wins = 0, saving = 0
    for (const fraction of [...new Set(groups.map(t => t.fraction))].sort((a, b) => b - a)) {
      const buckets = groups.filter(t => t.k === 10 && t.fraction === fraction).sort((a, b) => a.count - b.count)
      const candidate = contenders.map(method => {
        const pass = buckets.map(base => {
          const rows = trials.filter(t => t.count === base.count && t.fraction === fraction)
          const scores = rows.filter(t => t.strategy === method && t.ef === ef)
          const ratios = scores.map(t => t.p95 / rows.find(x => x.strategy === 'exact' && x.k === t.k)!.p95)
          return { base, ok: scores.length === 2 && scores.every(t => t.recall >= acceptance.recall)
            && ratios.every(r => r <= acceptance.p95Ratio), saved: mean(ratios.map(r => 1 - r)) }
        })
        const first = pass.findIndex((_, i) => pass.slice(i).every(r => r.ok))
        const accepted = first === -1 ? [] : pass.slice(first)
        return { method, accepted, score: accepted.reduce((s, x) => s + x.saved, 0) }
      }).sort((a, b) => b.accepted.length - a.accepted.length || b.score - a.score)[0]
      if (!candidate.accepted.length) continue
      const minimum = Math.round(candidate.accepted[0].base.count * fraction)
      rules.push({ minimum, fraction, method: candidate.method })
      wins += candidate.accepted.length
      saving += candidate.score
    }
    return { policy: { ...policy, rules }, efSearch: ef, wins, saving }
  })
  return { chosen: [...choices].sort((a, b) => b.wins - a.wins || b.saving - a.saving)[0], choices }
}

if (import.meta.main) {
  const dir = process.argv[2]
  if (!dir || !process.argv.includes('--manual')) throw Error('manual_only')
  const bySize = []
  for (const count of sizes) {
    const row = await bench(dir, count)
    bySize.push(row)
    writeFileSync(join(dir, 'calibration-' + count + '.json'), JSON.stringify(row, null, 2))
    console.error('calibration', count, row.buildMs.toFixed(1), row.fingerprint)
  }
  const result = learn(bySize.flatMap(g => g.trials))
  writeFileSync(join(dir, 'calibration.json'), JSON.stringify({
    machine: machine(), defaults, acceptance, queries: [0, calibrationSize], ...result, bySize,
  }, null, 2))
  console.log(JSON.stringify(result.chosen))
}
