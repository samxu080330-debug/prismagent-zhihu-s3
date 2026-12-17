import { AnnIndex, Dense, type IndexOptions, type Options } from './index.ts'
import { fromBlob, space, tieKey, time, uint } from '../types.ts'
import type { Scope, Snapshot } from '../types.ts'

export interface CacheOptions extends Omit<IndexOptions, 'buildGraph'>, Options {
  // Rebuild cooperatively on a later request. No idle timer or service.
  refreshMs?: number
  // Opt in only when every writer advances the scope revision in the same transaction.
  eligibility?: 'rows' | 'revision'
}
export interface CacheRow { key: string, source: string, embedding: Buffer, start: number, untilMs: number | null }
export interface CacheInput { rows: CacheRow[], nextStart: number | null }
interface Intervals { ends: Float64Array, ties: string[], nextStart: number }
export interface ReadyCache {
  scope: string
  index: string
  revision: number
  grant: number
  createdAt: number
  ids: Map<string, number>
  bySource: Map<string, number[]>
  ann: AnnIndex
  keys: string[]
  intervals?: Intervals
}

export function isCurrent(state: ReadyCache, s: Scope, snap: Snapshot) {
  return state.scope === space(s) && state.index === snap.index && state.grant === s.grant
}

// Only the rows eligible when the snapshot was built are present. No early activation
// on clock rollback, and no missed additions at the first future valid_from boundary.
export function permittedAt(state: ReadyCache, fresh: Snapshot, at: number) {
  const periods = state.intervals
  if (!periods || fresh.index !== state.index || fresh.revision !== state.revision ||
      time(at) < state.createdAt || at >= periods.nextStart) return undefined
  const ids = new Uint32Array(periods.ends.length)
  let n = 0
  for (let i = 0; i < periods.ends.length; i++) {
    if (at < periods.ends[i]) ids[n++] = i
  }
  return { ids: ids.subarray(0, n), ties: periods.ties }
}

// One scope per slot. IDs, optional validity metadata and vectors only. No original bodies.
export class VectorCache {
  private state?: ReadyCache
  private ticket = 0
  readonly options: CacheOptions
  readonly refreshMs: number
  constructor(opts: CacheOptions) {
    this.options = structuredClone(opts)
    this.refreshMs = uint(opts.refreshMs ?? 300_000)
  }
  read(s: Scope, snap: Snapshot) {
    if (this.state && isCurrent(this.state, s, snap)) return this.state
    return undefined
  }
  due(at: number) {
    return !this.state || time(at) - this.state.createdAt >= this.refreshMs
  }
  invalidate(index: string, source?: string) {
    if (this.state?.index !== index) return
    if (source === undefined) {
      this.state = undefined
      this.ticket++
      return
    }
    for (const i of this.state.bySource.get(source) ?? []) this.state.ann.mark(i)
  }
  async replace(s: Scope, snap: Snapshot, dimensions: number, at: number, load: () => Promise<CacheInput>,
    current: () => Promise<Snapshot | null>, progress?: (n: number) => void | Promise<void>) {
    const token = ++this.ticket, { rows, nextStart } = await load()
    const ids = new Map<string, number>(), keys: string[] = [], bySource = new Map<string, number[]>()
    const intervals: Intervals | undefined = this.options.eligibility === 'revision' ? {
      ends: new Float64Array(rows.length), ties: [], nextStart: nextStart === null ? Infinity : time(nextStart),
    } : undefined
    const data = new Float32Array(rows.length * dimensions)
    for (const [i, row] of rows.entries()) {
      if (ids.has(row.key)) throw Error('duplicate_chunk')
      ids.set(row.key, i)
      keys.push(row.key)
      const bucket = bySource.get(row.source) ?? []
      bucket.push(i)
      bySource.set(row.source, bucket)
      if (intervals) {
        intervals.ends[i] = row.untilMs === null ? Infinity : time(row.untilMs)
        intervals.ties.push(tieKey(row.source, uint(row.start, 0)))
      }
      data.set(fromBlob(row.embedding, dimensions), i * dimensions)
    }
    rows.length = 0
    const { format, strategy, M, efConstruction, seed } = this.options
    const ann = await AnnIndex.build(new Dense(data, dimensions), {
      ...(M === undefined ? {} : { M }), ...(seed === undefined ? {} : { seed }),
      ...(efConstruction === undefined ? {} : { efConstruction }), format, buildGraph: strategy !== 'exact',
    }, progress)
    // A writer in any process invalidates the whole pending build. A late build cannot replace a newer one.
    const latest = await current()
    if (this.ticket !== token || !latest || latest.revision !== snap.revision || latest.index !== snap.index) {
      throw Error('cache_rebuild_conflict')
    }
    this.state = { scope: space(s), index: snap.index, revision: snap.revision, grant: s.grant,
      createdAt: at, ids, keys, bySource, ann, intervals }
    return { count: ann.count, bytes: ann.bytes, format: ann.format, fingerprint: ann.graph?.fingerprint() }
  }
}
