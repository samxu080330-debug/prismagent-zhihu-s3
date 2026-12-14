import { DurableObject } from 'cloudflare:workers'
import { Lifecycle } from 'agents/lifecycle'
import { PiHarness } from 'agents/harness/pi'
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import { Harness, MemoryStorage, createRegistry, defineExtension, defineTool } from '@earendil-works/pi-durable'
import { type A3 } from '@prism/shared'
import { openRunEpoch } from '../ops/recovery-access'
import { assemblePrompt, runTool } from '../ai/assemble'
import { validateSubmission, type Receipt, type RunCode, type RunResult, type RunSpec } from '../ai/attempt'
import { A1_CHAT, CALL_POLICY, CHAT_TOOL_DESCRIPTION, SUBMISSION_DESCRIPTION } from '../ai/config'
import { attemptModels, MODEL, NO_SUBMISSION, runModel } from '../ai/pi-model'
import { CHAT_NUDGE } from '../ai/prompts/a1-chat'
import { testerRegistry } from '../ops/test-invites'
import type { StreamEvent } from '../ai/stream-json'
import type { Env } from '../env'
import type { MatterDO } from './matter'
import type { VisitorDO } from './visitor'
import type { MetricsDO } from './metrics'

type Submission = Extract<RunResult, { status: 'done' | 'failed' }>
function checkedSubmission(spec: RunSpec, raw: unknown, receipt: Pick<Submission, 'reserved' | 'usage'>): Submission {
  const { output, issues, ...details } = validateSubmission(spec, raw)
  return output ? { status: 'done', output, ...receipt, ...details }
    : { status: 'failed', code: 'MODEL_OUTPUT_INVALID', issues, ...receipt, ...details }
}


export class PiRunDO extends DurableObject<Env> {
  #kv = this.ctx.storage.kv
  #active?: Promise<void>
  #controller?: AbortController
  #lifecycle?: Lifecycle<Env>
  #notify = new Set<() => void>()
  #thinkingReaders = new Set<(chunk: string) => void>()

  private metrics() {
    return (this.env.METRICS as DurableObjectNamespace<MetricsDO>).getByName('global', { locationHint: 'apac' })
  }

  private async ownerOpen(owner: RunSpec['recoveryOwner']) {
    return owner ? await openRunEpoch(this.env, owner.userId) === owner.epoch : this.env.MODEL_MODE === 'fake'
  }

