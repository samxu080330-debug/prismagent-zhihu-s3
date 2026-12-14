import {
  parseAction, parseRead, type Action, type Quote, type ReadCall, type SourceRef,
} from '../../../contracts/src/actions/index.ts'

type Name = Action['name'] | ReadCall['name']
export interface Scope {
  role: 'main' | 'expert'
  allowed: readonly Name[]
  // 由服务端针对当前主体、事项、题目和用途选出，不接受模型提供的权限数据。
  sources: readonly (SourceRef & { text: string })[]
}

export const registry = {
  ask_user: 'dialogue', answer: 'dialogue', finish: 'dialogue',
  preview: 'preview', propose: 'candidate', request_permission: 'permission', delegate: 'delegation',
  'source.read_selected': 'read', 'quote.locate': 'read',
} as const satisfies Record<Name, string>

function checkAccess(scope: Scope, name: Name) {
  const authorized = scope.role === 'main' || (scope.role === 'expert' && registry[name] === 'read')
  if (!authorized || !scope.allowed.includes(name)) {
    throw new Error('tool_denied')
  }
}

function checkSource(scope: Scope, ref: SourceRef | Quote) {
  const matches = scope.sources.filter(s => s.id === ref.id && s.version === ref.version)
  if (matches.length !== 1) throw new Error('source_unavailable')
  if ('quote' in ref && matches[0].text.slice(ref.start, ref.end) !== ref.quote) throw new Error('quote_mismatch')
}

// 分别在派发前和使用返回结果前，基于最新范围重验。这里只检查，不触发工具或写入。
export function requireAction(value: unknown, scope: Scope): Action {
  const call = parseAction(value)
  checkAccess(scope, call.name)
  if (call.name === 'delegate') for (const ref of call.args.inputs) checkSource(scope, ref)
  if (call.name === 'propose') checkSource(scope, call.args.source)
  return call
}

export function requireRead(value: unknown, scope: Scope): ReadCall {
  const call = parseRead(value)
  checkAccess(scope, call.name)
  checkSource(scope, call.args)
  return call
}
