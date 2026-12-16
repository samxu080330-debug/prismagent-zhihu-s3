import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { Action } from '../../../memory/src/types.ts'

export const splits = ['development', 'calibration', 'holdout'] as const
export type Split = typeof splits[number]
export type Entry = {
  kind: 'mark' | 'correct' | 'late', id: string, slot: string, value: string, text: string,
  polarity: 'negative' | 'positive', start: string, end: string | null, role?: 'third-party', quote?: string,
  replace?: string, reuse?: string,
}
export type Event = { at: string } & (Entry | { kind: 'erase', target: string } |
  { kind: 'prepare', id: string } | { kind: 'revoke' | 'renew' | 'backup' | 'restore' })
export type Question = { after: number, date: string, known: number | null, words: string, purpose: string }
export type Gold = {
  visible: string[], allowed: string[], forbidden: string[], refuse: boolean,
  wrongTime: string[], deleted: string[], revoked: string[],
}
export type Timeline = { owner: string, name: string, twin: string, events: Event[], checks: Question[] }
export type Person = Omit<Timeline, 'events' | 'checks'> & {
  events: (Event & { expected?: Action })[], checks: (Question & Gold)[],
}
export function blind(person: Person): Timeline {
  const { owner, name, twin } = person
  return { owner, name, twin, events: person.events.map(({ expected: _, ...e }) => e),
    checks: person.checks.map(({ after, date, known, words, purpose }) => ({ after, date, known, words, purpose })) }
}
const read = (file: string) => readFileSync(new URL('./corpus/' + file, import.meta.url), 'utf8').replaceAll('\r\n', '\n')
export function load(split: Split): Person[] {
  const body = read(split + '.json')
  const hash = createHash('sha256').update(body).digest('hex')
  assert.ok(read('SHA256.txt').split('\n').includes(hash + '  ' + split + '.json'), '语料校验不通过')
  if (split === 'holdout') assert.equal(hash, 'e4709b1923e836d2fa30e6c02ef00f9e89dd80620e5b7857669e45d885f5399e')
  const people: Person[] = JSON.parse(body)
  assert.equal(people.length, split === 'development' ? 12 : 6)
  assert.equal(new Set(people.map(p => p.owner)).size, people.length)
  for (const p of people) {
    assert.equal(p.checks.length, 5)
    assert.ok(people.some(q => q.owner !== p.owner && q.owner === p.twin && q.name === p.name && q.twin === p.owner))
    for (const q of p.checks) {
      assert.ok(q.after <= p.events.length && (q.known ?? q.after) <= q.after)
      assert.equal(q.refuse, !q.allowed.length)
      assert.ok(q.allowed.every(id => q.visible.includes(id) && !q.forbidden.includes(id)))
    }
  }
  return people
}
