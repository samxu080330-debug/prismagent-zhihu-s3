import { env } from 'cloudflare:workers'
import { evictDurableObject, runInDurableObject } from 'cloudflare:test'
import { expect, it } from 'vitest'
import { validateToolOutput } from '@prism/shared'
import type { MetricsDO } from '../../../src/do/metrics'
import type { PiRunDO } from '../../../src/do/pi-run'

import { settleCommittedAttempt } from '../../../src/ai/accounting'
import { MAX_TOKENS } from '../../../src/ai/config'
import { uuidv7 } from '../../../src/lib/ids'

const bindings = env as unknown as {
  PI_RUNS: DurableObjectNamespace<PiRunDO>
  METRICS: DurableObjectNamespace<MetricsDO>
}
const metrics = bindings.METRICS.getByName('global')

function attempt(topic: string) {
  const runId = uuidv7()
  const run = bindings.PI_RUNS.getByName(runId)
  const spec = { runId, kind: 'A1' as const, instructions: '询问下一项条件。', promptVersion: 'A1.v1',
    manifest: { messages: ['m1'], profiles: [], references: [], materials: [], nodes: [] },
    state: {}, blocks: [{ tag: 'user_said' as const, id: 'm1', text: topic }], task: '提出一个追问' }
  return { runId, run, spec }
}

it.each(['我要比较产品和研发方向', '我在比较读研和进实验室'])('AT03 A1 从正式 DO 到一次有效提交及结算：%s', async topic => {
  const { run, runId, spec } = attempt(topic)
  const admissions = await Promise.all([run.start(spec), run.start(spec)])
  expect(admissions.map(item => item.accepted).sort()).toEqual([false, true])
  await expect.poll(async () => (await run.result()).status, { timeout: 7000 }).not.toBe('running')
  const result = await run.result()
  expect(result).toMatchObject({ status: 'done' })
  if (result.status !== 'done') throw Error('A1 failed')
  expect(validateToolOutput('A1', result.output).ok).toBe(true)
  await runInDurableObject(metrics, (_, state) => {
    expect(state.storage.kv.get('settle:' + runId)).toBeUndefined()
  })
  await settleCommittedAttempt(metrics, { runId, usage: result.usage, reserved: result.reserved,
    metric: { metricId: runId, callKind: 'A1', createdAt: Date.now(), promptVersion: spec.promptVersion } })
  await runInDurableObject(metrics, (_, state) => {
    expect(state.storage.kv.get('reserve:' + runId)).toMatchObject({ outputTokens: MAX_TOKENS.A1 })
    expect(state.storage.kv.get('settle:' + runId)).toMatchObject({ state: 'settled' })
  })
  await evictDurableObject(run)
  expect(await run.result()).toEqual(result)
  expect((await run.start(spec)).accepted).toBe(false)
  await run.purge()
  expect((await run.result()).status).toBe('empty')
  expect((await run.start(spec)).accepted).toBe(false)
})

it('AT03 purge 先于首次 start 也封住这个 run', async () => {
  const { run, spec } = attempt('科研')
  await run.purge()
  await evictDurableObject(run)
  expect((await run.start(spec)).accepted).toBe(false)
  expect((await run.result()).status).toBe('empty')
})

it('AT03 预算不足不发送，不提交结果或结算', async () => {
  const { run, runId, spec } = attempt('职业')
  await runInDurableObject(metrics, (_, state) => { state.storage.kv.put('daily_limit_micro_cny', 0) })
  try {
    await run.start(spec)
    await expect.poll(async () => (await run.result()).status).toBe('failed')
    expect(await run.result()).toMatchObject({ code: 'RATE_LIMITED' })
    await runInDurableObject(metrics, (_, state) => {
      expect(state.storage.kv.get('reserve:' + runId)).toBeUndefined()
      expect(state.storage.kv.get('settle:' + runId)).toBeUndefined()
    })
  } finally {
    await runInDurableObject(metrics, (_, state) => { state.storage.kv.delete('daily_limit_micro_cny') })
  }
})
