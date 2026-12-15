// 所有分数只供内部选问。给模型和用户的上下文只传问题与不确定性。
export type Bit = 0 | 1
export type Effect = -1 | 0 | 1
export interface Criterion {
  id: string
  effects: readonly [readonly Effect[], readonly Effect[]] // 两种取值 × 路线
  weight?: number
  important?: boolean
  supportsLean?: boolean
  prior?: number
  state?: Bit | 'declined' | 'pending' | 'unsure' | 'dismissed'
  observed?: Bit // 有噪声的答复；本人确认的事实改用 state
  channel?: 'preference' | 'external' | 'experiment' | 'assume'
  authorized?: boolean
  q?: number
  refusal?: number
  cost?: number
}
export interface Problem {
  base: readonly number[] // 已知、不会被本次提问改变的部分
  criteria: readonly Criterion[]
  joint?: readonly { values: readonly Bit[], p: number }[]
}
interface Options {
  strategy?: 'greedy' | 'dp'
  ready?: boolean
  remaining?: number
  counters?: { fallbacks: number }
}
const EPS = 1e-12
const probability = (p: number) => Number.isFinite(p) && p >= 0 && p <= 1
const nonnegative = (n: number) => Number.isFinite(n) && n >= 0
const bit = (n: unknown) => n === 0 || n === 1

function prepare(problem: Problem) {
  const { base, joint } = problem
  const ids = new Set<string>()
  if (base.length < 2 || !base.every(Number.isFinite)) throw new Error('invalid_routes')
  const criteria = problem.criteria.map(c => {
    const channel = c.channel ?? 'preference'
    const weight = (c.weight ?? 1) * (c.important ? 1.5 : 1) * (c.supportsLean ? 2 : 1)
    const q = c.q ?? (channel === 'experiment' ? 1 : 0.8)
    const refusal = c.refusal ?? (channel === 'preference' ? 0.2 : 0)
    const cost = c.cost ?? (channel === 'experiment' ? 0 : 0.01)
    if (!c.id.trim() || ids.has(c.id) || ![q, refusal, c.prior ?? 0.5].every(probability)
      || ![weight, cost].every(nonnegative) || (c.observed !== undefined && !bit(c.observed))
      || (c.state !== undefined && !bit(c.state) && !['declined', 'pending', 'unsure', 'dismissed'].includes(c.state))
      || c.effects.length !== 2 || c.effects.some(v => v.length !== base.length || !v.every(e => e === -1 || bit(e)))) {
      throw new Error('invalid_criterion')
    }
    ids.add(c.id)
    const action = channel === 'preference' ? 'ask' : channel === 'experiment' ? 'local'
      : channel === 'external' && c.authorized === true ? 'search' : null
    return { ...c, action, weight, q, refusal, cost }
  })
  if (joint && (joint.some(s => s.values.length !== criteria.length || !s.values.every(bit) || !probability(s.p))
    || Math.abs(joint.reduce((s, v) => s + v.p, 0) - 1) > 1e-9)) throw new Error('invalid_scenarios')

  // 0 是未观测，1、2 分别是收到“否”“是”。拒答没有新证据，另从可问集合移除。
  const open = criteria.flatMap((c, i) => c.action && c.state === undefined && c.observed === undefined ? [i] : [])
  function belief(code = 0, prior = 0.5, reveal = -1, value: Bit = 0, perfect = false) {
    const answers = criteria.map(c => c.observed)
    for (let j = 0; code; j++, code = Math.floor(code / 3)) {
      const trit = code % 3
      if (trit) answers[open[j]] = trit === 1 ? 0 : 1
    }
    if (reveal !== -1) answers[reveal] = value
    const means = new Float64Array(criteria.length)
    if (joint) {
      // 同一个联合后验更新所有条件，不能将相互关联的 EVSI 相加。
      let total = 0
      for (const row of joint) {
        let mass = row.p
        for (const [i, c] of criteria.entries()) {
          const x = row.values[i]
          if (bit(c.state)) {
            if (x !== c.state) mass = 0
          } else if (answers[i] !== undefined) {
            const q = i === reveal && perfect ? 1 : c.q
            mass *= answers[i] === x ? q : 1 - q
          } else if (prior !== 0.5 && c.prior === undefined) {
            // 敏感性分析只倾斜未指定先验的未知位，不拆散联合样本。
            mass *= x ? prior * 2 : (1 - prior) * 2
          }
        }
        total += mass
        for (let i = 0; i < means.length; i++) means[i] += row.values[i] * mass
      }
      if (!(total > 0)) throw new Error('impossible_observation')
      for (let i = 0; i < means.length; i++) means[i] /= total
    } else {
      for (const [i, c] of criteria.entries()) {
        if (bit(c.state)) { means[i] = c.state; continue }
        const p = c.prior ?? prior
        if (answers[i] === undefined) { means[i] = p; continue }
        const q = i === reveal && perfect ? 1 : c.q
        const likelihood = answers[i] === 1 ? q : 1 - q
        const mass = p * likelihood + (1 - p) * (1 - likelihood)
        if (!(mass > 0)) throw new Error('impossible_observation')
        means[i] = p * likelihood / mass
      }
    }
    const scores = base.map((b, r) => criteria.reduce((u, c, i) =>
      u + c.weight * (means[i] * c.effects[1][r] + (1 - means[i]) * c.effects[0][r]), b))
    if (!scores.every(Number.isFinite)) throw new Error('invalid_utility')
    return { scores, means, best: Math.max(...scores) }
  }
  return { criteria, open, belief }
}

