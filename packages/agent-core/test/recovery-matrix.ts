import assert from 'node:assert/strict'
import { fakeModel } from '@prism/model/fake'
import { available } from '../src/budget.ts'
import type { AttemptKey, FinishAttempt, Receipt } from '../src/ports.ts'
import { recoverTask, restoreTask, resumeTask, runTask, sweepTasks, taskProtocol, type TaskOutcome } from '../src/run-task.ts'
import { begin, bill, key, only, target } from './store-contract.ts'
import { proposal, read, report, script, taskFixture } from './task-fixture.ts'
import { ask, scope } from './turn-fixture.ts'

const cuts = [
  'wake.before', 'wake.after', 'reserve.before', 'reserve.after', 'dispatch.before',
  'dispatch.after', 'receipt.before', 'receipt.after', 'commit.before', 'commit.after',
] as const
const receipts = ['normal', 'late', 'missing'] as const
type Cut = typeof cuts[number]
type Timing = typeof receipts[number]
const pause = script(ask('g2', '你目前更倾向哪条路线，还是没有倾向？'))
const quantile = (durations: number[]) => durations.slice().sort((a, b) => a - b)[Math.ceil(durations.length * .95) - 1]

// 只在测试端包装真实端口。故障后阻断该执行者的一切写，重建执行器和模型，保留共享的已提交数据库。
async function interrupt(cut: Cut | 'none', timing: Timing, expired: boolean, sample: number) {
  const f = await taskFixture([pause])
  assert.equal((await runTask(f.run, f.ports, f.input)).status, 'paused')
  const paused = await f.get()
  f.reply()
  const store = f.ports.runs
  let stopped = false
  const crash = new Error('process_lost')
  const hit = (point: Cut) => {
    if (stopped || cut !== point) return
    stopped = true
    throw crash
  }
  const outgoing: { attempt: AttemptKey, bill: Receipt, lost: boolean }[] = []
  let oldCommit: FinishAttempt | undefined
  let restarted = false
  function client() {
    const db = f.runStore()
    f.ports.runs = {
      ...db,
      async resume(...args) {
        hit('wake.before')
        const r = await db.resume(...args)
        hit('wake.after')
        return r
      },
      async beginAttempt(input) {
        hit('reserve.before')
        const result = await db.beginAttempt(input)
        hit('reserve.after')
        return result
      },
      async finishAttempt(input) {
        // collect 在传输错误后仍会尝试交票。模拟进程消失时这个执行者不能再提交。
        if (!restarted && stopped) throw crash
        if (input.kind === 'commit' && !restarted) {
          oldCommit = input
          hit('commit.before')
        }
        const end = await db.finishAttempt(input)
        if (input.kind === 'commit') hit('commit.after')
        return end
      },
    }
    f.ports.model = {
      discardReasoning() {},
      async *generate(req, signal) {
        hit('dispatch.before')
        const latest = (await f.get()).latest!
        assert.equal(latest.state, 'started')
        const bill: Receipt = {
          usage: { inputMissTokens: 100, inputHitTokens: 10, outputTokens: 20 }, provider: 'fake',
          billingAccountRef: 'test', providerRequestId: 'ticket-' + outgoing.length,
        }
        const missing = latest.attempt === 1 && timing !== 'normal'
        outgoing.push({ attempt: key(latest), bill, lost: missing && timing === 'missing' })
        const original = script(proposal, report)
        const events = original.events.filter(e => !missing || e.type !== 'usage').map(e =>
          e.type === 'usage' ? { ...e, providerRequestId: bill.providerRequestId } : e)
        const fake = fakeModel([{ events }])
        let entered = false
        for await (const event of fake.generate(req, signal)) {
          if (!entered) { entered = true; hit('dispatch.after') }
          // 缺票以收到终止帧却无计量作为收票窗口结束。
          const atReceipt = event.type === 'usage' || (missing && event.type === 'done')
          if (atReceipt) hit('receipt.before')
          yield event
          if (atReceipt) hit('receipt.after')
        }
      },
    }
  }
  client()
  let output: TaskOutcome | undefined
  try { output = await resumeTask(target(paused), 'command', 'owner-b', f.ports, f.input) }
  catch (error) { if (error !== crash) throw error }
  assert.equal(stopped, cut !== 'none')
  const before = await store.get(scope, paused.runId)
  for (const b of [before.budget.money, ...f.database.balances.values()]) {
    assert.equal(available(b) + b.settled + b.pending + b.reserved, b.limit)
  }
  const leaseWait = Math.max(0, (before.lease?.untilMs ?? 0) - f.ports.clock.now()) + sample * 37 + 1
  if (expired) f.advance(leaseWait)
  if (stopped) {
    restarted = true
    client()
    if (before.status === 'running' && !expired) {
      const blocked = await recoverTask(target(before), 'early', f.ports, f.input)
      assert.equal(blocked.status, 'stale')
      assert.equal((await f.get()).version, before.version)
      f.advance(leaseWait)
    }
  }
  const start = performance.now()
  if (!output) {
    if (before.status === 'running') output = await recoverTask(target(before), 'replacement', f.ports, f.input)
    else if (before.status === 'paused') output = await resumeTask(target(before), 'command', 'replacement', f.ports, f.input)
    else output = await restoreTask(scope, before.runId, f.ports, f.input)
  }
  const elapsedMs = performance.now() - start
  const incomplete = cut === 'commit.before' && timing !== 'normal'
  assert.equal(output.status, incomplete ? 'partial' : 'done', [cut, timing, expired, output.status, output.reason].join(' '))
  assert.equal(output.report?.summary, incomplete ? undefined : '证据仍需核对')
  if (oldCommit) assert.equal((await store.finishAttempt(oldCommit)).advanced, false)
  for (const item of outgoing) if (!item.lost) {
    const ticket = only(item.attempt, item.bill)
    assert.equal((await store.finishAttempt(ticket)).advanced, false)
    assert.equal((await store.finishAttempt(ticket)).advanced, false)
  }
  const final = await f.get()
  const charges = [...f.database.attempts.values()].map(v => v.charge)
  const pending = charges.filter(c => c.state === 'pending').reduce((sum, c) => sum + c.amount, 0)
  const paid = 141 * (1 + outgoing.filter(v => !v.lost).length)
  const noProof = charges.length - 1 - outgoing.length
  assert.equal(pending, 16_000 * (noProof + outgoing.filter(v => v.lost).length))
  assert.equal(final.status, incomplete ? 'failed' : 'done')
  assert.equal(final.step, incomplete ? 2 : 3)
  assert.equal(final.budget.calls, charges.length)
  assert.ok(final.budget.calls <= 3)
  assert.equal(f.database.operations.size, incomplete ? 0 : 1)
  assert.equal(new Set(outgoing.map(v => v.attempt.attempt)).size, outgoing.length)
  assert.equal(f.database.balances.size, 2)
  for (const b of [final.budget.money, ...f.database.balances.values()]) {
    assert.equal(b.reserved, 0)
    assert.equal(b.settled, paid)
    assert.equal(b.pending, pending)
    assert.equal(available(b) + b.settled + b.pending, b.limit)
  }
  return { cut, timing, expired, sample, status: output.status, dispatches: outgoing.length, attempts: charges.length,
    effects: f.database.operations.size, paid, pending, elapsedMs }
}

