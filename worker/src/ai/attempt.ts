import { validateA1Chat, validateToolOutput, type A1Chat, type A2, type A4, type ToolOutputs, type ToolKind } from '@prism/shared'
import type { AssembleInput } from './assemble'
import type { ChatTier } from './config'
import { acceptA3Nodes, checkA1Chat, repairA1, repairA1Chat, repairA2, repairA5, validateBusiness, type ValidationContext } from './validate'
import type { SettleParams } from '../do/metrics'

import type { BoardSourceGuard } from '../modules/b3/board-sources'

export interface ComparisonGrant {
  userId: string
  versionId: string
  targetKind: 'version' | 'matter'
  targetId: string
  scope: { reasons: boolean; conditions: boolean }
}

/** Internal DO RPC. All data is selected by the owning task, never by the public HTTP caller. */
export interface RunSpec extends AssembleInput {
  runId: string
  modelMatterId?: string
  recoveryOwner?: { userId: string; epoch: number }
  /** Set only by the matter owner from its persisted creation mode. */
  replaySample?: 'career' | 'research' | 'unmatched'
  /** 只供评测脚本选择 A1.chat 的模型档位；线上任务不设置，固定用 A1_CHAT。 */
  chatTier?: ChatTier
  deadlineAt?: number
  batch?: 1 | 2
  ask?: { matterId: string; target: string }
  detailedRouteAnalysis?: boolean
  snapshot?: { matterId: string; snapshotId: string }
  comparison?: ComparisonGrant
  boardSources?: BoardSourceGuard
  committedNodeCount?: number
  effectsFor?: string
  ids?: Partial<Record<'conditions' | 'reasons' | 'candidates' | 'diffs' | 'routes', string[]>>
  knownAtSave?: { savedAt: number; evidence: { diffId: string; basis: string; acquiredAt: number | null }[] }
}

export type RunCode = 'MODEL_OUTPUT_INVALID' | 'UPSTREAM_ERROR' | 'UPSTREAM_TIMEOUT' | 'RATE_LIMITED' | 'RULE_VIOLATION'
export type Receipt = Omit<SettleParams, 'runId'>
export type RunResult = (
  | { status: 'empty' | 'running' }
  | { status: 'uncertain'; reserved: boolean; usage: Receipt }
  | { status: 'done'; output: ToolOutputs[ToolKind] | A1Chat; reserved: boolean; usage: Receipt }
  | { status: 'failed'; code: RunCode; retryable?: boolean; issues?: string[]; reserved: boolean; usage: Receipt }
) & { personal?: true } & SubmissionDetails

export function validationContext(spec: RunSpec): ValidationContext {
  const utteranceId = spec.kind === 'A1' ? (spec.state as { utteranceId?: string } | undefined)?.utteranceId : undefined
  // A1.chat keeps every user message in its transcript. Quotes still come only from the current utterance.
  const said = spec.chat ? (spec.transcript ?? []).filter(entry => entry.role === 'user')
    : spec.blocks.filter(block => block.tag === 'user_said')
  const current = utteranceId ? said.find(block => block.id === utteranceId) : said.at(-1)
  return {
    manifest: spec.manifest,
    sources: {
      said: spec.kind === 'A1' ? current ? [current.text] : [] : said.map(block => block.text),
      materials: new Map(spec.blocks.filter(block => block.tag === 'material').map(block => [block.id, block.text])),
      searchSummaries: spec.blocks.filter(block => block.transient).map(block => block.text),
    },
    ids: Object.fromEntries(Object.entries(spec.ids ?? {}).map(([key, ids]) => [key, new Set(ids)])),
    a3Batch: spec.batch,
    detailedRouteAnalysis: spec.detailedRouteAnalysis,
  }
}

interface SubmissionDetails {
  dropped?: string[]
  keepCurrentReason?: true
  /** 已核对的搜索摘要引文只保留对应结果序号。 */
  checkedSearchQuotes?: number[]
}

interface CheckedSubmission extends SubmissionDetails {
  output?: ToolOutputs[ToolKind] | A1Chat
  issues?: string[]
}

function validateChat(spec: RunSpec, raw: unknown): CheckedSubmission {
  const parsed = validateA1Chat(raw)
  if (!parsed.ok) return { issues: parsed.errors.map(error => error.path + ': ' + error.keyword) }
  const { output, dropped } = repairA1Chat(parsed.value, validationContext(spec))
  const repairs: SubmissionDetails = dropped.length ? { dropped: dropped.map(i => i.path + ': ' + i.code) } : {}
  if (parsed.value.utterance_kind === 'preference_change' && output.utterance_kind === 'answer') repairs.keepCurrentReason = true
  const issues = checkA1Chat(output)
  return issues.length ? { issues: issues.map(i => i.path + ': ' + i.code), ...repairs } : { output, ...repairs }
}

