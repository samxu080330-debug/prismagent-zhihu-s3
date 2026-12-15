import { setTimeout as sleep } from 'node:timers/promises'
import {
  assess, bindReceipt, collect, continuation, countInput, dailyBudget, memoryRead, modelCircuit, newRunBudget,
  reserve, runChat, settle, uniqueKeys, type AttemptCharge, type Authority, type ContextRow, type Model,
  type ModelMessage, type ModelRequest, type Scope,
} from '@prism/agent-core'
import { memoryRunDatabase, memoryRunStore, type OperationRecord } from '@prism/agent-core/run-store'
import { decodeCalls, deepSeekTools } from '@prism/contracts/actions/deepseek'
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
  codes: string[]
  ms: number
  strategy?: string
}
const clock = { now: Date.now, sleep: (ms: number, signal: AbortSignal) => sleep(ms, undefined, { signal }) }
const circuit = modelCircuit(clock)
const profile = { mode: 'chat', funding: 'personal' } as const
const countTokens = (s: string) => Math.ceil(Buffer.byteLength(s) / 2) + 256
const tools = deepSeekTools.filter(t => ['answer', 'ask_user', 'propose'].includes(t.function.name))
const scope: Scope = { userId: 'actor', matterId: 'comparison', topicRevision: 1 }
const row = { scope, version: 1 }
const instruction = '只用原生工具。先按需 propose，再以 ask_user 或 answer 结束。可直接只交结束动作。回答简洁，不替用户决定。' +
  '引用原话只用中文双引号，cites 填本次材料代号。完整剖面要有主张、两侧具体依据、假设、变化条件、盲点与下一步。' +
  '用户要剖面或明确比较时，在 answer.text 末尾另起一行写“证据偏向：甲”或“证据偏向：乙”，甲是草稿第一条，乙是第二条；无法比较写“证据偏向：未知”。'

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
function apply(rows: ContextRow[], record: OperationRecord) {
  const { op, args, effects, source } = record
  const id = 'event' + rows.length
  const text = String(args.text ?? args.value ?? args.question ?? args.label ?? args.name ?? source?.quote ?? '')
  const base = { ...row, id, text }
  if (effects.some(e => e.mode === 'confirm')) {
    rows.push({ ...base, kind: 'candidate', slot: String(args.slot ?? (op === 'set_lean' ? 'lean' :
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

// 观察原生提问在业务校验之前进行。只留问句，不记工具参数、推理或请求头。
function observe(inner: Model, attempts: string[][]): Model {
  return {
    discardReasoning: () => inner.discardReasoning(),
    async *generate(req, signal) {
      const questions: string[] = []
      attempts.push(questions)
      for await (const e of inner.generate(req, signal)) {
        if (e.type === 'tool_call' && e.name === 'ask_user') {
          try {
            const q = JSON.parse(e.argsJson)?.question
            if (typeof q === 'string' && q.trim()) questions.push(q)
          } catch { /* 无法解码的参数交给原校验器。 */ }
        }
        yield e
      }
    },
  }
}
type Reply = Pick<Turn, 'answer' | 'source' | 'question' | 'cites' | 'strategy'>
const fallback: Reply = { source: 'program', answer: '本轮未交付有效回复。', cites: [] }
function present(question: string, why: string, options: readonly { text: string }[]) {
  return [question, why, ...options.map(x => x.text)].join('\n')
}

async function prism(model: Model, rows: ContextRow[], currentId: string, codes: string[]): Promise<Reply> {
  const database = memoryRunDatabase()
  database.seed(scope, 1, rows.filter(r => r.kind === 'message' && r.role === 'user'))
  const runs = memoryRunStore(scope.userId, { database })
  const created = await runs.create({ scope, profile, origin: { kind: 'user', requestId: currentId },
    matterVersion: 1, grantVersion: 1, plan: [] })
  const run = await runs.claim({ runId: created.runId, scope, expectedVersion: created.version }, 'eval', 10000)
  const authority = (): Authority => ({
    role: 'main', scope, grantVersion: 1, matterVersion: database.matters.values().next().value!.version,
    allowedTools: [], tools: [], remainingActions: 4, denied: [], reopened: [], purposes: [],
    canAffordSearch: false, canStartTask: false, continueRequested: false,
  })
  const strategy = assess(rows).strategy
  const out = await runChat(run, { clock, circuit, model, runs, authority, pricing: { quote },
    trace: { emit(e) { if (e.code) codes.push(e.code) } }, read: memoryRead(rows) },
  { modelId: flash, billing, purpose: 'decision', currentId, countTokens, capability: instruction +
    '按可问清单原句提问，优先最有用的。可用 mark 记录无倾向，resolve_gap 关闭已回答或拒答的疑问。' })
  const cites: string[] = []
  if ('reply' in out && out.reply.name === 'answer') for (const id of out.reply.args.cites) {
    cites.push(rows.find(r => r.id === id)?.text ?? '无法定位')
  }
  for (const record of database.operations.values()) apply(rows, record)
  if (!('reply' in out)) return { ...fallback, strategy }
  if (out.reply.name === 'ask_user') {
    const { question, why, options } = out.reply.args
    return { question, answer: present(question, why, options), cites, source: out.source, strategy }
  }
  if (out.reply.name === 'answer') return { answer: out.reply.args.text, cites, source: out.source, strategy }
  throw new Error('unexpected_permission')
}

async function baseline(model: Model, rows: ContextRow[], codes: string[]): Promise<Reply> {
  const start = Date.now(), id = 'b1'
  let accounts = { daily: dailyBudget(start, 'personal'), run: newRunBudget(id, profile) }
  const refs = new Map<string, string>()
  const messages: ModelMessage[] = []
  const draft = rows.filter(r => r.kind !== 'message').map((r, i) => {
    const ref = 'd' + (i + 1)
    refs.set(ref, r.text)
    return [ref, r.kind, r.text]
  })
  messages.push({ role: 'user', content: '已确认草稿（按甲、乙排序）' + JSON.stringify(draft) })
  for (const r of rows) if (r.kind === 'message') {
    if (r.role === 'user') refs.set(r.id, r.text)
    messages.push({ role: r.role, content: '[' + r.id + '] ' + r.text })
  }
  const system = skill + '\n本次为自然对话接口，不使用第3条选问JSON接口。' + instruction +
    '由你根据全对话自选下一问，fills 自拟简短代号。历史原话完整保留，提案可选。只引草稿或用户消息代号。'
  let latest: AttemptCharge | null = null
  try {
    for (const attempt of [1, 2] as const) {
      const nowMs = Date.now(), activeMs = nowMs - start, timeoutMs = 8000 - activeMs
      if (timeoutMs < (attempt === 1 ? 1 : 5000)) break
      const req: ModelRequest = { system, messages, tools, maxTokens: 2000, effort: 'low', timeoutMs }
      const call = { ...billing, inputTokens: countInput({ countTokens, tools }, system, messages),
        inputLimit: 8000, maxTokens: req.maxTokens, quote: quote(nowMs) }
      const begun = reserve(accounts, { runId: id, step: 1, attempt }, call, { nowMs, activeMs, latest })
      if (begun.kind !== 'started') { codes.push('denied'); break }
      const result = await collect(model, req, new AbortController().signal)
      const paid = settle(begun.accounts, begun.charge, result.receipt && bindReceipt(call, result.receipt), null)
      accounts = paid.accounts
      latest = paid.charge
      if (result.error || result.stop !== 'tool_calls' || latest.state !== 'settled' || Date.now() - start >= 8000) {
        codes.push(Date.now() - start >= 8000 ? 'timeout' : 'transport')
        break
      }
      try {
        result.calls.forEach(c => uniqueKeys(c.argsJson))
        const decoded = decodeCalls(result.calls, 'chat')
        if (decoded.some(c => !tools.some(t => t.function.name === c.call.name))) throw new Error('denied')
        const end = decoded.at(-1)!.call
        if (end.name === 'answer') {
          const cites = end.args.cites.map(r => {
            if (!refs.has(r)) throw new Error('invalid_citation')
            return refs.get(r)!
          })
          return { source: 'model', answer: end.args.text, cites }
        }
        if (end.name === 'ask_user') {
          const { question, why, options } = end.args
          return { source: 'model', question, answer: present(question, why, options), cites: [] }
        }
        throw new Error('missing_end')
      } catch {
        codes.push('validation')
        const text = '整批未采用。检查参数、代号和结束动作，最后只能有一个 answer 或 ask_user。'
        messages.push(...(result.calls.length > 0 && result.calls.length <= 4
          ? continuation(result.calls, result.calls.map(c => ({ callId: c.callId, text })))
          : [{ role: 'user' as const, content: text }]))
      }
    }
    return fallback
  } finally { model.discardReasoning() }
}

export async function respond(arm: Arm, draft: Draft, past: Turn[], user: string, model: Model,
  rows: ContextRow[]): Promise<Turn> {
  const n = past.length + 1, currentId = 'm' + n
  if (!past.length) rows.push(...draftRows(draft))
  rows.push({ ...row, id: currentId, kind: 'message', role: 'user', text: user,
    correction: n === 7, negation: n === 4 })
  const codes: string[] = [], attempts: string[][] = []
  const observed = observe(model, attempts)
  const t = performance.now()
  const result = arm === 'P' ? await prism(observed, rows, currentId, codes) : await baseline(observed, rows, codes)
  const ms = Math.round(performance.now() - t)
  rows.push({ ...row, kind: 'message', id: 'a' + n, role: 'assistant', text: result.answer })
  const last = attempts.at(-1)
  if (last && result.question && last.at(-1) === result.question) last.pop()
  return { n, user, ...result, codes, rejected: attempts.flat(), ms }
}
