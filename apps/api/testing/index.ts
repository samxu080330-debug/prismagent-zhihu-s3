import type { ContextRow, NativeCall, TaskPorts } from '@prism/agent-core'
import type { Script } from '@prism/model/fake'

const scope = { userId: 'owner', matterId: 'm', topicRevision: 2 }
export const options = { purpose: 'decision', currentId: 'original', countTokens: (s: string) => Math.ceil(s.length / 3) }
export const message = (text: string): ContextRow => ({
  scope, version: 1, id: 'original', kind: 'message', role: 'user', text,
})
export function authority(): ReturnType<TaskPorts['authority']> {
  return {
    scope, matterVersion: 1, role: 'main', grantVersion: 1, remainingActions: 4,
    allowedTools: ['read_source', 'locate_quote'], tools: [{ name: 'read_source', kind: 'read' }, { name: 'locate_quote', kind: 'read' }],
    canAffordSearch: false, canStartTask: true, purposes: ['start_task', 'search'], denied: [], reopened: [], continueRequested: false,
  }
}
export function call(name: string, args: unknown, index = 0): NativeCall {
  return { index, callId: 'call' + index, name, argsJson: JSON.stringify(args) }
}
export const answer = (cites: string[] = []) => call('answer', { cites, text: '收到', next: [] })
export const ask = (fills: string, question: string) =>
  call('ask_user', { fills, question, why: '有助于比较', options: [], multi: false })
export const taskReport = call('report', { summary: '证据仍需核对', findings: [], open_questions: ['周末时间'] })
export function script(...calls: NativeCall[]): Script {
  return { events: [...calls.map((c, i) => ({ ...c, index: i, callId: 'c' + i, type: 'tool_call' as const })),
    { type: 'usage', usage: { inputMissTokens: 100, inputHitTokens: 10, outputTokens: 20 } }, { type: 'done', stopReason: 'tool_calls' }] }
}