export function validateSubmission(spec: RunSpec, raw: unknown): CheckedSubmission {
  if (spec.chat) return validateChat(spec, raw)
  const parsed = validateToolOutput(spec.kind, raw)
  if (!parsed.ok) return { issues: parsed.errors.map(error => error.path + ': ' + error.keyword) }
  if (spec.effectsFor && spec.kind==='A3') {
    const output=parsed.value as ToolOutputs['A3']
    const effects=output.nodes[0]?.depends_on_condition
    const routes=spec.ids?.routes ?? []
    const covers=routes.length>0 && routes.every(id=>[0,1].every(value=>effects?.effects.some(e=>e.route_id===id && e.value_index===value)))
    return output.nodes.length===1 && effects?.condition_id===spec.effectsFor && covers
      ? {output} : {issues:['nodes: incomplete_condition_effects']}
  }
  const ctx = validationContext(spec)
  if (spec.kind === 'A3') {
    const batch = acceptA3Nodes(parsed.value as ToolOutputs['A3'], ctx)
    const dropped = batch.dropped.flatMap(node => node.issues.map(i => i.path + ': ' + i.code))
    if (!batch.belowMinimum || (spec.committedNodeCount ?? 0) + batch.accepted.length >= 4) {
      return { output: { nodes: batch.accepted }, ...(dropped.length ? { dropped } : {}) }
    }
    return { issues: ['nodes: below_minimum', ...dropped] }
  }
  const state = spec.state as { purpose?: string; requestedSlot?: string; carriedSlots?: string[] } | undefined
  const repaired = spec.kind === 'A1' ? repairA1(parsed.value as ToolOutputs['A1'], ctx, state?.purpose)
    : spec.kind === 'A2' ? repairA2(parsed.value as A2, ctx)
    : spec.kind === 'A5' ? repairA5(parsed.value as ToolOutputs['A5'], ctx) : undefined
  if (repaired && 'allDropped' in repaired && repaired.allDropped) return { issues: repaired.dropped.map(i => i.path + ': ' + i.code) }
  const output = repaired?.output ?? parsed.value
  const businessIssues = validateBusiness<ToolKind>(spec.kind, output, ctx)
  if (spec.kind === 'A1') {
    const slot = (output as ToolOutputs['A1']).next_question.slot
    if (state?.requestedSlot ? slot !== state.requestedSlot : state?.purpose === 'ask_next' && state.carriedSlots?.includes(slot)) {
      businessIssues.push({ path: 'next_question.slot', code: 'invalid_dependency' })
    }
  }
  const dropped = repaired?.dropped.map(i => i.path + ': ' + i.code)
  const repairs: SubmissionDetails = dropped?.length ? { dropped } : {}
  if (spec.kind === 'A1' && (parsed.value as ToolOutputs['A1']).utterance_kind === 'preference_change' &&
      (output as ToolOutputs['A1']).utterance_kind === 'answer') repairs.keepCurrentReason = true
  if (businessIssues.length) return { issues: businessIssues.map(i => i.path + ': ' + i.code), ...repairs }
  if (spec.kind === 'A2') {
    const transient = new Set(spec.blocks.filter(block => block.transient).map(block => block.id))
    if (transient.size) {
      const checkedSearchQuotes: number[] = []
      const items = (output as A2).items.map((item, index) => {
        if (!transient.has(item.material_id) || !item.quote) return item
        checkedSearchQuotes.push(index)
        return { ...item, quote: '' }
      })
      return { output: { items }, checkedSearchQuotes, ...repairs }
    }
  }
  if (spec.kind === 'A4' && (spec.ids?.candidates?.length ?? 0) > (output as A4).reviews.length) {
    return { output, dropped: ['reviews: missing_review'] }
  }
  if (spec.kind === 'A6') {
    const history = spec.knownAtSave
    const items = (parsed.value as ToolOutputs['A6']).items.map(item => {
      if (item.suggested_type !== 'misunderstood') return item
      const known = history?.evidence.some(entry => entry.diffId === item.diff_id && entry.basis === item.basis &&
        entry.basis.trim() !== '' && entry.acquiredAt !== null && Number.isSafeInteger(entry.acquiredAt) &&
        entry.acquiredAt >= 0 && entry.acquiredAt < history.savedAt)
      return known ? item : { ...item, suggested_type: 'condition_changed' as const, basis: '无法证明当时已知' }
    })
    return { output: { items } }
  }
  return { output, ...repairs }
}
