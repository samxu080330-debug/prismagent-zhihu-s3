import { uint } from '../types.ts'
import { Hnsw, type Construction, type Traversal } from './hnsw.ts'
import { Allowed, scan, type Neighbor } from './top.ts'
import { compress, Dense, type Format, type Vectors } from './vectors.ts'
export { Dense, compress, popcount, type Format, type Vectors } from './vectors.ts'
export { Hnsw, defaults, randomSource, type Construction, type Traversal } from './hnsw.ts'
export { Allowed, scan, type Neighbor } from './top.ts'

export type Strategy = 'exact' | Traversal | 'auto'
export interface Rule { minimum: number, fraction: number, method: 'post' | 'graph' }
export interface Policy { rules: readonly Rule[] }
// Calibrated on 24 queries, held separate from the 96 benchmark queries. See the report.
export const measuredPolicy: Policy = { rules: [
  { minimum: 4000, fraction: 1, method: 'graph' },
  { minimum: 5000, fraction: 0.5, method: 'graph' },
  { minimum: 3000, fraction: 0.1, method: 'graph' },
] }
export const measuredEf = 160
export interface Options {
  strategy?: Strategy
  efSearch?: number
  factor?: number
  policy?: Policy
}
export interface IndexOptions extends Partial<Construction> {
  format?: Format
  buildGraph?: boolean
}

export function choose(policy: Policy, count: number, total: number): 'exact' | 'post' | 'graph' {
  if (!total || !count) return 'exact'
  const bucket = policy.rules.filter(r => count / total >= r.fraction).sort((a, b) => b.fraction - a.fraction)[0]
  return bucket && count >= bucket.minimum ? bucket.method : 'exact'
}

// Only a compressed index requires a second source of float32 values. Keep it separate
// so MySQL can fetch just the shortlist without retaining the entire dense matrix.
export class AnnIndex {
  private readonly data: Vectors
  readonly graph?: Hnsw
  readonly tombstones: Uint8Array
  constructor(data: Vectors, graph?: Hnsw) {
    if (graph && graph.count !== data.count) throw Error('graph_vector_mismatch')
    this.data = data
    this.graph = graph
    this.tombstones = new Uint8Array(data.count)
  }
  static async build(dense: Dense, options: IndexOptions = {}, progress?: (n: number) => void | Promise<void>) {
    const { format = 'float32', buildGraph = true, ...construction } = options
    const graph = buildGraph ? await Hnsw.build(dense, construction, progress) : undefined
    return new AnnIndex(compress(dense, format), graph)
  }
  get count() { return this.data.count }
  get format() { return this.data.format }
  get bytes() { return this.data.bytes + (this.graph?.bytes ?? 0) + this.tombstones.byteLength }
  mark(id: number) { this.tombstones[uint(id, 0, this.count - 1)] = 1 }

  shortlist(query: Float32Array, permitted: ArrayLike<number>, k: number, opts: Options = {}) {
    uint(k)
    const allowed = new Allowed(this.count, permitted, this.tombstones)
    const policy = opts.policy ?? measuredPolicy
    let method = opts.strategy ?? (this.graph ? 'auto' : 'exact')
    if (method === 'auto') method = choose(policy, allowed.size, this.count)
    if (method === 'pre' && allowed.size < Math.min(...policy.rules.map(r => r.minimum))) method = 'exact'
    if (method !== 'exact' && !this.graph) throw new Error('graph_not_built')
    const efSearch = uint(opts.efSearch ?? measuredEf)
    const score = this.data.score(query)
    const width = this.format === 'float32' ? k : uint(k * uint(opts.factor ?? 4))
    const rows = method === 'exact' ? scan(allowed.ids, score, width)
      : this.graph!.query(score, allowed, width, efSearch, method)
    return {
      method, available: allowed.size, rows: rows.filter(r => allowed.mask[r.id] && !this.tombstones[r.id]),
    }
  }

  search(query: Float32Array, permitted: ArrayLike<number>, k: number, opts: Options = {}, original?: Dense) {
    const shortlist = this.shortlist(query, permitted, k, opts)
    const rows = shortlist.rows
    if (this.format === 'float32') return { ...shortlist, candidates: rows.length }
    if (!original || original.count !== this.count || original.dimensions !== this.data.dimensions) {
      throw new Error('missing_originals')
    }
    const reranked: Neighbor[] = scan(rows.map(r => r.id), original.score(query), k)
    return { ...shortlist, rows: reranked, candidates: rows.length }
  }
}
