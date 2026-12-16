import { randomUUID } from 'node:crypto'
import { CHUNK_VERSION, prepare, type Indexed } from './chunk.ts'
import { bm25, byRank } from './rank.ts'
import { checkQuote, search } from './search.ts'
import { active, bind, dot, space, tieKey, time, validate } from './types.ts'
import type { Encoder, Hit, QueryOptions, Reader, Scope, Transient } from './types.ts'

export interface TemporaryIndex {
  put(src: Transient): Promise<void>
  invalidate(id: string): void
  search(scope: Scope, query: string, options?: QueryOptions): ReturnType<typeof search>
  quote(scope: Scope, hit: Hit, quote: string): ReturnType<typeof checkQuote>
}

// No storage handle, logging, file writes, or network provider. The caller supplies live grant status.
export async function withTemporaryIndex<T>(scope: Scope, encoder: Encoder, current: () => Scope | null,
  run: (index: TemporaryIndex) => Promise<T>, clock = Date.now): Promise<T> {
  const fixed = bind(scope), index = randomUUID()
  const rows = new Map<string, { src: Transient, chunks: Indexed[] }>()
  const blocked = new Set<string>()
  let closed = false, revision = 0
  function permitted(s: Scope) {
    if (closed) return false
    const now = current()
    return now && [s, now].every(ctx => space(ctx) === space(fixed) && ctx.grant === fixed.grant)
  }
  function allowed(s: Scope) {
    if (!permitted(s)) return []
    const at = time(clock())
    return [...rows.values()].filter(row => active(row.src, at)).flatMap(row => row.chunks)
  }
  const reader: Reader = {
    async snapshot(s) {
      return permitted(s) ? { index, revision, vectorVersion: encoder.version, chunkVersion: CHUNK_VERSION } : null
    },
    async keywords(s, snap, q) {
      if (snap.revision !== revision) return []
      const docs = allowed(s)
      const tie = new Map(docs.map(d => [d.key, tieKey(d.id, d.start)]))
      return bm25(q, docs, (a, b) => byRank({ ...a, tie: tie.get(a.key) }, { ...b, tie: tie.get(b.key) }))
        .map(r => ({ ...r, tie: tie.get(r.key) }))
    },
    async nearest(s, snap, v) {
      return snap.revision === revision
        ? allowed(s).map(row => ({ key: row.key, tie: tieKey(row.id, row.start),
          score: dot(row.vector, v) })).sort(byRank).slice(0, 20) : []
    },
    async resolve(s, generation, keys) {
      return generation === index ? allowed(s).filter(row => keys.includes(row.key)) : []
    },
  }
  const handle: TemporaryIndex = {
    async put(input) {
      const src = { ...input }
      if (src.kind !== 'web' && src.kind !== 'zhihu') throw new Error('temporary_only')
      validate(src)
      function ensureCurrent() {
        if (!permitted(fixed) || blocked.has(src.id)) throw new Error('source_unavailable')
        if ((rows.get(src.id)?.src.version ?? 0) >= src.version) throw new Error('stale_version')
      }
      ensureCurrent()
      const chunks = await prepare(src, encoder, index, CHUNK_VERSION)
      ensureCurrent()
      rows.set(src.id, { src, chunks })
      revision++
    },
    invalidate(id) { blocked.add(id); rows.delete(id); revision++ },
    search: (s, q, opts) => search(reader, s, encoder, q, opts),
    quote: (s, hit, q) => checkQuote(reader, s, hit, q),
  }
  try { return await run(handle) }
  finally { closed = true; rows.clear(); blocked.clear() }
}
