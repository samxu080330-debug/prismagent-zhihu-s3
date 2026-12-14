import { arr, bool, compile, int, lit, obj, oneOf, str, union, type Schema, type Static } from '@earendil-works/pi-schema'

const text = str({ pattern: '\\S' })
const offset = int({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })
const reference = { id: text, version: int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }) }
const source = obj(reference)
const quote = obj({ ...reference, start: offset, end: offset, quote: text })
export type SourceRef = Static<typeof source>
export type Quote = Static<typeof quote>

function call<const Name extends string, T>(name: Name, args: Schema<T>) {
  return obj({ v: lit(1), name: lit(name), args })
}

// 结构只表达模型意图。身份、许可、预算、追踪、是否执行均由服务端决定。
export const actionSchema = union([
  call('ask_user', obj({ question: text })),
  call('answer', obj({ text })),
  call('preview', obj({ text })),
  call('propose', obj({ claim: text, source: quote })),
  call('request_permission', obj({ purpose: text, platform: oneOf(['zhihu', 'web']), query: text, readOriginal: bool() })),
  call('delegate', obj({ expert: lit('research'), goal: text, inputs: arr(source, { minItems: 1, uniqueItems: true }) })),
  call('finish', obj({ summary: text })),
])
export type Action = Static<typeof actionSchema>
const action = compile(actionSchema)

export const readSchema = union([call('source.read_selected', source), call('quote.locate', quote)])
export type ReadCall = Static<typeof readSchema>
const read = compile(readSchema)

function validRange(ref: Quote) {
  return ref.end > ref.start && ref.end - ref.start === ref.quote.length
}

export function parseAction(value: unknown): Action {
  if (!action.check(value) || (value.name === 'propose' && !validRange(value.args.source))) {
    throw new Error('invalid_action')
  }
  return value
}

export function parseRead(value: unknown): ReadCall {
  if (!read.check(value) || (value.name === 'quote.locate' && !validRange(value.args))) {
    throw new Error('invalid_read')
  }
  return value
}
