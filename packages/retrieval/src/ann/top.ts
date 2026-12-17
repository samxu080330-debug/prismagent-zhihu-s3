import { uint } from '../types.ts'

export interface Neighbor { id: number, score: number }
export const bestFirst = (a: Neighbor, b: Neighbor) => b.score - a.score || a.id - b.id
export class Heap {
  private readonly order: number
  private readonly items: Neighbor[] = []
  constructor(first: 'best' | 'worst') { this.order = first === 'best' ? 1 : -1 }
  get size() { return this.items.length }
  get root() { return this.items[0] }
  sorted() { return this.items.slice().sort(bestFirst) }
  private before(a: Neighbor, b: Neighbor) { return this.order * bestFirst(a, b) < 0 }
  push(x: Neighbor) {
    const a = this.items
    let i = a.length
    while (i > 0) {
      const parent = (i - 1) >>> 1
      if (!this.before(x, a[parent])) break
      a[i] = a[parent]
      i = parent
    }
    a[i] = x
  }
  pop() {
    const a = this.items, head = a[0], tail = a.pop()!
    if (!a.length) return head
    let i = 0
    for (;;) {
      let child = 2 * i + 1
      if (child >= a.length) break
      if (child + 1 < a.length && this.before(a[child + 1], a[child])) child++
      if (!this.before(a[child], tail)) break
      a[i] = a[child]
      i = child
    }
    a[i] = tail
    return head
  }
}

export function scan(ids: ArrayLike<number>, score: (id: number) => number, k: number) {
  uint(k)
  const nearest = new Heap('worst')
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i], value = score(id)
    if (nearest.size === k) {
      const worst = nearest.root
      if (value < worst.score || (value === worst.score && id >= worst.id)) continue
      nearest.pop()
    }
    nearest.push({ id, score: value })
  }
  return nearest.sorted()
}

// The application supplies an authoritative allow-list. Absence is deny, including out-of-range IDs.
export class Allowed {
  readonly mask: Uint8Array
  readonly ids: Uint32Array
  constructor(size: number, ids: ArrayLike<number>, dead?: Uint8Array) {
    this.mask = new Uint8Array(uint(size, 0))
    if (dead && dead.length !== size) throw Error('wrong_tombstone_size')
    const filtered = new Uint32Array(Math.min(size, ids.length))
    let count = 0
    for (let j = 0; j < ids.length; j++) {
      const i = uint(ids[j], 0, size - 1)
      if (this.mask[i] || dead?.[i]) continue
      this.mask[i] = 1
      filtered[count++] = i
    }
    this.ids = filtered.subarray(0, count)
  }
  get size() { return this.ids.length }
}
