import { randomUUID } from 'node:crypto'
import { applies, check, instant, sameSlot, sameValue } from './rules.ts'
import { advance, matter, mayRead, refOf, rights, sameMatter, sameRef, type Tx } from './store.ts'
import type { Decision, DecisionRef } from './types.ts'
import {
  ballot, calculate, checkpoint, digest, indexed, interval, modelVersion, normalize, schemaInfo, uniform, withdraw,
  type Prior, type Profile, type Proposal, type Schema, type Tradeoff, type Vote,
} from './weights.ts'

function profile(tx: Tx) {
  const schema = tx.preference
  check(schema, 'missing-schema')
  const { id } = schemaInfo(schema)
  const p = tx.state.profiles.find(p => p.id === id)
  return { schema, id, p }
}

function eligible(tx: Tx, ref: DecisionRef, at: number): Decision | null {
  const d = tx.state.decisions.findLast(d => d.id === ref.id)
  if (!d || !sameRef(ref, d) || d.recordedAt > at || !d.shared || !mayRead(tx, d, 'recommend') ||
    d.choice === null || !d.confirmedReasons.length || !d.factIds.length) return null
  for (const id of d.factIds) {
    const f = tx.state.facts.find(f => f.id === id)
    if (!f?.shared || !mayRead(tx, f, 'recommend') || !applies(f, { validAt: at }) || f.recordedAt > at) return null
    if (tx.state.facts.some(g => sameMatter(f.scope, g.scope) && sameSlot(f, g) && !sameValue(f, g) &&
      mayRead(tx, g, 'recommend') && applies(g, { validAt: at }))) return null
  }
  return d
}
const now = (tx: Tx) => Math.max(tx.now, tx.state.tick)
const permitted = (tx: Tx) => {
  const access = rights(tx)
  return access.retain && access.recommend && access.cite
}

function offer(tx: Tx, p: Profile, schema: Schema, votes: Vote[], reason: Proposal['reason'], inconsistent = false) {
  const { alpha, checkpoint } = calculate(schema, votes, p.points)
  const current = p.points.find(v => v.version === p.active)
  const view: Proposal = {
    id: randomUUID(), domain: tx.scope.domain, purpose: tx.scope.purpose, consentVersion: tx.state.version,
    basedOn: p.serial, before: current ? normalize(current.alpha) : uniform(schema.dimensions),
    after: normalize(alpha), evidence: votes.map(v => refOf(v.ref)), factIds: [...new Set(votes.flatMap(v => v.sources))],
    checkpoint, reason, prompt: inconsistent ? '这次是例外，还是以后都要改？' : '以后在这个领域和用途使用这组权重吗？',
  }
  p.pending = { scope: matter(tx.scope), matterVersion: tx.matterVersion, view, alpha, votes }
  advance(tx)
  return view
}

function isCurrent(tx: Tx, p: Profile) {
  const v = p.pending
  return !!v && v.view.consentVersion === tx.state.version && sameMatter(v.scope, tx.scope) &&
    v.matterVersion === tx.matterVersion && v.votes.every(o => eligible(tx, o.ref, now(tx)))
}

export function propose(tx: Tx, expected: number, ref: DecisionRef, input: Tradeoff): Proposal | null {
  if (expected !== tx.state.version || !permitted(tx) || input.learn !== true ||
    (input.source !== 'confirmed-tradeoff' && input.source !== 'confirmed-follow-up')) return null
  const d = eligible(tx, ref, now(tx))
  if (!d || !sameMatter(d.scope, tx.scope) ||
    (input.source === 'confirmed-follow-up' && d.followUp.visitedAt === null)) return null
  const { schema, id, p: existing } = profile(tx)
  const p: Profile = existing ?? {
    id, serial: 0, active: null, votes: [], points: [], pending: null, dirty: false, skipped: [],
  }
  const sources = d.factIds.map(id => tx.state.facts.find(f => f.id === id)!)
  const versions = sources.map(f => JSON.stringify([f.scope.matterId, f.scope.topic, f.sourceId, f.sourceVersion])).sort()
  const key = digest([d.id, d.revision, ...new Set(versions)])
  if (p.skipped.includes(key) || p.votes.some(v => v.key === key)) return null
  if (isCurrent(tx, p)) return p.pending!.votes.some(v => v.key === key) ? p.pending!.view : null
  if (p.votes.some(v => !eligible(tx, v.ref, now(tx)))) return null
  const score = ballot(schema, input.scores)
  const personal = input.personal && ballot(schema, input.personal)
  if (personal) check(!p.votes.length && Object.values(personal).every(x => x >= 1e-6), 'personal')
  const vote: Vote = { ref: refOf(d), key, sources: [...d.factIds], score, ...(personal && { personal }) }
  if (!existing) tx.state.profiles.push(p)
  return offer(tx, p, schema, [...p.votes, vote], 'tradeoff', input.inconsistent === true)
}

