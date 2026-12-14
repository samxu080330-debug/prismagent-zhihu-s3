import { env, exports } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { afterEach, expect, it, vi } from 'vitest'
import { MODEL_TOOL_DEFINITIONS } from '@prism/shared'
import type { Env } from '../../../src/env'
import type { MetricsDO, ReserveParams } from '../../../src/do/metrics'
import { sendAttempt } from '../../../src/ai/pi-model'
import { MAX_TOKENS, inputUpperBound } from '../../../src/ai/config'
import { A1_VERSION } from '../../../src/ai/prompts/a1'
import { A3_VERSION } from '../../../src/ai/prompts/a3'
import { fakeCompletion } from '../../../src/ai/fake'
import { uuidv7 } from '../../../src/lib/ids'
import { scenes } from '../dialogue/context-fixture'
import { matterEvents } from '../helpers/matter-events'

vi.mock('../../../src/ai/fake', { spy: true })
afterEach(() => vi.restoreAllMocks())
const bindings = env as unknown as Env
const ledger = bindings.METRICS as DurableObjectNamespace<MetricsDO>
const api = 'https://prism.test/api'

async function session(cookie?: string) {
  const response = await exports.default.fetch(api + '/session', {
    method: 'POST', headers: cookie ? { cookie } : {}, body: '{}',
  })
  expect(response.status).toBe(200)
  const { data } = await response.json() as { data: { userId: string; created: boolean } }
  return { ...data, cookie: response.headers.get('set-cookie')!.split(';')[0] }
}

async function start(cookie: string, scene: { scenario: typeof scenes[number]['scenario']; topic: string }, requestId: string) {
  const response = await exports.default.fetch(api + '/commands', {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ requestId, command: { type: 'start', topic: scene.topic, scenario: scene.scenario, entry: 'explore' } }),
  })
  expect(response.status).toBe(200)
  return (await response.json() as { data: { created: string; taskId: string } }).data
}

async function question(cookie: string, matterId: string) {
  for await (const frame of matterEvents(cookie, matterId)) {
    if (frame.type === 'snapshot') return frame.matter.messages.at(-1)
  }
  throw Error('未读到事项快照')
}

async function finishedRun(matterId: string, taskId: string) {
  const runs = () => runInDurableObject(bindings.MATTERS.getByName(matterId), (_, ctx) =>
    ctx.storage.sql.exec('SELECT run_id,status,error_code,runtime_purged_at FROM gen_run WHERE task_id=?', taskId).toArray())
  await expect.poll(runs, { timeout: 8000 }).toEqual([
    expect.objectContaining({ runtime_purged_at: expect.any(Number) }),
  ])
  return (await runs())[0]
}

it('两位访客首次与回访仅用 Cookie；重复请求只派发一次，预算耗尽时显示重试', async () => {
  expect(bindings.MODEL_MODE).toBe('fake')
  expect(bindings.ZHIHU_MODE).toBe('fake')
  const global = ledger.getByName('global')
  const comparisons = scenes.map(scene => ({ ...scene, topic: scene.topic.replace('和', '还是') }))
  const visitors = await Promise.all(comparisons.map(() => session()))
  expect(visitors.every(visitor => visitor.created)).toBe(true)
  expect(visitors[0].userId).not.toBe(visitors[1].userId)
  const sent = vi.mocked(fakeCompletion)
  sent.mockClear()
  for (const visit of [1, 2, 3]) {
    if (visit === 3) await runInDurableObject(global, (_, ctx) => ctx.storage.kv.put('daily_limit_micro_cny', 0))
    try {
      const attempts = await Promise.all(visitors.map(async (first, i) => {
        const visitor = visit === 1 ? first : await session(first.cookie)
        expect(visitor).toMatchObject({ userId: first.userId, created: visit === 1 })
        const requestId = uuidv7()
        const receipt = await start(visitor.cookie, comparisons[i], requestId)
        expect(await start(visitor.cookie, comparisons[i], requestId)).toEqual(receipt)
        const row = await finishedRun(receipt.created, receipt.taskId)
        const limited = visit === 3
        expect(row).toMatchObject({ status: limited ? 'failed' : 'completed', error_code: limited ? 'RATE_LIMITED' : null })
        const visible = await question(visitor.cookie, receipt.created)
        expect(visible).toMatchObject({ done: true, text: limited ? '这一轮没想好，请重试。' : '关于「' + comparisons[i].topic + '」，你正在比较哪些选项？' })
        if (limited) expect(visible?.options).toBeUndefined()
        else expect(visible?.options?.items).toHaveLength(2)
        await runInDurableObject(global, (_, ctx) => {
          const settled = ctx.storage.kv.get('settle:' + row.run_id)
          if (limited) {
            expect(ctx.storage.kv.get('reserve:' + row.run_id)).toBeUndefined()
            expect(settled).toBeUndefined()
          } else expect(settled).toMatchObject({ state: 'settled', actualCostMicroCny: expect.any(Number) })
        })
        return row.run_id
      }))
      expect(sent.mock.calls.map(([spec]) => spec.runId).sort()).toEqual(visit === 3 ? [] : attempts.sort())
      sent.mockClear()
    } finally {
      if (visit === 3) await runInDurableObject(global, (_, ctx) => ctx.storage.kv.delete('daily_limit_micro_cny'))
    }
  }
}, 30_000)

