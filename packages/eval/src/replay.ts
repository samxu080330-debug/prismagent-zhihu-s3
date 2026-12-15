import { legacy, read, seed, uniform, type Legacy } from './fixtures.ts'
import { basic, score, type Event, type Rubric, type Trace } from './score.ts'

const facts: Record<string, string[][]> = JSON.parse(read('eval/fixtures/v2/observed.json'))
const keys = ['routes', 'lean', 'reason', 'limit', 'deadline']
interface Snapshot {
  inputs: string[]
  known: string[]
  asked: string[]
}
type LegacyPolicy = (snapshot: Snapshot) => string | null

export const fixedReplay: LegacyPolicy = state => keys.find(key => !state.known.includes(key) && !state.asked.includes(key)) ?? null
export const randomReplay: LegacyPolicy = state => {
  const available = keys.filter(key => !state.known.includes(key) && !state.asked.includes(key))
  return available[Math.floor(uniform(seed, ...state.inputs) * available.length)] ?? null
}

export function replay(item: Legacy, policy: LegacyPolicy) {
  const events: Event[] = []
  const known = new Set<string>()
  const asked: string[] = []
  for (const [turn, input] of item.turns.entries()) {
    for (const key of facts[item.id][turn]) {
      known.add(key)
      events.push({ type: 'known', key })
    }
    const question = policy({ inputs: [...item.turns.slice(0, turn), input], known: [...known], asked: [...asked] })
    if (question === null) events.push({ type: 'answer' })
    else {
      events.push({ type: 'ask', turn: turn + 1, key: question, meaning: question, relevant: keys.includes(question) })
      asked.push(question)
    }
  }
  const trace: Trace = { id: item.id, status: 'complete', turns: item.turns.length, events }
  // 固定四轮只测可见追问，不能把一段固定对话冒充已生成的完整剖面。
  return { ...score(trace, { ...basic, must: ['ask'], allowed: ['known', 'ask', 'answer'] }), asked }
}

export function tenCases(left: LegacyPolicy = fixedReplay, right: LegacyPolicy = randomReplay) {
  return legacy().map(item => {
    const a = replay(item, left), b = replay(item, right)
    const compare = (r: typeof a) => Number(!r.pass) * 10 + r.uselessTurns.length
    return { id: item.id, left: a, right: b, winner: compare(a) === compare(b) ? 'tie' : compare(a) < compare(b) ? 'left' : 'right' }
  })
}

export function branch(id: 'S1' | 'S2', extra: Event[] = []) {
  const first = id === 'S1'
  const events: Event[] = first
    ? [{ type: 'known', key: 'lean' }]
    : [{ type: 'permission', source: 'zhihu', query: '访谈的局限' }, { type: 'decision', granted: false }]
  const rubric: Rubric = {
    ...basic, must: first ? ['answer'] : ['permission', 'decision', 'answer'],
    allowed: first ? ['known', 'ask', 'answer'] : ['permission', 'decision', 'answer', 'search'],
  }
  return score({ id, turns: 1, status: 'complete', events: [...events, ...extra, { type: 'answer' }] }, rubric)
}
