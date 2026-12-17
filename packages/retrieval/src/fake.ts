import { createHash } from 'node:crypto'
import type { Encoder } from './types.ts'

// Stable, offline bigram hashing. It is a contract fixture, never a quality baseline.
export function fakeEncoder(dimensions = 64): Encoder {
  function encode(s: string) {
    const v = new Float32Array(dimensions)
    const chars = Array.from('^' + s + '$')
    for (let i = 1; i < chars.length; i++) {
      const h = createHash('sha256').update(chars[i - 1] + chars[i]).digest()
      v[h.readUInt32LE() % dimensions]++
    }
    const norm = Math.sqrt(v.reduce((n, x) => n + x * x, 0))
    return v.map(x => x / norm)
  }
  return {
    dimensions, version: 'fake-bigram-v1-' + dimensions,
    async documents(texts) { return texts.map(encode) },
    async query(text) { return encode(text) },
  }
}
