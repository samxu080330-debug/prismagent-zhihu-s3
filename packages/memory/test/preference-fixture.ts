import assert from 'node:assert/strict'
import { day, type Memory, type Schema, type Tradeoff } from '../src/index.ts'
import { add, allow, binding, draft, flag, src } from './example.ts'
import { laboratory } from './support.ts'

export const schema: Schema = { dimensions: ['通勤', '待遇'], conditions: { 远程: null, 周末: 1, 夜班: 0 } }
export const trade: Tradeoff = { source: 'confirmed-tradeoff', learn: true, scores: { 待遇: 0, 通勤: 1 } }
export function prefs(preference = schema) {
  const lab = laboratory(day('2026-04-10'))
  const config = { ...binding, preference }
  const sources = [1, 2, 3, 4].map(n => src('src' + n, '证据' + n))
  for (const owner of ['person', 'another']) lab.seed(owner, binding.scope, sources)
  const m = lab.open('person', config)
  const driver = lab.driver('person', config)
  return { lab, config, m, driver }
}
export async function prior(m: Memory, asOf = day('2026-04-15')) {
  const ctx = await m.context()
  return m.readDecisionPrior(ctx.owner, ctx.matterVersion, ctx.domain, ctx.purpose, asOf, ctx.consentVersion)
}
export async function decision(m: Memory, n = 1, until = 'open') {
  const mark = flag('证据' + n, '2026-04-01', until)
  mark.label!.slot = '限制' + n
  const a = await add(m, 'src' + n, mark)
  const data = { ...draft(a.ids[0]), choice: '甲', confirmedReasons: ['通勤短', '距离近', '省路费'], validAt: day('2026-04-10') }
  const ref = await m.record((await m.context()).consentVersion, data)
  return { ref, id: a.ids[0], data }
}
export async function approved(m: Memory, n = 1, vote = trade) {
  const { ref, ...rest } = await decision(m, n)
  const v = (await m.context()).consentVersion
  const card = await m.proposePreference(v, ref, vote)
  assert.ok(card)
  const version = await m.confirmPreference(v, card.id, 'approve')
  return { ref, version, card, ...rest }
}
export async function initial(preference = schema) {
  const f = prefs(preference)
  await f.m.grant(0, allow)
  return f
}
