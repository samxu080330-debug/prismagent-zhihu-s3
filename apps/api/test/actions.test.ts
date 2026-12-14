import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { parseAction } from '../../../packages/contracts/src/actions/index.ts'
import { requireAction, requireRead, type Scope } from '../../../packages/tools/src/registry/index.ts'
import { fakeModel } from '../../../packages/model/src/fake/index.ts'

const ref = { id: 'note9', version: 3 }
const source = { ...ref, start: 4, end: 8, quote: '访谈两人' }
const propose = { v: 1, name: 'propose', args: { claim: '周六可访谈两人', source } }
const answer = { v: 1, name: 'answer', args: { text: '可以先做访谈。' } }
const delegate = { v: 1, name: 'delegate', args: { expert: 'research', goal: '核对人数', inputs: [ref] } }
const scope: Scope = {
  role: 'main', allowed: ['answer', 'propose', 'delegate', 'quote.locate'],
  sources: [{ ...ref, text: '周六可以访谈两人。' }],
}

test('七种主动作有独立参数，确认和授权只能由用户发起', () => {
  for (const call of [
    propose, answer, delegate,
    { v: 1, name: 'ask_user', args: { question: '哪一点更重要？' } },
    { v: 1, name: 'preview', args: { text: '先看两版差异。' } },
    { v: 1, name: 'request_permission', args: { purpose: '核实样本', platform: 'zhihu', query: '访谈抽样', readOriginal: false } },
    { v: 1, name: 'finish', args: { summary: '本次核对完成。' } },
  ]) assert.deepEqual(parseAction(call), call)
  for (const bad of [
    null, {}, { ...answer, name: 'unknown' }, { ...answer, v: 2 }, { ...answer, args: {} },
    { ...answer, args: { text: '  ' } }, { ...answer, owner: 'u2' }, { ...answer, args: { text: 'x', confirmed: true } },
    { ...answer, name: 'confirm_candidate' }, { ...answer, name: 'grant' }, { ...answer, name: 'constructor' },
    { ...delegate, args: { ...delegate.args, maxMicroCny: 999999 } },
    { ...delegate, args: { ...delegate.args, inputs: [{ ...ref, user: 'u2' }] } },
    { ...propose, args: { ...propose.args, source: { ...source, start: 8 } } },
  ]) assert.throws(() => parseAction(bad), /invalid_action/)
})

test('目录按角色、当次许可、材料版本和 UTF-16 原文切片拒绝越权', () => {
  const locate = { v: 1, name: 'quote.locate', args: source }
  const read = { v: 1, name: 'source.read_selected', args: ref }
  const expert: Scope = { ...scope, role: 'expert', allowed: ['quote.locate', 'source.read_selected', 'delegate', 'answer'] }
  assert.deepEqual(requireRead(read, expert), read)
  assert.deepEqual(requireRead(locate, expert), locate)
  assert.deepEqual(requireAction(propose, scope), propose)
  assert.deepEqual(requireAction(delegate, scope), delegate)
  assert.throws(() => requireAction(delegate, expert))
  assert.throws(() => requireAction(answer, expert))
  assert.throws(() => requireAction(answer, { ...scope, allowed: [] }))
  assert.throws(() => requireRead(read, scope))
  assert.throws(() => requireRead(answer, expert))
  assert.throws(() => requireRead({ ...locate, args: { ...source, url: 'fake' } }, expert))
  assert.throws(() => requireRead({ ...read, name: 'confirm_candidate' }, expert))
  assert.throws(() => requireRead(locate, { ...expert, sources: [] }))
  assert.throws(() => requireRead(locate, { ...expert, sources: [...expert.sources, ...expert.sources] }))
  const emoji = { ...source, start: 2, end: 4, quote: '访谈' }
  const unicodeScope = { ...expert, sources: [{ ...ref, text: '📋访谈两人' }] }
  assert.doesNotThrow(() => requireRead({ ...locate, args: emoji }, unicodeScope))
  assert.throws(() => requireRead({ ...locate, args: { ...emoji, start: 1, end: 3 } }, unicodeScope))
  assert.throws(() => requireAction(delegate, { ...scope, sources: [{ ...ref, version: 4, text: source.quote }] }))
  assert.throws(() => requireAction(propose, { ...scope, sources: [{ ...ref, text: '周六可以访谈五人。' }] }))
})

const serialized = JSON.stringify(answer)
const chunks = [serialized.slice(0, 9), serialized.slice(9)]
const request = { timeoutMs: 5000, scope }
const usage = { inputTokens: 8, outputTokens: 12, simulatedMicroCny: 24 }
const signal = new AbortController().signal

async function collect<T>(stream: AsyncIterable<T>) {
  const events: T[] = []
  for await (const event of stream) events.push(event)
  return events
}

test('模拟流只在完整校验后交付一次动作和用量，重放不共享状态', async () => {
  const model = fakeModel({ chunks, usage })
  const play = () => collect(model.generate(request, signal))
  const expected = [...chunks.map(text => ({ type: 'delta', text })), { type: 'result', action: answer, usage }]
  assert.deepEqual(await Promise.all([play(), play()]), [expected, expected])
  for (const invalid of ['{', serialized + serialized, JSON.stringify({ ...answer, name: 'grant' })]) {
    const stream = fakeModel({ chunks: [invalid], usage }).generate(request, signal)
    await assert.rejects(collect(stream), /invalid_action/)
  }
  assert.throws(() => fakeModel({ chunks, usage: { ...usage, simulatedMicroCny: -1 } }))
  const extra = { ...usage, actualCharge: 300 }
  assert.throws(() => fakeModel({ chunks, usage: extra }))
  await assert.rejects(collect(model.generate({ ...request, scope: { ...scope, allowed: [] } }, signal)), /tool_denied/)
})

test('等待中可取消或超时，最后一个片段不代表可执行结果', async () => {
  const model = fakeModel({ chunks, usage, intervalMs: 80 })
  const controller = new AbortController()
  const stream = model.generate(request, controller.signal)
  assert.equal((await stream.next()).value?.type, 'delta')
  const pending = stream.next()
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  await assert.rejects(collect(model.generate({ ...request, timeoutMs: 1 }, signal)), { name: 'TimeoutError' })
  await assert.rejects(collect(model.generate(request, controller.signal)), { name: 'AbortError' })
  const late = new AbortController()
  const tail = fakeModel({ chunks: [serialized], usage }).generate(request, late.signal)
  await tail.next()
  late.abort()
  await assert.rejects(tail.next(), { name: 'AbortError' })
})

test('v1 固定 E01–E10 全部原话和逐轮标注，逐项核对 05 §2.1', () => {
  const read = (path: string) => readFileSync(new URL('../../../' + path, import.meta.url), 'utf8')
  const archived = read('docx/重构/05_旧版复现实录.md').split('### 2.1')[1].split('```json')[1].split('```')[0]
  const cases = JSON.parse(read('eval/fixtures/v1/cases.json'))
  assert.deepEqual(cases, JSON.parse(archived))
  assert.equal(cases.length, 10)
  for (const [i, item] of cases.entries()) {
    assert.equal(item.id, 'E' + String(i + 1).padStart(2, '0'))
    assert.equal(item.turns.length, 4)
    assert.equal(item.blocked.length, 4)
  }
})
