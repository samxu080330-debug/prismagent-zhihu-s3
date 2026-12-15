import { locateQuote } from '@prism/tools/registry'
import { planDecision, plausibleOutcomes, sensitivity, type Criterion, type Problem } from './decision.ts'
import type { ContextRow, FactRow, RowBase } from './context.ts'

export type GapStatus = 'open' | 'resolved' | 'declined' | 'dismissed' | 'pending' | 'unsure'
export interface GapRecord extends RowBase {
  kind: 'gap'
  key: string
  gapKind: 'missing' | 'vague' | 'conflict' | 'assumption' | 'crux'
  about: readonly string[]
  basis?: { id: string, version: number, quote: string }
  status: GapStatus
}
export interface Gap {
  key: string
  question: string
  about: readonly string[]
  kind: GapRecord['gapKind']
  source: 'rule' | 'agent'
  status: GapStatus
  action: 'ask' | 'search' | 'local' | 'assume'
  impact: number
  blocking: boolean
}
interface ReviewOptions {
  continueRequested?: boolean
  remaining?: number
  previousImpact?: number
  counters?: { fallbacks: number }
  joint?: Problem['joint']
  suppressed?: readonly string[] // 仅暂停本轮重复提问，不把原话推断当作已确认事实。
}

// 在尚未生成候选的第一句话也要拦住 E07 / E08。只识别明确陈述，保留疑问原状态。
export function statedSlots(rows: readonly ContextRow[]) {
  const slots = new Set<string>()
  for (const r of rows) {
    if (r.kind !== 'message' || r.role !== 'user' || r.material) continue
    if (/[^，。！？、\s]+还是[^，。！？、\s]+/.test(r.text)) slots.add('routes')
    if (/(?:我|本人)(?:目前|现在|暂时|确实)?(?:更|比较|没有|没什么|并无|不想说|不愿说|暂时没有)?(?:倾向|偏好|偏向)|(?:没有|暂无|没什么|无)倾向/.test(r.text)) slots.add('lean')
  }
  return [...slots]
}

export function conditionImpact(changesLeader: boolean, flipsLean: boolean, share: number) {
  return changesLeader ? 1 : flipsLean ? 0.7 : 0.3 * share
}

interface Reason { id: string, routeId?: string, important?: boolean }
export function reasonImpact(reasons: readonly Reason[], about: readonly string[], lean?: string) {
  let sum = 0, affected = 0
  const counts = new Map<string, number>()
  for (const r of reasons) if (r.routeId) counts.set(r.routeId, (counts.get(r.routeId) ?? 0) + 1)
  for (const r of reasons) {
    const weight = (lean && r.routeId === lean ? 2 : 1) * (r.routeId && counts.get(r.routeId) === 1 ? 2 : 1)
      * (r.important ? 1.5 : 1)
    sum += weight
    if (about.includes(r.id) || (r.routeId && about.includes(r.routeId))) affected += weight
  }
  return sum ? affected / sum : 0
}

// 条件试算也供评测中的 §7.11 基线复用；不读取隐藏真值或模型自报的重要性。
export function trialImpact(problem: Problem, index: number, lean: number | undefined, share: number) {
  const scores = plausibleOutcomes(problem, index)
  if (!scores) return 0
  const leader = (s: number[]) => s.indexOf(Math.max(...s))
  const [low, high] = problem.criteria[index].effects
  return conditionImpact(leader(scores[0]) !== leader(scores[1]),
    lean !== undefined && low[lean] !== high[lean], low.some((x, i) => x !== high[i]) ? share : 0)
}

// 只替换用户已确认的当前版本，旧值不再参与计算。历史留给上游的账本。
export function changeFact(rows: readonly ContextRow[], next: FactRow): ContextRow[] {
  if (rows.some(r => r.kind === 'fact' && r.slot === next.slot && r.version >= next.version)) throw new Error('stale_fact')
  return [...rows.filter(r => r.kind !== 'fact' || r.slot !== next.slot), next]
}

