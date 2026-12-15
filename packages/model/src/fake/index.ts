import { setTimeout as delay } from 'node:timers/promises'
import { createModel, type Frame, type Model, type ModelEvent } from '../index.ts'

export type { Model, ModelEvent, ModelEventStream, ModelMessage, ModelReceipt, ModelRequest, ToolSpec, Usage } from '../index.ts'

export interface Script {
  events: readonly ModelEvent[]
  intervalMs?: number
}

export function fakeModel(script: readonly Script[]): Model {
  const segments = structuredClone(script)
  let cursor = 0
  return createModel(async function* (_, signal) {
    const segment = segments[cursor++]
    if (!segment) throw new Error('script_exhausted')
    const { events, intervalMs = 0 } = segment
    if (!Array.isArray(events) || !Number.isSafeInteger(intervalMs) || intervalMs < 0 || intervalMs > 2_147_483_647) {
      throw new Error('invalid_script')
    }
    for (const [sequence, event] of events.entries()) {
      if (sequence && intervalMs) await delay(intervalMs, undefined, { signal })
      const frame: Frame = { sequence }
      if (event.type === 'usage') {
        if (!event.usage || Object.keys(event).some(k => !['type', 'usage', 'providerRequestId'].includes(k))) {
          throw new Error('invalid_usage')
        }
        frame.usage = event.usage
        frame.providerRequestId = event.providerRequestId
      } else if (event.type === 'done') frame.finish = event.stopReason
      else frame.parts = [event]
      yield frame
    }
  })
}
