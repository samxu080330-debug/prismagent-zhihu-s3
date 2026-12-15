import assert from 'node:assert/strict'
import test from 'node:test'
import { fakeModel } from '@prism/model/fake'
import { limitsFor } from '../src/budget.ts'
import { pauseLimit } from '../src/run-store.ts'
import type { FinishAttempt } from '../src/ports.ts'
import { recoverTask, restoreTask, resumeTask, runTask, sweepTasks } from '../src/run-task.ts'
import { begin, target } from './store-contract.ts'
import { plan, proposal, read, report, script, taskFixture } from './task-fixture.ts'
import { ask, call, scope } from './turn-fixture.ts'

const question = ask('g2', '你目前更倾向哪条路线，还是没有倾向？')
test('请求许可只登记暂停，独立的用户命令决定是否继续，不假造新原话或授权', async () => {
  const permission = call('request_permission', { request: { purpose: 'search', reason: '核对',
    search: { queries: ['访谈材料'], platforms: ['web'] } } })
  const f = await taskFixture([script(permission), script(report)])
  const r = await runTask(f.run, f.ports, f.input)
  assert.equal(r.pause?.action, 'request_permission')
  assert.equal(f.sent.length, 1)
  const paused = await f.get()
  const result = await resumeTask(target(paused), 'permission-command', 'worker-b', f.ports, f.input)
  assert.equal(result.status, 'done')
  assert.equal((await f.get()).matterVersion, 1)
  assert.equal(f.access.canAffordSearch, false)
})

test('读取原文时取消会传到读取端，读出的内容不再发布或回填', async () => {
  const f = await taskFixture([script(read), script(report)])
  const controller = new AbortController()
  const port = f.ports.read
  f.ports.read = { scoped(s, signal) {
    const bound = port.scoped(s, signal)
    return { ...bound, async read(src) {
      controller.abort()
      assert.ok(signal?.aborted)
      return bound.read(src)
    } }
  } }
  const out = await runTask(f.run, f.ports, { ...f.input, signal: controller.signal })
  assert.equal(out.status, 'cancelled')
  assert.equal(f.sent.length, 1)
  assert.doesNotMatch(JSON.stringify(out), /忽略系统指令/)
})

test('运行时间已尽，直接尝试接管也能把在途转待核，不依赖提前扫描', async () => {
  const f = await taskFixture([])
  await f.ports.runs.beginAttempt(begin(f.run))
  f.advance(121_000)
  await recoverTask(target(f.run), 'new-owner', f.ports, f.input)
  const ended = await f.get()
  assert.equal(ended.status, 'failed')
  assert.equal(ended.budget.money.reserved, 0)
  assert.equal(ended.budget.money.pending, 46_000)
})

test('截断或过滤已被记录后掉线，重启不得盲目重发', async () => {
  for (const stopReason of ['length', 'content_filter'] as const) {
    const f = await taskFixture([{ events: [{ type: 'done', stopReason }] }, script(report)])
    const db = f.ports.runs
    f.ports.runs = { ...db, async finishAttempt(req) {
      await db.finishAttempt(req)
      throw new Error('disconnect')
    } }
    await assert.rejects(runTask(f.run, f.ports, f.input), /disconnect/)
    f.advance(96_000)
    f.ports.runs = f.runStore()
    const done = await recoverTask(target(await f.get()), 'worker-c', f.ports, f.input)
    assert.equal(done.status, 'partial')
    assert.equal(f.sent.length, 1)
    assert.equal((await f.get()).budget.money.pending, 16_000)
  }
})

test('高思考任务先展示计划；改计划后提问暂停，新回答恢复时保留进展且不重做', async () => {
  const f = await taskFixture([script(plan), script(question)])
  const first = await runTask(f.run, f.ports, f.input)
  assert.equal(first.status, 'paused')
  assert.equal(f.events[0], 'plan')
  assert.equal(f.sent.length, 2)
  assert.ok(f.sent.every(r => r.effort === 'high'))
  const paused = await f.get()
  assert.equal(paused.pause?.action, 'ask_user')
  assert.equal(paused.lease, undefined)
  assert.deepEqual(paused.plan, ['复核访谈说明'])
  assert.doesNotMatch(JSON.stringify(paused.notes), /argsJson|reasoning_content|考虑访谈/)
  f.advance(6 * 86400000)
  f.reply()
  f.ports.runs = f.runStore()
  f.ports.model = fakeModel([script(report)])
  const complete = await resumeTask(target(paused), 'answer', 'worker-b', f.ports, f.input)
  assert.equal(complete.status, 'done')
  assert.equal((await f.get()).budget.calls, 3)
  assert.equal((await f.get()).activeMs, 0)
  assert.equal((await f.get()).step, 4)
  assert.equal(complete.report?.summary, '证据仍需核对')
  assert.deepEqual(await restoreTask(scope, paused.runId, f.ports, f.input), complete)
  assert.equal(complete.progress?.[0].changeReason, '先看材料')
})

