import type { ContentKind, NativeCall } from '@prism/model'
import { checkActions, uniqueKeys, type BoundTurn, type ToolIdentity } from './check-actions.ts'
import { type ChatChoice, type ChatPrompt } from './chat-context.ts'
import { follows, isQuestion, sentences, violation, type TextViolation } from './delivery-guard.ts'
import { projection, UnboundReference } from './project.ts'
import { splitToolMarkup } from './tool-markup.ts'

export type Removal = TextViolation | 'off_topic' | 'invalid_citation' | 'invalid_tool' | 'unavailable_tool' |
  'duplicate_tool' | 'invalid_proposal' | 'truncated' | 'timeout' | 'budget' | 'empty' | 'missing_receipt' |
  'filtered' | 'transport' | 'tool_markup'
export interface DeliveryCut {
  call: number
  reason: Removal
  kind: 'body' | 'marker' | 'operation' | 'tool' | 'citation'
  original: string
  detail?: string
  referenceIssue?: UnboundReference['issue']
}
export type DeliveryStats = {
  choice?: ChatChoice
  followed?: boolean // 仅模型自身命中
  afterFallback?: boolean
  standardQuestion?: boolean
  firstMs: number | null
  firstKind?: ContentKind
  firstVisibleMs?: number | null
  direct: boolean
  disposition: 'whole' | 'partial' | 'clean'
  reasons: Removal[]
}

export function reasonFor(code: string): Removal {
  switch (code) {
    case 'timeout': case 'time': return 'timeout'
    case 'calls': case 'run': case 'user': case 'team': case 'actions': case 'input':
    case 'context_too_long': case 'price': case 'frozen': return 'budget'
    case 'content_filter': return 'filtered'
    case 'missing_receipt': return 'missing_receipt'
    case 'length': case 'stream_interrupted': return 'truncated'
    case 'invalid_output': case 'missing_end': return 'empty'
    default: return 'transport'
  }
}

type Log = (type: string, code?: string) => void
const progressOnly = (s: string) => /^(?:好[的，, ]*)?我(?:先|来|帮你|需要|这就).{0,6}(?:核对|查|定位|整理|看看|记录|登记)[^。！？?!\n]{0,24}[。！.!]?$/.test(s.trim())
function hasReply(s: string) {
  const text = s.replace(/^\s*\[m\d+\]\s*/gm, '').replace(/\x60{3}(?:xml|json|dsml)?/gi, '')
  return sentences(text).complete.some(part => /[\p{L}\p{N}\p{So}]/u.test(part) && !progressOnly(part))
}
const reindex = (calls: NativeCall[]) => calls.map((call, index) => ({ ...call, index }))
const answer = (text: string, cites: string[], ids: Set<string>): NativeCall => {
  let callId = 'reply'
  while (ids.has(callId)) callId += '-'
  return { name: 'answer', callId, index: 0, argsJson: JSON.stringify({ text, cites, next: [] }) }
}

// 将旧客户端的原生答复投影成普通文字。正文不依赖字段顺序、附带选项或 fills。
export function nativeBody(name: string, args: unknown) {
  if (!args || typeof args !== 'object') return ''
  if (name === 'answer' && 'text' in args && typeof args.text === 'string') return args.text
  if (name !== 'ask_user' || !('question' in args) || typeof args.question !== 'string') return ''
  const options = 'options' in args && Array.isArray(args.options) ? args.options.flatMap(o =>
    typeof o?.text === 'string' ? [o.text] : []) : []
  return [args.question, 'why' in args && typeof args.why === 'string' ? args.why : '', ...options].filter(Boolean).join('\n')
}

// 剥离模型误输出到正文的内部消息代号 [mN]，仅移除匹配本轮上下文已分配消息代号的标记。
export function stripMessageRefs(text: string, refs: ReadonlySet<string>): string {
  if (!refs.size) return text
  return text.replace(/([ \t]*)\[(m\d+)\]([ \t]*)/g, (match, before: string, ref: string, after: string, offset: number, whole: string) => {
    if (!refs.has(ref)) return match
    const atLineStart = offset === 0 || whole[offset - 1] === '\n'
    const atLineEnd = offset + match.length === whole.length || whole[offset + match.length] === '\n'
    if (atLineStart || atLineEnd) return ''
    return before && after ? ' ' : ''
  })
}

