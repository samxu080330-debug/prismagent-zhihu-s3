import type { Model, ModelEvent, ModelReceipt, ModelRequest, NativeCall, StopReason } from '@prism/model'
import { IncrementalJson } from '../../../worker/src/ai/stream-json.ts'
import { checkActions, type BoundTurn } from './check-actions.ts'

type Delta = Extract<ModelEvent, { type: 'tool_call_delta' }>
export type PreviewEvent = { type: 'answer_delta', text: string } | { type: 'reset' }

// 只有明确读到前置的 cites 和 text 起始符才能预览。乱序、交错的半个提案、未识别的键一律等最终校验。
export function answerPreview(turn: BoundTurn, ready: () => Promise<void>, publish: (e: PreviewEvent) => void) {
  const calls: NativeCall[] = []
  const json = new IncrementalJson({ strings: ['text'] })
  let index = -1
  let confirmed = false
  let disabled = false
  let displayed = ''
  async function feed(e: Delta) {
    if (disabled || e.index >= 4) return
    const c = calls[e.index] ??= { index: e.index, callId: '', name: '', argsJson: '' }
    c.name = e.name ?? c.name
    c.callId = e.callId ?? c.callId
    c.argsJson += e.argsDelta
    if (index !== -1 && e.index !== index) { disabled = true; return }
    if (c.name !== 'answer' || !c.callId) return
    const first = index === -1
    index = e.index
    let deltas
    try { deltas = json.feed(first ? c.argsJson : e.argsDelta) }
    catch { disabled = true; return }
    const text = deltas.flatMap(x => x.type === 'string_delta' ? [x.delta] : []).join('')
    if (!text) return
    if (!confirmed) {
      const prefix = /^\s*\{\s*"cites"\s*:\s*(\[[^\]]*\])\s*,\s*"text"\s*:\s*"/.exec(json.text)
      if (!prefix || calls.length !== index + 1 || Array.from(calls).some(call => !call)) {
        disabled = true
        return
      }
      const stub = { ...c, argsJson: '{"cites":' + prefix[1] + ',"text":"…","next":[]}' }
      try {
        await checkActions(turn, { invocation: turn.context.invocation, calls: [...calls.slice(0, index), stub] })
      } catch {
        // 此时前置调用可能尚未收全。最终总是重验完整的 #7 调用。
        disabled = true
        return
      }
      confirmed = true
    }
    await ready()
    turn.policy()
    if (/[\uD800-\uDFFF]/u.test(text)) { disabled = true; return }
    displayed += text
    publish({ type: 'answer_delta', text })
  }
  function reset() {
    if (displayed) publish({ type: 'reset' })
    displayed = ''
  }
  return { feed, reset, get displayed() { return displayed } }
}

// 消费到流的末端或模型端口抛错。预览失败也不能提早退出，最后一帧可能还有 usage。
export async function collect(model: Model, request: ModelRequest, signal: AbortSignal, preview?: ReturnType<typeof answerPreview>) {
  const calls: NativeCall[] = []
  let receipt: ModelReceipt | null = null
  let stop: StopReason | undefined
  let error: unknown
  let previewError: unknown
  let text = ''
  try {
    for await (const e of model.generate(request, signal)) {
      switch (e.type) {
        case 'usage': receipt = { usage: e.usage, providerRequestId: e.providerRequestId }; break
        case 'done': stop = e.stopReason; break
        case 'text_delta': text += e.text; break
        case 'tool_call': calls.push({ index: e.index, name: e.name, callId: e.callId, argsJson: e.argsJson }); break
        case 'tool_call_delta':
          if (!signal.aborted && !previewError && preview) {
            try { await preview.feed(e) } catch (e) { previewError = e }
          }
      }
    }
  } catch (e) { error = e }
  return { calls, receipt, stop, text, error: error ?? previewError }
}
