import { expect, it, vi } from 'vitest'
import { MODEL_TOOL_DEFINITIONS, TOOL_KINDS, type ToolKind } from '@prism/shared'
import { MAX_TOKENS } from '../../../src/ai/config'
import { sendAttempt } from '../../../src/ai/pi-model'
import type { ReserveParams } from '../../../src/do/metrics'
import type { RunSpec } from '../../../src/ai/attempt'

const spec: RunSpec = { kind: 'A1', runId: 'run-a', promptVersion: 'A1.v1', task: '下一问', instructions: '',
  blocks: [], manifest: { messages: [], references: [], nodes: [], profiles: [], materials: [] }, state: {} }
function wire(kind: ToolKind = 'A1') {
  const fn = MODEL_TOOL_DEFINITIONS[kind]
  const body = JSON.stringify({ model: 'deepseek-flash', messages: ['system','user','user'].map(role => ({ role, content: '科研🚀' })),
    tools: [{ type: 'function', function: fn }], tool_choice: { type: 'function', function: { name: fn.name } }, max_tokens: MAX_TOKENS[kind],
    stream: true, thinking: { type: 'disabled' }, stream_options: { include_usage: true } })
  return new Request('https://api.deepseek.com/beta/chat/completions', { method: 'POST', body })
}
it('预留最终 UTF-8 请求字节且许可返回后才发出原 body', async () => {
  const operations: string[] = []
  const request = wire()
  const body = await request.clone().text()
  const reserve = vi.fn(async (params: ReserveParams) => {
    operations.push('reserve')
    expect(params).toEqual({ runId: spec.runId, inputBytes: new TextEncoder().encode(body).length + 16 * 3 + 512, outputTokens: MAX_TOKENS.A1 })
    return { granted: true, reservedMicroCny: 10 }
  })
  await sendAttempt(spec, request, { reserve, granted: () => operations.push('granted'), fail: vi.fn() },
    new AbortController().signal, async (outbound: Request) => { operations.push('send'); expect(await outbound.text()).toBe(body); return new Response() }, 'fake')
  expect(operations).toEqual(['reserve','granted','send'])
})
it.each([false,true])('预算拒绝或许可丢失不发送：%s', async lost => {
  const send = vi.fn(), fail = vi.fn()
  const reserve = async () => {
    if (lost) throw Error('receipt lost')
    return { granted: false, reservedMicroCny: 0, reason: 'budget_exhausted' as const }
  }
  await expect(sendAttempt(spec, wire(), { reserve, granted: vi.fn(), fail }, new AbortController().signal, send, 'fake')).rejects.toThrow()
  expect(send).not.toHaveBeenCalled()
  if (!lost) expect(fail).toHaveBeenCalledWith('RATE_LIMITED', false)
})
it.each([
  [302, 'UPSTREAM_ERROR', false],
  [401, 'UPSTREAM_ERROR', false],
  [402, 'UPSTREAM_ERROR', false],
  [408, 'UPSTREAM_TIMEOUT', true],
  [429, 'RATE_LIMITED', false],
  [503, 'UPSTREAM_ERROR', true],
  [504, 'UPSTREAM_TIMEOUT', true],
] as const)('区分固定上游拒绝、限流和超时 HTTP %i', async (status, code, retryable) => {
  const fail = vi.fn()
  await sendAttempt(spec, wire(), { reserve: async () => ({ granted:true, reservedMicroCny:10 }), granted: vi.fn(), fail },
    new AbortController().signal, async () => new Response(null,{status}), 'fake')
  expect(fail).toHaveBeenCalledWith(code, retryable)
})


it('A6 预算预留期间撤权，复核后停止发送并留下零用量回执', async () => {
  let authorized = true
  const reserve = vi.fn(async () => {
    authorized = false
    return { granted: true, reservedMicroCny: 10 }
  })
  const receipt = vi.fn(), send = vi.fn(), fail = vi.fn()
  await expect(sendAttempt({ ...spec, kind: 'A6' }, wire('A6'), { reserve, granted: vi.fn(), fail, receipt,
    authorizeSend: async () => authorized }, new AbortController().signal, send, 'fake')).rejects.toThrow()
  expect(reserve).toHaveBeenCalledTimes(1)
  expect(send).toHaveBeenCalledTimes(0)
  expect(fail).toHaveBeenCalledWith('RULE_VIOLATION', false)
  expect(receipt).toHaveBeenCalledWith({ inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 })
})

it.each(TOOL_KINDS.flatMap(kind => (['tool', 'json'] as const).map(format => ({ kind, format }))))(
  '$kind/$format 按托管模型整个上下文预留', async ({ kind, format }) => {
  const req = wire(kind)
  const body = await req.json() as Record<string, unknown>
  if (format === 'json') {
    delete body.tools
    delete body.tool_choice
    body.response_format = { type: 'json_object' }
  }
  const reserve = vi.fn(async () => ({ granted: true, reservedMicroCny: 10 }))
  const send = vi.fn(async () => new Response()), fail = vi.fn()
  await sendAttempt({ ...spec, kind, format }, new Request(req.url, { method: 'POST', body: JSON.stringify(body) }),
    { reserve, granted: vi.fn(), fail, authorizeSend: async () => true }, new AbortController().signal, send)
  expect(reserve).toHaveBeenCalledWith({runId:spec.runId,inputBytes:1_048_576,outputTokens:MAX_TOKENS[kind]})
  expect(send).toHaveBeenCalledTimes(1)
  expect(fail).not.toHaveBeenCalled()
})

for (const topic of ['职业方向选择', '升学科研方案选择']) {
  it.each(['parameters', 'description', 'tool-type', 'tool-option', 'choice', 'thinking', 'stream', 'json'])(
    topic + ' 在预留前拒绝改写的 %s', async field => {
      const request = wire()
      const body = await request.json() as any
      body.messages[1].content = topic
      const fn = body.tools[0].function
      if (field === 'parameters') fn.parameters.additionalProperties = true
      if (field === 'description') fn.description = '替换后的工具说明'
      if (field === 'tool-type') body.tools[0].type = 'custom'
      if (field === 'tool-option') fn.extra = {}
      if (field === 'choice') body.tool_choice.type = 'custom'
      if (field === 'thinking') body.thinking.budget = 1024
      if (field === 'stream') body.stream_options.extra = true
      if (field === 'json') {
        delete body.tools
        delete body.tool_choice
        body.response_format = { type: 'json_object', schema: {} }
      }
      const reserve = vi.fn(async () => ({ granted: true, reservedMicroCny: 10 }))
      const send = vi.fn(async () => new Response())
      await expect(sendAttempt({ ...spec, format: field === 'json' ? 'json' : 'tool' },
        new Request(request.url, { method: 'POST', body: JSON.stringify(body) }), { reserve, granted: vi.fn(), fail: vi.fn() },
        new AbortController().signal, send, 'fake')).rejects.toThrow('invalid_quote')
      expect(reserve).not.toHaveBeenCalled()
      expect(send).not.toHaveBeenCalled()
    })
}
