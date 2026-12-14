// T03 业务校验（02 §3.2 第 2 步、04 §5.2–5.7、API-15）。
// 结构由 `validateToolOutput`（@prism/shared）先查；这里查编号在清单内、引句逐字、长度条数与字段依赖。
// 每个问题只带路径和稳定编码，不带模型输出正文。

import type { A1, A1Chat, A2, A3, A4, A5, A6, ToolKind, ToolOutputs } from '@prism/shared'
import type { Manifest } from './assemble'

export const A1_NOTE_VALUE_MAX = 300

export type IssueCode =
  | 'not_verbatim'
  | 'unknown_id'
  | 'duplicate_id'
  | 'missing_field'
  | 'incomplete_question'
  | 'invalid_dependency'
  | 'out_of_range'
  | 'too_many'
  | 'forbidden_wording'

export interface ValidationIssue {
  /** 形如 `nodes[3].quote`。 */
  path: string
  code: IssueCode
}

export interface QuoteSources {
  /** 本次清单内所有用户原话的原文。 */
  said: readonly string[]
  /** 材料编号 → 页面或摘要原文。 */
  materials: ReadonlyMap<string, string>
  searchSummaries?: readonly string[]
}

export interface ValidationContext {
  manifest: Manifest
  sources: QuoteSources
  /** 清单之外、由程序状态给出的有效编号。 */
  ids?: {
    conditions?: ReadonlySet<string>
    routes?: ReadonlySet<string>
    reasons?: ReadonlySet<string>
    candidates?: ReadonlySet<string>
    diffs?: ReadonlySet<string>
  }
  /** A3 的批次，决定节点数上限。 */
  a3Batch?: 1 | 2
  detailedRouteAnalysis?: boolean
}

// ---------------------------------------------------------------------------
// 逐字核对（02 §1.1「网页读取与逐字核对」）
// ---------------------------------------------------------------------------

const ZERO_WIDTH = new RegExp(`[${[0x200b, 0x200c, 0x200d, 0x2060, 0xfeff].map(code => String.fromCharCode(code)).join('')}]`, 'g')
const HIGHLIGHT_TAG = /<\/?em>/iy
const CLUSTER = /\P{M}\p{M}*|\p{M}+/uy

interface Normalized {
  text: string
  /** 规范化文本每个 UTF-16 单元对应的原文起止（取其所在字符簇）。 */
  starts: number[]
  ends: number[]
}

/** NFKC、去零宽字符、空白合并为一个空格、去掉知乎高亮标签，并保留到原文的映射。 */
function normalizeWithMap(source: string): Normalized {
  const out: Normalized = { text: '', starts: [], ends: [] }
  let i = 0
  while (i < source.length) {
    HIGHLIGHT_TAG.lastIndex = i
    const tag = HIGHLIGHT_TAG.exec(source)
    if (tag) { i += tag[0].length; continue }

    CLUSTER.lastIndex = i
    const match = CLUSTER.exec(source)
    const cluster = match ? match[0] : source[i]
    const end = i + cluster.length
    const normalized = cluster.normalize('NFKC').replace(ZERO_WIDTH, '')
    for (const unit of normalized) {
      if (/\s/u.test(unit)) {
        if (out.text.endsWith(' ')) { out.ends[out.ends.length - 1] = end; continue }
        out.text += ' '; out.starts.push(i); out.ends.push(end)
      } else {
        for (let k = 0; k < unit.length; k++) { out.starts.push(i); out.ends.push(end) }
        out.text += unit
      }
    }
    i = end
  }
  return out
}

/** 在规范化文本里找子串，命中后返回原文里的起止；`quote_text` 存原文这一段（不是规范化后的文字）。 */
export function locateQuote(source: string, quote: string): { start: number; end: number } | null {
  const needle = normalizeWithMap(quote).text.trim()
  if (needle === '') return null
  const haystack = normalizeWithMap(source)
  const at = haystack.text.indexOf(needle)
  if (at < 0) return null
  return { start: haystack.starts[at], end: haystack.ends[at + needle.length - 1] }
}

