import { createModels } from '@earendil-works/pi-ai/models'
import { deepseekProvider } from '@earendil-works/pi-ai/providers/deepseek'
import type { ReserveParams, ReserveResult } from '../do/metrics'
import { runTool, type ChatMessage } from './assemble'
import { type RunSpec, type Receipt, type RunCode } from './attempt'
import { A1_CHAT, CHAT_STEP_BYTES, chatInputBound, checkRequestPayload, inputUpperBound, liveInputBound, MAX_TOKENS,
  type ChatTier } from './config'
import { completionFrames, fakeCompletion } from './fake'
import { fixedReplayOutput } from './fixed-replay'
import { IncrementalJson, type StreamEvent } from './stream-json'
import { TRUNCATED_OUTPUT } from './retry-guidance'

const provider = deepseekProvider()
export const MODEL = provider.getModels().find(model => model.id === 'deepseek-flash')!
const BETA = 'https://api.deepseek.com/beta'

/** A1.chat 的模型档位：线上固定 A1_CHAT；评测脚本可显式指定另一档。 */
export function chatTier(spec: Pick<RunSpec, 'chat' | 'chatTier'>): ChatTier | undefined {
  return spec.chat ? { model: spec.chatTier?.model ?? A1_CHAT.model, effort: spec.chatTier?.effort ?? A1_CHAT.effort } : undefined
}
export function runModel(spec: Pick<RunSpec, 'chat' | 'chatTier'>) {
  const id = chatTier(spec)?.model ?? MODEL.id
  return provider.getModels().find(model => model.id === id)!
}
export const NO_SUBMISSION = 'ask_user: no_submission'
export const TOO_MANY_STEPS = 'ask_user: too_many_steps'

interface AttemptHooks {
  reserve: (params: ReserveParams) => Promise<ReserveResult>
  authorizeSend?(): Promise<boolean>
  granted(): void
  receipt(usage: Receipt): void
  fragments(events: StreamEvent[]): void
  thinking?(chunk: string): void
  submitted(output: unknown): void
  fail(code: RunCode, retryable?: boolean, issues?: string[]): void
}

type WireChunk = { usage?: { prompt_tokens?: number; prompt_cache_hit_tokens?: number; prompt_cache_miss_tokens?: number; completion_tokens?: number }
  choices?: { index: number; finish_reason?: string; delta?: { content?: string; reasoning_content?: string
    tool_calls?: { index: number; function?: { name?: string; arguments?: string } }[] } }[] }

/** Final serialized adapter request is both the quote input and the sole outbound request. */
export async function sendAttempt(spec: RunSpec, request: Request, hooks: Pick<AttemptHooks, 'reserve' | 'granted' | 'fail' | 'authorizeSend'> & Partial<Pick<AttemptHooks, 'receipt'>>,
  signal: AbortSignal, send: (request: Request) => Promise<Response>, transport: 'live' | 'fake' = 'live', step = 1) {
  if (request.method !== 'POST' || request.url !== BETA + '/chat/completions') throw Error('invalid_destination')
  const bytes = await request.clone().arrayBuffer()
  const payload = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes))
  const tier = chatTier(spec)
  if (!checkRequestPayload(spec.kind, payload, spec.format === 'json', tier).ok) throw Error('invalid_quote')
  signal.throwIfAborted()
  if (tier) return sendChatStep(spec, bytes.byteLength, payload, hooks, signal, () => send(request), transport, step)
  const requireGrant = async () => {
    if (await hooks.authorizeSend?.()) return
    hooks.fail('RULE_VIOLATION', false)
    throw Error('authorization_denied')
  }
  const protectedInput = Boolean(spec.recoveryOwner) || spec.kind === 'A6' || Boolean(spec.snapshot || spec.ask || spec.boardSources)
    || ((spec.kind === 'A3' || spec.kind === 'A4') && (spec.manifest.references.length > 0 || spec.manifest.profiles.length > 0))
  if (protectedInput) await requireGrant()
  const bound = transport === 'fake' ? inputUpperBound : liveInputBound(payload.model, spec.format ?? 'tool')?.upperBound
  if (!bound) {
    hooks.fail('UPSTREAM_ERROR', false)
    throw Error('unverified_input_bound')
  }
  const permit = await hooks.reserve({ runId: spec.runId,
    inputBytes: bound(bytes.byteLength, payload.messages.length), outputTokens: payload.max_tokens })
  if (!permit.granted) {
    hooks.fail(permit.reason === 'budget_exhausted' ? 'RATE_LIMITED' : 'UPSTREAM_ERROR', false)
    throw Error('send_denied')
  }
  hooks.granted()
  try {
    if (protectedInput) await requireGrant()
    signal.throwIfAborted()
  } catch (error) {
    // The outbound request has not started. Settle this reservation at zero.
    hooks.receipt?.({ inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 })
    throw error
  }
  const response = await send(request)
  if (response.status === 429) hooks.fail('RATE_LIMITED', false)
  else if (response.status === 408 || response.status === 504) hooks.fail('UPSTREAM_TIMEOUT', true)
  else if (!response.ok) hooks.fail('UPSTREAM_ERROR', response.status >= 500)
  return response
}

