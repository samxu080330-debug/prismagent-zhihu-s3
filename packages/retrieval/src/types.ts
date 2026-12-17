import { createHash } from 'node:crypto'

// Only a trusted caller can supply the scope. No owner or grant comes from the query text.
export interface Scope {
  owner: string
  matter: string
  topic: number
  purpose: string
  grant: number
}
export interface Source {
  id: string
  version: number
  text: string
  validFrom: number
  validTo: number | null
  recordedAt: number
}
export type Material = Source & { kind: 'material' }
export type Transient = Source & { kind: 'web' | 'zhihu' }
export interface DocumentRef { id: string, version: number, hash: string }
export interface Interval { start: number, end: number }
export interface Passage extends DocumentRef, Interval {
  key: string
  index: string
  chunkVersion: string
  vectorVersion: string
}
export interface Fresh extends Passage { original: string }
export interface Ranked { key: string, score: number, tie?: string }
export function tieKey(id: string, offset: number) {
  return id + '\0' + String(offset).padStart(10, '0')
}
export interface Hit extends DocumentRef, Interval {
  text: string
  score: number
  chunkVersion: string
  vectorVersion: string
  index: string
  keys: string[]
}
export interface Encoder {
  readonly version: string
  readonly dimensions: number
  documents(texts: string[]): Promise<Float32Array[]>
  query(text: string): Promise<Float32Array>
}
export type Reranker = (query: string, texts: string[], signal: AbortSignal) => Promise<number[]>
export interface QueryOptions {
  mode?: 'keyword' | 'vector' | 'rrf'
  limit?: number
  perSource?: number
  rerank?: Reranker
  timeoutMs?: number
}
export interface SearchResult {
  hits: Hit[]
  rerank: 'off' | 'applied' | 'timeout' | 'error'
}
export interface Snapshot {
  index: string
  chunkVersion: string
  vectorVersion: string
  revision: number
}
export interface Reader {
  snapshot(scope: Scope): Promise<Snapshot | null>
  keywords(scope: Scope, snap: Snapshot, query: string): Promise<Ranked[]>
  nearest(scope: Scope, snap: Snapshot, query: Float32Array): Promise<Ranked[]>
  resolve(scope: Scope, index: string, keys: string[]): Promise<Fresh[]>
}
export const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')
export const keyOf = (...parts: (string | number)[]) => sha256(JSON.stringify(parts))
export const space = (s: Scope) => keyOf(s.owner, s.matter, s.topic, s.purpose)
export const wellFormed = (s: string) => typeof s === 'string' && !/[\uD800-\uDFFF]/u.test(s)
export function field(s: string) {
  if (!wellFormed(s) || !s.trim() || s.length > 128 || s.includes('\0')) throw new Error('invalid_id')
  return s
}
export function uint(n: number, min = 1, max = 0xffffffff) {
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error('invalid_integer')
  return n
}
export const time = (n: number) => uint(n, 0, Number.MAX_SAFE_INTEGER)
export function bind(scope: Scope): Readonly<Scope> {
  return Object.freeze({
    owner: field(scope.owner), matter: field(scope.matter), topic: uint(scope.topic, 0),
    purpose: field(scope.purpose), grant: uint(scope.grant),
  })
}
export function validate(src: Source) {
  field(src.id)
  uint(src.version)
  time(src.recordedAt)
  time(src.validFrom)
  if (src.validTo !== null && time(src.validTo) <= src.validFrom) throw new Error('invalid_period')
  if (!wellFormed(src.text) || !src.text.trim()) throw new Error('invalid_original')
}
export function active(src: Source, at: number) {
  return src.validFrom <= at && (src.validTo === null || at < src.validTo)
}
export function unit(vector: Float32Array, dimensions: number) {
  if (!(vector instanceof Float32Array) || !dimensions || vector.length !== dimensions) throw new Error('invalid_dimension')
  let norm = 0
  for (const x of vector) norm += x * x
  if (!Number.isFinite(norm) || Math.abs(norm - 1) > 0.001) throw new Error('invalid_unit_vector')
  return vector
}
export function dot(a: Float32Array, b: Float32Array) {
  if (a.length !== b.length) throw new Error('invalid_dimension')
  let sum = 0
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i]
  return sum
}
export function asBlob(vector: Float32Array) {
  const out = Buffer.alloc(vector.length * 4)
  for (let i = 0; i < vector.length; i++) out.writeFloatLE(vector[i], 4 * i)
  return out
}
export function fromBlob(buf: Buffer, dimensions: number) {
  if (buf.byteLength !== dimensions * 4) throw new Error('invalid_blob')
  const vector = new Float32Array(dimensions)
  for (let i = 0; i < dimensions; i++) vector[i] = buf.readFloatLE(4 * i)
  return unit(vector, dimensions)
}