function inAny(texts: Iterable<string>, quote: string): boolean {
  for (const text of texts) if (locateQuote(text, quote)) return true
  return false
}

// ---------------------------------------------------------------------------
// 通用检查
// ---------------------------------------------------------------------------

class Issues {
  readonly list: ValidationIssue[] = []
  add(path: string, code: IssueCode): void { this.list.push({ path, code }) }
}

/** 引句非空时必须逐字出现在原话中。 */
function checkSaid(issues: Issues, path: string, quote: string, ctx: ValidationContext): void {
  if (quote !== '' && !inAny(ctx.sources.said, quote)) issues.add(path, 'not_verbatim')
}

function checkInManifest(issues: Issues, path: string, id: string, allowed: ReadonlySet<string>): void {
  if (id !== '' && !allowed.has(id)) issues.add(path, 'unknown_id')
}

/** 句数：按句末标点切分，非空片段计一句。 */
export function sentenceCount(text: string): number {
  return text.split(/[。！？!?]+/u).filter(part => part.trim() !== '').length
}

const A5_FORBIDDEN = /\d+(?:\.\d+)?\s*%|概率|分数|得分|推荐/gu

// ---------------------------------------------------------------------------
// 逐个调用
// ---------------------------------------------------------------------------

function checkA1(output: A1, issues: Issues): void {
  if (!output.understanding_reason.trim()) issues.add('understanding_reason', 'missing_field')
  if (output.next_question.slot !== 'none' && !output.next_question.title.trim()) {
    issues.add('next_question.title', 'missing_field')
  }
}

function keepQuote(quote: string, path: string, ctx: ValidationContext, issues: Issues): boolean {
  if (inAny(ctx.sources.said, quote)) return true
  issues.add(path, quote.trim() ? 'not_verbatim' : 'missing_field')
  return false
}

function cap<T>(items: T[], max: number, path: string, issues: Issues): T[] {
  if (items.length <= max) return items
  issues.add(path, 'too_many')
  return items.slice(0, max)
}

export function repairA1(raw: A1, ctx: ValidationContext, purpose?: string) {
  const issues = new Issues()
  const output = { ...raw }
  const fallbackKind = purpose === 'ask_next' ? 'answer' : 'add_clue'
  output.slot_updates = raw.slot_updates.filter((update, i) => {
    if (update.value.trim()) return keepQuote(update.quote, `slot_updates[${i}].quote`, ctx, issues)
    issues.add(`slot_updates[${i}].value`, 'missing_field')
    return false
  })
  if ((raw.claim.text || raw.claim.quote) && !keepQuote(raw.claim.quote, 'claim.quote', ctx, issues)) {
    output.claim = { text: '', quote: '' }
  }

  const correction = raw.correction
  if (correction.condition_id || correction.quote || raw.utterance_kind === 'fact_correction') {
    const before = issues.list.length
    if (!correction.condition_id) issues.add('correction.condition_id', 'invalid_dependency')
    else if (!ctx.ids?.conditions?.has(correction.condition_id)) issues.add('correction.condition_id', 'unknown_id')
    else if (correction.value !== 0 && correction.value !== 1) issues.add('correction.value', 'out_of_range')
    else keepQuote(correction.quote, 'correction.quote', ctx, issues)
    if (issues.list.length > before) {
      output.correction = { condition_id: '', value: -1, quote: '' }
      if (raw.utterance_kind === 'fact_correction') output.utterance_kind = fallbackKind
    }
  } else {
    output.correction = { condition_id: '', value: -1, quote: '' }
  }

  const change = raw.pending_change
  if (change.from_reason_id || change.to_text || change.quote || raw.utterance_kind === 'preference_change') {
    const before = issues.list.length
    if (!change.from_reason_id) issues.add('pending_change.from_reason_id', 'invalid_dependency')
    else if (!ctx.ids?.reasons?.has(change.from_reason_id)) issues.add('pending_change.from_reason_id', 'unknown_id')
    else if (!change.to_text.trim()) issues.add('pending_change.to_text', 'missing_field')
    else if (keepQuote(change.quote, 'pending_change.quote', ctx, issues) && !inAny(ctx.sources.said, change.to_text)) {
      issues.add('pending_change.to_text', 'not_verbatim')
    }
    if (issues.list.length > before) {
      output.pending_change = { from_reason_id: '', to_text: '', quote: '' }
      if (raw.utterance_kind === 'preference_change') output.utterance_kind = fallbackKind
    }
  }

  output.route_candidates = cap(raw.route_candidates, 3, 'route_candidates', issues)
  output.condition_candidates = cap(raw.condition_candidates, 8, 'condition_candidates', issues)
  const queries = raw.search_queries.filter((query, i) => {
    if (query.trim() && [...query].length <= 40) return true
    issues.add(`search_queries[${i}]`, 'out_of_range')
    return false
  })
  output.search_queries = cap(queries, 4, 'search_queries', issues)
  output.next_question = { ...raw.next_question, options: cap(raw.next_question.options, 5, 'next_question.options', issues) }
  return { output, dropped: issues.list }
}

