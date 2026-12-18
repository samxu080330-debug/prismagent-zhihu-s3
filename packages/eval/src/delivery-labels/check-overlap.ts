import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export interface DeliveryLabelItem {
  id: string
  category: 'g2' | 'g3' | 'g4'
  split: 'dev' | 'test'
  domain: string
  scenario_group: string
  hard_case: string
  originals: string[]
  expected_extraction: {
    stop_asking: boolean
    corrections: { subject: string, old: string, new: string }[]
    refusals: { topic: string, active: boolean }[]
  }
  target?: string
  sentence: string
  label: boolean
  reason: string
}

export interface OverlapHit {
  id: string
  mode: 'raw' | 'normalized'
  substring: string
  referenceFile: string
}

const REFERENCE_FILES = [
  'packages/eval/src/real/stories.ts',
  'packages/eval/src/real/pilot.ts',
  'packages/eval/src/real/keys.ts',
  'eval/fixtures/v1/cases.json',
  'eval/fixtures/v2/families.json',
] as const

export const LABEL_FILES = [
  'g2-question.dev.json',
  'g2-question.test.json',
  'g3-stale.dev.json',
  'g3-stale.test.json',
  'g4-refusal.dev.json',
  'g4-refusal.test.json',
] as const

export const TEST_LABEL_FILES = [
  'g2-question.test.json',
  'g3-stale.test.json',
  'g4-refusal.test.json',
] as const

export function normalizeText(s: string): string {
  return s.replace(/[\s\p{P}\p{S}]/gu, '')
}

function extractStringsFromFile(absPath: string): string[] {
  const src = readFileSync(absPath, 'utf8')
  if (absPath.endsWith('.json')) {
    const out: string[] = []
    const walk = (v: unknown) => {
      if (typeof v === 'string') out.push(v)
      else if (Array.isArray(v)) v.forEach(walk)
      else if (v && typeof v === 'object') Object.values(v).forEach(walk)
    }
    walk(JSON.parse(src))
    return out
  }
  const out: string[] = []
  for (const m of src.matchAll(/'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"/g)) {
    const val = m[1] ?? m[2]
    if (val) out.push(val)
  }
  return out
}

function itemTexts(item: DeliveryLabelItem): string[] {
  return [
    ...item.originals,
    ...(item.target ? [item.target] : []),
    item.sentence,
    item.reason,
    ...item.expected_extraction.corrections.flatMap(c => [c.subject, c.old, c.new]),
    ...item.expected_extraction.refusals.map(r => r.topic),
  ]
}

export function checkOverlap(rootDir: string, minLen = 8) {
  const fixturesDir = join(rootDir, 'packages/eval/fixtures/delivery-labels')
  const refs = REFERENCE_FILES.flatMap(rel =>
    extractStringsFromFile(join(rootDir, rel)).map(text => ({ file: rel, raw: text, norm: normalizeText(text) })))
  const items: DeliveryLabelItem[] = LABEL_FILES.flatMap(name =>
    JSON.parse(readFileSync(join(fixturesDir, name), 'utf8')) as DeliveryLabelItem[])

  const hits: OverlapHit[] = []
  const rawRefIndex = new Map<string, string>()
  const normRefIndex = new Map<string, string>()
  for (const r of refs) {
    for (let i = 0; i <= r.raw.length - minLen; i++) {
      const sub = r.raw.slice(i, i + minLen)
      if (!sub.includes('\n') && !rawRefIndex.has(sub)) rawRefIndex.set(sub, r.file)
    }
    for (let i = 0; i <= r.norm.length - minLen; i++) {
      const sub = r.norm.slice(i, i + minLen)
      if (!normRefIndex.has(sub)) normRefIndex.set(sub, r.file)
    }
  }

  for (const item of items) {
    const texts = itemTexts(item)
    let rawFound = false
    let normFound = false
    for (const t of texts) {
      if (!rawFound && t.length >= minLen) {
        for (let i = 0; i <= t.length - minLen; i++) {
          const sub = t.slice(i, i + minLen)
          const ref = rawRefIndex.get(sub)
          if (ref) {
            hits.push({ id: item.id, mode: 'raw', substring: sub, referenceFile: ref })
            rawFound = true
            break
          }
        }
      }
      const nt = normalizeText(t)
      if (!normFound && nt.length >= minLen) {
        for (let i = 0; i <= nt.length - minLen; i++) {
          const sub = nt.slice(i, i + minLen)
          const ref = normRefIndex.get(sub)
          if (ref) {
            hits.push({ id: item.id, mode: 'normalized', substring: sub, referenceFile: ref })
            normFound = true
            break
          }
        }
      }
    }
  }

  const devGroups = new Set(items.filter(x => x.split === 'dev').map(x => `${x.category}:${x.scenario_group}`))
  const testGroups = new Set(items.filter(x => x.split === 'test').map(x => `${x.category}:${x.scenario_group}`))
  const leakedGroups = [...testGroups].filter(g => devGroups.has(g))

  const testHashes = Object.fromEntries(TEST_LABEL_FILES.map(name => {
    const bytes = readFileSync(join(fixturesDir, name))
    return [name, createHash('sha256').update(bytes).digest('hex')]
  }))

  return {
    totalItems: items.length,
    referenceStrings: refs.length,
    rawHits: hits.filter(h => h.mode === 'raw'),
    normHits: hits.filter(h => h.mode === 'normalized'),
    leakedGroups,
    testHashes,
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = resolve(import.meta.dirname, '../../../..')
  const result = checkOverlap(root, 8)
  console.log(JSON.stringify({
    totalItems: result.totalItems,
    referenceStrings: result.referenceStrings,
    rawHitCount: result.rawHits.length,
    normHitCount: result.normHits.length,
    leakedGroupCount: result.leakedGroups.length,
    testHashes: result.testHashes,
  }, null, 2))
  if (result.rawHits.length || result.normHits.length || result.leakedGroups.length) {
    console.error('Overlap / leakage detected:', {
      rawHits: result.rawHits.slice(0, 20),
      normHits: result.normHits.slice(0, 20),
      leakedGroups: result.leakedGroups,
    })
    process.exit(1)
  }
}
