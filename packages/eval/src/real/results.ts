import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { name, offlineReview, read, save, schedule } from './run.ts'
import { parseReview, score, type Review, type Sample, type Score } from './score.ts'
import { exportBlind } from './blind.ts'
import { audit } from './audit.ts'
import { rawAudit, readRaw } from './raw.ts'
import { verifyExtraction } from './extract.ts'
import { pilotQueue, type PilotCard } from './gates.ts'
import { stories } from './stories.ts'
import { keys as answerKeys } from './keys.ts'
import type { Ledger } from './budget.ts'

const seedForPairs = 121710
const seedForAudit = 121711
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
  const first = rows.flatMap(r => r.firstLatency).sort((a, b) => a - b)
  const visible = rows.flatMap(r => r.visibleLatency).sort((a, b) => a - b)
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
    noDecision: avg(r => +(r.choice === null)), noDelivery: avg(r => r.noDelivery) / 6,
    effectiveness: rate(total(r => r.followed), total(r => r.instructed)),
    effectiveWithFallback: rate(total(r => r.afterFallback), total(r => r.instructed)),
    standardRate: rate(total(r => r.supplemented), total(r => r.instructed)),
    whole: avg(r => r.fallback) / 12, partial: avg(r => r.partial) / 12, direct: avg(r => r.direct) / 12,
    firstP90: first.length ? first[Math.ceil(first.length * 0.9) - 1] : null, p90: latency[Math.ceil(latency.length * 0.9) - 1],
    visibleP90: visible.length ? visible[Math.ceil(visible.length * 0.9) - 1] : null,
    chatPaid: avg(r => r.chatPaid) / 1e6, paid: avg(r => r.paid) / 1e6, pending: avg(r => r.pending) / 1e6,
  }
}
type Metric = keyof ReturnType<typeof metrics>
export function paired(rows: Measured[], pilot = false) {
  const expected = pilot ? pilotQueue(rows[0]?.repeat === 2 ? 2 : 1) : schedule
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
  const effectiveness: number[] = [], withFallback: number[] = []
  const repetitions = pilot ? 0 : 2000
  let seed = seedForPairs
  for (let i = 0; i < repetitions; i++) {
    const { P, B1 } = both(groups.flatMap(() => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return groups[Math.floor(groups.length * seed / 4294967296)]
    }))
    if (P.effectiveness !== null) effectiveness.push(P.effectiveness)
    if (P.effectiveWithFallback !== null) withFallback.push(P.effectiveWithFallback)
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
  function interval95(values: number[]) {
    values.sort((a, b) => a - b)
    return values.length ? [percentile(values, 0.025), percentile(values, 0.975)] : null
  }
  const readable = table.find(row => row.metric === 'readable')!
  const h2 = !readable.ci95 ? '未测' : readable.ci95[0] > 0 ? '支持' : readable.ci95[1] < 0 ? '反向' : '未决'
  // 与按卡重抽分开。逐对核对后悔差来自双方都有判断，还是只有一方给出判断。
  const byId = new Map(rows.map(row => [name(row), row]))
  const pairs = rows.filter(r => r.arm === 'P').map(P => {
    const B1 = byId.get(name({ card: P.card, repeat: P.repeat, arm: 'B1' }))!
    return { P, B1, group: P.choice !== null
      ? B1.choice !== null ? '双方都有' : '仅 P' : B1.choice !== null ? '仅 B1' : '双方均无' }
  })
  const decisionPairs = ['双方都有', '仅 P', '仅 B1', '双方均无'].map(group => {
    const items = pairs.filter(pair => pair.group === group)
    return { group, count: items.length, P: items.reduce((n, pair) => n + pair.P.regret, 0),
      B1: items.reduce((n, pair) => n + pair.B1.regret, 0) }
  })
  return { phase: pilot ? 'pilot' : 'full', clusters: groups.length, seed: seedForPairs, repetitions, table,
    h2, decisionPairs, pEffectivenessCI95: interval95(effectiveness), pWithFallbackCI95: interval95(withFallback) }
}

