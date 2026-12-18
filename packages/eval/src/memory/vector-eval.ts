import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createMemoryRanker } from '../../../memory/src/index.ts'
import { onnxEncoder } from '../../../retrieval/src/index.ts'
import { blind, HOLDOUT_V2_SHA256, load, loadHoldoutV2, splits, type Person } from './corpus.ts'
import { run } from './replay.ts'
import { enforce, join as pair, metrics, type Sample } from './score.ts'

export const VECTOR_ARMS = ['memory-keyword', 'memory-vector', 'memory-rrf', 'file', 'memory-bm25'] as const
export type VectorArm = typeof VECTOR_ARMS[number]
export type DatasetName = 'holdout-v2' | 'orig-120' | 'orig-holdout'

function loadDataset(name: DatasetName): Person[] {
  if (name === 'holdout-v2') return loadHoldoutV2()
  if (name === 'orig-holdout') return load('holdout')
  return splits.flatMap(s => load(s))
}

function quantile(values: number[], p: number): number {
  assert.ok(values.length > 0)
  const sorted = [...values].sort((a, b) => a - b)
  const pos = p * (sorted.length - 1)
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo)
}

function mulberry32(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export interface WorkerPayload {
  dataset: DatasetName
  arm: VectorArm
  runAt: string
  metrics: ReturnType<typeof metrics>
  latencyMs: { p50: number, p95: number, mean: number, count: number }
  memoryMiB: { peakRss: number, endRss: number }
  encoderVersion: string | null
  samples: Sample[]
}

async function runWorker(dataset: DatasetName, arm: VectorArm, threads: number): Promise<WorkerPayload> {
  const people = loadDataset(dataset)
  const timelines = people.map(blind)
  const dir = mkdtempSync(join(tmpdir(), 'prism-mem-vec-'))
  const needsModel = arm === 'memory-vector' || arm === 'memory-rrf'
  const handle = needsModel ? await onnxEncoder({ threads }) : null
  const dummyEncoder = {
    version: 'lexical-only',
    dimensions: 1,
    query: async () => new Float32Array([1]),
    documents: async (t: string[]) => t.map(() => new Float32Array([1])),
  }

  try {
    if (handle) {
      // Warm up ONNX session before timing queries
      for (let i = 0; i < 3; i++) {
        await handle.encoder.query('预热查询')
        await handle.encoder.documents(['预热文档内容'])
      }
    }
    const latencies: number[] = []
    const samples: Sample[] = []
    for (const [index, p] of timelines.entries()) {
      const twin = timelines.find(t => t.owner === p.twin)!
      let output
      if (arm === 'file') {
        output = await run('file', p, twin, dir, { onQueryMs: ms => latencies.push(ms) })
      } else if (arm === 'memory-keyword') {
        output = await run('memory', p, twin, dir, { onQueryMs: ms => latencies.push(ms) })
      } else {
        const mode = arm === 'memory-vector' ? 'vector' : arm === 'memory-rrf' ? 'rrf' : 'lexical'
        const ranker = createMemoryRanker(handle ? handle.encoder : dummyEncoder, { mode })
        output = await run('memory', p, twin, dir, {
          ranker: ranker.rank,
          invalidate: ranker.invalidate,
          onQueryMs: ms => latencies.push(ms),
        })
      }
      samples.push(pair(people[index], output))
    }
    const result = metrics(samples)
    enforce(result)
    if (arm !== 'file') assert.equal(result.visibilityErrors, 0, '双时间与授权可见集合错误')
    const mean = latencies.reduce((a, b) => a + b, 0) / latencies.length
    return {
      dataset,
      arm,
      runAt: new Date().toISOString(),
      metrics: result,
      latencyMs: {
        p50: +quantile(latencies, 0.5).toFixed(3),
        p95: +quantile(latencies, 0.95).toFixed(3),
        mean: +mean.toFixed(3),
        count: latencies.length,
      },
      memoryMiB: {
        peakRss: +(process.resourceUsage().maxRSS / 1024).toFixed(2),
        endRss: +(process.memoryUsage().rss / 1048576).toFixed(2),
      },
      encoderVersion: handle?.encoder.version ?? null,
      samples,
    }
  } finally {
    await handle?.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

type MetricKey = 'recall3' | 'refusalF1' | 'provenance' | 'wrongTime'
const METRIC_KEYS: readonly MetricKey[] = ['recall3', 'refusalF1', 'provenance', 'wrongTime']

function pairedBootstrap(byArm: Record<VectorArm, Sample[]>, resamples = 2000, seed = 20261218) {
  const n = byArm['memory-keyword'].length
  const rand = mulberry32(seed)
  const draws: number[][] = Array.from({ length: resamples }, () =>
    Array.from({ length: n }, () => Math.floor(rand() * n)),
  )

  const boot: Record<VectorArm, Record<MetricKey, number[]>> = Object.fromEntries(
    VECTOR_ARMS.map(arm => [arm, { recall3: [], refusalF1: [], provenance: [], wrongTime: [] }]),
  ) as Record<VectorArm, Record<MetricKey, number[]>>

  for (const idx of draws) {
    for (const arm of VECTOR_ARMS) {
      const m = metrics(idx.map(i => byArm[arm][i]))
      for (const k of METRIC_KEYS) boot[arm][k].push(m[k])
    }
  }

  const ci95 = (xs: number[]) => [
    +quantile(xs, 0.025).toFixed(4),
    +quantile(xs, 0.975).toFixed(4),
  ] as [number, number]

  const armCi = Object.fromEntries(VECTOR_ARMS.map(arm => [
    arm,
    Object.fromEntries(METRIC_KEYS.map(k => [k, ci95(boot[arm][k])])),
  ]))

  const pairs: [VectorArm, VectorArm][] = [
    ['memory-rrf', 'memory-keyword'],
    ['memory-vector', 'memory-keyword'],
    ['memory-rrf', 'file'],
    ['memory-rrf', 'memory-vector'],
    ['memory-rrf', 'memory-bm25'],
    ['memory-bm25', 'memory-keyword'],
  ]
  const diffs = Object.fromEntries(pairs.map(([a, b]) => {
    const pointA = metrics(byArm[a])
    const pointB = metrics(byArm[b])
    return [`${a}_minus_${b}`, Object.fromEntries(METRIC_KEYS.map(k => {
      const delta = boot[a][k].map((v, i) => v - boot[b][k][i])
      return [k, { point: +(pointA[k] - pointB[k]).toFixed(4), ci95: ci95(delta) }]
    }))]
  }))

  return { resamples, seed, users: n, armCi, diffs }
}

if (import.meta.main) {
  const self = fileURLToPath(import.meta.url)
  const workerMode = process.argv.includes('--worker')
  const threads = Number(process.argv.find(a => a.startsWith('--threads='))?.slice('--threads='.length) ?? '2')

  if (workerMode) {
    const dataset = (process.argv.find(a => a.startsWith('--dataset='))?.slice('--dataset='.length) ?? 'holdout-v2') as DatasetName
    const arm = (process.argv.find(a => a.startsWith('--arm='))?.slice('--arm='.length) ?? 'memory-keyword') as VectorArm
    const payload = await runWorker(dataset, arm, threads)
    process.stdout.write(JSON.stringify(payload) + '\n')
  } else {
    const outArg = process.argv.find(a => a.startsWith('--out='))?.slice('--out='.length)
    const datasets: DatasetName[] = ['holdout-v2', 'orig-120', 'orig-holdout']
    const report: Record<string, unknown> = {
      holdoutV2Sha256: HOLDOUT_V2_SHA256,
      threads,
      generatedAt: new Date().toISOString(),
      datasets: {},
    }
    const datasetReports: Record<string, unknown> = {}
    for (const ds of datasets) {
      const armsOut: Record<string, Omit<WorkerPayload, 'samples'>> = {}
      const samplesByArm = {} as Record<VectorArm, Sample[]>
      for (const arm of VECTOR_ARMS) {
        const raw = execFileSync(process.execPath, [self, '--worker', `--dataset=${ds}`, `--arm=${arm}`, `--threads=${threads}`], {
          encoding: 'utf8',
          maxBuffer: 64 * 1024 * 1024,
        })
        const parsed = JSON.parse(raw) as WorkerPayload
        const { samples, ...summary } = parsed
        armsOut[arm] = summary
        samplesByArm[arm] = samples
      }
      const bootstrap = pairedBootstrap(samplesByArm, 2000, 20261218)
      datasetReports[ds] = { arms: armsOut, bootstrap }
    }
    report.datasets = datasetReports
    const text = JSON.stringify(report, null, 2) + '\n'
    if (outArg) {
      const target = resolve(outArg)
      mkdirSync(resolve(target, '..'), { recursive: true })
      writeFileSync(target, text, 'utf8')
    }
    process.stdout.write(text)
  }
}
