import { deadline, limitsFor } from './budget.ts'
import type { EndAction } from './check-actions.ts'
import { sameScope } from './context.ts'
import type { RunRecord } from './ports.ts'
import { executeStep, guardFor, staleStep, type LoopInput, type LoopPorts } from './step.ts'
import type { PreviewEvent } from './stream.ts'

type Reply = Exclude<EndAction, { name: 'report' }>
export type ChatReply = { source: 'model' | 'program', reply: Reply }
export type ChatEvent = PreviewEvent | ({ type: 'reply' } & ChatReply)
type Outcome = ChatReply | { source: 'cancelled' | 'stale' }

function fallback(code: string, ready: boolean): ChatReply {
  const text = code === 'quote_ambiguous' ? '同一句话出现了多次。请选中你指的原句，本轮未据此记账。'
    : code === 'timeout' || code === 'time' ? '本轮超时，已停止处理。'
      : code === 'missing_receipt' ? '这次调用尚未收到用量回执，已停止自动重试。'
        : ready ? '现有材料已能生成剖面。你可以先生成，再补充信息。'
          : '已停止本轮，未保存新的判断。你可以检查已有记录或补充材料。'
  return { source: 'program', reply: { name: 'answer', args: { text: '程序提示（不是 AI 生成）\n' + text, cites: [] } } }
}

// 入口只接受已保存用户原话、已领取的对话。用户命令去重和领取由 #8 / RunStore 负责。
export async function runChat(run: RunRecord, ports: LoopPorts, input: LoopInput & {
  publish?(event: ChatEvent): void
}): Promise<Outcome> {
  if (run.budget.profile.mode !== 'chat') throw new Error('invalid_mode')
  const guard = guardFor(run)
  const until = ports.clock.now() + limitsFor(run.budget.profile).deadlineMs - run.activeMs
  const timer = deadline(ports.clock, until, input.signal)
  let streaming = false
  const publish = (event: ChatEvent) => {
    streaming = event.type === 'answer_delta'
    input.publish?.(event)
  }
  const discard = (source: 'cancelled' | 'stale') => {
    if (streaming) publish({ type: 'reset' })
    return { source }
  }
  try {
    const result = await executeStep(run, ports, { ...input, until, signal: timer.signal, preview: publish })
    let reply: ChatReply
    if (input.signal?.aborted || !result.ok && result.code === 'cancelled') {
      if (!result.ok) {
        try { await ports.runs.cancel(guard) } catch { return discard('stale') }
      }
      return discard('cancelled')
    }
    if (!result.ok) {
      if (staleStep(result.code)) {
        // 重放或冲突可能来自仍在执行的同一尝试。只由持有当前版本的执行者收尾。
        if (result.code !== 'replay' && result.code !== 'conflict') {
          try { await ports.runs.cancel(guard) } catch { /* 已换代或已终止，超时交扫描回收。 */ }
        }
        return discard('stale')
      }
      try {
        await ports.runs.finish(guard, 'failed', { callId: 'fallback', text: result.code })
      } catch { return discard('stale') }
      reply = fallback(result.code, result.turn?.context.review.ready ?? false)
    } else {
      const final = result.batch.end
      if (!final || final.name === 'report') throw new Error('invalid_end')
      reply = { source: 'model', reply: final }
    }
    const current = ports.authority()
    if (current.role !== 'main' || !sameScope(current.scope, run.scope) || current.grantVersion !== run.grantVersion ||
      current.matterVersion !== (result.ok ? result.run.matterVersion : run.matterVersion)) return discard('stale')
    if (input.signal?.aborted) return discard('cancelled')
    publish({ type: 'reply', ...structuredClone(reply) })
    return reply
  } finally {
    timer.dispose()
    ports.model.discardReasoning()
  }
}