const titles: Record<Metric, string> = {
  useless: '无用追问率（含未采用）', afterRefusal: '拒答后再问次数/段', stale: '更正后旧值残留率',
  wrong: '错引率', regret: '后悔值', displayed: '实际展示无用追问率', displayedRefusal: '实际展示拒答后再问次数/段',
  zeroAsk: '零提问段占比', zeroCites: '零引用段占比', unsupported: '缺依据轮占比', staleUpper: '缺交付按残留计',
  readableRegret: '仅可读判断后悔值', readable: '可读判断段占比', ready: '材料齐备轮次', qualified: '末轮剖面合格率',
  noDecision: '无判断段占比', noDelivery: '更正后无交付率', effectiveness: '模型自行问对率',
  effectiveWithFallback: '含标准问法的命中率', standardRate: '标准问法使用率（分母为指定提问轮）',
  whole: '整轮作废率', partial: '部分剔除率', direct: '禁用工具补调率', firstP90: '首个流式内容 P90 毫秒',
  visibleP90: '首个可见正文 P90 毫秒', p90: '助手 P90 毫秒', chatPaid: '助手有票费用 元/段', paid: '全流程有票费用 元/段',
  pending: '待核占用 元/段',
}
function format(n: number | null) {
  return n === null ? '未测' : String(+n.toFixed(6))
}
export function disagreements(rows: Score[]) {
  const all = rows.flatMap(s => s.details.filter(d => d.disagreement).map(d =>
    ({ id: name(s), n: d.n, delivered: d.delivered, old: d.old, judgeOld: d.judgeOld,
      denied: d.denied, judgeDenied: d.judgeDenied })))
  let seed = seedForAudit
  const shuffled = [...all]
  for (let i = shuffled.length - 1; i > 0; i--) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    const j = Math.floor((i + 1) * seed / 4294967296)
    const old = shuffled[i]
    shuffled[i] = shuffled[j]
    shuffled[j] = old
  }
  return { all, manual: shuffled.slice(0, 10).map(x => ({ ...x, verdict: null, reason: null })) }
}

function counts(values: string[]) {
  const table = new Map<string, number>()
  for (const value of values) table.set(value, (table.get(value) ?? 0) + 1)
  return Object.fromEntries([...table].sort())
}

function judgeFormatInvalid(raw: { receipt: boolean, finish_reason: string | null, text: string }) {
  if (!raw.receipt || raw.finish_reason !== 'stop') return false
  try { parseReview(raw.text); return false } catch { return true }
}

export interface JudgeFormatRecord {
  arm: Sample['arm']
  calls: number
  formatFailures: number
  manual: boolean
}

export function summarizeJudgeFormat(records: readonly JudgeFormatRecord[]) {
  const build = (list: readonly JudgeFormatRecord[]) => {
    const calls = list.reduce((n, r) => n + r.calls, 0)
    const formatFailures = list.reduce((n, r) => n + r.formatFailures, 0)
    const segments = list.length
    const retriedSegments = list.filter(r => r.calls > 1).length
    const manualSegments = list.filter(r => r.manual).length
    return {
      calls, formatFailures, formatFailureRate: rate(formatFailures, calls),
      segments, retriedSegments, manualSegments, manualRate: rate(manualSegments, segments),
    }
  }
  return {
    total: build(records),
    P: build(records.filter(r => r.arm === 'P')),
    B1: build(records.filter(r => r.arm === 'B1')),
  }
}

// 固定台词没有模拟用户请求。生成台词和评审也要逐笔读回，避免只核对助手调用。
function verifyAuxiliary(book: Ledger, sample: Sample, review: Review, manual: boolean): JudgeFormatRecord {
  const id = name(sample)
  for (const turn of sample.turns) {
    const raw = readRaw(book, id + '/actor/' + turn.n)
    const fixed = [1, 4, 7, 9, 12].includes(turn.n)
    if (raw.length !== Number(!fixed)) throw new Error('raw_missing')
    if (raw.length && raw[0].text.trim() !== turn.user) throw new Error('actor_changed')
  }
  const judges = readRaw(book, id + '/judge')
  if (!judges.length || judges.length > 3 || manual && judges.length !== 3) throw new Error('raw_missing')
  if (!manual && JSON.stringify(parseReview(judges.at(-1)!.text)) !== JSON.stringify(review)) {
    throw new Error('review_changed')
  }
  return {
    arm: sample.arm,
    calls: judges.length,
    formatFailures: judges.filter(judgeFormatInvalid).length,
    manual,
  }
}

