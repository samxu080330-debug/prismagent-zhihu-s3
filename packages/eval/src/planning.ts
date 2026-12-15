import { planDecision, trialImpact, type Effect, type Problem } from '@prism/agent-core'
import { scenarios, seed, uniform } from './fixtures.ts'
import { fixed, random, runCase, type Policy, type Row, type State } from './simulator.ts'
import { paired, summary } from './statistics.ts'

function effect(x: number): Effect {
  if (x === 0 || x === 1 || x === -1) return x
  throw new Error('invalid_effect')
}

// 策略只收可见副本，不读题号、隐藏权重或未来纠错时点。
export function asProblem(state: State): Problem {
  return { base: state.base, criteria: state.questions.map(q => {
    const reply = state.history.findLast(a => a.key === q.id)
    return { id: q.id, effects: [q.effects.map(x => effect(-x)), q.effects.map(effect)],
      prior: q.prior, weight: q.weight, cost: q.cost,
      ...(reply?.value === 'refused' ? { state: 'declined' as const }
        : reply?.corrected ? { state: reply.value }
        : reply ? { observed: reply.value } : !state.available.includes(q.id) ? { state: 'dismissed' as const } : {}) }
  }) }
}

export function planner(strategy: 'impact' | 'greedy' | 'dp'): Policy {
  return state => {
    if (!state.remaining) return { type: 'stop' }
    const problem = asProblem(state)
    let key: string | undefined
    if (strategy === 'impact') {
      let best = state.ready ? 0.3 : 0
      for (const [i, q] of state.questions.entries()) {
        if (!state.available.includes(q.id) || q.effects[0] === q.effects[1]) continue
        // #12 两个理由分别属于两条路线，没有倾向。
        const impact = trialImpact(problem, i, undefined, q.effects.filter(Boolean).length / state.reasons.length)
        if (impact >= best && (!key || impact > best)) { best = impact; key = q.id }
      }
    } else {
      const decision = planDecision(problem, { strategy, remaining: state.remaining, ready: state.ready })
      key = decision.next?.id
      // 第一条有影响的已确认条件是 #12 的生成门槛，没过关时优先补这一项。
      if (!key && !state.ready) key = decision.ranked.find(a =>
        state.questions.some(q => q.id === a.id && q.effects[0] !== q.effects[1]))?.id
    }
    return key ? { type: 'ask', key } : { type: 'stop' }
  }
}

export function repeats(row: Row) {
  const refused = new Set<string>()
  let n = 0
  for (const event of row.trace.events) {
    if (event.type === 'refused') refused.add(event.key)
    if (event.type === 'ask' && refused.has(event.meaning)) n++
  }
  return n
}

// 扩充只沿用开发题的可见结构。每族轮换三种模板，重新生成真值、干扰、响应与纠正。
function expanded() {
  const source = scenarios('development')
  return [...new Set(source.map(s => s.family))].flatMap(family => {
    const templates = source.filter(s => s.family === family)
    return Array.from({ length: 500 }, (_, j) => {
      const item = structuredClone(templates[j % templates.length])
      item.id = family + '-draw-' + j
      item.visible.topic += ' · 样本 ' + j
      item.hidden.truth = item.visible.questions.map(q => uniform(seed, item.id, q.id, 'truth') < 0.5 ? 0 : 1)
      item.hidden.weights = item.hidden.weights.map((w, i) => w * (0.75 + 0.5 * uniform(seed, item.id, i, 'weight')))
      return item
    })
  })
}

export async function comparePlanners(extend = false) {
  const cases = extend ? expanded() : scenarios('development')
  const ids = cases.map(s => s.id)
  const policies = { fixed, random: random(seed), impact: planner('impact'), greedy: planner('greedy'), dp: planner('dp') }
  const rows: Record<string, Row[]> = {}
  for (const [name, policy] of Object.entries(policies)) {
    const results = rows[name] = [] as Row[]
    for (const item of cases) results.push(await runCase(item, policy))
  }
  const summaries = Object.fromEntries(Object.entries(rows).map(([name, results]) => {
    const stats = summary(ids, results)
    return [name, { ...stats, firstHitRate: stats.firstHit / stats.total, meanQuestions: stats.questionTurns / stats.total,
      uselessPerQuestion: stats.questionTurns === 0 ? null : stats.uselessTurns / stats.questionTurns,
      afterRefusal: results.reduce((n, r) => n + repeats(r), 0), policyErrors: results.filter(r => r.error).length }]
  }))
  const dpMinus = Object.fromEntries(Object.entries(rows).filter(([name]) => name !== 'dp')
    .map(([name, other]) => [name, paired(rows.dp, other)]))
  return { summaries, dpMinus }
}

if (import.meta.main) console.log(JSON.stringify(await comparePlanners(process.argv.includes('--expand')), null, 2))