export function utility(problem: Problem) {
  return prepare(problem).belief().scores
}

export function sensitivity(problem: Problem) {
  const { belief } = prepare(problem)
  const trials = [0.2, 0.5, 0.8].map(p => belief(0, p).scores)
  const unstable = problem.base.some((_, a) => problem.base.some((_, b) =>
    trials.some(s => s[a] > s[b] + EPS) && trials.some(s => s[a] < s[b] - EPS)))
  return { trials, unstable }
}

export function plausibleOutcomes(problem: Problem, index: number) {
  const { belief } = prepare(problem)
  const p = belief().means[index]
  if (p === 0 || p === 1) return null
  return [belief(0, 0.5, index, 0, true).scores, belief(0, 0.5, index, 1, true).scores]
}

function yes(p: number, q: number) {
  return p * q + (1 - p) * (1 - q)
}

export function planDecision(problem: Problem, options: Options = {}) {
  const { criteria, open, belief } = prepare(problem)
  const k = open.length
  const remaining = options.remaining ?? k
  if (!Number.isSafeInteger(remaining) || remaining < 0) throw new Error('invalid_horizon')
  const fallback = k > 10 && options.strategy !== 'greedy'
  if (fallback && options.counters) options.counters.fallbacks++
  const strategy = fallback ? 'greedy' : options.strategy ?? 'dp'
  const horizon = Math.min(remaining, strategy === 'greedy' ? 1 : k)
  const root = belief()

  function gain(i: number, perfect: boolean) {
    const { q, refusal } = criteria[i]
    const p = perfect ? root.means[i] : yes(root.means[i], q)
    const lo = p === 1 ? 0 : (1 - p) * belief(0, 0.5, i, 0, perfect).best
    const hi = p === 0 ? 0 : p * belief(0, 0.5, i, 1, perfect).best
    return Math.max(0, lo + hi - root.best) * (perfect ? 1 : 1 - refusal)
  }

  const ranked = open.map(i => {
    const { id, action, cost } = criteria[i]
    const evppi = gain(i, true), evsi = gain(i, false)
    return { id, action: action!, evppi, evsi, cost, net: evsi - cost, forwardNet: evsi - cost }
  })
  let states = 1, beliefs = 1, memoBytes = 0
  if (horizon > 1) {
    // 三进制信念共 3^k 种。相同信念下要区分尚未提问和已拒答。
    // 每个条件两比特：00 未问，01/10 已答，11 拒答。每次去掉一个可问位，
    // 剩余步数由本次固定 horizon 和已去掉的位数唯一确定。每轮重建，绝不跨版本复用。
    const powers = open.map((_, i) => 3 ** i)
    const slots = new Float64Array(4 ** k).fill(NaN)
    const stop = new Float64Array(3 ** k).fill(NaN)
    const probabilities = new Float64Array(problem.joint ? stop.length * k : k)
    const width = root.scores.length
    // 独立情形只更新最后被观测的一项，其他项的后验与可回答概率不变。
    const scores = new Float64Array(problem.joint ? 0 : stop.length * width)
    const increments = new Float64Array(problem.joint ? 0 : 2 * k * width)
    memoBytes = slots.byteLength + stop.byteLength + probabilities.byteLength + scores.byteLength + increments.byteLength
    if (!problem.joint) {
      scores.set(root.scores)
      for (const [j, i] of open.entries()) {
        const { q, effects, weight } = criteria[i]
        const p = root.means[i]
        const positive = probabilities[j] = yes(p, q)
        for (const x of [0, 1]) {
          const mass = x ? positive : 1 - positive
          if (!mass) continue
          const delta = weight * (p * (x ? q : 1 - q) / mass - p)
          for (let r = 0; r < width; r++) increments[(2 * j + x) * width + r] = delta * (effects[1][r] - effects[0][r])
        }
      }
    }
    states = 0
    beliefs = 0
    function solve(code: number, mask: number, packed: number, left: number, parent: number, change: number): number {
      if (!Number.isNaN(slots[packed])) return slots[packed]
      states++
      const start = problem.joint ? code * k : 0
      if (Number.isNaN(stop[code])) {
        beliefs++
        if (problem.joint) {
          const current = code === 0 ? root : belief(code)
          stop[code] = current.best
          for (let j = 0; j < k; j++) {
            const i = open[j]
            probabilities[start + j] = yes(current.means[i], criteria[i].q)
          }
        } else if (!code) stop[code] = root.best
        else {
          let highest = -Infinity
          for (let r = 0; r < width; r++) {
            const u = scores[parent * width + r] + increments[change * width + r]
            scores[code * width + r] = u
            highest = Math.max(highest, u)
          }
          stop[code] = highest
        }
      }
      let best = stop[code]
      if (left > 0) for (let pool = mask; pool; pool &= pool - 1) {
        const bit = pool & -pool
        const j = 31 - Math.clz32(bit)
        const { refusal, cost } = criteria[open[j]]
        const p = probabilities[start + j]
        const extra = 1 << (2 * j), rest = mask ^ bit
        let value = -cost
        if (refusal > 0) value += refusal * solve(code, rest, packed + 3 * extra, left - 1, code, 0)
        if (refusal < 1 && p < 1) value += (1 - refusal) * (1 - p) * solve(code + powers[j], rest, packed + extra, left - 1, code, 2 * j)
        if (refusal < 1 && p > 0) value += (1 - refusal) * p * solve(code + 2 * powers[j], rest, packed + 2 * extra, left - 1, code, 2 * j + 1)
        if (packed === 0) ranked[j].forwardNet = value - stop[0]
        if (value > best + EPS) best = value
      }
      slots[packed] = best
      return best
    }
    solve(0, (1 << k) - 1, 0, horizon, 0, 0)
  }
  ranked.sort((a, b) => Math.abs(a.forwardNet - b.forwardNet) < EPS ? 0 : b.forwardNet - a.forwardNet)
  const next = horizon && ranked[0]?.forwardNet > EPS ? ranked[0] : null
  return { next, ranked, value: root.best + (next?.forwardNet ?? 0), stop: !!options.ready && !next,
    strategy, fallbacks: Number(fallback), states, beliefs, memoBytes }
}