export function addGaps(rows: readonly ContextRow[], additions: readonly GapRecord[]): ContextRow[] {
  if (additions.length > 2 || assess(rows).open.length + additions.length > 8) throw new Error('gap_limit')
  const keys = new Set(rows.flatMap(r => r.kind === 'gap' ? [r.key] : []))
  for (const gap of additions) {
    const b = gap.basis
    const origin = rows.find(r => r.kind === 'message' && r.role === 'user' && r.id === b?.id && r.version === b.version)
    if (!b || !origin || gap.gapKind === 'missing' || keys.has(gap.key) || gap.status !== 'open'
      || gap.about.some(id => !rows.some(r => r.id === id))) throw new Error('invalid_gap')
    locateQuote(origin.text, b.quote)
    keys.add(gap.key)
  }
  return [...rows, ...additions]
}

export function assess(rows: readonly ContextRow[], options: ReviewOptions = {}) {
  const routes = rows.filter(r => r.kind === 'route')
  const reasons = rows.filter(r => r.kind === 'reason')
  const conditions = rows.filter(r => r.kind === 'condition')
  const facts = rows.filter(r => r.kind === 'fact')
  const stored = rows.filter(r => r.kind === 'gap')
  const pending = rows.filter(r => r.kind === 'candidate').map(c => c.slot)
  const lean = facts.find(f => f.slot === 'lean')
  const leanId = lean?.state === 'known' ? lean.routeId : undefined
  const leanIndex = routes.findIndex(r => r.id === leanId)
  const leanKnown = lean?.state === 'none' || leanIndex >= 0
  const blockers: string[] = []
  const all: Gap[] = []
  const statusOf = (key: string): GapStatus => {
    const fact = facts.find(f => f.slot === key)
    if (pending.includes(key)) return 'pending'
    if (fact) return fact.state === 'known' || fact.state === 'none' ? 'resolved' : fact.state
    return stored.find(g => g.key === key)?.status ?? (options.suppressed?.includes(key) ? 'pending' : 'open')
  }
  const rule = (key: string, question: string, blocking = false, about: string[] = []) => {
    if (blocking) blockers.push(key)
    all.push({ key, question, about, source: 'rule', kind: 'missing', status: statusOf(key),
      blocking, impact: blocking ? 1 : 0, action: 'ask' })
  }
  if (routes.length < 2) rule('routes', '你正在比较哪些选择？', true)
  if (!leanKnown) rule('lean', '你目前更倾向哪条路线，还是没有倾向？', true)
  for (const r of routes) {
    const attached = reasons.filter(reason => reason.routeId === r.id)
    if (!attached.length) rule('reason:' + r.id, '你考虑「' + r.text + '」的理由是什么？', true, [r.id])
    else if (!attached.some(a => a.specific)) rule('evidence:' + r.id, '能具体说说「' + r.text + '」的依据吗？', false, [r.id])
  }
  rule('limit', '有哪些不能突破的限制？')
  rule('deadline', '最迟什么时候要做决定？')
  rule('experience', '你有过哪些相关经历？')

  for (const g of stored) {
    if (g.gapKind === 'missing') continue
    const dependencies = conditions.filter(c => g.about.includes(c.id)).flatMap(c => c.reasonIds)
    all.push({ key: g.key, kind: g.gapKind, question: g.text, about: g.about, status: g.status, source: 'agent',
      blocking: false, impact: reasonImpact(reasons, [...g.about, ...dependencies], leanId),
      action: g.gapKind === 'assumption' ? 'assume' : 'ask' })
  }

  const missing: string[] = []
  if (routes.length < 2 || !leanKnown) missing.push('claims')
  if (!routes.length || routes.some(r => !reasons.some(x => x.routeId === r.id && x.specific))) missing.push('evidence')
  if (!rows.some(r => r.kind === 'assumption') && !all.some(g => g.action === 'assume' && g.status === 'open')) missing.push('assumptions')
  if (!conditions.some(c => c.reasonIds.some(id => reasons.some(r => r.id === id && r.routeId)))) missing.push('variables')
  // 盲点由后续审查生成，不作为前置条件。
  const ready = !blockers.length && !missing.length
  const complete = routes.length >= 2 && !!conditions.length && conditions.every(c =>
    c.criterion && routes.every(r => Object.hasOwn(c.criterion!.effects, r.id)))
  const criteria: Criterion[] = []
  for (const c of conditions) {
    const info = c.criterion
    const field = 'condition:' + c.id
    const status = statusOf(field)
    if (complete && info) {
      const impacts = routes.map(r => info.effects[r.id])
      criteria.push({ ...info, id: field, effects: [impacts.map(e => e[0]), impacts.map(e => e[1])],
        supportsLean: info.supportsLean ?? reasons.some(r => !!leanId && r.routeId === leanId && c.reasonIds.includes(r.id)),
        ...(status !== 'open' && { state: status === 'resolved' ? 'dismissed' as const : status }) })
    }
    const state = info?.state
    all.push({ key: field, kind: 'missing', question: '「' + c.text + '」的实际情况如何？', about: [c.id], source: 'rule',
      status: typeof state === 'number' || info?.observed !== undefined ? 'resolved' : state ?? status,
      action: info?.channel === 'external' ? (info.authorized ? 'search' : 'assume')
        : info?.channel === 'experiment' ? 'local' : info?.channel === 'assume' ? 'assume' : 'ask',
      blocking: false, impact: reasonImpact(reasons, c.reasonIds, leanId) * 0.3 })
  }
  const problem: Problem = { criteria, base: routes.map(r => r.base ?? 0), joint: options.joint }
  const decision = complete ? planDecision(problem, { ready, remaining: options.remaining, counters: options.counters }) : null
  const unstable = complete && sensitivity(problem).unstable
  if (complete) for (const [i, c] of conditions.entries()) {
    const gap = all.find(g => g.key === criteria[i].id)!
    if (gap.status !== 'open') continue
    const impact = trialImpact(problem, i, leanIndex < 0 ? undefined : leanIndex, reasonImpact(reasons, c.reasonIds, leanId))
    gap.impact = impact
    if (impact === 1) gap.kind = 'crux'
  }
  const net = (g: Gap) => decision?.ranked.find(a => a.id === g.key)?.forwardNet ?? 0
  const sorted = all.filter(g => g.status === 'open').sort((a, b) =>
    Number(b.blocking) - Number(a.blocking) || net(b) - net(a) || b.impact - a.impact)
  const open = sorted.slice(0, 8)
  const askable = open.filter(g => g.action === 'ask').slice(0, 3)
  const maxImpact = Math.max(0, ...sorted.filter(g => g.action !== 'assume').map(g => g.impact))
  const stop = ready && !options.continueRequested && (decision ? decision.stop : maxImpact < 0.3)
  const progress = Math.round(40 * (1 - Math.min(1, blockers.length / (routes.length + 2)))
    + 40 * (1 - missing.length / 4) + 20 * (1 - maxImpact))
  const reason = options.previousImpact !== undefined && maxImpact > options.previousImpact
    ? '发现了一个可能改变结论的问题' : undefined
  const risks = all.filter(g => g.status !== 'resolved' && (g.status !== 'open' || g.action === 'assume'))
  return { blockers, missing, ready, open, askable, risks, maxImpact, progress, reason,
    strategy: decision?.strategy ?? 'heuristic', next: sorted.find(g => g.blocking) ??
      (stop ? undefined : sorted.find(g => g.key === decision?.next?.id) ?? open[0]),
    stop, unstable, fallbacks: decision?.fallbacks ?? 0 }
}
