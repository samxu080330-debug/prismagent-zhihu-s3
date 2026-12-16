import { verifyQuote } from './chunk.ts'
import { fuse } from './rank.ts'
import { bind, keyOf, sha256, uint, unit, wellFormed } from './types.ts'
import type { Encoder, Fresh, Hit, QueryOptions, Ranked, Reader, Scope, SearchResult } from './types.ts'

// Recreate all evidence ranges from the rows the authority still permits, never from caller input.
function collect(path: Ranked[], rows: Fresh[], index: string, perSource: number) {
  const order = new Map(path.map((p, i) => [p.key, i]))
  const accepted = rows.filter(r => order.has(r.key) && r.index === index && r.start >= 0 &&
    r.start < r.end && r.end <= r.original.length && sha256(r.original) === r.hash &&
    r.key === keyOf(index, r.id, r.version, r.hash, r.start, r.end, r.chunkVersion, r.vectorVersion))
  accepted.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) || a.version - b.version || a.start - b.start)
  const windows: { hit: Hit, rank: number }[] = []
  for (const r of accepted) {
    const rank = order.get(r.key)!, last = windows.at(-1)
    if (last && last.hit.id === r.id && last.hit.version === r.version &&
      last.hit.hash === r.hash && last.hit.end > r.start) {
      last.hit.end = Math.max(last.hit.end, r.end)
      last.hit.text = r.original.slice(last.hit.start, last.hit.end)
      last.hit.keys.push(r.key)
      last.rank = Math.min(rank, last.rank)
      last.hit.score = path[last.rank].score
    } else {
      const { id, version, hash, start, end, chunkVersion, vectorVersion } = r
      windows.push({ rank, hit: {
        id, version, hash, start, end, chunkVersion, vectorVersion, index,
        keys: [r.key], text: r.original.slice(start, end), score: path[rank].score,
      } })
    }
  }
  const counts = new Map<string, number>()
  return windows.sort((a, b) => a.rank - b.rank).map(w => w.hit).filter(hit => {
    const n = (counts.get(hit.id) ?? 0) + 1
    counts.set(hit.id, n)
    return n <= perSource
  })
}

async function reorder(q: string, hits: Hit[], options: QueryOptions): Promise<SearchResult> {
  if (!options.rerank || !hits.length) return { hits, rerank: 'off' }
  const controller = new AbortController()
  const ms = uint(options.timeoutMs ?? 300, 1, 2_147_483_647)
  let timer: ReturnType<typeof setTimeout> | undefined
  const first = hits.slice(0, 5)
  const deadline = performance.now() + ms
  try {
    const timeout = new Promise<null>(resolve => {
      timer = setTimeout(() => { resolve(null); controller.abort() }, ms)
    })
    const logits = await Promise.race([
      timeout, options.rerank(q, first.map(h => h.text), controller.signal),
    ])
    if (!logits || performance.now() >= deadline) return { hits, rerank: 'timeout' }
    if (logits.length !== first.length || !first.every((_, i) => Number.isFinite(logits[i]))) {
      return { hits, rerank: 'error' }
    }
    const sorted = first.map((hit, i) => ({ hit, logit: logits[i] })).sort((a, b) => b.logit - a.logit)
    return { hits: [...sorted.map(a => a.hit), ...hits.slice(5)], rerank: 'applied' }
  } catch {
    return { hits, rerank: controller.signal.aborted ? 'timeout' : 'error' }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function sameWindow(a: Hit, b: Hit) {
  return a.id === b.id && a.version === b.version && a.hash === b.hash && a.index === b.index &&
    a.start === b.start && a.end === b.end && a.text === b.text &&
    a.keys.length === b.keys.length && a.keys.every((k, i) => k === b.keys[i])
}

export async function search(reader: Reader, scope: Scope, encoder: Encoder, q: string,
  options: QueryOptions = {}): Promise<SearchResult> {
  const s = bind(scope), opts = { ...options }
  if (!wellFormed(q) || !q.trim() || q.length > 4096) throw new Error('invalid_query')
  const limit = uint(opts.limit ?? 5, 1, 40), perSource = uint(opts.perSource ?? 2, 1, 40)
  const mode = opts.mode ?? 'rrf'
  if (!['keyword', 'vector', 'rrf'].includes(mode)) throw new Error('invalid_mode')
  const empty: SearchResult = { hits: [], rerank: 'off' }
  const snap = await reader.snapshot(s)
  if (!snap) return empty
  if (mode !== 'keyword' && snap.vectorVersion !== encoder.version) throw new Error('encoder_mismatch')
  const query = mode === 'keyword' ? null : unit(await encoder.query(q), encoder.dimensions)
  const [left, right] = await Promise.all([
    mode === 'vector' ? [] : reader.keywords(s, snap, q),
    query ? reader.nearest(s, snap, query) : [],
  ])
  const path = mode === 'rrf' ? fuse([left, right]) : (mode === 'keyword' ? left : right).slice(0, 20)
  if (!path.length) return empty
  const keys = path.map(p => p.key)
  const fresh = await reader.resolve(s, snap.index, keys)
  const initial = collect(path, fresh, snap.index, perSource)
  const sorted = await reorder(q, initial, opts)
  // Another writer may revoke, delete, expire or swap an index while inference is pending.
  // Always perform an independent last read. Never reuse a repeatable-read snapshot.
  if (!sorted.hits.length) return empty
  const checked = collect(path, await reader.resolve(s, snap.index, keys), snap.index, perSource)
  const hits = sorted.hits.flatMap(h => checked.filter(c => sameWindow(h, c))).slice(0, limit)
  return { hits, rerank: sorted.rerank }
}

export async function checkQuote(reader: Reader, scope: Scope, candidate: Hit, quote: string) {
  const hit = structuredClone(candidate)
  if (!hit.keys.length || hit.keys.length > 40) throw new Error('source_unavailable')
  const fresh = await reader.resolve(bind(scope), hit.index, hit.keys)
  const [current] = collect(hit.keys.map(key => ({ key, score: 0 })), fresh, hit.index, 1)
  if (!current || !sameWindow(hit, current)) throw new Error('source_unavailable')
  return verifyQuote(fresh[0].original, current, quote)
}