// Exercise the production final send boundary and real ledger with an exactly priced, valid wire body.
function outbound(runId: string, kind: 'A1' | 'A3', inputBound: number) {
  const definition = MODEL_TOOL_DEFINITIONS[kind]
  const messages = ['system', 'user', 'user'].map(role => ({ role, content: '' }))
  const payload = { model: 'deepseek-flash', messages, max_tokens: MAX_TOKENS[kind], stream: true,
    stream_options: { include_usage: true }, thinking: { type: 'disabled' },
    tools: [{ type: 'function', function: definition }], tool_choice: { type: 'function', function: { name: definition.name } } }
  const quoted = inputUpperBound(new TextEncoder().encode(JSON.stringify(payload)).length, messages.length)
  messages[2].content = 'x'.repeat(inputBound - quoted)
  return { spec: { runId, kind, promptVersion: kind === 'A1' ? A1_VERSION : A3_VERSION, task: '', instructions: '', blocks: [],
    state: {}, manifest: { nodes: [], messages: [], profiles: [], references: [], materials: [] } },
    request: new Request('https://api.deepseek.com/beta/chat/completions', { method: 'POST', body: JSON.stringify(payload) }) }
}

const peak = Date.parse('2026-11-27T02:00:00Z')
const date = '20261127'
it.each([
  { settled: 9_970_000, kind: 'A1', input: 7_600, reserve: 27_200, count: 2, sends: 1 },
  { settled: 9_990_000, kind: 'A1', input: 7_600, reserve: 27_200, count: 2, sends: 0 },
  // A3 reserves 40,000 micro-CNY for output; input sets the exact send boundary.
  { settled: 9_700_000, kind: 'A3', input: 17_500, reserve: 75_000, count: 4, sends: 4 },
  { settled: 9_700_000, kind: 'A3', input: 22_000, reserve: 84_000, count: 4, sends: 3 },
] as const)('已花 $settled 微元，$count 笔各 $reserve 微元，实际假发送 $sends 笔', async row => {
  const metrics = ledger.getByName('send-boundary-' + uuidv7())
  await runInDurableObject(metrics, (_, ctx) => ctx.storage.kv.put('budget:' + date + ':settled', row.settled))
  const balances = async () => {
    const { daySpentCny, dayReservedCny, dayAvailableCny } = await metrics.getAdminMetrics(1, date)
    return [daySpentCny, dayReservedCny, dayAvailableCny].map(amount => Math.round(amount * 1_000_000))
  }
  expect(await balances()).toEqual([row.settled, 0, 10_000_000 - row.settled])
  const reserve = (params: ReserveParams) => runInDurableObject(metrics, instance => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(peak)
    try { return instance.reserve(params) } finally { clock.mockRestore() }
  })
  const traceId=uuidv7()
  const dispatch = vi.fn(async (_request: Request) => new Response(null, { status: 204, headers:{'x-test-trace':traceId} }))
  const failed = vi.fn()
  const attempt = (runId: string) => {
    const { spec, request } = outbound(runId, row.kind, row.input)
    return sendAttempt(spec, request, { reserve, fail: failed, granted: () => {} }, new AbortController().signal, dispatch, 'fake')
  }
  const ids = Array.from({ length: row.count }, () => uuidv7())
  const results = await Promise.allSettled(ids.map(attempt))
  const winners = ids.filter((_, i) => results[i].status === 'fulfilled')
  expect(winners).toHaveLength(row.sends)
  expect(failed.mock.calls).toEqual(Array.from({ length: row.count - row.sends }, () => ['RATE_LIMITED', false]))
  expect(dispatch).toHaveBeenCalledTimes(row.sends)
  const held = row.sends * row.reserve
  expect(await balances()).toEqual([row.settled, held, 10_000_000 - row.settled - held])
  console.info('T13_OBS '+JSON.stringify({part:'budget-step',source:'本机独立假账本',runId:ids[0],traceId,settled:row.settled,quote:row.reserve,sent:dispatch.mock.calls.length}))
  if (row.settled !== 9_970_000) return
  const actualSends=dispatch.mock.calls.length
  const runId = winners[0]
  await expect(attempt(runId)).rejects.toThrow('send_denied')
  expect(dispatch).toHaveBeenCalledTimes(1)
  expect(await metrics.settle({ runId })).toEqual({ actualCostMicroCny: null, releasedMicroCny: 0 })
  expect(await balances()).toEqual([9_970_000, 27_200, 2_800])
  const usage = { runId, inputTokens: 4_000, cachedInputTokens: 0, outputTokens: 500 }
  for (let delivery = 0; delivery < 2; delivery++) {
    expect(await metrics.settle(usage)).toEqual({ actualCostMicroCny: 12_000, releasedMicroCny: 15_200 })
    expect(await balances()).toEqual([9_982_000, 0, 18_000])
  }
  const [settledMicroCny,reservedMicroCny]=await balances()
  console.info('T13_OBS '+JSON.stringify({part:'budget-final',source:'本机独立假账本',runId,traceId,settledMicroCny,reservedMicroCny,replaySends:dispatch.mock.calls.length-actualSends}))
})