// 由服务端按需重建，不在撤权事务内等待外部系统。即便从不打开确认卡，旧先验也已撤下。
export function candidate(tx: Tx): Proposal | null {
  if (!permitted(tx)) return null
  const { schema, p } = profile(tx)
  if (!p) return null
  if (isCurrent(tx, p)) return p.pending!.view
  const expired = p.votes.filter(v => !eligible(tx, v.ref, now(tx))).map(v => v.ref)
  if (expired.length) withdraw([p], {
    eventId: randomUUID(), owner: tx.owner, purpose: tx.scope.purpose, domain: tx.scope.domain,
    scope: matter(tx.scope), consentVersion: tx.state.version, reason: 'correct', factIds: [], decisions: expired, targets: ['prior'],
  })
  if (!p.dirty || !p.votes.length) return null
  return offer(tx, p, schema, p.votes, 'replay')
}

export function decide(tx: Tx, expected: number, id: string, answer: 'approve' | 'skip') {
  const { p } = profile(tx)
  check((answer === 'approve' || answer === 'skip') && expected === tx.state.version && permitted(tx) &&
    p && isCurrent(tx, p) && p.pending?.view.id === id, 'stale')
  const pending = p.pending
  if (answer === 'skip') {
    if (pending.view.reason === 'tradeoff') p.skipped.push(pending.votes.at(-1)!.key)
    else p.dirty = false
    p.pending = null
    advance(tx)
  } else checkpoint(p, pending, advance(tx))
  return p.serial
}

export function prior(tx: Tx, owner: string, matterVersion: number, domain: string, purpose: string,
  asOf: number, consentVersion: number): Prior {
  if (!tx.preference) return {
    priorVersion: 0, modelVersion, archiveRevisions: [], approvedAt: null,
    weights: {}, uncertainty: {}, factPriors: {}, fallbackReason: 'missing-schema',
  }
  const { schema, p } = profile(tx)
  const { dimensions, maxSd } = schemaInfo(schema)
  const defaults: Prior = {
    priorVersion: 0, modelVersion, archiveRevisions: [], approvedAt: null, weights: uniform(dimensions),
    uncertainty: {}, factPriors: indexed(Object.keys(schema.conditions ?? {}), () => 0.5), fallbackReason: null,
  }
  const fallback = (fallbackReason: string) => ({ ...defaults, fallbackReason })
  if (owner !== tx.owner || domain !== tx.scope.domain || purpose !== tx.scope.purpose || !instant(asOf) ||
    matterVersion !== tx.matterVersion || consentVersion !== tx.state.version || !rights(tx).recommend) return fallback('denied')
  for (const [key, value] of Object.entries(schema.conditions ?? {})) if (value !== null) defaults.factPriors[key] = value
  for (const [key, probability] of Object.entries(schema.confirmedProbabilities ?? {})) {
    if (schema.conditions?.[key] === null) defaults.factPriors[key] = probability
  }
  if (schema.currentWeights) return { ...fallback('current-statement'), weights: ballot(schema, schema.currentWeights) }
  const point = p?.points.find(v => v.version === p.active)
  if (!point || !p) return fallback(p?.dirty ? 'withdrawn' : p?.pending ? 'unconfirmed' : 'missing')
  if (point.approvedAt > asOf) return fallback('not-yet-approved')
  if (!p.votes.every(v => eligible(tx, v.ref, asOf) && eligible(tx, v.ref, now(tx)))) return fallback('expired-or-ineligible')
  const uncertainty = interval(point.alpha)
  if (Object.values(uncertainty).some(v => v.sd > maxSd)) return fallback('uncertain')
  return {
    ...defaults, uncertainty, weights: normalize(point.alpha), approvedAt: point.approvedAt,
    priorVersion: point.version, archiveRevisions: p.votes.map(v => refOf(v.ref)),
  }
}
