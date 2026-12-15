import type { ModelMessage, NativeCall } from '@prism/model'
import type { Observation } from './ports.ts'

// 一个 assistant 回合之后，按原生调用序号逐个回填 tool；不把工具结果拼进下一句用户消息。
export function continuation(
  calls: readonly NativeCall[], observations: readonly Observation[], content = '',
): ModelMessage[] {
  const ordered = [...calls].sort((a, b) => a.index - b.index)
  const results = new Map(observations.map(o => [o.callId, o.text]))
  if (!calls.length || calls.length !== observations.length || results.size !== calls.length
    || new Set(calls.map(c => c.callId)).size !== calls.length
    || ordered.some((c, i) => c.index !== i || !c.callId.trim() || !results.has(c.callId))) {
    throw new Error('invalid_tool_continuation')
  }
  return [
    { role: 'assistant', content, calls: ordered.map(({ callId, name, argsJson, index }) => ({ callId, name, argsJson, index })) },
    ...ordered.map(({ callId }) => ({ role: 'tool' as const, callId, content: results.get(callId)! })),
  ]
}
