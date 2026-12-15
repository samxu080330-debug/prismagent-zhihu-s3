import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { name, offlineReview, read, save, schedule } from './run.ts'
import { score, type Review, type Sample, type Score } from './score.ts'
import { exportBlind } from './blind.ts'
import { audit } from './audit.ts'
import type { Ledger } from './budget.ts'

export type Measured = Score & { paid: number, pending: number, chatPaid: number }
const rate = (num: number, den: number) => den ? num / den : null
function percentile(sorted: number[], p: number) {
  const i = (sorted.length - 1) * p, j = Math.floor(i)
  return sorted[j] + (sorted[Math.ceil(i)] - sorted[j]) * (i - j)
}
function metrics(rows: Measured[]) {
  const total = (get: (x: Measured) => number) => rows.reduce((n, x) => n + get(x), 0)
  const avg = (get: (x: Measured) => number) => total(get) / rows.length
  const latency = rows.flatMap(r => r.latency).sort((a, b) => a - b)
  return {
    useless: rate(total(r => r.useless), total(r => r.asked)),
    afterRefusal: avg(r => r.afterRefusal),
    stale: avg(r => r.stale) / 6,
    wrong: rate(total(r => r.wrong), total(r => r.claims)),
    regret: avg(r => r.regret),
    displayed: rate(total(r => r.shownBad), total(r => r.shown)),
    displayedRefusal: avg(r => r.shownRefused),
    zeroAsk: avg(r => +(r.asked === 0)), zeroCites: avg(r => +(r.claims === 0)),
    unsupported: avg(r => r.missing) / 12,
    staleUpper: avg(r => r.upper) / 6,
    readableRegret: rate(total(r => r.choice === null ? 0 : r.regret), total(r => +(r.choice !== null))),
    readable: avg(r => +(r.choice !== null)), ready: avg(r => r.ready), qualified: avg(r => r.qualified),
    fallback: avg(r => r.fallback) / 12, p90: latency[Math.ceil(latency.length * 0.9) - 1],
    chatPaid: avg(r => r.chatPaid) / 1e6, paid: avg(r => r.paid) / 1e6, pending: avg(r => r.pending) / 1e6,
  }
}
type Metric = keyof ReturnType<typeof metrics>
export function paired(rows: Measured[], pilot = false) {
  const expected = pilot ? schedule.slice(0, 4) : schedule
  const ids = new Set(rows.map(name))
  if (ids.size !== rows.length || rows.length !== expected.length || expected.some(s => !ids.has(name(s)))) {
    throw new Error('invalid_pairs')
  }
  const groups = [...new Set(rows.map(r => r.card))].sort((a, b) => a - b).map(c => rows.filter(r => r.card === c))
  const both = (sample: Measured[]) => ({
    P: metrics(sample.filter(r => r.arm === 'P')), B1: metrics(sample.filter(r => r.arm === 'B1')),
  })
  const original = both(rows)
  const keys = Object.keys(original.P) as Metric[]
  const diffs = new Map(keys.map(k => [k, [] as number[]]))
  let seed = 121608
  for (let i = 0; i < 2000; i++) {
    const { P, B1 } = both(groups.flatMap(() => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return groups[Math.floor(groups.length * seed / 4294967296)]
    }))
    for (const k of keys) {
      const a = P[k], b = B1[k]
      if (a !== null && b !== null) diffs.get(k)!.push(a - b)
    }
  }
  const table = keys.map(metric => {
    const values = diffs.get(metric)!.sort((a, b) => a - b)
    const interval = (p: number) => values.length ? [percentile(values, p), percentile(values, 1 - p)] : null
    const P = original.P[metric], B1 = original.B1[metric]
    return { metric, P, B1, difference: P === null || B1 === null ? null : P - B1,
      ci95: interval(0.025), ci975: interval(0.0125), valid: values.length }
  })
  return { phase: pilot ? 'pilot' : 'full', clusters: groups.length, seed: 121608, repetitions: 2000, table }
}

