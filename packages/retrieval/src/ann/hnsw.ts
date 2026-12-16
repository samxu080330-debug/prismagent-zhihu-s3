import { createHash } from 'node:crypto'
import { setImmediate as yieldTurn } from 'node:timers/promises'
import { uint } from '../types.ts'
import { Allowed, bestFirst, Heap, type Neighbor } from './top.ts'
import type { Dense } from './vectors.ts'

export interface Construction { M: number, efConstruction: number, seed: number }
export const defaults: Construction = { M: 12, efConstruction: 80, seed: 12160091 }
export type Traversal = 'post' | 'pre' | 'graph'

export function randomSource(seed: number) {
  let state = uint(seed)
  return () => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return (state >>> 0) / 4294967296
  }
}

export interface Layout {
  M: number
  levels: Uint8Array
  offsets: Uint32Array
  links: Int32Array
  entry: number
  height: number
}

// Nodes on layer 0 have 2M slots, nodes above it have M per layer. No object per edge.
function allocate(count: number, config: Construction): Layout {
  const { M, efConstruction, seed } = config
  uint(M, 2, 128)
  uint(efConstruction, M, 1_000_000)
  const rand = randomSource(seed)
  const levels = new Uint8Array(count), offsets = new Uint32Array(count + 1)
  for (let i = 0; i < count; i++) {
    levels[i] = Math.min(31, Math.floor(-Math.log(rand()) / Math.log(M)))
    offsets[i + 1] = uint(offsets[i] + (levels[i] + 2) * M)
  }
  const links = new Int32Array(offsets[count]).fill(-1)
  return { levels, offsets, links, entry: -1, height: -1, M }
}

export class Hnsw {
  private readonly g: Layout
  private readonly visited: Uint32Array
  private epoch = 0

  private constructor(g: Layout) {
    this.g = g
    this.visited = new Uint32Array(g.levels.length)
  }
  get count() { return this.g.levels.length }
  get bytes() { return this.visited.byteLength + this.g.links.byteLength +
    this.g.levels.byteLength + this.g.offsets.byteLength }
  get height() { return this.g.height }
  fingerprint() {
    const g = this.g
    return createHash('sha256').update(JSON.stringify([g.M, g.entry, g.height]))
      .update(g.levels).update(g.offsets).update(g.links).digest('hex')
  }

  static async build(data: Dense, options: Partial<Construction> = {},
    progress?: (inserted: number) => void | Promise<void>) {
    const cfg = { ...defaults, ...options }
    const graph = new Hnsw(allocate(data.count, cfg))
    // Distances used only to prune reciprocal links. Not retained by the query graph.
    const weights = new Float32Array(graph.g.links.length)
    for (let i = 0; i < data.count; i++) {
      graph.insert(data, i, cfg.efConstruction, weights)
      if ((i + 1) % 128 === 0 || i === data.count - 1) {
        if (progress) await progress(i + 1)
        await yieldTurn()
      }
    }
    return graph
  }

  private base(id: number, level: number) {
    return this.g.offsets[id] + (level === 0 ? 0 : (level + 1) * this.g.M)
  }
  private capacity(level: number) { return this.g.M * (level === 0 ? 2 : 1) }

  private greedy(entry: number, score: (id: number) => number, bottom: number) {
    const { height, links } = this.g
    let id = entry, best = score(id)
    for (let layer = height; layer > bottom; layer--) {
      let prev
      do {
        prev = id
        const start = this.base(id, layer), end = start + this.capacity(layer)
        for (let p = start; p < end; p++) {
          const next = links[p]
          if (next < 0) break
          const value = score(next)
          if (value > best || (value === best && next < id)) { id = next; best = value }
        }
      } while (id !== prev)
    }
    return id
  }

