// T03 六类模型调用共用配置（02 §3.5、04 §1.7）。
// 请求体里的 max_tokens 与 T05 预留用的 O 都取自这里，不允许在别处另写一份。

import { isDeepStrictEqual } from 'node:util'
import { PRICE_VERSION } from '../ops/deepseek-price.ts'
import { A1_CHAT_TOOL, MODEL_TOOL_DEFINITIONS, type ToolKind } from '@prism/shared'

/** 02 §3.5 表：每种调用的 max_tokens（O）。A3 的两批共用同一个值。 */
export const MAX_TOKENS: Readonly<Record<ToolKind, number>> = {
  A1: 1500,
  A2: 8000,
  A3: 5000,
  A4: 6000,
  A5: 400,
  A6: 800,
}

/** 04 §1.7：每种调用最多尝试 2 次，各自的时间预算。A3 的预算按批计。 */
export const CALL_POLICY: Readonly<Record<ToolKind, { maxAttempts: number; timeoutMs: number }>> = {
  A1: { maxAttempts: 2, timeoutMs: 20_000 },
  A2: { maxAttempts: 2, timeoutMs: 60_000 },
  A3: { maxAttempts: 2, timeoutMs: 60_000 },
  A4: { maxAttempts: 2, timeoutMs: 45_000 },
  A5: { maxAttempts: 2, timeoutMs: 15_000 },
  A6: { maxAttempts: 2, timeoutMs: 20_000 },
}

export const SUBMISSION_DESCRIPTION = '提交本次结构化结果'

/**
 * A1.chat（ask_next）的工具模式 agent 循环（02 §3.5、04 §5.2.1，T-CHAT）。
 * 思考 token 计入输出，max_tokens 调到 8000；单次循环 40 秒（体验目标仍是每轮 ≤10 秒），
 * 一个任务最多两次尝试，任务总时限 80 秒。每轮最多 4 次模型请求（第二期工具共用此上限）。
 */
export interface ChatTier { model: 'deepseek-flash' | 'deepseek-v4-pro'; effort: 'low' | 'high' | 'max' }
export const A1_CHAT = { model: 'deepseek-flash', effort: 'high', maxTokens: 8000, timeoutMs: 40_000, taskDeadlineMs: 80_000,
  maxSteps: 4 } as const satisfies ChatTier & Record<string, unknown>
export const CHAT_TOOL_DESCRIPTION = '提出本轮唯一的问题并提交了解笔记，调用后本轮结束'

/** 02 §3.5：I = 实际 HTTP body 的 UTF-8 字节数 + 16 × 消息数 + 512。余量是待核实的参数。 */
export const PER_MESSAGE_MARGIN_BYTES = 16
export const TEMPLATE_MARGIN_BYTES = 512

// DeepSeek-V4.1-Flash-1017: the hosted Chat Completions API limits input plus output
// to the 1M context. Reserve the full binary megatoken at the cache-miss peak rate.
// This covers server-added tool and JSON templates before usage is available.
const contextBound = { upperBound: (_bytes: number, _messages: number) => 1_048_576 }

/** 只由服务端配置指定 JSON 复测任务。默认沿用严格工具。 */
export function deepSeekRunFormat(kind: ToolKind, jsonKinds?: string): 'tool' | 'json' {
  return jsonKinds?.split(',').some(value => value.trim() === kind) ? 'json' : 'tool'
}

export function liveInputBound(model: string, format: 'tool' | 'json') {
  if (PRICE_VERSION === 'deepseek-flash-2026-11-26' && model === 'deepseek-flash' &&
      (format === 'tool' || format === 'json')) return contextBound
}

/**
 * A1.chat 一次循环共用一份预留：输入按整份上下文（同单次调用），输出按步数上限。
 * 为了让 1M 上下文的输入上限覆盖全部步数，每一步的请求体不得超过上限的 1/maxSteps（按字节计，字节数不少于 token 数）。
 * deepseek-v4-pro 只供评测脚本显式选用；线上任务固定使用 A1_CHAT.model。
 */
export function chatInputBound(model: string, transport: 'live' | 'fake') {
  if (transport === 'fake') return inputUpperBound
  if (PRICE_VERSION === 'deepseek-flash-2026-11-26' && (model === 'deepseek-flash' || model === 'deepseek-v4-pro')) return contextBound.upperBound
}
export const CHAT_STEP_BYTES = Math.floor(1_048_576 / A1_CHAT.maxSteps) - TEMPLATE_MARGIN_BYTES

export function inputUpperBound(bodyUtf8Bytes: number, messageCount: number): number {
  if (!Number.isSafeInteger(bodyUtf8Bytes) || bodyUtf8Bytes < 0) throw new RangeError('bodyUtf8Bytes')
  if (!Number.isSafeInteger(messageCount) || messageCount < 0) throw new RangeError('messageCount')
  return bodyUtf8Bytes + PER_MESSAGE_MARGIN_BYTES * messageCount + TEMPLATE_MARGIN_BYTES
}

/**
 * 发给上游的请求体只允许这些顶层字段（AT03 字段白名单）。
 * 不含 `parallel_tool_calls`、`functions`、`response_format` 等：只注册一个提交工具，且强制选取它。
 */
export const ALLOWED_REQUEST_FIELDS = [
  'model',
  'messages',
  'tools',
  'tool_choice',
  'max_tokens',
  'stream',
  'stream_options',
  'thinking',
] as const