export async function matrix(repetitions = 10) {
  const baseline = []
  for (const timing of receipts) baseline.push(await interrupt('none', timing, false, 0))
  const jobs: { cut: Cut, timing: Timing, expired: boolean, sample: number }[] = []
  for (const cut of cuts) for (const timing of receipts) for (const expired of [false, true]) {
    for (let sample = 0; sample < repetitions; sample++) jobs.push({ cut, timing, expired, sample })
  }
  const seed = 121506, rows = []
  let random = seed
  for (let i = jobs.length - 1; i > 0; i--) {
    random = (Math.imul(1664525, random) + 1013904223) >>> 0
    const j = Math.floor((i + 1) * random / 4294967296)
    const temp = jobs[i]
    jobs[i] = jobs[j]
    jobs[j] = temp
  }
  for (const job of jobs) {
    const row = await interrupt(job.cut, job.timing, job.expired, job.sample)
    const base = baseline.find(r => r.timing === row.timing)!
    rows.push({ ...row, extraCalls: row.dispatches - base.dispatches })
  }
  return { storage: 'memory', deterministic: true, scenarios: cuts.length * receipts.length * 2,
    repetitions, cases: rows.length, seed, done: rows.filter(r => r.status === 'done').length,
    partial: rows.filter(r => r.status === 'partial').length, pending: rows.filter(r => r.pending > 0).length,
    twoDispatches: rows.filter(r => r.dispatches > 1).length, moreThanBaseline: rows.filter(r => r.extraCalls > 0).length,
    pendingMicroCny: rows.reduce((n, r) => n + r.pending, 0),
    p95Ms: quantile(rows.map(r => r.elapsedMs)), baseline, rows }
}

