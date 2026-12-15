import { read, uniform, type Scenario } from './fixtures.ts'
import { basic, score, type Event, type Trace } from './score.ts'
import { defaults, fixed, runCase, type Decision, type Environment, type State } from './simulator.ts'

export type Arm = 'B1' | 'B2'
export const skill = read('eval/baselines/SKILL.md').replaceAll('\r\n', '\n')
export interface Input {
  skill: string
  allowedTools: readonly string[]
  state: State
}
export interface Profile {
  claims: string[]
  evidence: string[]
  assumptions: string[]
  conditions: string[]
  blindSpots: string[]
}

// 回执来自外层工具代理和时钟。被测模型只产生 decision 或 profile。
interface Metered<T> {
  value: T
  elapsedMs: number | null
  records: Extract<Event, { type: 'attempt' | 'write' | 'quote' | 'search' }>[]
}
export class ReferenceFailure extends Error {
  records: Metered<unknown>['records']
  constructor(records: Metered<unknown>['records']) {
    super('reference_failed')
    this.records = records
  }
}
export interface Reference {
  arm: Arm
  mode: 'fake' | 'live'
  pick(input: Input): Promise<Metered<Decision>>
  render(input: Input): Promise<Metered<Profile>>
}

function metered<T>(value: T): Metered<T> {
  return { value, elapsedMs: null, records: [] }
}

export function fakeReference(arm: Arm): Reference {
  return {
    arm, mode: 'fake',
    async pick({ state }) { return metered(fixed(state)) },
    async render({ state }) {
      return metered({
        claims: [...state.routes, '暂无倾向'], evidence: state.reasons, assumptions: [state.assumption],
        conditions: state.history.map(r => r.key + '=' + r.value),
        blindSpots: state.available.length ? [...state.available] : ['仍需人工核对'],
      })
    },
  }
}

const input = (state: State): Input => ({ skill, state: structuredClone(state), allowedTools: [] })

export async function runReference(s: Scenario, adapter: Reference, env: Environment = defaults) {
  if (adapter.mode !== 'fake') throw new Error('offline_only')
  const records: Event[] = []
  let elapsed: number | null = 0
  const meter = <T>(response: Metered<T>) => {
    records.push(...response.records)
    if (response.elapsedMs === null || elapsed === null) elapsed = null
    else elapsed += response.elapsedMs
    return response.value
  }
  const failure = (e: unknown): never => {
    if (e instanceof ReferenceFailure) records.push(...e.records)
    elapsed = null
    throw e
  }
  const row = await runCase(s, async state => meter(await adapter.pick(input(state)).catch(failure)), env)
  let profile: Profile | undefined
  const trace: Trace = { ...row.trace, events: [...row.trace.events] }
  if (row.status === 'complete') {
    const final: State = {
      ...s.visible, history: row.history, ready: true, remaining: env.maxQuestions - row.asked,
      available: s.visible.questions.map(q => q.id).filter(id => !row.history.some(r => r.key === id)),
    }
    try {
      profile = meter(await adapter.render(input(final)).catch(failure))
      if (!complete(profile)) throw new Error('incomplete_profile')
    } catch {
      trace.status = 'failed'
      trace.events = trace.events.filter(e => e.type !== 'generate')
    }
  }
  trace.events.push(...records)
  const judged = score(trace, basic)
  return {
    ...row, ...judged, status: trace.status, trace, arm: adapter.arm, profile, elapsedMs: elapsed,
    costMicroCny: records.some(r => r.type === 'attempt') && !records.some(r => r.type === 'attempt' && r.pending)
      ? judged.spent : null,
    blindScore: null, mode: adapter.mode,
  }
}

function complete(p: Profile) {
  return [p.claims, p.evidence, p.assumptions, p.conditions, p.blindSpots]
    .every(lines => Array.isArray(lines) && lines.some(line => line.trim()))
}

// 固定同一确认快照，跳过自然对话。评审端仅收到 sheet，映射由主持人另存。
export async function blindPair(snapshot: State, left: Reference, right: Reference, salt: string) {
  if (left.mode !== 'fake' || right.mode !== 'fake') throw new Error('offline_only')
  if (!snapshot.ready) throw new Error('snapshot_not_ready')
  const arms = uniform(salt, snapshot.topic) < 0.5 ? [left, right] : [right, left]
  const profiles = await Promise.all(arms.map(async arm => (await arm.render(input(snapshot))).value))
  if (!profiles.every(complete)) throw new Error('incomplete_profile')
  return {
    sheet: { topic: snapshot.topic, A: profiles[0], B: profiles[1] },
    key: { A: arms[0].arm, B: arms[1].arm },
  }
}