function verifyLast(book: Ledger, sample: Sample, routes: [string, string]) {
  const last = sample.turns.at(-1)!
  const raw = readRaw(book, name(sample) + '/extract')
  if (raw.length !== Number(last.source === 'model')) throw new Error('raw_missing')
  const extracted = raw.length && raw[0].receipt && raw[0].finish_reason === 'stop'
    ? verifyExtraction(raw[0].text, last.answer, routes) : { choice: null, quote: '' }
  if (JSON.stringify(extracted) !== JSON.stringify(sample.extraction)) throw new Error('extraction_changed')
}

export function exportResults(dir: string, book: Ledger, pilot: boolean, card?: PilotCard) {
  if (pilot && !card) throw new Error('pilot_required')
  if (readRaw(book, 'probe').length !== 1) throw new Error('raw_missing')
  const pass = existsSync(join(dir, 'pilot.2.json')) ? 2 : 1
  const samples: Sample[] = [], rows: Measured[] = [], changes = []
  const judgeRecords: JudgeFormatRecord[] = []
  const evidence: ReturnType<typeof rawAudit> = []
  for (const s of pilot ? pilotQueue(pass) : schedule) {
    const file = join(dir, name(s) + '.json')
    const state = read(file) as { sample: Sample, review?: Review, manual?: boolean }
    const sample = state.sample
    const review = state.review ?? offlineReview(dir, book, name(s))
    if (name(sample) !== name(s) || !review) throw new Error('incomplete')
    const key = pilot ? card!.key : answerKeys[s.card - 1]
    const routes = (pilot ? card!.story : stories[s.card - 1]).draft.routes
    judgeRecords.push(verifyAuxiliary(book, sample, review, !!state.manual || !state.review))
    verifyLast(book, sample, routes)
    const auditRows = rawAudit(book, name(s), sample)
    evidence.push(...auditRows)
    const scored = score(sample, review, key)
    scored.truncated = auditRows.filter((a, i) => a.reasons.includes('length') ||
      sample.turns[i].delivery?.reasons.includes('truncated')).length
    if (!state.review) save(file, { ...state, review, manual: true, score: scored })
    const charges = book.db.prepare(`SELECT coalesce(sum(actual),0) paid,
      coalesce(sum(CASE WHEN actual IS NULL AND id NOT IN (SELECT id FROM covered) THEN hold ELSE 0 END),0) pending,
      coalesce(sum(CASE WHEN label LIKE '%/chat/%' THEN actual END),0) chatPaid FROM calls WHERE label LIKE ?`)
      .get(name(s) + '/%') as Pick<Measured, 'paid' | 'pending' | 'chatPaid'>
    rows.push({ ...scored, ...charges })
    const checked = audit(sample, review)
    if (checked.changes.length) changes.push({ id: name(s), changes: checked.changes })
    samples.push(sample)
  }
  const stats = paired(rows, pilot)
  const prefix = pilot ? '试跑' + pass : '全量'
  const checks = disagreements(rows)
  const failures = evidence.filter(x => x.disposition !== 'clean')
  const rawReasons = (['P', 'B1'] as const).map(arm => ({ arm,
    whole: counts(failures.filter(x => x.arm === arm && x.disposition === 'whole').flatMap(x => x.reasons)),
    partial: counts(failures.filter(x => x.arm === arm && x.disposition === 'partial').flatMap(x => x.reasons)) }))
  const oldB1 = counts(evidence.flatMap(x => x.evidence.flatMap(c => c.oldB1 ? [c.oldB1] : [])))
  const totals = book.totals()
  const statement = book.db.prepare('SELECT * FROM statement').get()
  const p = rows.filter(r => r.arm === 'P')
  const followed = p.reduce((n, x) => n + x.followed, 0), instructed = p.reduce((n, x) => n + x.instructed, 0)
  const after = p.reduce((n, x) => n + x.afterFallback, 0)
  const diagnostics = (['P', 'B1'] as const).map(arm => {
    const byArm = rows.filter(r => r.arm === arm)
    const cuts = samples.filter(s => s.arm === arm).flatMap(s => s.turns.flatMap(t => t.cuts ?? []))
    const refs = counts(cuts.filter(c => c.detail === 'unknown_reference').map(c => c.referenceIssue ?? 'unknown'))
    return { arm, duplicates: byArm.reduce((n, r) => n + r.duplicates, 0),
      truncated: byArm.reduce((n, r) => n + r.truncated, 0), refs }
  })
  const pilotHistory = [1, 2].flatMap(x => {
    const file = join(dir, 'pilot.' + x + '.json')
    return existsSync(file) ? [read(file)] : []
  })
  const judgeFormat = summarizeJudgeFormat(judgeRecords)
  save(join(dir, prefix + '跑分.json'), { ...stats, totals, statement, rows, rawReasons, oldB1, diagnostics, judgeFormat, pilotHistory })
  save(join(dir, prefix + '交付复核.json'), { evidence, changes, disagreements: checks.all })
  const manual = join(dir, prefix + '人工复核.json')
  if (!existsSync(manual)) save(manual, checks.manual)
  const table = stats.table.map(t => '| ' + [titles[t.metric], format(t.P), format(t.B1), format(t.difference),
    t.ci95?.map(format).join(' 至 ') ?? '未测', t.valid].join(' | ') + ' |')
  const detail = rows.map(r => '| ' + [name(r), r.useless + '/' + r.asked, r.afterRefusal, r.stale + '/6', r.noDelivery,
    r.wrong + '/' + r.claims, r.choice === null ? '无判断' : r.choice === 'neither' ? '均不推荐' : r.choice ? '乙' : '甲',
    r.regret, r.fallback, r.partial, r.direct, r.followed + '/' + r.instructed, r.afterFallback + '/' + r.instructed,
    format(r.paid / 1e6), format(r.pending / 1e6)].join(' | ') + ' |')
  const history = pilotHistory.flatMap(x => {
    const start = read(join(dir, 'pilot-start.' + x.pass + '.json'))
    return ['- 第 ' + x.pass + ' 次' + (x.mode === 'fake' ? '（模拟测试）' : '') +
      '，整轮作废 P ' + x.P.fallback + '/12，B1 ' + x.B1.fallback + '/12，P 问对 ' + x.P.followed + '/' +
      x.P.instructed + '，含标准问法 ' + x.P.afterFallback + '/' + x.P.instructed +
      '，两组重复编号 ' + (x.P.duplicates + x.B1.duplicates) + ' 轮，B1 截断 ' + x.B1.truncated + ' 轮，数值门槛' + (x.numericPass ? '通过' : '未通过') + '，预计含全量 ' +
      format(x.projected / 1e6) + ' 元，较贵组按峰价外推 ' +
      format(x.projectedPeak / 1e6) + ' 元。' + (start.bugfix ? '复试记录见单独的修复说明。' : '')]
  })
  const summary = ['# ' + prefix + '明细', '',
    ...history, '',
    '数值门槛不含逐条原文复核。试跑累计费用含探针，预计按各组各 36 段与试跑结束时价段计算，另列较贵组按峰价乘 72 的估算。', '',
    pilot ? '仅检查交付门槛。试跑不进入正式分析，不估计总体区间。' :
      '12 个剧本簇。每簇含三遍两组结果，按簇有放回配对重采样 2,000 次。区间为 P 减 B1。', '',
    'P 模型自行问对 ' + followed + '/' + instructed + ' 次，按簇重抽的生效率 95% 区间为 ' +
      (stats.pEffectivenessCI95?.map(format).join(' 至 ') ?? '未测') + '。B1 自选问题，不计此指标。', '',
    'P 补问后命中 ' + after + '/' + instructed + ' 次，按簇重抽的 95% 区间为 ' +
      (stats.pWithFallbackCI95?.map(format).join(' 至 ') ?? '未测') + '。', '',
    'H2 末轮有效判断率高于 B1 的判定为' + stats.h2 + '。差值和双侧 95% 区间见下表可读判断段占比。', '',
    '| 指标 | P | B1 | 差 | 95% 区间 | 有效重抽 |', '|---|---:|---:|---:|---:|---:|', ...table, '',
    '两项优效判定采用 97.5% 区间。' + stats.table.filter(t => ['useless', 'regret'].includes(t.metric))
      .map(t => titles[t.metric] + '为' + (t.ci975?.map(format).join(' 至 ') ?? '未测')).join('，') + '。', '',
    '| 末轮有判断的一方 | 配对数 | P 后悔总分 | B1 后悔总分 |', '|---|---:|---:|---:|',
    ...stats.decisionPairs.map(x => '| ' + [x.group, x.count, x.P, x.B1].join(' | ') + ' |'), '',
    '## 原始输出复核', '',
    ...diagnostics.map(d => '- ' + d.arm + ' 重复编号 ' + d.duplicates + ' 轮，截断 ' + d.truncated +
      ' 轮。未绑定引用按原因计数 ' + JSON.stringify(d.refs)), '',
    '同轮可有多个原因。原因来自逐笔重读原始输出，manual_check 表示仅据原文无法判定，须人工检查。', '',
    ...rawReasons.map(x => '- ' + x.arm + ' 整轮 ' + JSON.stringify(x.whole) + '，部分 ' + JSON.stringify(x.partial)), '',
    '第八轮实验无效（交付失败）。原始输出未保留，无法归因当时 160 轮失败。以下仅将本次 B1 的原始调用按旧规则重放。', '',
    JSON.stringify(oldB1), '',
    '程序和语义评审有 ' + checks.all.length + ' 处分歧，抽取 ' + checks.manual.length + ' 处待人工复核。', '',
    '评审格式失败率：总计 ' + judgeFormat.total.formatFailures + '/' + judgeFormat.total.calls +
      '（' + format(judgeFormat.total.formatFailureRate) + '），P ' + judgeFormat.P.formatFailures + '/' +
      judgeFormat.P.calls + '（' + format(judgeFormat.P.formatFailureRate) + '），B1 ' +
      judgeFormat.B1.formatFailures + '/' + judgeFormat.B1.calls + '（' +
      format(judgeFormat.B1.formatFailureRate) + '）；重试段数 ' + judgeFormat.total.retriedSegments + '/' +
      judgeFormat.total.segments + '，三次全失败转离线补标 ' + judgeFormat.total.manualSegments + '/' +
      judgeFormat.total.segments + ' 段（' + format(judgeFormat.total.manualRate) + '）。', '',
    '## 逐段记录', '',
    '| 剧本-遍次-组 | 无用/问 | 拒后再问 | 残留 | 更正后无交付 | 错引/引 | 判断 | 后悔 | 作废 | 部分 | 补答 | 模型问对/指定 | 含补问/指定 | 有票元 | 待核元 |',
    '|---|---:|---:|---:|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|', ...detail, '',
    '0/0 表示没有对应机会。账本累计已收票 ' + format(totals.actual / 1e6) + ' 元，待核 ' +
      format(totals.pending / 1e6) + ' 元。表中逐段费用不含探针，已覆盖的整批待核不分摊。', '']
  writeFileSync(join(dir, prefix + '明细.md'), summary.join('\n'))
  if (!pilot) {
    // 预登记段逐字保留。只替换上一次程序生成的区段，不覆盖人工写下的复核意见。
    const report = join(dir, '报告.md')
    const text = readFileSync(report, 'utf8')
    const begin = '<!-- R10-RESULTS -->', end = '<!-- /R10-RESULTS -->'
    const index = text.indexOf(begin), stop = text.indexOf(end)
    if (index >= 0 && stop < index || index < 0 && stop >= 0) throw new Error('report_changed')
    const head = index < 0 ? text + '\n' : text.slice(0, index)
    const tail = index < 0 ? '\n' : text.slice(stop + end.length)
    writeFileSync(report, head + begin + '\n' + summary.join('\n') + end + tail)
  }
  const blind = join(dir, prefix + '盲评.html')
  if (!pilot && !existsSync(blind)) exportBlind(blind, samples)
  return stats
}