export interface RequestCheck {
  ok: boolean
  /** 违规项的稳定编码，不含请求正文。 */
  problems: string[]
}

const CHAT_FIELDS = [...ALLOWED_REQUEST_FIELDS, 'reasoning_effort']
const LOOP_MESSAGE_KEYS: Record<string, readonly string[]> = {
  assistant: ['role', 'content', 'reasoning_content', 'tool_calls'],
  tool: ['role', 'tool_call_id', 'content'],
  user: ['role', 'content'],
}

/**
 * A1.chat：思考开启、reasoning_effort、tool_choice auto；前三条是固定的 system/user/user，
 * 其后只允许本轮循环内的 assistant（思考与工具调用原样回传）、tool 与提示 user 消息。仍只登记严格的 ask_user。
 */
function checkChatPayload(body: Record<string, unknown>, tier: ChatTier): RequestCheck {
  const problems: string[] = []
  for (const key of Object.keys(body)) if (!CHAT_FIELDS.includes(key)) problems.push(`field_not_allowed:${key}`)
  const messages = body.messages
  const fixed = Array.isArray(messages) && messages.length >= 3 && messages.slice(0, 3).every((m, i) =>
    m?.role === (i === 0 ? 'system' : 'user') && typeof m.content === 'string' && Object.keys(m).length === 2)
  const loop = Array.isArray(messages) && messages.slice(3).every(m => typeof m === 'object' && m !== null &&
    Object.hasOwn(LOOP_MESSAGE_KEYS, m.role) && Object.keys(m).every(key => LOOP_MESSAGE_KEYS[m.role].includes(key)))
  if (body.model !== tier.model || !fixed || !loop || body.stream !== true ||
      !isDeepStrictEqual(body.thinking, { type: 'enabled' }) || body.reasoning_effort !== tier.effort ||
      !isDeepStrictEqual(body.stream_options, { include_usage: true })) problems.push('invalid_request_shape')
  const tools = body.tools
  const expected = { type: 'function', function: { ...A1_CHAT_TOOL, description: CHAT_TOOL_DESCRIPTION } }
  if (!Array.isArray(tools) || tools.length !== 1) problems.push('tools_must_be_single_submit_tool')
  else if (!isDeepStrictEqual(tools[0], expected)) problems.push('tool_definition_mismatch')
  if (body.tool_choice !== 'auto') problems.push('tool_choice_not_auto')
  if (body.max_tokens !== A1_CHAT.maxTokens) problems.push('max_tokens_mismatch')
  return { ok: problems.length === 0, problems }
}

/** 校验最终请求体：字段白名单、单一提交工具、强制 tool_choice、max_tokens 与配置一致。A1.chat 另见 checkChatPayload。 */
export function checkRequestPayload(kind: ToolKind, payload: unknown, jsonMode = false, chat?: ChatTier): RequestCheck {
  const problems: string[] = []
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return { ok: false, problems: ['payload_not_object'] }
  }
  const body = payload as Record<string, unknown>
  if (chat) return kind === 'A1' && !jsonMode ? checkChatPayload(body, chat) : { ok: false, problems: ['chat_kind_mismatch'] }
  for (const key of Object.keys(body)) {
    if (key === 'response_format' && jsonMode) continue
    if (!(ALLOWED_REQUEST_FIELDS as readonly string[]).includes(key)) problems.push(`field_not_allowed:${key}`)
  }

  if (body.model !== 'deepseek-flash' || !Array.isArray(body.messages) || body.messages.length !== 3 ||
      !body.messages.every((m, i) => m?.role === (i === 0 ? 'system' : 'user') && typeof m.content === 'string' &&
        Object.keys(m).length === 2) || body.stream !== true ||
      !isDeepStrictEqual(body.thinking, { type: 'disabled' }) ||
      !isDeepStrictEqual(body.stream_options, { include_usage: true })) problems.push('invalid_request_shape')
  if (jsonMode) {
    if (!isDeepStrictEqual(body.response_format, { type: 'json_object' }) || 'tools' in body || 'tool_choice' in body)
      problems.push('invalid_json_mode')
    if (body.max_tokens !== MAX_TOKENS[kind]) problems.push('max_tokens_mismatch')
    return { ok: problems.length === 0, problems }
  }
  const definition = MODEL_TOOL_DEFINITIONS[kind]
  const tools = body.tools
  if (!Array.isArray(tools) || tools.length !== 1) {
    problems.push('tools_must_be_single_submit_tool')
  } else {
    const fn = (tools[0] as { function?: { name?: unknown; strict?: unknown } } | null)?.function
    if (fn?.name !== definition.name) problems.push('tool_name_mismatch')
    if (fn?.strict !== true) problems.push('tool_not_strict')
    const expected = fn && Object.hasOwn(fn, 'description') ? { ...definition, description: SUBMISSION_DESCRIPTION } : definition
    if (!isDeepStrictEqual(tools[0], { type: 'function', function: expected })) problems.push('tool_definition_mismatch')
  }

  if (!isDeepStrictEqual(body.tool_choice, { type: 'function', function: { name: definition.name } })) {
    problems.push('tool_choice_not_forced')
  }
  if (body.max_tokens !== MAX_TOKENS[kind]) problems.push('max_tokens_mismatch')
  return { ok: problems.length === 0, problems }
}