/**
 * A1.chat 循环内的一次请求。第一步取得整轮共用的一份预留（输入按整份上下文，输出按步数上限），
 * 之后各步只复核授权；每一步的请求体不得超过上下文上限的 1/maxSteps，保证预留覆盖全部步数。
 */
async function sendChatStep(spec: RunSpec, byteLength: number, payload: { model: string; messages: unknown[] },
  hooks: Pick<AttemptHooks, 'reserve' | 'granted' | 'fail' | 'authorizeSend'> & Partial<Pick<AttemptHooks, 'receipt'>>,
  signal: AbortSignal, send: () => Promise<Response>, transport: 'live' | 'fake', step: number) {
  const requireGrant = async () => {
    if (await hooks.authorizeSend?.()) return
    hooks.fail('RULE_VIOLATION', false)
    throw Error('authorization_denied')
  }
  const protectedInput = Boolean(spec.recoveryOwner)
  const bound = chatInputBound(payload.model, transport)
  if (!bound || byteLength > CHAT_STEP_BYTES) {
    hooks.fail('UPSTREAM_ERROR', false)
    throw Error('unverified_input_bound')
  }
  if (protectedInput) await requireGrant()
  if (step === 1) {
    const permit = await hooks.reserve({ runId: spec.runId,
      inputBytes: transport === 'fake' ? bound(byteLength, payload.messages.length) * A1_CHAT.maxSteps : bound(byteLength, payload.messages.length),
      outputTokens: A1_CHAT.maxTokens * A1_CHAT.maxSteps })
    if (!permit.granted) {
      hooks.fail(permit.reason === 'budget_exhausted' ? 'RATE_LIMITED' : 'UPSTREAM_ERROR', false)
      throw Error('send_denied')
    }
    hooks.granted()
  }
  try {
    if (protectedInput) await requireGrant()
    signal.throwIfAborted()
  } catch (error) {
    if (step === 1) hooks.receipt?.({ inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 })
    throw error
  }
  const response = await send()
  if (response.status === 429) hooks.fail('RATE_LIMITED', false)
  else if (response.status === 408 || response.status === 504) hooks.fail('UPSTREAM_TIMEOUT', true)
  else if (!response.ok) hooks.fail('UPSTREAM_ERROR', response.status >= 500)
  return response
}

type Usage = { inputTokens?: number; cachedInputTokens?: number; outputTokens?: number }
function addUsage(total: Usage, step: Usage): Usage {
  const sum = (a?: number, b?: number) => a === undefined || b === undefined ? undefined : a + b
  return { inputTokens: sum(total.inputTokens, step.inputTokens), cachedInputTokens: sum(total.cachedInputTokens, step.cachedInputTokens),
    outputTokens: sum(total.outputTokens, step.outputTokens) }
}

