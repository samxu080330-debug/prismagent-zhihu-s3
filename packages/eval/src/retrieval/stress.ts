import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  AnnIndex, compress, defaults, Hnsw, scan, type Format, type Options, type Strategy,
} from '../../../retrieval/src/ann/index.ts'
import { calibrationSize, deadIds, fractions, loadCorpus, machine, masks, permutation } from './bench-data.ts'
import { mean, quantile, recall } from './metrics.ts'

export interface Trial {
  query: number
  truth: number[]
  ids: number[]
  ms: number
  route: string
  violations: number
  revoked: number
}

export function summarize(rows: Trial[]) {
  const elapsed = rows.map(r => r.ms)
  return {
    n: rows.length, recall10: mean(rows.map(r => recall(r.ids, r.truth, 10))),
    p50Ms: quantile(elapsed, 0.5), p95Ms: quantile(elapsed, 0.95),
    deniedHits: rows.reduce((s, r) => s + r.violations, 0), revokedHits: rows.reduce((s, r) => s + r.revoked, 0),
    routes: [...new Set(rows.map(r => r.route))],
  }
}

export async function measure(dir: string, count: number, profile: 'normal' | 'single') {
  const { data, queries, meta } = loadCorpus(dir, count)
  const calibration = JSON.parse(readFileSync(join(dir, 'calibration.json'), 'utf8'))
  const { policy, efSearch } = calibration.chosen
  const baseline = calibration.bySize.find((r: { count: number }) => r.count === count)
  if (!baseline || baseline.vectorHash !== meta.vectorHash) throw Error('wrong_calibration')
  const startGraph = performance.now()
  const graph = await Hnsw.build(data)
  const buildMs = performance.now() - startGraph, fingerprint = graph.fingerprint()
  if (fingerprint !== baseline.fingerprint) throw Error('non_reproducible_graph')
  const start8 = performance.now(), int8 = compress(data, 'int8'), int8Ms = performance.now() - start8
  const start1 = performance.now(), binary = compress(data, 'binary'), binaryMs = performance.now() - start1
  const raw = new AnnIndex(data), hnsw = new AnnIndex(data, graph)
  const scalar = new AnnIndex(int8), bits = new AnnIndex(binary), mixed = new AnnIndex(int8, graph)
  const variants: { name: string, index: AnnIndex, opts: Options }[] = []
  function add(name: string, index: AnnIndex, strategy: Strategy, factor = 1) {
    variants.push({ name, index, opts: { strategy, factor, policy, efSearch } })
  }
  add('exact', raw, 'exact')
  add('post', hnsw, 'post')
  add('pre', hnsw, 'pre')
  add('graph', hnsw, 'graph')
  add('auto', hnsw, 'auto')
  for (const factor of [1, 4]) add('int8x' + factor, scalar, 'exact', factor)
  for (const factor of [1, 4, 16]) add('binaryx' + factor, bits, 'exact', factor)
  add('graph-int8x4', mixed, 'graph', 4)
  const revoked = deadIds(count), dead = new Uint8Array(count)
  const groups = []
  const build: Record<Format, number> = { float32: 0, int8: int8Ms, binary: binaryMs }
  for (const revokedPhase of [false, true]) {
    if (revokedPhase) {
      for (const i of revoked) dead[i] = 1
      for (const index of new Set(variants.map(v => v.index))) for (const i of revoked) index.mark(i)
    }
    for (const portion of fractions(count)) {
      const sets = masks(count, portion) // stale allow-lists intentionally include the revoked nodes
      const masksById = sets.map(ids => {
        const mask = new Uint8Array(count)
        for (const i of ids) mask[i] = 1
        return mask
      })
      const filtered = sets.map(ids => ids.filter(i => !dead[i]))
      const records: Trial[][] = variants.map(() => [])
      const reps = revokedPhase ? 24 : queries.count - calibrationSize
      const warmup = revokedPhase ? 1 : 4
      let staleControl = 0
      for (let i = -warmup; i < reps; i++) {
        const qid = calibrationSize + i
        const q = queries.row(qid), maskNo = qid % sets.length
        const truth = scan(filtered[maskNo], data.score(q), 10).map(r => r.id)
        if (revokedPhase && i >= 0) {
          staleControl += scan(sets[maskNo], data.score(q), 10).filter(r => dead[r.id]).length
        }
        for (const a of permutation(variants.length, 6623211 + qid * 109)) {
          const { index, opts } = variants[a]
          const start = performance.now()
          const result = index.search(q, sets[maskNo], 10, opts, data)
          const ms = performance.now() - start
          if (i < 0) continue
          const ids = result.rows.map(r => r.id)
          if (new Set(ids).size !== ids.length || ids.length > 10) throw Error('duplicate_or_excess')
          records[a].push({ query: qid, truth, ids, ms, route: result.method,
            violations: ids.filter(id => !masksById[maskNo][id]).length, revoked: ids.filter(id => dead[id]).length })
        }
      }
      for (const [a, { name, index, opts }] of variants.entries()) {
        const rows = records[a], summary = summarize(rows)
        groups.push({ count, fraction: portion, inputAllowed: sets[0].length,
          meanAllowed: mean(filtered.map(v => v.length)), revokedPhase, staleControl,
          name, format: index.format, factor: opts.factor, bytes: index.bytes,
          buildMs: build[index.format] + (index.graph ? buildMs : 0), ...summary, rows })
      }
      console.error(profile, count, portion, revokedPhase ? 'revoked' : 'live', performance.now().toFixed(0))
    }
  }
  return {
    profile, count, defaults, efSearch, policy, fingerprint, buildMs, height: graph.height, graphBytes: graph.bytes,
    int8Ms, binaryMs, bytes: { float32: data.bytes, int8: int8.bytes, binary: binary.bytes },
    peakRSS: process.resourceUsage().maxRSS * 1024, machine: machine(), digest: meta.vectorHash, groups,
  }
}

if (import.meta.main) {
  const [dir, count, profile, flag] = process.argv.slice(2)
  if (flag !== '--manual' || !['normal', 'single'].includes(profile)) throw Error('manual_only')
  if (profile === 'single' && !process.execArgv.includes('--single-threaded')) throw Error('not_single')
  const result = await measure(dir, Number(count), profile as 'normal' | 'single')
  writeFileSync(join(dir, profile + '-' + count + '.json'), JSON.stringify(result))
  if (result.groups.some(g => g.deniedHits || g.revokedHits ||
      (g.name === 'exact' && g.recall10 !== 1) || (g.revokedPhase && !g.staleControl))) {
    throw Error('invalid_bench_or_forbidden_result')
  }
  console.log(profile, result.count, result.fingerprint, result.buildMs, result.peakRSS)
}
