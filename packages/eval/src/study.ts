import { createInterface } from 'node:readline'
import { planDecision, trialImpact, utility, type Bit, type Problem } from '@prism/agent-core'

export const arms = ['fixed', 'random', 'impact', 'greedy', 'dp', 'flat', 'perfect', 'free'] as const
type Arm = typeof arms[number]
interface Family { weights: number[], alternative: number }
interface Scenario {
  truth: Bit[][]
  real: number[][]
  refused: boolean[][]
  correct: boolean[][]
  shuffle: number[][]
  pair: boolean
}

const K = 4, H = 3, cost = 0.01
// 每族只编译一次可见状态表，避免每条模拟轨迹都重新求同一个问题。
// 四种记录分别是未问、答否、答是、拒绝。规划器内部用三进制信念和可问掩码。
export function policyTable(family: Family, arm: Arm) {
  const { weights, alternative } = family
  const choices = new Int8Array(4 ** K).fill(-1)
  const decisions = new Int8Array(4 ** K)
  const values = new Float64Array(4 ** K)
  for (let code = 0; code < choices.length; code++) {
    const states = weights.map((_, i) => (code >> (2 * i)) & 3)
    const used = states.filter(Boolean).length
    if (used > H) continue
    const problem: Problem = {
      base: [0, alternative],
      criteria: weights.map((w, i) => ({
        id: String(i), weight: arm === 'flat' ? 1 / K : w, q: arm === 'perfect' ? 1 : 0.8,
        effects: [[0, 0], [1, 0]], cost: arm === 'free' ? 0 : cost,
        ...(states[i] === 3 ? { state: 'declined' as const }
          : states[i] === 1 || states[i] === 2 ? { observed: (states[i] - 1) as Bit } : {}),
      })),
    }
    // 消融只改变提问和停止。给定相同历史，所有臂都按原权重和同一噪声模型读出。
    const [a, b] = utility({ ...problem, criteria: problem.criteria.map((c, i) => ({
      ...c, weight: weights[i], q: 0.8,
    })) })
    decisions[code] = a >= b ? 0 : 1
    values[code] = Math.max(a, b)
    if (used === H) continue
    if (arm === 'fixed' || arm === 'random') {
      choices[code] = states.indexOf(0)
    } else if (arm === 'impact') {
      // 技术深度规划 §6 的两路线受限基线。完整依赖图另在核心测试。
      let best = 0.3
      for (const [i, state] of states.entries()) {
        if (state !== 0) continue
        const impact = trialImpact(problem, i, decisions[code], weights[i])
        if (impact > best) { choices[code] = i; best = impact }
      }
    } else {
      const plan = planDecision(problem, { ready: true, remaining: H - used, strategy: arm === 'greedy' ? 'greedy' : 'dp' })
      choices[code] = plan.next ? Number(plan.next.id) : -1
      values[code] = plan.value
    }
  }
  return { choices, decisions, values }
}

export function runStudy(family: Family, worlds: Record<string, Scenario>) {
  const tables = new Map(arms.map(name => [name, policyTable(family, name)]))
  const results: Record<string, number[][]> = {}
  const [a, b] = family.weights.map((_, i) => i).sort((i, j) => family.weights[j] - family.weights[i])
  for (const [name, s] of Object.entries(worlds)) {
    const sums = arms.map(() => Array(11).fill(0) as number[])
    for (const [row, bits] of s.truth.entries()) {
      const w = s.real[row]
      let u = w.reduce((t, v, i) => t + v * bits[i], 0)
      const swing = [...w]
      if (s.pair) {
        u += (w[a] + w[b]) * bits[a] * bits[b] - w[a] * bits[a] - w[b] * bits[b]
        swing[a] = (w[a] + w[b]) * bits[b]
        swing[b] = (w[a] + w[b]) * bits[a]
      }
      const maxSwing = Math.max(...swing)
      for (const [j, arm] of arms.entries()) {
        const table = tables.get(arm)!
        let code = 0, first = 0, useless = 0, repeated = 0, asked = 0, refused = 0
        for (let t = 0; t < H; t++) {
          const i = arm === 'random' ? s.shuffle[row][t] : table.choices[code]
          if (i < 0) break
          if (!t && swing[i] >= maxSwing - 1e-12) first++
          const seen = (code >> (2 * i)) & 3
          if (seen === 3) repeated++
          // 与 #12 一致，按题面预标的无影响或重复计。隐藏真值局部影响为零另列。
          if (seen !== 0) useless++
          if (!Number.isInteger(i) || i >= K) throw new Error('invalid_question')
          const answer = s.refused[row][i] ? 3 : (bits[i] === +s.correct[row][i] ? 2 : 1)
          if (answer === 3) refused++
          if (!swing[i]) sums[j][10]++
          asked++
          code |= answer << (2 * i)
        }
        const regret = Math.max(u, family.alternative) - (table.decisions[code] === 0 ? u : family.alternative)
        if (!(regret >= -1e-12 && regret <= 1 + 1e-12)) throw new Error('bad_regret')
        // §6 从已过关的快照开始。真实到达轮数在开发集测，不把提问次数冒充到达轮数。
        const values = [regret, asked, regret + cost * asked, first, +(asked === 0), refused, useless, repeated, 0, 1]
        values.forEach((value, i) => { sums[j][i] += value })
      }
    }
    results[name] = sums.map(vec => vec.map(x => x / s.truth.length))
  }
  return results
}

if (import.meta.main) {
  const lines = createInterface({ input: process.stdin })
  for await (const line of lines) {
    const { family, worlds } = JSON.parse(line)
    console.log(JSON.stringify(runStudy(family, worlds)))
  }
}
