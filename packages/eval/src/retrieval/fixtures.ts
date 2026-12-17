import { readFileSync } from 'node:fs'
import { sha256 } from '../../../retrieval/src/types.ts'
import type { Material } from '../../../retrieval/src/types.ts'
import type { Label } from './metrics.ts'

export interface Held {
  id: string, query: string, gold: string, quote: string, negation: string, namesake: string, old: string
}
export const at = Date.UTC(2026, 11, 16)
const sourceId = (group: string, label: Label) => sha256(group + '/' + (label === 'old' ? 'gold' : label))
export const identity = (id: string, version: number) => id + '@' + version
export const compareId = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0

export function holdout() {
  const raw = readFileSync(new URL('holdout.jsonl', import.meta.url), 'utf8').replaceAll('\r\n', '\n')
  if (sha256(raw) !== 'fcb43552b524128b2aa90cf8a30ce38d1d0ebbc2f825125dfc9cda5a03f150e6') {
    throw new Error('holdout_digest_mismatch')
  }
  const cases: Held[] = raw.trim().split('\n').map(line => JSON.parse(line))
  if (cases.length !== 24 || new Set(cases.map(row => row.query)).size !== 24) throw new Error('invalid_holdout')
  const labels = new Map<string, Label>()
  const rows: { source: Material, label: Label }[] = []
  const questions = cases.map(row => {
    if (!row.quote || row.gold.split(row.quote).length !== 2) throw new Error('invalid_quote')
    for (const label of ['old', 'gold', 'negation', 'namesake', 'revoked', 'deleted', 'expired'] as const) {
      const id = sourceId(row.id, label)
      const text = label === 'deleted' || label === 'revoked' || label === 'expired'
        ? row.query + row.gold : row[label]
      const version = label === 'gold' ? 2 : 1
      const source: Material = { kind: 'material', id, text, version,
        validFrom: at - 1000, validTo: label === 'expired' ? at : null, recordedAt: at - 100 }
      labels.set(identity(id, version), label)
      rows.push({ source, label })
    }
    return { id: row.id, query: row.query, quote: row.quote, gold: identity(sourceId(row.id, 'gold'), 2) }
  })
  rows.sort((a, b) => compareId(sha256(a.source.id), sha256(b.source.id)) || a.source.version - b.source.version)
  if (labels.size !== 168) throw new Error('duplicate_ids')
  return { digest: sha256(raw), rows, labels, questions }
}

// Reconstruct §3.3 directly from the repository appendix. No saved scores or rankings are inputs.
export function appendix() {
  const text = readFileSync(new URL('../../../../docx/重构/设计/技术深度规划.md', import.meta.url), 'utf8')
  const body = text.split('## 附录　24 问复算材料')[1].split('</details>')[0]
  const lines = body.split(/\r?\n/).filter(line => /^\| \d+ \|/.test(line))
  if (lines.length !== 12) throw new Error('appendix_changed')
  const questions: { id: string, query: string, gold: string, quote: string }[] = []
  const records = lines.flatMap(line => {
    const [num, qs, marked, distractors] = line.split('|').slice(1, 5).map(s => s.trim())
    const prefix = num.padStart(2, '0') + 'D'
    const idFor = (j: number) => 'F' + prefix + (Number(num) * 3 + j) % 4
    const quote = marked.split('**')[1], gold = marked.replaceAll('**', '')
    const pair = qs.split('<br>')
    if (pair.length !== 2 || !quote || gold.split(quote).length !== 2) throw new Error('invalid_appendix')
    pair.forEach((query, j) => questions.push({ id: num + '-' + j, query, gold: idFor(0), quote }))
    const base = { owner: 'self', matter: 'allowed', until: at + 1, deleted: false }
    const live = [gold, ...distractors.split('<br>')].map((body, j) => ({ ...base, key: idFor(j), body }))
    const denied = [{ owner: 'other' }, { matter: 'other' }, { until: at }, { deleted: true }]
      .map((delta, j) => ({ ...base, ...delta, key: 'P' + prefix + j, body: pair.join('') + gold }))
    return [...live, ...denied]
  })
  const docs = records.filter(r => r.owner === 'self' && r.matter === 'allowed' && r.until > at && !r.deleted)
    .sort((a, b) => compareId(sha256(a.key), sha256(b.key)))
  if (docs.length !== 48 || records.length !== 96 || docs.some(r => r.key.startsWith('P'))) throw Error('filter_failed')
  return { questions, docs, digest: sha256(lines.join('\n')), excluded: records.length - docs.length }
}
