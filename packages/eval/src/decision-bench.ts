import { cpus } from 'node:os'
import { performance } from 'node:perf_hooks'
import { planDecision, type Problem } from '@prism/agent-core'

export function benchmark(samples = 41) {
  const rows = []
  const counters = { fallbacks: 0 }
  for (let k = 1; k <= 11; k++) {
    const problem: Problem = {
      base: [0.35, 0],
      criteria: Array.from({ length: k }, (_, i) => ({
        id: String(i), weight: (i + 1) * 2 / k / (k + 1), effects: [[0, -1], [0, 1]],
      })),
    }
    const measure = () => {
      const t = performance.now()
      const result = planDecision(problem, { ready: true, counters })
      return { ms: performance.now() - t, result }
    }
    const { ms: firstMs, result } = measure()
    for (let n = 0; n < 3; n++) measure()
    const times = Array.from({ length: samples }, () => measure().ms).sort((a, b) => a - b)
    const at = (p: number) => times[Math.ceil(times.length * p) - 1]
    rows.push({ k, strategy: result.strategy, states: result.states, beliefs: result.beliefs, memoBytes: result.memoBytes,
      firstMs, p50: at(0.5), p95: at(0.95), maxMs: at(1), samplesMs: times })
  }
  return { cpu: cpus()[0]?.model, version: process.version, samples, warmup: 3, fullHorizon: true,
    q: 0.8, refusal: 0.2, fallbacksIncludingWarmup: counters.fallbacks, rows }
}
if (import.meta.main) console.log(JSON.stringify(benchmark(), null, 2))
