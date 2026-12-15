import { bindReceipt, collect, countInput, dailyBudget, newRunBudget, reserve, settle } from '@prism/agent-core'
import { fakeModel, type ModelRequest, type Script } from '@prism/model/fake'
import { hash, scenarios } from './fixtures.ts'
import { fakeReference, ReferenceFailure, runReference, skill, type Input, type Profile, type Reference } from './reference.ts'
import type { Event } from './score.ts'
import { fixed, type Decision } from './simulator.ts'
import { paired, summary } from './statistics.ts'

type Options = { scripts?: Script[], observe?(req: ModelRequest): void }
type Attempt = Extract<Event, { type: 'attempt' }>
const layers = ['claims', 'evidence', 'assumptions', 'conditions', 'blindSpots'] as const

// 仅为传输回归提供默认剧本，与 #12 的固定顺序保持一致。可传入完全不同的 fake 剧本。
function scripted(action: 'pick' | 'render', { state }: Input): Script {
  const text = JSON.stringify(action === 'pick' ? fixed(state) : {
    claims: [...state.routes, '暂无倾向'], evidence: state.reasons, assumptions: [state.assumption],
    conditions: state.history.map(r => r.key + '=' + r.value),
    blindSpots: state.available.length ? state.available : ['仍需人工核对'],
  })
  return { events: [
    { type: 'text_delta', text: text.slice(0, 5) }, { type: 'text_delta', text: text.slice(5) },
    { type: 'usage', usage: { inputMissTokens: 100, inputHitTokens: 0, outputTokens: 20 } },
    { type: 'done', stopReason: 'stop' },
  ] }
}

function decision(v: unknown, { state }: Input): Decision {
  if (typeof v === 'object' && v && 'type' in v) {
    if (v.type === 'stop' && Object.keys(v).length === 1) return { type: 'stop' }
    if (v.type === 'ask' && Object.keys(v).length === 2 && 'key' in v && typeof v.key === 'string' &&
      state.remaining > 0 && state.available.includes(v.key)) return { type: 'ask', key: v.key }
  }
  throw new Error('invalid_decision')
}
function profile(v: unknown): Profile {
  if (typeof v !== 'object' || !v || Object.keys(v).length !== layers.length ||
    !layers.every(key => {
      const lines: unknown = Reflect.get(v, key)
      return Array.isArray(lines) && lines.length > 0 && lines.every(line => typeof line === 'string' && line.trim())
    })) throw new Error('invalid_profile')
  return v as Profile
}

export function fakeB1(options: Options = {}): Reference {
  let serial = 0
  const scriptedModel = options.scripts && fakeModel(options.scripts)
  async function loop<T>(action: 'pick' | 'render', input: Input, parse: (v: unknown, i: Input) => T) {
    if (input.skill !== skill || input.allowedTools.length) throw new Error('outside_snapshot')
    const records: Attempt[] = []
    const model = scriptedModel ?? fakeModel([scripted(action, input)])
    const id = 'B1-' + ++serial
    let accounts = { daily: dailyBudget(0, 'team'), run: newRunBudget(id, { mode: 'chat', funding: 'team' }) }
    const messages: ModelRequest['messages'][number][] = [{
      role: 'user', content: JSON.stringify({ action, state: input.state, ...(action === 'render' && { layers }) }),
    }]
    let latest = null
    const until = performance.now() + 8000
    try {
      for (const attempt of [1, 2] as const) {
        const timeoutMs = Math.floor(until - performance.now())
        if (timeoutMs < (attempt === 1 ? 1 : 5000)) break
        const req: ModelRequest = { system: input.skill, messages: [...messages], tools: [], effort: 'low', maxTokens: 2000, timeoutMs }
        const inputTokens = countInput({ countTokens: s => Math.ceil(s.length / 3), tools: req.tools }, req.system, req.messages)
        const call = { provider: 'fake', billingAccountRef: 'offline', inputTokens, inputLimit: 8000, maxTokens: req.maxTokens,
          quote: { version: 'fake-0', period: 'offline', miss: 0, hit: 0, output: 0 } }
        const start = reserve(accounts, { runId: id, step: 1, attempt }, call, { nowMs: 0, activeMs: 8000 - timeoutMs, latest })
        if (start.kind !== 'started') break
        options.observe?.(structuredClone(req))
        const out = await collect(model, req, new AbortController().signal)
        const bill = out.receipt && bindReceipt(call, out.receipt)
        const end = settle(start.accounts, start.charge, bill, null)
        latest = end.charge
        records.push({ type: 'attempt', id: id + '-' + attempt, pending: latest.state !== 'settled',
          microCny: end.accounts.run.money.settled - accounts.run.money.settled })
        accounts = end.accounts
        if (out.error || out.stop !== 'stop' || latest.state !== 'settled') break
        try {
          if (out.calls.length) throw new Error('unauthorized_tool')
          return { value: parse(JSON.parse(out.text), input), records, elapsedMs: null }
        } catch {
          messages.push({ role: 'user', content: '格式或代号无效。仅提交当前接口的 JSON，不附带其他字段。' })
        }
      }
      throw new ReferenceFailure(records)
    } finally { model.discardReasoning() }
  }
  return { arm: 'B1', mode: 'fake', pick: i => loop('pick', i, decision), render: i => loop('render', i, profile) }
}

export async function replayB1() {
  const cases = scenarios('development')
  const rows = [], reference = []
  let sameChoices = 0, attempts = 0, pending = 0
  for (const item of cases) {
    const row = await runReference(item, fakeB1())
    const base = await runReference(item, fakeReference('B1'))
    if (hash(row.history) === hash(base.history) && row.status === base.status) sameChoices++
    for (const e of row.trace.events) if (e.type === 'attempt') { attempts++; pending += +e.pending }
    rows.push(row)
    reference.push(base)
  }
  return { mode: 'fake', skill: hash(skill), summary: summary(cases.map(c => c.id), rows), attempts, pending, sameChoices,
    profiles: rows.filter(r => !!r.profile).length, versusFixedFake: paired(rows, reference), blindScore: null }
}
if (import.meta.main) console.log(JSON.stringify(await replayB1(), null, 2))
