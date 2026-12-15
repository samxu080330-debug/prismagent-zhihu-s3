import { disposition, parseBatch } from '@prism/contracts/actions'
import { locateQuote } from '@prism/tools/registry'
import { actionCost } from '../budget.ts'
import type { RunProfile, StepUpdate } from '../ports.ts'
import { digest, type Message, type OperationRecord } from './driver.ts'

function object(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function only(value: object, ...keys: string[]) {
  return Object.keys(value).every(k => keys.includes(k))
}

export function sourceIds(update: StepUpdate) {
  // 只为受限批次预取当前版本，非法批次仍须进入只结算路径。
  try {
    if (!actionCost(update.actions)) return []
    return [...new Set(update.actions.flatMap(a => a.kind === 'propose' ? a.ops.flatMap(op =>
      object(op) && object(op.source) && typeof op.source.id === 'string' ? [op.source.id] : []) : []))].sort()
  } catch {
    return []
  }
}

function operation(value: unknown, messages: Map<string, Message>): OperationRecord | null {
  if (!object(value)) return null
  const { source, effects, op, ...args } = value
  if (typeof op !== 'string' || !Array.isArray(effects) || !effects.length || effects.length > 2) return null
  const result: OperationRecord = { op, args, effects: [] }
  if (object(source)) {
    const { id, version, start, end, quote } = source
    if (!only(source, 'id', 'version', 'start', 'end', 'quote') || typeof id !== 'string' || typeof quote !== 'string') return null
    const live = messages.get(id)
    if (!live || version !== live.version) return null
    const offsets = locateQuote(live.text, quote)
    if (offsets.start !== start || offsets.end !== end) return null
    result.source = { id, version, ...offsets }
  } else if (op !== 'add_condition' || source !== undefined) return null

  if ('from' in args || 'basis' in args) return null
  const required = new Set([op === 'add_gap' || op === 'resolve_gap' ? 'gap' : 'content'])
  if (op === 'add_reason' && args.route) required.add('assignment')
  for (const effect of effects) {
    if (!object(effect) || !only(effect, 'part', 'mode')) return null
    const { part, mode } = effect
    if ((part !== 'content' && part !== 'assignment' && part !== 'gap') || (mode !== 'direct' && mode !== 'confirm')
      || !required.delete(part)) return null
    const confirm = part === 'assignment' || ['add_route', 'rename_route', 'withdraw_route', 'add_condition'].includes(op)
    if (confirm && mode !== 'confirm') return null
    result.effects.push({ part, mode })
  }
  return required.size ? null : result
}

// 在事务内以已解析的真实 ID 重建 #7 形状，只用于结构校验，不把 from / basis 代号存档。
function forValidation({ op, args, source }: OperationRecord) {
  const origin = source ? { [op === 'add_gap' ? 'basis' : 'from']: { ref: source.id, quote: source.quote } } : {}
  return { op, ...args, ...origin }
}

// checkActions 已核对授权和业务语义。提交端再核对来源、整批约束和下一状态。
export function checkedEffects(update: StepUpdate, profile: RunProfile, messages: Map<string, Message>) {
  try {
    const { next, actions, notes } = update
    if (!only(update, 'next', 'actions', 'notes') || !actionCost(actions) || !Array.isArray(notes)
      || notes.some(n => !only(n, 'callId', 'text') || typeof n.callId !== 'string' || typeof n.text !== 'string')) return null
    const operations: OperationRecord[] = []
    const calls: unknown[] = []
    for (const action of actions) {
      if (action.kind === 'propose') {
        if (!only(action, 'kind', 'ops')) return null
        const ops = []
        for (const value of action.ops) {
          const item = operation(value, messages)
          if (!item) return null
          operations.push(item)
          ops.push(forValidation(item))
        }
        calls.push({ name: 'propose', args: { ops } })
      } else if (action.kind === 'tool') {
        if (profile.mode !== 'task' || !only(action, 'kind', 'name', 'args', 'callId') || !action.callId.trim()
          || (action.name !== 'read_source' && action.name !== 'locate_quote')) return null
        calls.push({ name: action.name, args: action.args })
      } else {
        if (!only(action, 'kind', 'payload') || action.kind === 'delegate') return null
        calls.push({ name: action.kind, args: action.payload })
      }
    }
    const checked = parseBatch(calls, profile.mode)
    const plans = checked.filter(a => a.name === 'plan')
    if (plans.length > 1) return null
    const last = checked.at(-1)!
    const stop = disposition(last.name, profile.mode)
    if (stop === 'pause') {
      if (next.status !== 'paused' || !only(next, 'status', 'pause') || !only(next.pause, 'action', 'payload')
        || next.pause.action !== last.name || digest(next.pause.payload) !== digest(last.args)) return null
    } else if (!only(next, 'status') || (stop === 'end' ? next.status !== 'done'
      : profile.mode !== 'task' || next.status !== 'running')) return null
    return { operations, plan: plans[0]?.args.steps.map(s => s.goal) }
  } catch {
    return null
  }
}