  async start(spec: RunSpec): Promise<{ accepted: boolean }> {
    if (spec.runId !== this.ctx.id.name) throw Error('run_id_mismatch')
    return this.ctx.blockConcurrencyWhile(async () => {
      if (this.#kv.get('admitted') || await this.metrics().isRunSealed(spec.runId) ||
        !await this.ownerOpen(spec.recoveryOwner)) return { accepted: false }
      if (spec.recoveryOwner) this.#kv.put('recovery-owner', spec.recoveryOwner)
      this.#kv.put('admitted', true)
      this.#controller = new AbortController()
      this.#active = this.drive(spec, this.#controller.signal).finally(() => {
        this.#active = undefined
        this.wakeReaders()
      })
      this.ctx.waitUntil(this.#active)
      return { accepted: true }
    })
  }

  private receipt() {
    return { reserved: this.#kv.get<boolean>('reserved') ?? false, usage: this.#kv.get<Receipt>('usage') ?? {} }
  }

  private submission(): Submission | undefined {
    const saved = this.#kv.get<Submission>('submission')
    // Usage can arrive after the submission. Missing counters must remain unknown.
    return saved && { ...saved, ...this.receipt() }
  }

  async result(): Promise<RunResult> {
    if (!await this.ownerOpen(this.#kv.get<RunSpec['recoveryOwner']>('recovery-owner'))) return { status: 'empty' }
    const saved = this.#kv.get<RunResult>('result')
    if (!saved && !this.#kv.get('admitted')) return { status: 'empty' }
    if (!saved && this.#active) return { status: 'running' }
    const result = saved ?? this.submission() ?? { status: 'uncertain', ...this.receipt() } satisfies RunResult
    return this.#kv.get('personal') ? { ...result, personal: true } : result
  }

  private async drive(spec: RunSpec, cancelled: AbortSignal) {
    const timeout = new AbortController()
    const duration = Math.min(spec.chat ? A1_CHAT.timeoutMs : CALL_POLICY[spec.kind].timeoutMs, (spec.deadlineAt ?? Infinity) - Date.now())
    if (duration <= 0) timeout.abort()
    const timer = setTimeout(() => timeout.abort(), Math.max(0, duration))
    const signal = AbortSignal.any([cancelled, timeout.signal])
    let code: RunCode = 'UPSTREAM_ERROR'
    let retryable = true
    try {
      const { messages, inputDigest } = await assemblePrompt(spec)
      let testFunding: (() => Promise<boolean>) | undefined
      const live = this.env.MODEL_MODE === 'live'
      let apiKey = live ? this.env.DEEPSEEK_API_KEY : undefined
      let personal = false
      const authorizeSend = async () => {
        if (!await this.ownerOpen(spec.recoveryOwner) || (testFunding && !await testFunding())) return false
        if ((spec.kind === 'A3' || spec.kind === 'A4') && spec.boardSources) {
          const owner = (this.env.MATTERS as DurableObjectNamespace<MatterDO>).getByName(spec.boardSources.matterId)
          return await owner.boardAllowed(spec.runId, inputDigest) && await this.ownerOpen(spec.recoveryOwner)
        }
        if (spec.kind === 'A5' && spec.snapshot) {
          const owner = (this.env.MATTERS as DurableObjectNamespace<MatterDO>).getByName(spec.snapshot.matterId)
          return await owner.explanationAllowed(spec.runId, inputDigest, spec.snapshot.snapshotId) && await this.ownerOpen(spec.recoveryOwner)
        }
        if (spec.kind === 'A5' && spec.ask) {
          const owner = (this.env.MATTERS as DurableObjectNamespace<MatterDO>).getByName(spec.ask.matterId)
          return await owner.askAllowed(spec.runId, inputDigest, spec.ask.target) && await this.ownerOpen(spec.recoveryOwner)
        }
        if (!spec.comparison) {
          const needsSources = (spec.kind === 'A3' || spec.kind === 'A4') &&
            (spec.manifest.references.length > 0 || spec.manifest.profiles.length > 0)
          return spec.kind !== 'A6' && !needsSources && Boolean(spec.recoveryOwner) && await this.ownerOpen(spec.recoveryOwner)
        }
        const visitors = this.env.VISITORS as DurableObjectNamespace<VisitorDO>
        const owner = visitors.getByName(spec.comparison.userId, { locationHint: 'apac' })
        return await owner.comparisonAllowed(spec.runId, inputDigest, spec.comparison) && await this.ownerOpen(spec.recoveryOwner)
      }
      if (spec.modelMatterId && spec.recoveryOwner && (live || this.env.MODEL_CREDENTIAL_KEY)) {
        const visitor = (this.env.VISITORS as DurableObjectNamespace<VisitorDO>).getByName(spec.recoveryOwner.userId)
        const funding = await visitor.personalModelForMatter(spec.modelMatterId)
        if (funding.source === 'team' && funding.testInviteId) {
          const registry = testerRegistry(this.env, funding.testInviteId)
          const owner = spec.recoveryOwner.userId
          testFunding = () => registry.hasPreviewTester(owner)
        }
        if (funding.source === 'personal') {
          personal = true
          this.#kv.put('personal', true)
          if (!funding.config) {
            retryable = false
            throw Error('personal_model_unavailable')
          }
          apiKey = live ? funding.config.key : undefined
        }
      }
      const hasSearchSummary = spec.blocks.some(block => block.transient)
      // 首问即时，仅在假上游的后续对话中模拟等待。
      const delayRaw = Number(this.env.FAKE_DELAY_MS)
      const fakeDelayMs = this.env.MODEL_MODE === 'fake' && spec.chat && Number.isFinite(delayRaw) && delayRaw > 0 &&
        ((spec.state as { turn?: number } | undefined)?.turn ?? 0) > 0 ? delayRaw : 0
      const source = attemptModels(spec, messages, {
        authorizeSend,
        reserve: async params => {
          if (personal) return { granted: true, reservedMicroCny: 0 }
          return spec.recoveryOwner ? this.metrics().reserveVisitorRun(params, spec.recoveryOwner) : this.metrics().reserve(params)
        },
        granted: () => { if (!personal) this.#kv.put('reserved', true) },
        receipt: usage => this.#kv.put('usage', usage),
        thinking: chunk=>{ for (const receive of this.#thinkingReaders) receive(chunk) },
        fragments: events => this.recordFragments(hasSearchSummary ? events.flatMap(event => {
          if (spec.kind !== 'A3' || event.type !== 'element' || event.path !== 'nodes') return []
          const { output } = validateSubmission({ ...spec, batch: 2 }, { nodes: [event.value] })
          const node = (output as A3 | undefined)?.nodes[0]
          return node ? [{ ...event, value: node }] : []
        }) : events),
        submitted: output => this.#kv.put('submission', checkedSubmission(spec, output, this.receipt())),
        fail: (value, retry = true, failureIssues) => {
          code = value; retryable = retry
          // A later protocol violation invalidates an otherwise complete submission.
          if (value === 'MODEL_OUTPUT_INVALID') {
            if (failureIssues?.length) this.#kv.put('submission', { status: 'failed', code: value,
              retryable: retry, issues: failureIssues, ...this.receipt() } satisfies Submission)
            else this.#kv.delete('submission')
          }
        },
      }, signal, this.env.MODEL_MODE === 'fake', apiKey, { fakeDelayMs })
      const definition = runTool(spec)
      const registry = createRegistry()
      let submitted = false
      if (spec.format !== 'json') registry.install(defineExtension({ name: 'submission', tools: [defineTool({
        name: definition.name, description: spec.chat ? CHAT_TOOL_DESCRIPTION : SUBMISSION_DESCRIPTION, parameters: definition.parameters,
        constrainedSampling: { type: 'json_schema', strict: 'require' },
        execute: async () => {
          submitted = true
          return { control: { terminate: true } }
        },
      })] }))
      const options = { models: source.models, registry, settings: { retry: { maxRetries: 0 } } }
      let status: string
      if (spec.chat) {
        // A1.chat agent loop. The whole session, including this loop's reasoning_content, lives in one MemoryStorage
        // that is dropped with the run: thinking is never written to SQLite or logs. ask_user terminates the turn;
        // a text-only reply gets one nudge, and the step limit is enforced by the model adapter.
        const model = runModel(spec)
        const pi = await Harness.open(new MemoryStorage(), options, BACKGROUND_CONTEXT)
        try {
          pi.resume()
          const conversation = await pi.root(BACKGROUND_CONTEXT, { agent: { model: { provider: model.provider, modelId: model.id },
            thinkingLevel: 'high' } })
          const turn = async (content: string, requestId: string) => {
            const submission = await conversation.submit({ type: 'input', content, whenBusy: 'followUp', requestId }, BACKGROUND_CONTEXT)
            return (await submission.wait(withAbortSignal(signal, BACKGROUND_CONTEXT))).status
          }
          status = await turn(spec.task, spec.runId)
          if (status === 'done' && !submitted && !this.#kv.get('submission')) status = await turn(CHAT_NUDGE, spec.runId + '-nudge')
        } finally {
          await pi.close(BACKGROUND_CONTEXT).catch(() => {})
        }
        if (status === 'done' && !submitted && !this.#kv.get('submission')) {
          code = 'MODEL_OUTPUT_INVALID'
          this.#kv.put('submission', { status: 'failed', code, retryable: true, issues: [NO_SUBMISSION], ...this.receipt() } satisfies Submission)
        }
      } else if (hasSearchSummary) {
        // Zhihu summaries stay in memory: the whole Pi session, including any quoted tool arguments, lives in one
        // MemoryStorage that is dropped with this run. PiHarness cannot be used here, because it tracks submissions
        // in the Durable Object's own SQLite store and would never find one written to a separate MemoryStorage.
        const pi = await Harness.open(new MemoryStorage(), options, BACKGROUND_CONTEXT)
        try {
          pi.resume()
          const conversation = await pi.root(BACKGROUND_CONTEXT, { agent: { model: { provider: MODEL.provider, modelId: MODEL.id },
            thinkingLevel: 'off' } })
          const submission = await conversation.submit({ type: 'input', content: spec.task, whenBusy: 'followUp',
            requestId: spec.runId }, BACKGROUND_CONTEXT)
          status = (await submission.wait(withAbortSignal(signal, BACKGROUND_CONTEXT))).status
        } finally {
          await pi.close(BACKGROUND_CONTEXT).catch(() => {})
        }
      } else {
        const pi = new PiHarness({
          defaults: { model: MODEL, thinkingLevel: 'off' },
          harness: ({ storage, context, onWake }) => Harness.open(storage, { ...options, onWake }, context),
        })
        const lifecycle = new Lifecycle(this).use(pi)
        this.#lifecycle = lifecycle
        await lifecycle.start()
        await pi.submit(spec.task, { operationId: spec.runId })
        status = (await pi.wait(spec.runId, { signal })).status
      }
      const failedChat = spec.chat && this.submission()?.status === 'failed'
      if (!failedChat && (status !== 'done' || (!submitted && spec.format !== 'json'))) throw Error('submission_failed')
      const result = this.submission()
      if (!result) { code = 'MODEL_OUTPUT_INVALID'; throw Error('missing_submission') }
      this.#kv.put('result', result)
    } catch {
      // Content-free diagnostics: never log prompt or summary text.
      const errorCode = signal.aborted ? 'UPSTREAM_TIMEOUT' : code
      console.error('pi_run_failed', JSON.stringify({ kind: spec.kind, runId: spec.runId, code: errorCode }))
      this.#kv.put('result', this.submission() ?? { status: 'failed', code: errorCode, retryable,
        ...this.receipt() } satisfies RunResult)
    } finally {
      clearTimeout(timer)
      await this.#lifecycle?.disableAlarms()
      await this.#lifecycle?.dispose()
      this.#lifecycle = undefined
    }
  }

  private recordFragments(events: StreamEvent[]) {
    if (!events.length) return
    let count = this.#kv.get<number>('cursor') ?? 0
    for (const event of events) this.#kv.put('fragment:' + ++count, event)
    this.#kv.put('cursor', count)
    this.wakeReaders()
  }

  private wakeReaders() {
    for (const resolve of this.#notify) resolve()
    this.#notify.clear()
  }

  /** Internal NDJSON stream. Cursor is the last consumed fragment, zero before the first. */
  stream(from = 0, includeThinking = false): ReadableStream<Uint8Array> {
    if (!Number.isSafeInteger(from) || from < 0 || from > (this.#kv.get<number>('cursor') ?? 0)) throw Error('invalid_cursor')
    let wake: (() => void) | undefined
    let cancelled = false
    const encoder = new TextEncoder()
    const thinking: string[] = []
    let size = 0
    const receive = (chunk: string) => {
      if (size + chunk.length > 16_000) return
      thinking.push(chunk)
      size += chunk.length
      if (wake) {
        this.#notify.delete(wake)
        wake()
        wake=undefined
      }
    }
    const cleanup = () => {
      cancelled = true
      this.#thinkingReaders.delete(receive)
      if (wake) { this.#notify.delete(wake); wake() }
    }
    return new ReadableStream({
      start: () => { if (includeThinking && this.#active) this.#thinkingReaders.add(receive) },
      pull: async controller => {
        while (!cancelled) {
          if (!await this.ownerOpen(this.#kv.get<RunSpec['recoveryOwner']>('recovery-owner'))) { cleanup(); controller.close(); return }
          if (cancelled) return
          if (thinking.length) {
            const chunk = thinking.join('')
            thinking.length = 0
            size = 0
            controller.enqueue(encoder.encode(JSON.stringify({ thinking: chunk })+'\n'))
            return
          }
          const event = this.#kv.get<StreamEvent>('fragment:' + (from + 1))
          if (event) {
            controller.enqueue(encoder.encode(JSON.stringify({ cursor: ++from, event }) + '\n'))
            return
          }
          if (!this.#active) { cleanup(); controller.close(); return }
          await new Promise<void>(resolve => { wake = resolve; this.#notify.add(resolve) })
        }
      },
      cancel: cleanup,
    })
  }

  async alarm() {
    if (this.#active && this.#lifecycle && await this.ownerOpen(this.#kv.get<RunSpec['recoveryOwner']>('recovery-owner'))) await this.#lifecycle?.alarm()
  }

  async purge() {
    await this.ctx.blockConcurrencyWhile(async () => {
      const runId = this.ctx.id.name
      if (!runId) throw Error('run_name_missing')
      await this.metrics().sealRun(runId)
      this.#controller?.abort()
    })
    // Let in-flight Pi lifecycle transactions finish outside the admission lock.
    await this.#active
    await this.ctx.blockConcurrencyWhile(async () => {
      const runId = this.ctx.id.name!
      // Deletion can race the owner's bookkeeping. Preserve the numeric receipt before deleting Pi history.
      const receipt = this.receipt()
      if (receipt.reserved) await this.metrics().settle({ runId, ...receipt.usage })
      await this.#lifecycle?.disableAlarms()
      await this.#lifecycle?.dispose()
      this.#lifecycle = undefined
      await this.ctx.storage.deleteAlarm()
      await this.ctx.storage.deleteAll()
      this.wakeReaders()
    })
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method === 'POST' && new URL(request.url).pathname === '/purge') {
      await this.purge()
      return Response.json({ ok: true, data: { purged: true } })
    }
    return Response.json({ ok: false, error: { code: 'NOT_FOUND', message: '找不到 Pi 运行接口。' } }, { status: 404 })
  }
}