/**
 * A1.chat（ask_user 参数）的逐项修复。理由账本与事实更正沿用 A1 的规则；
 * notes 不要求逐字引文，只要求 source_message_id 是本次 transcript 里的用户消息，topic 不由笔记改写。
 */
export function repairA1Chat(raw: A1Chat, ctx: ValidationContext) {
  const ledger = repairA1({ next_question: { ...raw.next_question, slot: 'none' }, utterance_kind: raw.utterance_kind,
    slot_updates: [], claim: { text: '', quote: '' }, understanding: raw.understanding, understanding_reason: raw.understanding_reason,
    enough: false, route_candidates: [], condition_candidates: [], search_queries: raw.search_queries,
    correction: raw.correction, pending_change: raw.pending_change }, ctx, 'ask_next')
  const issues = new Issues()
  issues.list.push(...ledger.dropped)
  const users = new Set(ctx.manifest.messages)
  const kept = new Map<string, A1Chat['notes'][number]>()
  raw.notes.forEach((note, i) => {
    const path = `notes[${i}]`
    if (note.slot === 'topic' || note.slot === 'routes' && note.status === 'answered')
      return issues.add(`${path}.slot`, 'invalid_dependency')
    if (!users.has(note.source_message_id)) return issues.add(`${path}.source_message_id`, note.source_message_id ? 'unknown_id' : 'missing_field')
    const value = note.value.trim()
    if (note.status === 'answered' && !value) return issues.add(`${path}.value`, 'missing_field')
    if ([...value].length > A1_NOTE_VALUE_MAX) return issues.add(`${path}.value`, 'out_of_range')
    if (kept.has(note.slot)) issues.add(`${path}.slot`, 'duplicate_id')
    kept.set(note.slot, { ...note, value })
  })
  let reflection = raw.reflection.trim()
  if ([...reflection].length > 40) {
    issues.add('reflection', 'too_many')
    reflection = ''
  }
  const output: A1Chat = { ...raw, reflection, ledger_ops: raw.ledger_ops.slice(0,6), notes: [...kept.values()], utterance_kind: ledger.output.utterance_kind,
    correction: ledger.output.correction, pending_change: ledger.output.pending_change, search_queries: ledger.output.search_queries,
    next_question: { ...raw.next_question, options: ledger.output.next_question.options } }
  return { output, dropped: issues.list }
}

