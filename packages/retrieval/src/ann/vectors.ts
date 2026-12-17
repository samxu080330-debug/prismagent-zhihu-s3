import { uint, unit } from '../types.ts'

export type Format = 'float32' | 'int8' | 'binary'
export interface Vectors {
  readonly count: number
  readonly dimensions: number
  readonly bytes: number
  readonly format: Format
  score(query: Float32Array): (id: number) => number
}

function inner(a: Float32Array | Int8Array, i: number, b: Float32Array | Int8Array, j: number, d: number) {
  let x = 0, y = 0, z = 0, w = 0
  const stop = i + d
  for (; i + 3 < stop; i += 4, j += 4) {
    x += a[i] * b[j]
    y += a[i + 1] * b[j + 1]
    z += a[i + 2] * b[j + 2]
    w += a[i + 3] * b[j + 3]
  }
  for (; i < stop; i++, j++) x += a[i] * b[j]
  return x + y + z + w
}

export class Dense implements Vectors {
  readonly values: Float32Array
  readonly count: number
  readonly dimensions: number
  readonly bytes: number
  readonly format = 'float32'

  constructor(values: Float32Array, dimensions: number) {
    this.dimensions = uint(dimensions)
    this.count = uint(values.length / this.dimensions, 0)
    this.values = values
    this.bytes = values.byteLength
    for (let i = 0; i < this.count; i++) unit(this.row(i), dimensions)
  }
  row(i: number) {
    uint(i, 0, this.count - 1)
    return this.values.subarray(i * this.dimensions, (i + 1) * this.dimensions)
  }
  score(query: Float32Array) {
    const d = this.dimensions, data = this.values
    unit(query, d)
    return (i: number) => inner(data, i * d, query, 0, d)
  }
  similarity(i: number, j: number) {
    const d = this.dimensions
    return inner(this.values, i * d, this.values, j * d, d)
  }
}

function quantize(x: Float32Array, out: Int8Array, offset: number) {
  let peak = 0
  for (let j = 0; j < x.length; j++) peak = Math.max(peak, Math.abs(x[j]))
  const scale = peak / 127 || 1
  for (let j = 0; j < x.length; j++) out[offset + j] = Math.round(x[j] / scale)
  return scale
}

export function popcount(word: number) {
  word -= (word >>> 1) & 0x55555555
  word = (word & 0x33333333) + ((word >>> 2) & 0x33333333)
  return Math.imul((word + (word >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24
}
function signs(row: Float32Array, out: Uint32Array, start: number) {
  for (let j = 0; j < row.length; j++) {
    if (row[j] >= 0) out[start + (j >>> 5)] |= 1 << (j & 31)
  }
}

// Factory scopes keep the full-precision corpus out of the compressed scorer's closure.
function int8Store(values: Int8Array, scales: Float32Array, d: number): Vectors {
  return {
    dimensions: d, count: scales.length, bytes: values.byteLength + scales.byteLength, format: 'int8',
    score(query) {
      const q = new Int8Array(d), scale = quantize(unit(query, d), q, 0)
      return i => inner(values, i * d, q, 0, d) * scales[i] * scale
    },
  }
}

function binaryStore(bits: Uint32Array, d: number, words: number): Vectors {
  return {
    dimensions: d, count: bits.length / words, bytes: bits.byteLength, format: 'binary',
    score(query) {
      const q = new Uint32Array(words)
      signs(unit(query, d), q, 0)
      return i => {
        let distance = 0
        for (let j = 0, off = i * words; j < words; j++) distance += popcount(bits[off + j] ^ q[j])
        return -distance
      }
    },
  }
}

export function compress(matrix: Dense, format: Format): Vectors {
  const d = matrix.dimensions, n = matrix.count
  if (format === 'float32') return matrix
  if (format === 'int8') {
    const data = new Int8Array(n * d), scales = new Float32Array(n)
    for (let i = 0; i < n; i++) scales[i] = quantize(matrix.row(i), data, i * d)
    return int8Store(data, scales, d)
  }
  if (format !== 'binary') throw new Error('unknown_format')
  const words = Math.ceil(d / 32), data = new Uint32Array(n * words)
  for (let i = 0; i < n; i++) signs(matrix.row(i), data, i * words)
  return binaryStore(data, d, words)
}
