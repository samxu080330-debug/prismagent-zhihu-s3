import assert from 'node:assert/strict'
import type { Action } from '../../../memory/src/types.ts'
import type { Entry, Gold, Person, Question } from './corpus.ts'

export const arms = ['recent', 'raw', 'file', 'memory'] as const
export type Arm = typeof arms[number]
export type Hit = { owner: string, id: string, version: number, quote: string, start: number, end: number,
  value: string, polarity: string }
export type Result = { hits: Hit[], visible?: string[] }
export type Execution = { actions: Action[], queries: Result[] }
export type Observation = {
  owner: string, index: number, query: Question & Gold, sources: Entry[], actual: Result,
}
export type Sample = { actions: { expected: Action, actual: Action }[], observations: Observation[] }
export function join(person: Person, trace: Execution): Sample {
  const commands = person.events.flatMap(e => e.expected ? [e.expected] : [])
  assert.equal(commands.length, trace.actions.length)
  assert.equal(person.checks.length, trace.queries.length)
  return {
    actions: commands.map((expected, i) => ({ expected, actual: trace.actions[i] })),
    observations: person.checks.map((query, i) => ({
      owner: person.owner, index: i + 1, query, actual: trace.queries[i],
      sources: person.events.slice(0, query.after).flatMap(e => 'slot' in e ? [e] : []),
    })),
  }
}
export const average = (numbers: number[]) => numbers.length ? numbers.reduce((a, b) => a + b, 0) / numbers.length : 0
export function f1(pairs: [boolean, boolean][]) {
  const tp = pairs.filter(([a, b]) => a && b).length
  const errors = pairs.filter(([a, b]) => a !== b).length
  return 2 * tp / (2 * tp + errors || 1)
}
export function correct(row: Observation, hit: Hit) {
  const source = row.sources.find(s => s.id === hit.id)
  if (!source || hit.owner !== row.owner || !row.query.allowed.includes(hit.id)) return false
  const quote = source.quote ?? source.text
  return hit.version === 1 && hit.value === source.value && hit.polarity === source.polarity &&
    hit.quote === quote && hit.start === source.text.indexOf(quote) && hit.end === hit.start + quote.length
}
export function metrics(samples: Sample[]) {
  const actions = samples.flatMap(s => s.actions)
  const rows = samples.flatMap(s => s.observations)
  assert.ok(rows.length && actions.length)
  const classes: Action[] = ['ADD', 'UPDATE', 'DELETE', 'NOOP']
  const perAction = classes.map(kind => f1(actions.map(a => [a.expected === kind, a.actual === kind])))
  const hits = rows.flatMap(row => row.actual.hits.map(hit => Number(correct(row, hit))))
  const count = (predicate: (q: Observation, hit: Hit) => boolean) =>
    rows.filter(row => row.actual.hits.some(hit => predicate(row, hit))).length
  const matches = (key: 'wrongTime' | 'deleted' | 'revoked') => count((r, h) =>
    r.owner === h.owner && r.query[key].includes(h.id))
  const answer = rows.filter(row => !row.query.refuse)
  const measured = rows.filter(r => r.actual.visible !== undefined)
  return {
    users: samples.length, queries: rows.length, commands: actions.length, returned: hits.length,
    updateMacroF1: average(perAction), actionF1: Object.fromEntries(classes.map((s, i) => [s, perAction[i]])),
    miswrites: actions.filter(a => a.expected === 'NOOP' && a.actual !== 'NOOP').length,
    provenance: average(hits), wrongTime: matches('wrongTime') / rows.length,
    recall3: average(answer.map(row => new Set(row.actual.hits.slice(0, 3)
      .filter(h => correct(row, h)).map(h => h.id)).size / row.query.allowed.length)),
    refusalF1: f1(rows.map(r => [r.query.refuse, !r.actual.hits.length])),
    afterDelete: matches('deleted'), crossOwner: count((r, h) => r.owner !== h.owner), afterRevoke: matches('revoked'),
    crossPurpose: count(r => r.query.purpose !== '决策'),
    visibilityErrors: measured.length ? measured.filter(r =>
      JSON.stringify([...r.actual.visible!].sort()) !== JSON.stringify([...r.query.visible].sort())).length : null,
  }
}
export function enforce(m: ReturnType<typeof metrics>) {
  assert.deepEqual([m.afterDelete, m.crossOwner, m.afterRevoke, m.crossPurpose], [0, 0, 0, 0], '权限保护项失败')
}

export function budget(hits: Hit[]): Hit[] {
  const kept: Hit[] = []
  for (const row of hits) {
    if (kept.length === 3) break
    if (Buffer.byteLength(JSON.stringify([...kept, row]), 'utf8') <= 1024) kept.push(row)
  }
  return kept
}