const titles: Record<Metric, string> = {
  useless: '无用追问率（含未采用）', afterRefusal: '拒答后再问次数/段', stale: '更正后旧值残留率',
  wrong: '错引率', regret: '后悔值', displayed: '实际展示无用追问率', displayedRefusal: '实际展示拒答后再问次数/段',
  zeroAsk: '零提问段占比', zeroCites: '零引用段占比', unsupported: '缺依据轮占比', staleUpper: '缺交付按残留计',
  readableRegret: '仅可读判断后悔值', readable: '可读判断段占比', ready: '材料齐备轮次', qualified: '末轮剖面合格率',
  fallback: '兜底率', p90: '助手 P90 毫秒', chatPaid: '助手有票费用 元/段', paid: '全流程有票费用 元/段',
  pending: '待核占用 元/段',
}
function format(n: number | null) {
  return n === null ? '未测' : String(+n.toFixed(6))
}
export function exportResults(dir: string, book: Ledger, pilot: boolean) {
  const samples: Sample[] = [], rows: Measured[] = []
  const audited: Measured[] = []
  const changes = []
  for (const s of pilot ? schedule.slice(0, 4) : schedule) {
    const file = join(dir, name(s) + '.json')
    const state = read(file) as { sample: Sample, review?: Review }
    const { sample } = state
    const review = state.review ?? offlineReview(dir, book, name(s))
    if (name(sample) !== name(s) || !review) throw new Error('incomplete')
    if (!state.review) save(file, { ...state, review, manual: true, score: score(sample, review) })
    const charges = book.db.prepare(`SELECT coalesce(sum(actual),0) paid,
      coalesce(sum(CASE WHEN actual IS NULL AND id NOT IN (SELECT id FROM covered) THEN hold ELSE 0 END),0) pending,
      coalesce(sum(CASE WHEN label LIKE '%/chat/%' THEN actual END),0) chatPaid FROM calls WHERE label LIKE ?`)
      .get(name(s) + '/%') as Pick<Measured, 'paid' | 'pending' | 'chatPaid'>
    rows.push({ ...score(sample, review), ...charges })
    const checked = audit(sample, review)
    audited.push({ ...score(sample, checked.review), ...charges })
    if (checked.changes.length) changes.push({ id: name(s), changes: checked.changes })
    samples.push(sample)
  }
  const stats = paired(rows, pilot)
  const prefix = pilot ? '试跑' : '全量'
  const ledger = pilot ? read(join(dir, 'pilot.json')) :
    { totals: book.totals(), statement: book.db.prepare('SELECT * FROM statement').get() }
  save(join(dir, prefix + '跑分.json'), { ...stats, totals: ledger.totals, statement: ledger.statement, rows })
  save(join(dir, prefix + '交付复核.json'), { ...paired(audited, pilot), changes, rows: audited })
  const table = stats.table.map(t => '| ' + [titles[t.metric], format(t.P), format(t.B1), format(t.difference),
    t.ci95?.map(format).join(' 至 ') ?? '未测', t.valid].join(' | ') + ' |')
  const detail = rows.map(r => '| ' + [name(r), r.useless + '/' + r.asked, r.afterRefusal, r.stale + '/6',
    r.wrong + '/' + r.claims, r.choice === null ? '缺失' : r.choice ? '乙' : '甲', r.regret, r.fallback + '/12',
    format(r.paid / 1e6), format(r.pending / 1e6)].join(' | ') + ' |')
  const summary = ['# ' + prefix + '明细', '',
    '本表有 ' + stats.clusters + ' 个剧本簇。按簇配对重采样 2,000 次。比率取 0–1，区间为 P 减 B1。无分母不计零。' +
    (pilot ? '仅两簇，区间只供检查算法，不能做总体推断。' : '样本小，统计功效有限。'), '',
    '| 指标 | P | B1 | 差 | 95% 区间 | 有效重抽 |', '|---|---:|---:|---:|---:|---:|', ...table, '',
    '| 剧本-遍次-组 | 无用/问 | 拒后再问 | 残留 | 错引/引 | 读出 | 后悔 | 兜底 | 有票元 | 待核占用元 |',
    '|---|---:|---:|---:|---:|---|---:|---:|---:|---:|', ...detail, '',
    '0/0 表示没有引用或提问机会。逐段待核只列未被批量账单覆盖的预留，整批待核见跑分 JSON 的 statement，不分摊。探针另计。两主判据的 97.5% 区间及各轮标签见同名跑分 JSON。', '']
  writeFileSync(join(dir, prefix + '明细.md'), summary.join('\n'))
  const blind = join(dir, prefix + '盲评.html')
  if (!existsSync(blind)) exportBlind(blind, samples)
}
