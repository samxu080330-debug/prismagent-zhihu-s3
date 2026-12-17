import { createHash } from 'node:crypto'
import { kappa, marginal } from './beta.ts'
import { check, validText } from './rules.ts'
import type { DecisionRef, Invalidation, Matter } from './types.ts'

export type Weights = Record<string, number>
export type Schema = {
  dimensions: string[], correlated?: string[][],
  // 仅来自本次服务端已确认的声明，不能由历史选择补齐未知事实。
  currentWeights?: Weights, conditions?: Record<string, 0 | 1 | null>, maxSd?: number,
  confirmedProbabilities?: Record<string, number>,
}
export type Tradeoff = {
  source: 'confirmed-tradeoff' | 'confirmed-follow-up', learn: true,
  scores: Weights, personal?: Weights, inconsistent?: boolean,
}
export type Prior = {
  priorVersion: number, modelVersion: string, archiveRevisions: DecisionRef[], approvedAt: number | null,
  weights: Weights, uncertainty: Record<string, ReturnType<typeof marginal>>,
  factPriors: Weights, fallbackReason: string | null,
}
export type Proposal = {
  id: string, domain: string, purpose: string, consentVersion: number, basedOn: number,
  before: Weights, after: Weights, evidence: DecisionRef[], factIds: string[], checkpoint: number,
  reason: 'tradeoff' | 'replay', prompt: string,
}
export type Vote = {
  ref: DecisionRef, sources: string[], key: string, score: Weights, personal?: Weights,
}
type Checkpoint = { version: number, count: number, digest: string, alpha: Weights, approvedAt: number }
type Pending = {
  view: Proposal, scope: Matter, matterVersion: number, votes: Vote[], alpha: Weights,
}
export type Profile = {
  id: string, serial: number, active: number | null, votes: Vote[], points: Checkpoint[],
  pending: Pending | null, dirty: boolean, skipped: string[],
}
export const modelVersion = 'domain-dirichlet-v1'
export const digest = (item: unknown) => createHash('sha256').update(JSON.stringify(item)).digest('hex')
export const indexed = <T>(names: string[], value: (name: string) => T): Record<string, T> =>
  Object.fromEntries(names.map(n => [n, value(n)]))
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0)
export const uniform = (names: string[]) => indexed(names, () => 1 / names.length)
export function normalize(weights: Weights) {
  const total = sum(Object.values(weights))
  check(Number.isFinite(total) && total > 0, 'weights')
  return indexed(Object.keys(weights), k => weights[k] / total)
}

export function schemaInfo(schema: Schema) {
  const dimensions = [...schema.dimensions].sort()
  const legal = (s: string) => validText(s, 64) && !['__proto__', 'constructor', 'prototype'].includes(s)
  check(dimensions.length >= 2 && dimensions.length <= 32 && dimensions.every(legal) &&
    new Set(dimensions).size === dimensions.length, 'dimensions')
  const groups = (schema.correlated ?? []).map(group => [...group].sort()).sort((a, b) => a[0] < b[0] ? -1 : 1)
  const used = groups.flat()
  check(groups.every(g => g.length >= 2) && used.every(k => dimensions.includes(k)) &&
    new Set(used).size === used.length, 'correlation')
  check(Object.entries(schema.conditions ?? {}).every(([k, v]) => legal(k) && (v === null || v === 0 || v === 1)))
  check(Object.entries(schema.confirmedProbabilities ?? {}).every(([k, p]) =>
    Object.hasOwn(schema.conditions ?? {}, k) && Number.isFinite(p) && p >= 0 && p <= 1), 'fact-probability')
  const maxSd = schema.maxSd ?? 0.278
  check(Number.isFinite(maxSd) && maxSd > 0 && maxSd <= 0.5)
  return { dimensions, groups, maxSd, id: digest([modelVersion, dimensions, groups]) }
}

// 同一组相关评分先取均值作为一组的强度，再按组内比例分配。
// 归一化后一次决定总共只贡献 1 份证据。重复理由不出现在计数器中。
export function ballot(schema: Schema, input: Weights) {
  const { dimensions, groups } = schemaInfo(schema)
  check(Object.keys(input).length === dimensions.length && dimensions.every(k =>
    Object.hasOwn(input, k) && Number.isFinite(input[k]) && input[k] >= 0), 'dimensions')
  const values = indexed(dimensions, k => input[k])
  for (const group of groups) for (const k of group) values[k] /= group.length
  return normalize(values)
}

export function calculate(schema: Schema, votes: Vote[], points: Checkpoint[]) {
  const { dimensions } = schemaInfo(schema)
  const ids = votes.map(v => v.key)
  const last = points.findLast(p => p.count <= votes.length && p.digest === digest(ids.slice(0, p.count)))
  const g = votes[0]?.personal ?? uniform(dimensions)
  const alpha = last ? { ...last.alpha } : indexed(dimensions, k => kappa * g[k])
  for (const v of votes.slice(last?.count ?? 0)) {
    for (const k of dimensions) alpha[k] += v.score[k]
  }
  return { alpha, checkpoint: last?.version ?? 0 }
}
export function interval(alpha: Weights) {
  const total = sum(Object.values(alpha))
  return indexed(Object.keys(alpha), k => marginal(alpha[k], total - alpha[k]))
}
export function checkpoint(p: Profile, pending: Pending, at: number) {
  const version = ++p.serial
  p.votes = pending.votes
  p.active = version
  p.points.push({
    version, approvedAt: at, alpha: pending.alpha, count: p.votes.length, digest: digest(p.votes.map(v => v.key)),
  })
  p.dirty = false
  p.pending = null
}

// 每个检查点都是一个前缀。首个失效观测以及它后面的所有检查点都不能继续用。
export function withdraw(profiles: Profile[], event: Invalidation) {
  const ids = new Set(event.factIds)
  const affected = (v: Vote) => v.sources.some(id => ids.has(id)) ||
    event.decisions.some(ref => ref.id === v.ref.id && ref.revision === v.ref.revision)
  for (const p of profiles) {
    if (p.pending?.votes.some(affected)) p.pending = null
    const first = p.votes.findIndex(affected)
    if (first < 0) continue
    p.points = p.points.filter(point => point.count <= first)
    p.votes = p.votes.filter(v => !affected(v))
    p.active = null
    p.pending = null
    p.dirty = true
  }
}