  private layer(entry: number, level: number, ef: number, score: (id: number) => number,
    allowed?: Allowed, expand = false) {
    const { links, M } = this.g, limit = this.capacity(level)
    const visited = this.visited
    if (++this.epoch >= 0xffffffff) { visited.fill(0); this.epoch = 1 }
    const mark = this.epoch
    const queue = new Heap('best'), nearest = new Heap('worst')
    function visit(id: number) {
      if (visited[id] === mark || (allowed && !allowed.mask[id])) return
      visited[id] = mark
      const value = score(id)
      if (nearest.size >= ef) {
        const worst = nearest.root
        if (value < worst.score || (value === worst.score && id >= worst.id)) return
        nearest.pop()
      }
      const point = { id, score: value }
      queue.push(point)
      nearest.push(point)
    }
    visit(entry)
    if (allowed) {
      // A deterministic set of legal seeds prevents an excluded entry from exhausting the queue.
      const seeds = Math.min(allowed.size, M)
      for (let i = 0; i < seeds; i++) visit(allowed.ids[Math.floor(i * allowed.size / seeds)])
    }
    const examine = (id: number) => {
      const start = this.base(id, level), end = start + limit
      let eligible = 0
      for (let p = start; p < end; p++) {
        const next = links[p]
        if (next === -1) break
        if (!allowed || allowed.mask[next]) { visit(next); eligible++ }
      }
      // ACORN-1-inspired bottom-layer expansion. Explore through rejected bridges by ID,
      // with no emission or scoring of those bridge nodes. Do not materialize the 2-hop set.
      if (expand && allowed && eligible < M) {
        for (let p = start; p < end; p++) {
          const via = links[p]
          if (via === -1) break
          if (allowed.mask[via]) continue
          const nextStart = this.base(via, level)
          for (let t = nextStart; t < nextStart + limit; t++) {
            const candidate = links[t]
            if (candidate === -1) break
            if (allowed.mask[candidate]) visit(candidate)
          }
        }
      }
    }
    if (expand && allowed && !allowed.mask[entry]) examine(entry)
    while (queue.size) {
      const pivot = queue.pop()
      if (nearest.size >= ef && bestFirst(pivot, nearest.root) > 0) break
      examine(pivot.id)
    }
    return nearest.sorted()
  }

  private connect(from: number, to: number, layer: number, value: number, weights: Float32Array) {
    const { links } = this.g
    const start = this.base(from, layer), stop = start + this.capacity(layer)
    let slot = start
    for (let p = start; p < stop; p++) {
      if (links[p] === -1) { slot = p; break }
      if (weights[p] < weights[slot] || (weights[p] === weights[slot] && links[p] > links[slot])) slot = p
    }
    if (links[slot] !== -1 && value <= weights[slot]) return
    links[slot] = to
    weights[slot] = value
  }

  private insert(data: Dense, id: number, ef: number, weights: Float32Array) {
    const g = this.g, level = g.levels[id]
    if (!id) { g.height = level; g.entry = id; return }
    const score = data.score(data.row(id))
    let entry = this.greedy(g.entry, score, level)
    for (let layer = Math.min(level, g.height); layer >= 0; layer--) {
      const candidates = this.layer(entry, layer, ef, score)
      // Relative-neighborhood heuristic. Keep diverse directions first, then fill unused slots.
      const chosen: Neighbor[] = [], fallback: Neighbor[] = []
      for (const other of candidates) {
        let diverse = true
        for (const kept of chosen) {
          if (data.similarity(other.id, kept.id) > other.score) { diverse = false; break }
        }
        if (diverse) chosen.push(other)
        else fallback.push(other)
        if (chosen.length === g.M) break
      }
      if (chosen.length < g.M) chosen.push(...fallback.slice(0, g.M - chosen.length))
      for (const neighbor of chosen) {
        this.connect(id, neighbor.id, layer, neighbor.score, weights)
        this.connect(neighbor.id, id, layer, neighbor.score, weights)
      }
      entry = candidates[0].id
    }
    if (level > g.height) { g.height = level; g.entry = id }
  }

  query(score: (id: number) => number, allowed: Allowed, k: number, efSearch: number, mode: Traversal) {
    uint(efSearch)
    uint(k)
    if (allowed.mask.length !== this.count) throw new Error('wrong_filter')
    if (!allowed.size || !this.count) return []
    const entry = this.greedy(this.g.entry, score, 0)
    const ef = Math.max(efSearch, k)
    if (mode === 'post') {
      const keep = allowed.size / this.count
      const enlarged = Math.min(this.count, Math.ceil(Math.max(ef / Math.sqrt(keep), 2 * k / keep)))
      return this.layer(entry, 0, enlarged, score).filter(p => allowed.mask[p.id]).slice(0, k)
    }
    if (mode !== 'pre' && mode !== 'graph') throw Error('unknown_traversal')
    return this.layer(entry, 0, ef, score, allowed, mode === 'graph').slice(0, k)
  }
}