// 每轮一份，只把通过校验的完整句子交给调用者。失败诊断只用枚举，原文不进入 trace。
export function delivery(options: {
  independent: boolean
  elapsed(): number
  firstMs: number
  firstReceived(): void
  show(text: string): void
  removed?(text: string, reason: Removal): void
  onCut?(cut: DeliveryCut): void
}) {
  const prompt: ChatPrompt = { independent: options.independent, direct: false }
  const reasons: Removal[] = []
  let body = '', firstMs: number | null = null
  let firstKind: ContentKind | undefined, firstVisibleMs: number | null = null
  function arrived(kind: ContentKind) {
    const ms = options.elapsed()
    if (firstMs !== null || ms >= options.firstMs) return
    firstMs = ms
    firstKind = kind
    options.firstReceived()
    log('first_content', kind)
  }
  let standardQuestion = false
  let direct = false, preface = '', removed = false, call = 0
  let accepted: NativeCall[] = []
  let log: Log = () => {}
  function remove(reason: Removal, text = '', kind: DeliveryCut['kind'] = 'body', detail?: string,
    referenceIssue?: DeliveryCut['referenceIssue']) {
    reasons.push(reason)
    // 完整正文已经交付时，单独的缺票或空尝试属于账务/传输诊断，并未剔除任何内容。
    const cut = reason !== 'missing_receipt' && reason !== 'empty'
    removed ||= cut
    log(cut ? 'removed' : 'diagnostic', reason)
    if (text && kind === 'body') options.removed?.(text, reason)
    if (text && cut) options.onCut?.({ call, reason, kind, original: text, detail, referenceIssue })
  }
  function bind(trace: Log) { log = trace }
  function start() {
    call++
    accepted = []
    preface = ''
    if (prompt.direct) { direct = true; log('direct_answer') }
  }
  function observe(turn: BoundTurn, checkLease: () => Promise<void>) {
    const state = turn.context.boundaries!
    const messageRefs = new Set(turn.context.refs.filter(r => r.row.kind === 'message').map(r => r.ref))
    const choice = prompt.choice
    const target = choice?.mode === 'ask' ? choice.target : undefined
    let pending = '', markup = '', native = false
    const initialLength = body.length
    async function feed(chunk: string, flush = false) {
      const split = splitToolMarkup(markup + chunk, flush)
      markup = split.pending
      for (const block of split.removed) remove('tool_markup', block, 'marker')
      const { complete, rest } = sentences(pending + split.text, flush)
      pending = rest
      for (const rawPart of complete) {
        const part = stripMessageRefs(rawPart, messageRefs)
        if (!part.trim() && !body) continue
        const bad = violation(part, state)
        if (bad) { remove(bad, part); continue }
        if (!part.trim() && !body.trim()) continue
        await turn.verify()
        await checkLease()
        turn.policy()
        if (!body && !/[\p{L}\p{N}\p{So}]/u.test(part)) continue
        body += part
        // 未命中的问句先缓冲。最终交付时可能被标准问法替换，不能让预览先问出。
        if (!native && !(target && isQuestion(part) && !follows(target, part))) {
          if (firstVisibleMs === null) { firstVisibleMs = options.elapsed(); log('first_visible') }
          options.show(part)
        }
      }
    }
    async function check(calls: NativeCall[], previous: readonly ToolIdentity[]) {
      await feed('', true)
      // 旧式工具答复只走最终 reply，不能预览尚未提交的参数。
      native = true
      const plainLength = body.length
      const cites = new Set<string>()
      const ids = new Set(calls.map(c => c.callId))
      const projected = projection(turn.context)
      const checkBatch = (list: NativeCall[], questionKey?: string) => checkActions(turn,
        { invocation: turn.context.invocation, calls: reindex(list) }, { previous, intermediate: true, questionKey })
      let permission: NativeCall | undefined
      const tools: NativeCall[] = []
      for (const c of calls) {
        if (prompt.direct && c.name !== 'answer' && c.name !== 'ask_user') { remove('unavailable_tool', c.argsJson, 'tool'); continue }
        let args
        try { uniqueKeys(c.argsJson); args = JSON.parse(c.argsJson) }
        catch { remove('invalid_tool', c.argsJson, 'tool'); continue }
        if (c.name === 'ask_user' || c.name === 'answer') {
          let text = nativeBody(c.name, args)
          if (!text.trim()) { remove('invalid_tool', c.argsJson, 'tool'); continue }
          // 不把不能独立成立的“为什么”和备选项留在被拒问题之后。
          if (c.name === 'ask_user') {
            const cleanQuestion = stripMessageRefs(args.question, messageRefs)
            const bad = violation(cleanQuestion, state)
            if (bad) { remove(bad, cleanQuestion); continue }
            if (target && !follows(target, cleanQuestion)) text = cleanQuestion
          }
          if (body.slice(initialLength).trim() !== text.trim()) await feed((body ? '\n' : '') + text, true)
          if (Array.isArray(args.cites)) for (const ref of args.cites) {
            try { projected.cite(ref); cites.add(ref) } catch { remove('invalid_citation', JSON.stringify(ref), 'citation') }
          }
          continue
        }
        if (!turn.context.tools.some(t => t.function.name === c.name)) { remove('unavailable_tool', c.argsJson, 'tool'); continue }
        if (c.name === 'request_permission') {
          try {
            const checked = await checkBatch([c])
            if (checked.end?.name !== 'request_permission') throw new Error('invalid_permission')
            const bad = violation(checked.end.args.reason, state)
            if (bad) remove(bad, checked.end.args.reason)
            else if (permission) remove('duplicate_tool', c.argsJson, 'tool')
            else permission = c
          } catch { remove('invalid_tool', c.argsJson, 'tool') }
          continue
        }
        tools.push(c)
      }

      // 按操作重新投影，坏的来源、重复写、越权读取只影响自身。最后在事务前完整重验一次。
      const explicit = body.length > plainLength
      const stepText = body.slice(initialLength).trim()
      const lookup = !explicit && !permission && tools.some(c => c.name === 'locate_quote' || c.name === 'read_source')
      const announcing = !!stepText && !hasReply(stepText)
      const max = Math.min(turn.policy().remainingActions, 4) - Number(!!permission || !!stepText && !lookup && !announcing)
      for (const c of tools) {
        if (accepted.length >= max) { remove('budget', c.argsJson, 'tool'); continue }
        if (c.name === 'propose') {
          const args = JSON.parse(c.argsJson)
          if (!args || Object.keys(args).length !== 1 || !Array.isArray(args.ops) || !args.ops.length || args.ops.length > 8) {
            remove('invalid_proposal', c.argsJson, 'tool')
            continue
          }
          const ops: unknown[] = []
          for (const op of args.ops) {
            const original = JSON.stringify(op)
            if (op?.op === 'resolve_gap' || op?.op === 'add_gap') { remove('invalid_proposal', original, 'operation'); continue }
            const bad = [op?.value, op?.text, op?.label, op?.from?.quote].flatMap(value =>
              typeof value === 'string' ? [violation(value, state)] : []).find(Boolean)
            if (bad) { remove(bad, original, 'operation'); continue }
            const candidate = { ...c, argsJson: JSON.stringify({ ops: [...ops, op] }) }
            try { await checkBatch([...accepted, candidate]); ops.push(op) }
            catch (e) {
              const code = e instanceof Error ? e.message : ''
              const detail = ['invalid_slot', 'use_set_lean', 'unknown_reference', 'source_unavailable', 'quote_ambiguous',
                'quote_not_found', 'invalid_strict_args', 'invalid_operations', 'duplicate_operation', 'duplicate_route',
                'invalid_action', 'action_denied'].includes(code) ? code : undefined
              remove('invalid_proposal', original, 'operation', detail, e instanceof UnboundReference ? e.issue : undefined)
            }
          }
          if (ops.length) accepted.push({ ...c, argsJson: JSON.stringify({ ops }) })
        } else {
          if (explicit || permission) { remove('unavailable_tool', c.argsJson, 'tool'); continue }
          try { await checkBatch([...accepted, c]); accepted.push(c) }
          catch (e) { remove(e instanceof Error && e.message === 'repeated_tool' ? 'duplicate_tool' : 'invalid_tool', c.argsJson, 'tool') }
        }
      }
      await turn.verify()
      const continuing = accepted.some(c => c.name !== 'propose') || announcing
      const end = stepText && !continuing ? answer(body.trim(), [...cites], ids) : permission
      if (permission && end !== permission) remove('unavailable_tool', permission.argsJson, 'tool')
      // 候选读操作可能被逐条剔除。最终决定能交付正文时仍要给答复留一个动作。
      if (end && accepted.length >= Math.min(turn.policy().remainingActions, 4)) {
        remove('budget', accepted.pop()!.argsJson, 'tool')
      }
      if (!end) preface = stepText
      if (!end && !accepted.length) throw new Error('missing_end')
      accepted = reindex(accepted)
      const needsQuestion = end?.name === 'answer' && target && !follows(target, body) && !violation(target, state)
      const checked = await checkBatch(end ? [...accepted, end] : accepted, needsQuestion ? choice?.key : undefined)
      if (!needsQuestion || !target || !checked.canSupplement) return checked
      // 同批操作投影后仍可问才补。保留分析，偏题问句只供未交付口径复核。
      const parts = sentences(body).complete
      const kept = parts.filter(s => !isQuestion(s)).join('').trim()
      const finalText = kept ? kept + '\n' + target : target
      const final = await checkBatch([...accepted, answer(finalText, [...cites], ids)])
      for (const part of parts.filter(isQuestion)) remove('off_topic', part)
      body = finalText
      standardQuestion = true
      log('standard_question')
      return final
    }
    // 只收尾截止前已到达的自然正文，不从迟到流、半截工具参数或未闭合引文拼答案。
    async function keepTail() {
      if (markup) {
        const split = splitToolMarkup(markup, true)
        pending += split.text
        for (const block of split.removed) remove('tool_markup', block, 'marker')
        markup = ''
      }
      const tail = stripMessageRefs(pending, messageRefs)
      if (!tail.trim() || native) return
      await turn.verify()
      const bad = violation(tail, state)
      if (bad) { remove(bad, tail); return }
      if (!/[\p{L}\p{N}\p{So}]/u.test(tail) || /[，、：,]|(?:因为|如果|你说|但是|所以|而且|关于)\s*$/.test(tail.slice(-2))) {
        remove('truncated', tail)
        return
      }
      body += tail
      pending = ''
    }
    return { feed, check, keepTail }
  }
  function stats(delivered: boolean): DeliveryStats {
    if (delivered && firstVisibleMs === null) { firstVisibleMs = options.elapsed(); log('first_visible') }
    const choice = prompt.choice
    const afterFallback = choice?.mode === 'ask' ? delivered && follows(choice.target!, body) : undefined
    const followed = standardQuestion ? false : afterFallback
    if (followed !== undefined) log('question_followed', followed ? 'yes' : 'no')
    const disposition = !delivered ? 'whole' : removed ? 'partial' : 'clean'
    log('delivery', disposition)
    return { choice, followed, afterFallback, standardQuestion, firstMs, firstKind, firstVisibleMs, direct, disposition, reasons }
  }
  return { prompt, bind, start, observe, remove, stats, arrived, get calls() { return accepted }, get preface() { return preface },
    get body() { return hasReply(body) ? body : '' },
    get firstExpired() { return firstMs === null && options.elapsed() >= options.firstMs } }
}
export type Delivery = ReturnType<typeof delivery>