/** Pi 自己组装的消息里，第一条 user（即 spec.task）之后的部分就是本轮循环内追加的内容。 */
function loopTail(built: unknown[]): unknown[] {
  const first = built.findIndex(message => (message as { role?: string })?.role === 'user')
  return first < 0 ? [] : built.slice(first + 1)
}

async function fetchDeepSeek(request: Request, signal: AbortSignal): Promise<Response> {
  let response: Response
  try {
    response = await fetch(request, { redirect: 'manual', signal })
  } catch {
    signal.throwIfAborted()
    throw Error('upstream_connection_failed')
  }
  if (response.ok) return response
  // SDK errors can retain upstream text in the Pi session, including an echoed API key.
  void response.body?.cancel().catch(() => {})
  return new Response(null, { status: response.status })
}

export function attemptModels(spec: RunSpec, messages: ChatMessage[], hooks: AttemptHooks,
  signal: AbortSignal, fake: boolean, apiKey?: string, seam: { fakeDelayMs?: number } = {}) {
  const models = createModels()
  models.setProvider(provider)
  const stream = models.streamSimple.bind(models)
  const newParser = () => new IncrementalJson({ strings: spec.kind === 'A1' ? ['next_question.title'] : spec.kind === 'A5' ? ['text'] : [],
    arrays: spec.kind === 'A3' ? ['nodes'] : [] })
  let parser = newParser()
  const definition = runTool(spec)
  const tier = chatTier(spec)
  const jsonMode = spec.format === 'json'
  const maxTokens = tier ? A1_CHAT.maxTokens : MAX_TOKENS[spec.kind]
  let named = false
  let ended = false
  let steps = 0
  let submitted = false
  let receivedUsage = false
  let usage: Usage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }
  models.streamSimple = (model, context, options) => {
    // The provider may return invalid tool arguments. The owner retries the whole attempt;
    // Pi must not autonomously invoke the model again after a submission or a protocol error.
    if (tier && submitted) throw Error('submission_already_received')
    // Fixed workflows call the model once. A1.chat loops within its step limit.
    if (steps >= (tier ? A1_CHAT.maxSteps : 1)) {
      if (tier) hooks.fail('MODEL_OUTPUT_INVALID', true, [TOO_MANY_STEPS])
      throw new Error('model_already_invoked')
    }
    if (!spec.replaySample && !fake && !apiKey?.trim()) {
      hooks.fail('UPSTREAM_ERROR', false)
      throw new Error('model_unavailable')
    }
    const step = ++steps
    if (tier && step > 1) {
      if (!receivedUsage) usage = {}
      hooks.receipt({})
    }
    receivedUsage = false
    parser = newParser()
    named = false
    ended = false
    return stream({ ...model, baseUrl: BETA }, context, { ...options,
      apiKey: spec.replaySample || fake ? 'local-fake' : apiKey, maxTokens, maxRetries: 0, signal,
      onPayload: payload => {
        const built = payload as { model: string; tools?: unknown; messages?: unknown[] }
        // Thinking stays in this run's memory: Pi replays this loop's reasoning_content and tool calls after the fixed prefix.
        if (tier) return { model: tier.model, messages: [...messages, ...loopTail(built.messages ?? [])], stream: true,
          stream_options: { include_usage: true }, thinking: { type: 'enabled' }, reasoning_effort: tier.effort,
          max_tokens: maxTokens, tools: built.tools, tool_choice: 'auto' }
        return { model: built.model, messages, stream: true, stream_options: { include_usage: true },
          thinking: { type: 'disabled' }, max_tokens: MAX_TOKENS[spec.kind],
          ...(jsonMode ? { response_format: { type: 'json_object' } } :
            { tools: built.tools, tool_choice: { type: 'function', function: { name: definition.name } } }) }
      },
      fetch: async (input, init) => {
        if (spec.replaySample) {
          if (spec.recoveryOwner && !await hooks.authorizeSend?.()) {
            hooks.fail('RULE_VIOLATION', false)
            throw Error('authorization_denied')
          }
          signal.throwIfAborted()
          const output = spec.replaySample === 'unmatched' ? undefined : fixedReplayOutput(spec, spec.replaySample)
          if (!output) {
            hooks.fail('UPSTREAM_ERROR', false)
            throw Error('no_matching_sample')
          }
          return completionFrames(spec, output, false)
        }
        return sendAttempt(spec, new Request(input, init), hooks, signal,
          request => fake ? request.json().then(async body => {
            if (seam.fakeDelayMs) await new Promise(resolve => setTimeout(resolve, seam.fakeDelayMs))
            return fakeCompletion(spec, body)
          })
            : fetchDeepSeek(request, signal),
          fake ? 'fake' : 'live', step)
      },
      onProviderStreamEvent: raw => {
        const chunk = raw as WireChunk
        if (chunk.usage) {
          const { prompt_tokens: inputTokens, prompt_cache_hit_tokens: cacheHits, prompt_cache_miss_tokens: cacheMisses,
            completion_tokens: outputTokens } = chunk.usage
          const cachedInputTokens = cacheHits ?? (typeof inputTokens === 'number' && Number.isSafeInteger(inputTokens) &&
            typeof cacheMisses === 'number' && Number.isSafeInteger(cacheMisses) && cacheMisses >= 0 && cacheMisses <= inputTokens
            ? inputTokens - cacheMisses : undefined)
          // A1.chat settles the whole loop against one reservation.
          if (tier && !receivedUsage) {
            receivedUsage = true
            hooks.receipt(usage = addUsage(usage, { inputTokens, cachedInputTokens, outputTokens }))
          }
          if (!tier) hooks.receipt({ inputTokens, cachedInputTokens, outputTokens })
        }
        for (const choice of chunk.choices ?? []) {
          try {
            if (choice.index !== 0 || ended) throw Error('unexpected_choice')
            if (choice.finish_reason === 'length' && ['A1', 'A3', 'A4', 'A5'].includes(spec.kind)) {
              ended = true
              submitted = true
              hooks.fail('MODEL_OUTPUT_INVALID', true, [TRUNCATED_OUTPUT])
              continue
            }
            const delta = choice.delta
            if (tier && typeof delta?.reasoning_content==='string' && delta.reasoning_content) {
              hooks.thinking?.(delta.reasoning_content)
            }
            // Only provider reasoning deltas feed the transient display. Ordinary chat text is not the tool result.
            if (jsonMode && delta?.tool_calls?.length || !jsonMode && !tier && delta?.content) throw Error('wrong_format')
            if (jsonMode && delta?.content) hooks.fragments(parser.feed(delta.content))
            for (const tool of delta?.tool_calls ?? []) {
              if (tool.index !== 0) throw Error('multiple_tools')
              if (tool.function?.name) {
                if (named || tool.function.name !== definition.name) throw Error('unexpected_tool')
                named = true
              }
              if (tool.function?.arguments) hooks.fragments(parser.feed(tool.function.arguments))
            }
            if (tier && choice.finish_reason === 'stop' && !named) {
              // Text only: Pi ends this step, and the run sends one nudge to call ask_user.
              ended = true
              continue
            }
            if (choice.finish_reason) {
              if (choice.finish_reason !== (jsonMode ? 'stop' : 'tool_calls')) throw Error('incomplete_output')
              if (!jsonMode && !named) throw Error('missing_tool')
              ended = true
              submitted = true
              // Persist the validated submission before waiting for optional usage and the SSE tail.
              hooks.submitted(parser.end())
            }
          } catch {
            submitted = true
            hooks.fail('MODEL_OUTPUT_INVALID')
            throw Error('invalid_model_output')
          }
        }
      },
    })
  }
  return { models }
}
