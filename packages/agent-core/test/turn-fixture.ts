import type { ContextRow } from '../src/context.ts'
import type { NativeCall } from '../src/ports.ts'
import type { Authority } from '../src/check-actions.ts'

export const scope = { userId: 'owner', matterId: 'm', topicRevision: 2 }
export const row = { scope, version: 1 }
export const options = { purpose: 'decision', currentId: 'original', countTokens: (s: string) => Math.ceil(s.length / 3) }
export const message = (text: string): ContextRow => ({ ...row, id: 'original', kind: 'message', role: 'user', text })
export function authority(): Authority {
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
  call('ask_user', { fills, question, why: '有助于比较', multi: false, options: [] })
