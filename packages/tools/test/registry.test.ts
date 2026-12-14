import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  freezeRefs, locateQuote, registerTools, registry, requireAction, requireRead, validateToolNames, visibleTools,
  type CallContext, type ToolScope,
} from '@prism/tools/registry'

const source = { ref: 's1', id: 'material', version: 3, kind: 'source' } as const
const message = { ref: 'm3', id: 'message', version: 2, kind: 'user_message' } as const
const content = '📋周六能访谈，周日不能访谈'
const read = { name: 'read_source', args: { ref: 's1' } }
const from = { ref: 'm3', quote: '周日不能访谈' }
const note = (quote = from) => ({ name: 'propose', args: { ops: [{ op: 'add_note', text: '周日不能访谈', from: quote }] } })
const delegate = { name: 'delegate', args: { expert: 'research', goal: '核对', inputs: ['s1'] } }
const scope: ToolScope = {
  role: 'main', mode: 'chat', allowed: registry.map(item => item.name), invocation: 'turn1-call1',
  readable: [source, message], purpose: 'check', grantVersion: 1,
}
function context(current: ToolScope = scope): CallContext {
  return {
    current: () => current, frozen: freezeRefs(current),
    reader: { async read({ id, version }) { return { id, version, text: id === 'message' ? content : '原文' } } },
  }
}

test('函数名边界、查重和版本。MCP 路由只在服务端保留，不能接管写动作', () => {
  validateToolNames(['_-1', 'a'.repeat(64)])
  for (const names of [['a', 'a'], ['x.y'], [''], ['a'.repeat(65)], ['有空格']]) {
    assert.throws(() => validateToolNames(names))
  }
  const provider = { kind: 'mcp', server: 'search-mcp', tool: 'read_source' } as const
  const entries = registerTools([{ name: 'read_source', v: 2, provider }])
  assert.equal(entries[0].v, 2)
  assert.deepEqual(entries[0].provider, provider)
  assert.ok(!JSON.stringify(visibleTools(scope, entries)).includes('search-mcp'))
  assert.throws(() => registerTools([{ name: 'propose', v: 2, provider }]))
  assert.throws(() => registerTools([...entries, ...entries]))
  assert.ok(!visibleTools(scope).some(tool => tool.function.name === 'plan'))
})

test('专家即使在错误的允许清单中也只可读，主角色也需要当次许可', async () => {
  const expert = { ...scope, role: 'expert' as const }
  assert.deepEqual(visibleTools(expert).map(t => t.function.name), ['read_source', 'locate_quote'])
  assert.deepEqual(await requireRead(read, context(expert)), { ref: 's1', text: '原文' })
  await assert.rejects(requireRead({ ...read, args: { ref: 'm3' } }, context()), /unavailable/)
  await assert.rejects(requireAction(delegate, context(expert)), /tool_denied/)
  await assert.rejects(requireAction(note(), context(expert)), /tool_denied/)
  await assert.rejects(requireRead(read, context({ ...scope, allowed: [] })), /tool_denied/)
  assert.deepEqual((await requireAction(delegate, context())).call, delegate)
  await assert.rejects(requireAction(note({ ref: 's1', quote: '原文' }), context()), /unavailable/)
  await assert.rejects(requireAction({ ...delegate, args: { ...delegate.args, inputs: ['m3'] } }, context()), /unavailable/)
})

test('精确定位含重叠和表情。拒绝全半角、大小写、空白和半个代理对', async () => {
  assert.deepEqual(locateQuote(content, from.quote), { start: 8, end: 14, quote: from.quote })
  for (const [s, q] of [[content, '访谈'], ['aaa', 'aa']]) assert.throws(() => locateQuote(s, q), /quote_ambiguous/)
  for (const q of ['Ａ', 'a', 'A b', ' ', '\ud83d', '不在原文']) {
    assert.throws(() => locateQuote('A📋b', q), /quote_not_found/)
  }
  assert.deepEqual((await requireAction(note(), context())).quotes, [
    { id: message.id, version: 2, start: 8, end: 14, quote: from.quote },
  ])
  await assert.rejects(requireAction(note({ ...from, quote: '访谈' }), context()), /quote_ambiguous/)
  await assert.rejects(requireRead({ name: 'locate_quote', args: { ...from, quote: '错误' } }, context()), /quote_not_found/)
  assert.deepEqual(await requireRead({ name: 'locate_quote', args: from }, context()), { ...from, start: 8, end: 14 })
})

test('本次映射冻结，下一次重用 m3、版本变化、重复映射和范围缩小都拒绝', async () => {
  const item = { ...message }
  const ctx = context({ ...scope, readable: [item] })
  item.version++
  assert.equal(ctx.frozen.readable[0].version, 2)
  await assert.rejects(requireAction(note(), ctx), /unavailable/)
  assert.throws(() => freezeRefs({ ...scope, readable: [source, source] }))
  for (const change of [
    { invocation: 'turn1-call2' }, { readable: [{ ...message, id: 'other' }] }, { readable: [] },
    { readable: [message, message] }, { purpose: 'share' }, { grantVersion: 2 },
  ]) await assert.rejects(requireAction(note(), { ...context(), current: () => ({ ...scope, ...change }) }))
  await assert.rejects(requireRead(read, { ...context(), reader: { async read() {
    return { ...source, version: 4, text: '错误版本' }
  } } }), /unavailable/)
})

test('派发前和采用结果前重验，撤权或更换版本后迟到的读取不可采用', async () => {
  for (const before of [true, false]) {
    let allowed = !before
    let count = 0
    const ctx: CallContext = {
      ...context(), current: () => allowed ? scope : { ...scope, allowed: [] },
      reader: { async read(ref) { count++; allowed = false; return { ...ref, text: '原文' } } },
    }
    await assert.rejects(requireRead(read, ctx), /tool_denied/)
    assert.equal(count, before ? 0 : 1)
  }
  const ctx = context()
  await assert.rejects(requireAction(delegate, { ...ctx, current: () => ({ ...scope, readable: [{ ...source, version: 5 }] }) }))
})
