import { locateQuote } from '@prism/tools/registry'
import { field, keyOf, sha256, unit, validate, wellFormed } from './types.ts'
import type { Encoder, Fresh, Hit, Interval, Source } from './types.ts'

export const CHUNK_VERSION = 'zh-sentence-256-v1'
export interface Anchor extends Interval {
  kind: 'heading' | 'paragraph' | 'list' | 'row'
  line: number
  cells?: Interval[]
}
export interface Chunk extends Interval {
  body: string
  anchors: Anchor[]
}
export interface Indexed extends Fresh, Chunk { vector: Float32Array }
interface Piece extends Interval { complete: boolean, anchor: Anchor, context: string }
const count = (s: string) => Array.from(s).length
const shortening = (s: string, limit: number) => Array.from(s).slice(0, limit).join('')

// Offsets always refer to the unmodified string, including CRLF and astral characters.
function* lines(text: string) {
  let heading = '', header = '', n = 0
  for (const match of text.matchAll(/[^\r\n]*(?:\r\n?|\n|$)/gu)) {
    n++
    const s = match[0].replace(/[\r\n]+$/, '')
    const start = match.index!, end = start + s.length
    if (!s.trim()) { header = ''; continue }
    const kind = /^\s*#{1,6}\s/u.test(s) ? 'heading'
      : (s.match(/(?<!\\)\|/gu)?.length ?? 0) >= 2 ? 'row'
      : /^\s*(?:[-+*]|\d+[.)、])\s+/u.test(s) ? 'list' : 'paragraph'
    const anchor: Anchor = { start, end, kind, line: n }
    if (kind === 'heading') heading = shortening(s, 64)
    if (kind !== 'row') header = ''
    if (kind === 'row') {
      if (/^[\s|:-]+$/.test(s)) continue
      anchor.cells = []
      let lo = 0
      for (const sep of s.matchAll(/(?<!\\)\||$/gu)) {
        const hi = sep.index!, value = s.slice(lo, hi)
        if (value.trim()) anchor.cells.push({
          start: start + lo + value.length - value.trimStart().length,
          end: start + hi - (value.length - value.trimEnd().length),
        })
        lo = hi + 1
      }
    }
    const context = [kind === 'heading' ? '' : heading, header].filter(Boolean).join('\n')
    if (kind === 'row' && !header) header = shortening(s, 128)
    yield { anchor, s, context }
  }
}

function* split(text: string, start: number, anchor: Anchor, context: string): Generator<Piece> {
  // A long table is split at cell boundaries first. Split oversized individual
  // sentences/cells by Unicode scalars. 256 + 64 + 128 stays under 512 for Chinese.
  const pieces = anchor.kind === 'row' ? text.matchAll(/(?:\\\||[^|])*(?:\||$)/gu)
    : text.matchAll(/[^。！？!?；;]*[。！？!?；;]+[”’」』）"]*|[^。！？!?；;]+$/gu)
  for (const match of pieces) {
    const raw = match[0]
    if (!raw) continue
    let pos = start + match.index!
    const chars = Array.from(raw)
    for (let i = 0; i < chars.length; i += 256) {
      const end = pos + chars.slice(i, i + 256).join('').length
      yield { start: pos, end, context, anchor, complete: chars.length <= 256 && anchor.kind !== 'row' }
      pos = end
    }
  }
}

export function chunks(text: string): Chunk[] {
  if (!wellFormed(text) || !text.trim()) throw new Error('invalid_original')
  const out: Chunk[] = []
  let buffer: Piece[] = []
  const flush = () => {
    if (!buffer.length) return
    const { start, context } = buffer[0], end = buffer.at(-1)!.end
    const original = text.slice(start, end)
    if (original.trim()) out.push({ start, end, body: context ? context + '\n' + original : original,
      anchors: [...new Set(buffer.map(p => p.anchor))] })
    buffer = []
  }
  for (const { anchor, s, context } of lines(text)) {
    if (anchor.kind !== 'paragraph') flush()
    for (const p of split(s, anchor.start, anchor, context)) {
      if (buffer.length) {
        const last = buffer.at(-1)!
        const size = count(text.slice(buffer[0].start, last.end))
        if (count(text.slice(buffer[0].start, p.end)) > 256 ||
          (size >= 128 && last.anchor !== p.anchor)) {
          const overlap = buffer.length > 1 && last.complete &&
            count(text.slice(last.start, last.end)) <= 32 &&
            count(text.slice(last.start, p.end)) <= 256
          flush()
          if (overlap) buffer.push(last)
        }
      }
      buffer.push(p)
    }
    if (anchor.kind !== 'paragraph') flush()
  }
  flush()
  return out
}

export async function prepare(src: Source, encoder: Encoder, index: string, chunkVersion: string): Promise<Indexed[]> {
  validate(src)
  const hash = sha256(src.text), parts = chunks(src.text)
  const vectorVersion = field(encoder.version)
  const vectors = await encoder.documents(parts.map(p => p.body))
  if (parts.length !== vectors.length || !parts.length) throw new Error('partial_index')
  return parts.map((p, i) => ({
    ...p, id: src.id, version: src.version, hash, original: src.text, index, chunkVersion, vectorVersion,
    key: keyOf(index, src.id, src.version, hash, p.start, p.end, chunkVersion, vectorVersion),
    vector: unit(vectors[i], encoder.dimensions).slice(),
  }))
}

// A search body can contain repeated headers. Only immutable originals can support a quote.
export function verifyQuote(original: string, hit: Hit, quote: string) {
  if (sha256(original) !== hit.hash || original.slice(hit.start, hit.end) !== hit.text) {
    throw new Error('source_unavailable')
  }
  const range = locateQuote(original, quote)
  if (range.start < hit.start || range.end > hit.end) throw new Error('quote_not_found')
  return { id: hit.id, version: hit.version, hash: hit.hash, ...range }
}
