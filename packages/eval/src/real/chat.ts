import { setTimeout as sleep } from 'node:timers/promises'
import {
  assess, isQuestion, memoryRead, modelCircuit, runChat, sentences,
  type Authority, type ContextRow, type DeliveryCut, type DeliveryStats, type Model, type Scope,
} from '@prism/agent-core'
import { memoryRunDatabase, memoryRunStore, type OperationRecord } from '@prism/agent-core/run-store'
import { flash } from '@prism/model/deepseek'
import { skill } from '../reference.ts'
import { billing, quote } from './budget.ts'
import type { Draft } from './stories.ts'
import type { Exchange } from './actor.ts'

export type Arm = 'P' | 'B1'
export interface Turn extends Exchange {
  n: number
  source: 'model' | 'program'
  question?: string
  cites: string[]
  rejected: string[]
  cuts?: DeliveryCut[]
  codes: string[]
  ms: number
  strategy?: string
  delivery?: DeliveryStats
}
const clock = { now: Date.now, sleep: (ms: number, signal: AbortSignal) => sleep(ms, undefined, { signal }) }
const circuit = modelCircuit(clock)
const profile = { mode: 'chat', funding: 'personal' } as const
const countTokens = (s: string) => Math.ceil(Buffer.byteLength(s) / 2) + 256
const scope: Scope = { userId: 'actor', matterId: 'comparison', topicRevision: 1 }
const row = { scope, version: 1 }
// SKILL.md 第 3 条的序列化约束只适用于旧离线接口。保留它的停止准则。
export const conversationSkill = skill.replace(/3\. 在选问接口只交[^。]+。/, '3. ')

function draftRows(d: Draft): ContextRow[] {
  const rows: ContextRow[] = []
  for (const i of [0, 1]) {
    rows.push({ ...row, id: 'route' + i, kind: 'route', text: d.routes[i] },
      { ...row, id: 'reason' + i, kind: 'reason', text: d.reasons[i], routeId: 'route' + i, specific: true },
      { ...row, id: 'cond' + i, kind: 'condition', text: d.doubts[i], reasonIds: ['reason' + i],
        criterion: { effects: { route0: i ? [0, 0] : [-1, 1], route1: i ? [-1, 1] : [0, 0] } } })
  }
  rows.push({ ...row, id: 'assume', kind: 'assumption', text: '暂按两条路线都能落实比较，仍需核实' })
  return rows
}

// 将已提交操作投影为下一轮的可见快照。需本人确认的候选不转正。
function apply(rows: ContextRow[], record: OperationRecord, event: string) {
  const { op, args, effects, source } = record
  const id = 'event:' + event
  const text = String(args.text ?? args.value ?? args.question ?? args.label ?? args.name ?? source?.quote ?? '')
  const base = { ...row, id, text }
  if (effects.some(e => e.mode === 'confirm')) {
    rows.push({ ...base, id: id + ':candidate', kind: 'candidate', slot: String(args.slot ?? (op === 'set_lean' ? 'lean' :
      op === 'add_reason' ? 'reason:' + args.route : op.endsWith('route') ? 'routes' : id)) })
    if (!effects.some(e => e.part === 'content' && e.mode === 'direct')) return
  }
  if (op === 'set_fact' || op === 'set_lean' || op === 'mark') {
    rows.push({ ...base, kind: 'fact', slot: (args.slot ?? 'lean') as 'limit' | 'lean' | 'deadline' | 'experience',
      state: (args.status ?? 'known') as 'none' | 'unsure' | 'known', routeId: args.route as string | undefined,
      version: rows.length + 1 })
  } else if (op === 'add_gap' && source) {
    rows.push({ ...base, kind: 'gap', gapKind: args.kind as 'vague' | 'conflict' | 'crux' | 'assumption',
      status: 'open', key: id, about: args.about as string[], basis: source })
  } else if (op === 'resolve_gap') {
    const g = assess(rows).open.find(x => x.key === args.gap)
    if (g) {
      const before = rows.findIndex(x => x.kind === 'gap' && x.key === g.key)
      const item = { ...base, kind: 'gap' as const, key: g.key, text: g.question, gapKind: g.kind,
        status: args.status as 'resolved' | 'declined', about: g.about }
      if (before < 0) rows.push(item)
      else rows[before] = item
    }
  } else if (op === 'add_note' || op === 'add_reason') rows.push({ ...base, kind: 'note' })
}

