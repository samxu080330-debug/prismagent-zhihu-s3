import { setTimeout as delay } from 'node:timers/promises'
import type { Action } from '../../../contracts/src/actions/index.ts'
import { requireAction, type Scope } from '../../../tools/src/registry/index.ts'

export interface Usage {
  inputTokens: number
  outputTokens: number
  simulatedMicroCny: number
}
export type ModelEvent =
  | { type: 'delta', text: string }
  | { type: 'result', action: Action, usage: Usage }
export interface GenerateRequest {
  scope: Scope
  timeoutMs: number
}
export interface Model {
  generate(request: GenerateRequest, signal: AbortSignal): AsyncGenerator<ModelEvent, void>
}

type Replay = { chunks: readonly string[], usage: Usage, intervalMs?: number }

function valid(n: number) {
  return Number.isSafeInteger(n) && n >= 0
}

export function fakeModel(replay: Replay): Model {
  const { chunks, usage, intervalMs = 0 } = structuredClone(replay)
  if (!Array.isArray(chunks) || !chunks.every(text => typeof text === 'string')
    || !usage || Object.keys(usage).length !== 3
    || ![usage.inputTokens, usage.outputTokens, usage.simulatedMicroCny].every(valid)
    || !valid(intervalMs) || intervalMs > 2_147_483_647) throw new Error('invalid_replay')

  return {
    async *generate({ scope, timeoutMs }, signal) {
      if (!valid(timeoutMs) || timeoutMs > 2_147_483_647) throw new Error('invalid_timeout')
      const deadline = performance.now() + timeoutMs
      const timedOut = new DOMException('model_timeout', 'TimeoutError')
      function check() {
        signal.throwIfAborted()
        if (performance.now() >= deadline) throw timedOut
      }

      let content = ''
      for (const [index, text] of chunks.entries()) {
        check()
        if (index && intervalMs) {
          const remaining = deadline - performance.now()
          try {
            await delay(Math.min(intervalMs, Math.ceil(remaining)), undefined, { signal })
          } catch (error) {
            signal.throwIfAborted()
            throw error
          }
          if (intervalMs >= remaining) throw timedOut
        }
        check()
        content += text
        yield { type: 'delta', text }
      }

      check()
      let value: unknown
      try { value = JSON.parse(content) } catch { throw new Error('invalid_action') }
      const action = requireAction(value, scope)
      check()
      yield { type: 'result', action, usage: { ...usage } }
    },
  }
}