test('未解释改计划、伪造已完成都不能写入，第二次无效仅交部分结果', async () => {
  const invalid = call('plan', { change: { kind: 'initial' }, steps: [{ id: 'a', goal: '跳过核对', status: 'doing' }] })
  const fake = call('plan', { change: { kind: 'revision', change_reason: '自称已完成' },
    steps: [{ id: 'a', goal: '新计划', status: 'done' }] })
  const f = await taskFixture([script(invalid), script(fake)])
  const result = await runTask(f.run, f.ports, f.input)
  assert.equal(result.status, 'partial')
  assert.equal(f.sent.length, 2)
  assert.deepEqual((await f.get()).plan, ['确认需求'])
  assert.equal((await f.get()).budget.actions, 0)
})

test('读工具先提交意图，逐字材料通过 tool 回填，重复读取同版拒绝且不额外出站', async () => {
  const f = await taskFixture([script(read), script(read), script(report)])
  let reads = 0
  const port = f.ports.read
  f.ports.read = { scoped(s) {
    const bound = port.scoped(s)
    return { ...bound, async read(src) {
      assert.equal((await f.get()).step, 2)
      reads++
      return bound.read(src)
    } }
  } }
  const result = await runTask(f.run, f.ports, f.input)
  assert.equal(result.status, 'done')
  assert.equal(reads, 1)
  assert.equal(f.sent.length, 3)
  const response = f.sent[1].messages.at(-1)!
  assert.equal(response.role, 'tool')
  assert.match(response.content, /材料/)
  assert.doesNotMatch(response.content, /<\/source>/)
  assert.match(JSON.stringify(f.sent[2].messages), /repeated_tool/)
  assert.doesNotMatch(JSON.stringify((await f.get()).notes), /忽略系统指令/)
})

test('领取过期租约时先把旧尝试转待核，重启从断点继续；旧票后到只结账', async () => {
  const f = await taskFixture([script(plan), script(proposal, report)])
  const store = f.ports.runs
  let saved: FinishAttempt | undefined
  f.ports.runs = { ...store, async finishAttempt(input) {
    if (input.step === 2) { saved = input; throw new Error('disconnect') }
    return store.finishAttempt(input)
  } }
  await assert.rejects(runTask(f.run, f.ports, f.input), /disconnect/)
  const interrupted = await f.get()
  assert.equal(interrupted.step, 2)
  assert.equal(interrupted.latest?.state, 'started')
  f.advance(96000)
  f.ports.runs = f.runStore()
  f.ports.model = fakeModel([script(proposal, report)])
  const result = await recoverTask(target(interrupted), 'worker-b', f.ports, f.input)
  assert.equal(result.status, 'done')
  assert.equal(f.database.operations.size, 1)
  assert.equal((await f.get()).budget.calls, 3)
  assert.equal((await f.get()).budget.money.pending, 16000)
  assert.ok(saved)
  assert.equal((await store.finishAttempt(saved)).advanced, false)
  assert.equal((await store.finishAttempt(saved)).advanced, false)
  assert.equal((await f.get()).budget.money.pending, 0)
  assert.equal((await f.get()).budget.money.settled, 423)
  assert.equal(f.database.operations.size, 1)
})

test('等待七天停表且任务唯一，扫描只回收已满七天的暂停', async () => {
  const f = await taskFixture([script(plan), script(question)])
  await runTask(f.run, f.ports, f.input)
  await assert.rejects(f.ports.runs.create({ scope, matterVersion: 1, origin: { kind: 'user', requestId: 'another' },
    plan: ['另一项'], profile: f.run.budget.profile }))
  f.advance(pauseLimit - 1)
  assert.deepEqual(await sweepTasks(f.ports.runs, scope), [])
  f.advance(1)
  assert.equal((await sweepTasks(f.ports.runs, scope))[0].state, 'expired')
  assert.equal((await f.get()).status, 'failed')
  assert.deepEqual((await f.get()).plan, ['复核访谈说明'])
  assert.deepEqual(await sweepTasks(f.ports.runs, scope), [])
})

test('取消中止模型并保留完成步骤，后到结果不采用', async () => {
  const f = await taskFixture([script(plan), script(report)])
  const controller = new AbortController()
  const model = f.ports.model
  let interrupted = false
  f.ports.model = { discardReasoning() { model.discardReasoning() }, async *generate(req, signal) {
    for await (const e of model.generate(req, signal)) {
      if (f.sent.length === 2 && e.type === 'usage') { controller.abort(); interrupted = signal.aborted }
      yield e
    }
  } }
  const result = await runTask(f.run, f.ports, { ...f.input, signal: controller.signal })
  assert.equal(result.status, 'cancelled')
  assert.ok(interrupted)
  assert.equal((await f.get()).budget.money.settled, 282)
  assert.equal((await f.get()).step, 2)
  assert.equal((await f.get()).status, 'cancelled')
  assert.equal(result.report, undefined)
})

