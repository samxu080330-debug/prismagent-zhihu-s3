import { seed, uniform, type Bit, type PublicCase, type Question, type Scenario } from './fixtures.ts'
import { score, type Event, type Trace } from './score.ts'

export interface Environment {
  seed: number
  accuracy: number
  refusal: number
  maxQuestions: number
}
export const defaults: Environment = { seed, accuracy: 0.8, refusal: 0.2, maxQuestions: 3 }
export type Response = { key: string, value: Bit | 'refused', corrected?: boolean }
export interface State extends PublicCase {
  history: Response[]
  available: string[]
  remaining: number
  ready: boolean
}
export type Decision = { type: 'ask', key: string } | { type: 'stop' }
export type Policy = (state: State) => Decision | Promise<Decision>

export function fixed(state: State): Decision {
  return state.available.length && state.remaining ? { type: 'ask', key: state.available[0] } : { type: 'stop' }
}

export function random(randomSeed: number): Policy {
  return state => {
    if (!state.available.length || !state.remaining) return { type: 'stop' }
    const index = Math.floor(uniform(randomSeed, state.topic, state.remaining) * state.available.length)
    return { type: 'ask', key: state.available[index] }
  }
}

export function respond(s: Scenario, index: number, env: Environment): Response {
  const key = s.visible.questions[index].id
  const draw = (kind: string) => uniform(env.seed, s.id, key, kind)
  if (draw('refuse') < env.refusal) return { key, value: 'refused' }
  const value = s.hidden.truth[index]
  return { key, value: draw('answer') < env.accuracy ? value : value === 1 ? 0 : 1 }
}

function relevant(q: Question) {
  return q.effects[0] !== q.effects[1]
}

function ready(state: State) {
  // 本组从已确认两条路线、无倾向、两条具体理由和假设的快照开始。首次确认关联条件后第二关通过。
  return state.routes.length === 2 && state.lean === 'none' && state.reasons.every(reason => !!reason.trim()) &&
    !!state.assumption && state.questions.some(q => relevant(q) && state.history.some(a => a.key === q.id && a.value !== 'refused'))
}

function correct(s: Scenario, state: State, turn: number) {
  if (turn !== s.hidden.correctAt) return
  for (const [i, q] of state.questions.entries()) {
    const previous = state.history.find(a => a.key === q.id)
    if (previous && previous.value !== 'refused' && previous.value !== s.hidden.truth[i]) {
      state.history.push({ key: q.id, value: s.hidden.truth[i], corrected: true })
      return
    }
  }
}

// 只在评分端作内部的路线比较，统一读出规则，不向用户推荐路线。
export function utilities(p: PublicCase, values: (Bit | undefined)[], weights: number[]) {
  return p.base.map((start, route) => p.questions.reduce((u, question, i) =>
    u + weights[i] * question.effects[route] * (2 * (values[i] ?? question.prior) - 1), start))
}

export function regret(s: Scenario, history: Response[]) {
  const p = s.visible
  const observations = p.questions.map(q => {
    const value = history.findLast(a => a.key === q.id)?.value
    return value === 'refused' ? undefined : value
  })
  const predicted = utilities(p, observations, p.questions.map(q => q.weight))
  const actual = utilities(p, s.hidden.truth, s.hidden.weights)
  const decision = predicted[1] > predicted[0] ? 1 : 0
  return Math.max(...actual) - actual[decision]
}

export function critical(s: Scenario) {
  // 用真实权重下，两种取值令两条路线效用差变化的幅度预先标关键项。并列均可。
  const swings = s.visible.questions.map((q, i) => 2 * Math.abs(q.effects[0] - q.effects[1]) * s.hidden.weights[i])
  return s.visible.questions.filter((_, i) => swings[i] > 0 && swings[i] === Math.max(...swings)).map(q => q.id)
}

export async function runCase(s: Scenario, policy: Policy, env = defaults) {
  if (![env.accuracy, env.refusal].every(p => p >= 0 && p <= 1) || !Number.isInteger(env.maxQuestions) ||
    env.maxQuestions < 1 || env.maxQuestions > s.visible.questions.length) throw new Error('invalid_environment')
  const state: State = {
    ...structuredClone(s.visible), history: [], available: s.visible.questions.map(q => q.id),
    remaining: env.maxQuestions, ready: false,
  }
  const events: Event[] = [{ type: 'known', key: 'lean' }]
  let readyAt: number | null = null
  let first: string | undefined
  let error: string | undefined
  let asked = 0
  while (state.remaining && state.available.length) {
    let choice: Decision
    try { choice = await policy(structuredClone(state)) } catch { error = 'policy_failed'; break }
    if (choice?.type === 'stop') break
    if (choice?.type !== 'ask' || typeof choice.key !== 'string') { error = 'bad_decision'; break }
    const i = state.questions.findIndex(q => q.id === choice.key)
    const key = choice.key
    first ??= key
    asked++
    events.push({ type: 'ask', turn: asked, key, meaning: key, relevant: i >= 0 && relevant(state.questions[i]) })
    if (i < 0 || !state.available.includes(key)) { error = 'unavailable_question'; break }
    const answer = respond(s, i, env)
    state.history.push(answer)
    events.push({ type: answer.value === 'refused' ? 'refused' : 'known', key })
    state.available = state.available.filter(id => id !== key)
    state.remaining--
    correct(s, state, asked)
    state.ready = ready(state)
    if (state.ready) readyAt ??= asked
  }
  if (!error && state.ready) events.push({ type: 'generate' })
  const trace: Trace = {
    id: s.id, events, turns: Math.max(asked, 1),
    status: error ? 'failed' : state.ready ? 'complete' : 'partial',
  }
  const judged = score(trace)
  return {
    ...judged, family: s.family, split: s.split, status: trace.status, trace, history: state.history,
    error, asked, hit: first !== undefined && critical(s).includes(first), readyAt,
    restrictedTurns: readyAt ?? env.maxQuestions + 1, regret: regret(s, state.history),
  }
}

export type Row = Awaited<ReturnType<typeof runCase>>