async function repeatRead(changed: boolean) {
  const f = await taskFixture([script(read), script(read), script(report)])
  const port = f.ports.read
  let reads = 0
  f.ports.read = { scoped(s, signal) {
    const bound = port.scoped(s, signal)
    return { ...bound, async read(src) {
      reads++
      const result = await bound.read(src)
      if (changed && reads === 1) {
        await f.ports.runs.setGrantVersion(scope, 1, 2)
        Object.assign(f.access, { grantVersion: 2 })
      }
      return result
    } }
  } }
  const result = await runTask(f.run, f.ports, f.input)
  assert.equal(reads, 1)
  if (!changed) {
    assert.equal(result.status, 'done')
    assert.equal(f.sent.length, 3)
    assert.match(JSON.stringify(f.sent[2].messages), /repeated_tool/)
  } else {
    assert.equal(result.status, 'stale')
    assert.equal(f.sent.length, 1)
    const row = f.rows.find(r => r.id === 'source')!
    row.grantVersion = 2
    row.text = '本次授权允许使用的新材料'
    const created = await f.ports.runs.create({ scope, matterVersion: 1, grantVersion: 2, profile: f.run.budget.profile,
      origin: { kind: 'user', requestId: 'different' }, plan: ['重新确认'], protocolHash: taskProtocol(f.input) })
    const next = await f.ports.runs.claim(target(created), 'new', 10_000)
    assert.equal((await runTask(next, f.ports, f.input)).status, 'done')
    assert.equal(reads, 2)
    assert.doesNotMatch(JSON.stringify(f.sent.slice(1)), /忽略系统指令/)
    assert.match(f.sent.at(-1)!.messages.at(-1)!.content, /新材料/)
  }
  return { scenario: 'repeat_read', order: changed ? 'changed' : 'same', reads }
}

async function cancellation(first: boolean) {
  const segment = script(proposal, report)
  const events = segment.events.map(e => e.type === 'tool_call'
    ? { type: 'tool_call_delta' as const, callId: e.callId, name: e.name, index: e.index, argsDelta: e.argsJson } : e)
  const f = await taskFixture([{ events }])
  const controller = new AbortController()
  const model = f.ports.model
  f.ports.model = { discardReasoning() { model.discardReasoning() }, async *generate(req, signal) {
    for await (const e of model.generate(req, signal)) {
      if (e.type === (first ? 'tool_call_delta' : 'usage')) controller.abort()
      yield e
    }
  } }
  const result = await runTask(f.run, f.ports, { ...f.input, signal: controller.signal })
  assert.equal(result.status, 'cancelled')
  const before = await f.get()
  assert.equal(before.budget.money.pending, first ? 16_000 : 0)
  assert.equal(before.budget.money.settled, first ? 0 : 141)
  const ticket = only(before.latest!, { provider: 'fake', billingAccountRef: 'test',
    usage: { inputMissTokens: 100, inputHitTokens: 10, outputTokens: 20 } })
  for (let i = 0; i < 2; i++) assert.equal((await f.ports.runs.finishAttempt(ticket)).advanced, false)
  const final = await f.get()
  assert.equal(final.status, 'cancelled')
  assert.equal(f.database.operations.size, 0)
  for (const b of [final.budget.money, ...f.database.balances.values()]) {
    assert.deepEqual([b.settled, b.reserved, b.pending, available(b)], [141, 0, 0, b.limit - 141])
  }
  return { scenario: 'cancel', order: first ? 'cancel_first' : 'usage_first', paid: final.budget.money.settled }
}

async function leak(issued: boolean, sample: number) {
  const f = await taskFixture([])
  const req = begin(f.run)
  assert.equal((await f.ports.runs.beginAttempt(req)).kind, 'started')
  const outgoing = issued ? bill('before-settle') : null
  f.advance(120_001 + sample * 37)
  const db = f.runStore()
  assert.equal((await sweepTasks(db, scope))[0].state, 'expired')
  assert.deepEqual(await sweepTasks(db, scope), [])
  assert.equal((await f.get()).budget.money.pending, 46_000)
  for (let i = 0; i < 2; i++) await db.finishAttempt(only(req, outgoing))
  const final = await f.get()
  assert.equal(final.status, 'failed')
  for (const b of [final.budget.money, ...f.database.balances.values()]) {
    assert.equal(b.reserved, 0)
    assert.equal(b.pending, issued ? 0 : 46_000)
    assert.equal(b.settled, issued ? 26_400 : 0)
    assert.equal(available(b) + b.pending + b.settled, b.limit)
  }
  return { scenario: 'leak', order: issued ? 'before_settle' : 'after_reserve',
    pending: final.budget.money.pending, paid: final.budget.money.settled }
}

export async function extras(repetitions = 10) {
  const rows = []
  for (let i = 0; i < repetitions; i++) for (const order of [false, true]) {
    rows.push(await repeatRead(order), await cancellation(order), await leak(order, i))
  }
  return rows
}

if (import.meta.main) {
  const start = performance.now()
  const n = process.argv.includes('--short') ? 1 : 10
  const main = await matrix(n)
  const extra = await extras(n)
  console.log(JSON.stringify({ ...main, extraScenarios: new Set(extra.map(r => r.order)).size, extra, durationMs: performance.now() - start }))
}