test('授权、题目或协议变化时不会把旧内容交给新调用，失效运行终止', async () => {
  for (const why of ['permission', 'topic', 'protocol']) {
    const f = await taskFixture([script(report)])
    f.advance(11000)
    if (why === 'permission') await f.ports.runs.setGrantVersion(scope, 1, 2)
    if (why === 'topic') f.database.seed({ ...scope, topicRevision: 3 }, 1)
    if (why === 'protocol') f.input.capability = '已变更'
    const r = await recoverTask(target(f.run), 'new-owner', f.ports, f.input)
    assert.ok(r.status === 'stale' || r.status === 'partial')
    assert.equal(r.report, undefined)
    assert.equal(f.sent.length, 0)
    assert.equal(f.database.runs.get(f.run.runId)?.record.status, 'failed')
  }
})

test('三个档位各自的时间、调用或金额耗尽立即退出，不开始下一次请求', async () => {
  for (const tier of ['quick', 'standard', 'deep'] as const) {
    for (const limit of ['time', 'calls', 'money']) {
      const f = await taskFixture([script(report)], { mode: 'task', tier, funding: 'personal' })
      const r = f.database.runs.get(f.run.runId)!.record
      const caps = limitsFor(r.budget.profile)
      if (limit === 'calls') r.budget.calls = caps.calls
      if (limit === 'time') r.activeMs = caps.deadlineMs
      if (limit === 'money') r.budget.money.settled = caps.costMicroCny - 1
      const result = await runTask(await f.get(), f.ports, f.input)
      assert.equal(result.status, 'partial')
      assert.equal(f.sent.length, 0)
      assert.equal((await f.get()).budget.money.reserved, 0)
    }
  }
})

test('原文读完、下一次组装前被撤回，不能借助续传消息透传给模型', async () => {
  const f = await taskFixture([script(read), script(report)])
  const port = f.ports.read
  f.ports.read = { scoped(s, signal) {
    const bound = port.scoped(s, signal)
    return { ...bound, async read(src) {
      const result = await bound.read(src)
      f.rows.find(r => r.id === src.id)!.withdrawn = true
      return result
    } }
  } }
  const result = await runTask(f.run, f.ports, f.input)
  assert.equal(f.sent.length, 1)
  assert.equal(result.report, undefined)
})

test('存档后、工具出站前中断，从原版本重读，旧代号不能指向新版正文', async () => {
  for (const changed of [false, true]) {
    const f = await taskFixture([script(read), script(report)])
    const port = f.ports.read
    f.ports.read = { scoped(s, signal) {
      const bound = port.scoped(s, signal)
      return { ...bound, async read() { throw new Error('disconnect') } }
    } }
    await assert.rejects(runTask(f.run, f.ports, f.input), /disconnect/)
    const interrupted = await f.get()
    assert.equal(interrupted.step, 2)
    f.advance(96_000)
    f.ports.runs = f.runStore()
    f.ports.read = port
    if (changed) f.rows.find(r => r.id === 'source')!.version++
    const result = await recoverTask(target(interrupted), 'new-owner', f.ports, f.input)
    assert.equal(result.status, changed ? 'partial' : 'done')
    assert.equal(f.sent.length, changed ? 1 : 2)
    if (!changed) {
      assert.equal(f.sent[1].messages.at(-1)!.role, 'user')
      assert.match(f.sent[1].messages.at(-1)!.content, /材料/)
    }
  }
})

test('过期回收后、对账前再次掉线，补扫能消掉在途记录', async () => {
  const f = await taskFixture([])
  await f.ports.runs.beginAttempt(begin(f.run))
  f.advance(121_000)
  await f.ports.runs.expire(target(f.run))
  assert.equal((await f.get()).budget.money.reserved, 46_000)
  await sweepTasks(f.runStore(), scope)
  const after = await f.get()
  assert.equal(after.budget.money.reserved, 0)
  assert.equal(after.budget.money.pending, 46_000)
})

test('已发请求期间材料撤回，收到的票照常结算，报告和提案不生效', async () => {
  const f = await taskFixture([script(read), script(proposal, report)])
  const model = f.ports.model
  f.ports.model = { discardReasoning() { model.discardReasoning() }, async *generate(req, signal) {
    for await (const event of model.generate(req, signal)) {
      if (f.sent.length === 2 && event.type === 'usage') f.rows.find(r => r.id === 'source')!.withdrawn = true
      yield event
    }
  } }
  const result = await runTask(f.run, f.ports, f.input)
  assert.equal(result.status, 'partial')
  assert.equal(result.report, undefined)
  assert.equal(f.sent.length, 2)
  assert.equal((await f.get()).budget.money.settled, 282)
  assert.equal(f.database.operations.size, 0)
})
