import assert from 'node:assert/strict'
import { day, type Binding, type DecisionInput, type Mark, type Memory, type Rights, type Source } from '../src/index.ts'
import { laboratory } from './support.ts'

export const binding: Binding = {
  scope: { matterId: 'spring', topic: 1, domain: '实习', purpose: '筛选' }, turn: 'turn-1',
  term: { from: '2026-02-01', until: '2026-07-01' },
}
export const allow: Rights = { excerpt: true, retain: true, recommend: true, cite: true, crossDomain: false }
export const src = (id: string, text: string, version = 1): Omit<Source, 'spokenAt'> => ({ id, version, role: 'user', text })
export const rows = [
  src('a', '📋本学期只有周末能到岗。'), src('b', '从 5 月起周三也行'), src('c', '只有周五'), src('d', '只有周六'),
  src('e', '周末周末'), src('f', '未来要换城市'), src('g', '周三不行'), src('h', '从不接受转岗'),
]
export const first: Mark = { ref: 'm1', quote: '本学期只有周末能到岗', shared: true }
export const may: Mark = { ref: 'm1', quote: '从 5 月起周三也行', shared: true }
export const at = (date: string) => ({ validAt: day(date), use: 'recommend' as const })
export const flag = (value: string, from = '2026-04-02', until = '2026-05-02'): Mark => ({
  ref: 'm1', quote: value, shared: true,
  label: { subject: '本人', slot: '到岗', value, unit: '星期', polarity: 'positive', dates: { from, until } },
})
export function example() {
  const lab = laboratory(day('2026-04-04'))
  lab.seed('own', binding.scope, rows, [{ objectKey: 'route', revision: 2 }])
  const driver = lab.driver('own', binding)
  const memory = lab.open('own', binding)
  return { lab, driver, memory }
}
export function draft(id: string): DecisionInput {
  return {
    options: ['甲', '乙'], conditions: ['能到岗'], questions: [{ question: '是否能到岗', refused: true }],
    choice: null, confirmedReasons: [], followUp: { dueAt: day('2026-06-01'), visitedAt: null, outcome: null },
    ledger: [], factIds: [id], shared: true, validAt: day('2026-05-08'),
  }
}
export async function add(m: Memory, source = 'a', mark = first) {
  const change = await m.add(await m.select([source]), mark)
  assert.equal(change.action, 'ADD', change.reason)
  return change
}