export function checkA1Chat(output: A1Chat): ValidationIssue[] {
  const issues = new Issues()
  if (!output.understanding_reason.trim()) issues.add('understanding_reason', 'missing_field')
  const title = output.next_question.title.trim()
  if (!title) issues.add('next_question.title', 'missing_field')
  else if (!/[？?]$/u.test(title)) issues.add('next_question.title', 'incomplete_question')
  return issues.list
}

/** 可保留材料的转述，不能保存原摘要或逐字复制其中完整的句子。 */
function copiesSearchSummary(text: string, summaries: readonly string[] = []): boolean {
  if (!text) return false
  return summaries.some(summary => [summary, ...summary.split(/[。！？!?；;\n]/).map(sentence => sentence.trim())
    .filter(sentence => sentence.length >= 12)].some(excerpt => excerpt && locateQuote(text, excerpt)))
}

function checkA2(output: A2, ctx: ValidationContext, issues: Issues): void {
  const materials = new Set(ctx.manifest.materials)
  const claims = new Set(ctx.manifest.nodes)
  output.items.forEach((item, i) => {
    const base = `items[${i}]`
    if (item.material_id === '') issues.add(`${base}.material_id`, 'missing_field')
    checkInManifest(issues, `${base}.material_id`, item.material_id, materials)
    if (item.claim_id === '') issues.add(`${base}.claim_id`, 'missing_field')
    checkInManifest(issues, `${base}.claim_id`, item.claim_id, claims)
    for (const [field, value] of Object.entries({ headline: item.headline, supports: item.supports, does_not_support: item.does_not_support,
      object_scope: item.object_scope, missing_conditions: item.missing_conditions.join('\n') })) {
      if (copiesSearchSummary(value, ctx.sources.searchSummaries)) issues.add(`${base}.${field}`, 'forbidden_wording')
    }
    const text = ctx.sources.materials.get(item.material_id)
    if (item.quote !== '' && (text === undefined || !locateQuote(text, item.quote))) {
      issues.add(`${base}.quote`, 'not_verbatim')
    }
  })
}

/** 逐项修复 A2：某一（材料、主张）项照抄搜索摘要、引文不逐字或编号不在清单里时只丢掉这一项，其余照常保存。 */
export function repairA2(raw: A2, ctx: ValidationContext) {
  const dropped: ValidationIssue[] = []
  const items = raw.items.filter((item, i) => {
    const issues = new Issues()
    checkA2({ items: [item] }, ctx, issues)
    dropped.push(...issues.list.map(issue => ({ ...issue, path: issue.path.replace(/^items\[0\]/, `items[${i}]`) })))
    return issues.list.length === 0
  })
  return { output: { items }, dropped, allDropped: raw.items.length > 0 && items.length === 0 }
}

/** 04 §5.4：第一批 ≤ 12 个，第二批 ≤ 15 个；第一批合格节点少于 4 个才算这次尝试失败（02 §3.2 第 3 步）。 */
export const A3_BATCH = {
  1: { max: 12, minAccepted: 4 },
  2: { max: 15, minAccepted: 0 },
} as const

/** Kind takes precedence over the model's hint for routes, blind spots and trials. */
export function a3NodeLayer(node: A3['nodes'][number]) {
  if (node.kind === 'route') return 'claim'
  if (node.kind === 'blind') return 'blindspot'
  if (node.kind === 'trial') return null
  return node.layer_hint === 'variable' ? 'variable' : 'assumption'
}

export function repairA3Node(raw: A3['nodes'][number], ctx: ValidationContext) {
  const node = {
    ...raw,
    depends_on_condition: a3NodeLayer(raw) === 'variable' ? raw.depends_on_condition : { condition_id:'',label:'',values:[],effects:[] },
    reason_id: ctx.ids?.reasons?.has(raw.reason_id) ? raw.reason_id : '',
    basis_ids: raw.basis_ids.filter(id => ctx.manifest.nodes.includes(id)),
    material_ids: raw.material_ids.filter(id => ctx.manifest.materials.includes(id)),
  }
  return { node, stripped: Number(node.reason_id !== raw.reason_id) +
    raw.basis_ids.length - node.basis_ids.length + raw.material_ids.length - node.material_ids.length }
}