// 两臂唯一不同的输入是选问权和对应说明。用户、工具、用量、时限和交付规则共用产品入口。
export async function respond(arm: Arm, draft: Draft, past: Turn[], user: string, model: Model,
  rows: ContextRow[]): Promise<Turn> {
  const n = past.length + 1, currentId = 'm' + n
  if (!past.length) rows.push(...draftRows(draft))
  rows.push({ ...row, id: currentId, kind: 'message', role: 'user', text: user,
    correction: n === 7, negation: n === 4 })
  const codes: string[] = [], rejected: string[] = []
  const cuts: DeliveryCut[] = []
  const t = performance.now()
  const database = memoryRunDatabase()
  database.seed(scope, 1, rows.filter(r => r.kind === 'message' && r.role === 'user'))
  const runs = memoryRunStore(scope.userId, { database })
  const created = await runs.create({ scope, profile, origin: { kind: 'user', requestId: currentId },
    matterVersion: 1, grantVersion: 1, plan: [] })
  const run = await runs.claim({ runId: created.runId, scope, expectedVersion: created.version }, 'eval', 21000)
  const authority = (): Authority => ({
    role: 'main', scope, grantVersion: 1, matterVersion: database.matters.values().next().value!.version,
    allowedTools: ['locate_quote', 'read_source'], tools: [{ name: 'locate_quote', kind: 'read' },
      { name: 'read_source', kind: 'read' }], remainingActions: 17, denied: [], reopened: [], purposes: [],
    canAffordSearch: false, canStartTask: false, continueRequested: false,
  })
  const out = await runChat(run, { clock, circuit, model, runs, authority, pricing: { quote },
    trace: { emit(e) { codes.push(e.type + (e.code ? ':' + e.code : '')) } }, read: memoryRead(rows, () => {
      if (!codes.includes('duplicate_id')) codes.push('duplicate_id')
    }) },
  { modelId: flash, billing, purpose: 'decision', currentId, countTokens,
    independent: arm === 'B1', capability: arm === 'B1' ? conversationSkill : undefined,
    onCut(cut) { cuts.push(cut) }, // 仅限仓库外核验，不进入模拟用户、评审提示或公开追踪。
    // 每次拦截都留在逐次 trace 和原始调用里。只把同轮唯一的未展示问句交给语义评审。
    removed(text) {
      const question = text.trim()
      if (isQuestion(question) && !rejected.includes(question)) rejected.push(question)
    } })
  const ms = Math.round(performance.now() - t)
  if (!('reply' in out)) throw new Error('stale_conversation')
  const cites: string[] = []
  if ('reply' in out && out.reply.name === 'answer') for (const id of out.reply.args.cites) {
    cites.push(rows.find(r => r.id === id)?.text ?? '无法定位')
  }
  for (const [event, record] of database.operations) apply(rows, record, event)
  const { source, delivery } = out
  if (out.reply.name !== 'answer') throw new Error('unexpected_permission')
  const answer = out.reply.args.text
  const question = source === 'model' ? sentences(answer).complete.find(isQuestion)?.trim() : undefined
  rows.push({ ...row, kind: 'message', id: 'a' + n, role: 'assistant', text: answer,
    askedKey: delivery.afterFallback ? delivery.choice?.key : undefined })
  return { n, user, source, question, answer, delivery, strategy: delivery.choice?.strategy, codes, rejected, cuts, ms, cites }
}