function checkA3Node(node: A3['nodes'][number], index: number, ctx: ValidationContext, issues: Issues): void {
  const base = `nodes[${index}]`
  if (node.kind === 'blind' && !node.basis_ids.length) issues.add(`${base}.basis_ids`, 'missing_field')
  if (node.kind !== 'blind' && !node.quote.trim()) issues.add(`${base}.quote`, 'missing_field')
  checkSaid(issues, `${base}.quote`, node.quote, ctx)
  checkInManifest(issues, `${base}.reason_id`, node.reason_id, ctx.ids?.reasons ?? new Set())
  node.material_ids.forEach((id, k) => checkInManifest(issues, `${base}.material_ids[${k}]`, id, new Set(ctx.manifest.materials)))
  node.basis_ids.forEach((id, k) => checkInManifest(issues, `${base}.basis_ids[${k}]`, id, new Set(ctx.manifest.nodes)))
  if (node.kind === 'route') issues.add(`${base}.kind`,'invalid_dependency')
  const { condition_id, label, values, effects } = node.depends_on_condition
  if (a3NodeLayer(node) === 'variable') {
    if (condition_id) checkInManifest(issues,`${base}.depends_on_condition.condition_id`,condition_id,ctx.ids?.conditions ?? new Set())
    else {
      if (!label.trim()) issues.add(`${base}.depends_on_condition.label`,'missing_field')
      const options = values.map(value=>value.trim())
      if (options.length!==2 || options.some(value=>!value) || options[0]===options[1])
        issues.add(`${base}.depends_on_condition.values`,'invalid_dependency')
      if (!effects.some(e=>e.value_index===0 && ctx.ids?.routes?.has(e.route_id) &&
        effects.some(other=>other.route_id===e.route_id && other.value_index===1))) {
        issues.add(`${base}.depends_on_condition.effects`,'invalid_dependency')
      }
    }
  } else if (condition_id || label || values.length || effects.length) {
    issues.add(`${base}.depends_on_condition`,'invalid_dependency')
  }
  if (node.text === '') issues.add(`${base}.text`, 'missing_field')
  for (const [field, value] of Object.entries({ text: node.text, how_to_verify: node.how_to_verify,
    depends_on_condition: [node.depends_on_condition.label, ...node.depends_on_condition.values,
      ...node.depends_on_condition.effects.map(entry=>entry.note)].join('\n') })) {
    if (copiesSearchSummary(value, ctx.sources.searchSummaries)) issues.add(`${base}.${field}`, 'forbidden_wording')
  }
}

function checkA3(output: A3, ctx: ValidationContext, issues: Issues): void {
  const max = A3_BATCH[ctx.a3Batch ?? 1].max
  if (output.nodes.length > max) issues.add('nodes', 'too_many')
  output.nodes.forEach((node, i) => checkA3Node(node, i, ctx, issues))
}

function checkA4(output: A4, ctx: ValidationContext, issues: Issues): void {
  const candidates = ctx.ids?.candidates ?? new Set<string>()
  const seen = new Set<string>()
  output.reviews.forEach((review, i) => {
    const base = `reviews[${i}]`
    if (review.candidate_id === '') issues.add(`${base}.candidate_id`, 'missing_field')
    if (seen.has(review.candidate_id)) issues.add(`${base}.candidate_id`, 'duplicate_id')
    seen.add(review.candidate_id)
    checkInManifest(issues, `${base}.candidate_id`, review.candidate_id, candidates)
    if (review.verdict === 'drop' && review.drop_reason === '') issues.add(`${base}.drop_reason`, 'invalid_dependency')
    if (review.verdict === 'keep') {
      if (review.basis === '') issues.add(`${base}.basis`, 'invalid_dependency')
      if (review.impact === '') issues.add(`${base}.impact`, 'invalid_dependency')
    }
  })
}

function checkA5(output: A5, ctx: ValidationContext, issues: Issues): void {
  if (!output.text.trim()) issues.add('text', 'missing_field')
  if (sentenceCount(output.text) > (ctx.detailedRouteAnalysis ? 12 : 3)) issues.add('text', 'too_many')
  const userWords = new Set(ctx.sources.said.flatMap(said => Array.from(said.matchAll(A5_FORBIDDEN), match => match[0])))
  for (const [word] of output.text.matchAll(A5_FORBIDDEN)) {
    if (userWords.has(word)) continue
    issues.add('text', 'forbidden_wording')
    break
  }
}

export function repairA5(raw: A5, ctx: ValidationContext) {
  const allowed = new Set([...ctx.manifest.nodes, ...ctx.manifest.materials, ...(ctx.ids?.conditions ?? [])])
  const issues = new Issues()
  const cited_ids = raw.cited_ids.filter((id, i) => {
    if (allowed.has(id)) return true
    issues.add(`cited_ids[${i}]`, 'unknown_id')
    return false
  })
  return { output: { ...raw, cited_ids }, dropped: issues.list }
}

function checkA6(output: A6, ctx: ValidationContext, issues: Issues): void {
  const diffs = ctx.ids?.diffs ?? new Set<string>()
  output.items.forEach((item, i) => {
    if (item.diff_id === '') issues.add(`items[${i}].diff_id`, 'missing_field')
    checkInManifest(issues, `items[${i}].diff_id`, item.diff_id, diffs)
  })
}

/** 业务校验入口：返回全部问题，空数组表示通过。 */
export function validateBusiness<K extends ToolKind>(kind: K, output: ToolOutputs[K], ctx: ValidationContext): ValidationIssue[] {
  const issues = new Issues()
  switch (kind) {
    case 'A1': checkA1(output as A1, issues); break
    case 'A2': checkA2(output as A2, ctx, issues); break
    case 'A3': checkA3(output as A3, ctx, issues); break
    case 'A4': checkA4(output as A4, ctx, issues); break
    case 'A5': checkA5(output as A5, ctx, issues); break
    case 'A6': checkA6(output as A6, ctx, issues); break
  }
  return issues.list
}

export interface A3Acceptance {
  accepted: A3['nodes']
  /** 被丢弃的节点序号及原因；单个节点不合格只丢这一个。 */
  dropped: { index: number; issues: ValidationIssue[] }[]
  /** 合格节点少于该批下限，这次尝试算失败。 */
  belowMinimum: boolean
}

/** A3 逐项接收（02 §3.2 第 3 步）：超出该批上限的节点也丢弃，不废掉整批。 */
export function acceptA3Nodes(output: A3, ctx: ValidationContext): A3Acceptance {
  const batch = A3_BATCH[ctx.a3Batch ?? 1]
  const accepted: A3['nodes'] = []
  const dropped: A3Acceptance['dropped'] = []
  output.nodes.forEach((raw, index) => {
    const { node } = repairA3Node(raw, ctx)
    const issues = new Issues()
    checkA3Node(node, index, ctx, issues)
    if (accepted.length >= batch.max) issues.add(`nodes[${index}]`, 'too_many')
    if (issues.list.length > 0) dropped.push({ index, issues: issues.list })
    else accepted.push(node)
  })
  return { accepted, dropped, belowMinimum: accepted.length < batch.minAccepted }
}

/** 重试时附在提示词末尾的错误路径与错误码，如 `nodes[3].quote: not_verbatim`；不附上一次的输出正文。 */
export function formatIssuesForRetry(issues: readonly ValidationIssue[]): string {
  return issues.map(issue => `${issue.path}: ${issue.code}`).join('\n')
}
