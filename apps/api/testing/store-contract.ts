import assert from 'node:assert/strict'
import { sweepTasks } from '@prism/agent-core'
import { test, type TestContext } from 'node:test'
import type {
  AttemptKey, BeginAttempt, FinishAttempt, ModelCall, Receipt, RunRecord, RunTarget, Scope, StepUpdate, WriteGuard,
} from '@prism/agent-core/ports'
import type { RecoverableRunStore, StoreOptions } from '@prism/agent-core/run-store'

export const startMs = Date.parse('2026-12-15T15:59:55Z')
export const firstMessage = { id: 'first', version: 1, text: '📋周六只有半天' }
export const call: ModelCall = {
  provider: 'fake', billingAccountRef: 'team', inputLimit: 13_000, inputTokens: 12_000, maxTokens: 2_500,
  quote: { version: '1', period: 'peak', miss: 200, hit: 4, output: 800 },
}
export const bill = (id?: string, model = call): Receipt => ({
  provider: model.provider, billingAccountRef: model.billingAccountRef,
  ...(id !== undefined && { providerRequestId: id }),
  usage: { inputMissTokens: 3_000, inputHitTokens: 10_000, outputTokens: 2_500 },
})
export const plan: StepUpdate = {
  actions: [{ kind: 'plan', payload: { steps: [{ id: '1', goal: '比较校区', status: 'doing' }], change_reason: '先看距离' } }],
  notes: [{ callId: 'a', text: '计划已更新' }], next: { status: 'running' },
}
export const op = {
  op: 'add_note', text: '只有半天', source: { id: 'first', version: 1, start: 4, end: 8, quote: '只有半天' },
  effects: [{ part: 'content', mode: 'direct' }],
}
export const report: StepUpdate = {
  actions: [{ kind: 'propose', ops: [op] }, { kind: 'report', payload: { summary: '有两条路线', findings: [], open_questions: [] } }],
  notes: [{ callId: 'b', text: '已完成' }], next: { status: 'done' },
}
const pause = {
  action: 'ask_user', payload: { question: '哪天截止？', why: '比较校区', fills: 'deadline', options: [], multi: false },
} as const
const paused: StepUpdate = {
  actions: [{ kind: pause.action, payload: pause.payload }],
  notes: [{ callId: 'p', text: '待回复' }], next: { status: 'paused', pause },
}

export const target = (r: RunRecord): RunTarget => ({ runId: r.runId, scope: r.scope, expectedVersion: r.version })
export const guard = (r: RunRecord): WriteGuard => ({
  ...target(r), owner: r.lease!.owner, generation: r.lease!.generation,
  matterVersion: r.matterVersion, grantVersion: r.grantVersion,
})
export function begin(r: RunRecord, attempt: 1 | 2 = 1, model = call): BeginAttempt {
  const { runId, ...rest } = guard(r)
  return { runId, step: r.step, attempt, guard: rest, call: model }
}
export const key = (r: AttemptKey): AttemptKey => ({ runId: r.runId, step: r.step, attempt: r.attempt })
export const commit = (b: BeginAttempt, receipt: Receipt | null, update = plan): FinishAttempt =>
  ({ ...key(b), guard: b.guard, receipt, kind: 'commit', update })
export const only = (b: AttemptKey, receipt: Receipt | null): FinishAttempt =>
  ({ ...key(b), receipt, kind: 'charge_only', reason: 'reconcile' })
export const input = (scope: Scope, requestId = 'task') => ({
  scope, matterVersion: 1, origin: { kind: 'user', requestId }, grantVersion: 0,
  plan: ['核对条件'], profile: { mode: 'task', tier: 'quick', funding: 'team' },
} as const)
export async function start(store: RecoverableRunStore, scope: Scope, request = 'task', ttl = 60_000) {
  const created = await store.create(input(scope, request))
  return store.claim(target(created), 'worker-a', ttl)
}
export interface Fixture {
  left: RecoverableRunStore
  peer: RecoverableRunStore // 同一访客的另一条连接
  other: RecoverableRunStore // 另一位访客
  a: Scope
  b: Scope
  advance(ms: number): void
  dailyHolds(): Promise<number[][]>
  restart(): Promise<RecoverableRunStore>
  edit(topic: number): Promise<void>
  reply(): Promise<void>
}
type Setup = (t: TestContext, options?: StoreOptions) => Promise<Fixture>

export function storeContract(name: string, setup: Setup) {
  const check = (title: string, fn: (t: TestContext) => Promise<void>) => test(name + ' · ' + title, fn)

  for (const interrupted of [false, true]) check('对话预留后失联，跨日超时转待核，迟到票只结算' +
    (interrupted ? '（回收后再次断线）' : ''), async t => {
    const { left, a, restart, advance, dailyHolds } = await setup(t)
    const created = await left.create({ ...input(a, 'chat'), plan: [], profile: { mode: 'chat', funding: 'team' } })
    const run = await left.claim(target(created), 'chat-worker', interrupted ? 60_000 : 1000)
    const req = begin(run, 1, { ...call, inputTokens: 200, inputLimit: 8000, maxTokens: 2000 })
    assert.equal((await left.beginAttempt(req)).kind, 'started')
    advance(19_999)
    assert.deepEqual(await sweepTasks(left, a), [])
    assert.equal((await left.get(a, run.runId)).budget.money.reserved, 32_000)
    advance(1)
    if (interrupted) await left.expire(target(run))
    const fresh = await restart()
    const swept = await sweepTasks(fresh, a)
    assert.deepEqual(swept.map(x => x.state), interrupted ? [] : ['expired'])
    const ended = await fresh.get(a, run.runId)
    assert.equal(ended.status, 'failed')
    assert.equal(ended.lease, undefined)
    assert.equal(ended.budget.money.reserved, 0)
    assert.equal(ended.budget.money.pending, 32_000)
    assert.deepEqual(await dailyHolds(), [[0, 32_000, 0], [0, 32_000, 0]])
    assert.deepEqual((await fresh.unsettled(a)).map(x => x.state), ['pending'])
    assert.deepEqual(await sweepTasks(fresh, a), [])
    const receipt = { ...bill(run.runId), usage: { inputMissTokens: 100, inputHitTokens: 0, outputTokens: 10 } }
    assert.equal((await fresh.finishAttempt(only(req, receipt))).advanced, false)
    assert.equal((await fresh.finishAttempt(only(req, receipt))).advanced, false)
    const paid = await fresh.get(a, run.runId)
    assert.equal(paid.status, 'failed')
    assert.equal(paid.budget.money.pending, 0)
    assert.equal(paid.budget.money.settled, 280)
    assert.deepEqual(await dailyHolds(), [[0, 0, 280], [0, 0, 280]])
    assert.deepEqual(await fresh.unsettled(a), [])
  })

  check('禁止重试的业务裁定经过断线、补票和转手仍有效', async t => {
    const { left, a, restart, advance } = await setup(t)
    const r = await start(left, a)
    const req = begin(r)
    await left.beginAttempt(req)
    await left.finishAttempt({ ...key(req), kind: 'charge_only', receipt: null, reason: 'failed', retry: 'stop' })
    const db = await restart()
    await db.finishAttempt(only(req, bill()))
    advance(61_000)
    const current = await db.claim(target(r), 'replacement', 10_000)
    assert.equal(current.latest?.retry, 'stop')
    assert.equal(current.latest?.state, 'settled')
    assert.equal((await db.beginAttempt(begin(current, 2))).kind, 'denied')
  })

  check('退避截止时刻按存储端时间记账，重启后同一时刻才允许第二次尝试', async t => {
    const { left, a, restart, advance } = await setup(t)
    const r = await start(left, a)
    const req = begin(r)
    await left.beginAttempt(req)
    await left.finishAttempt({ ...key(req), kind: 'charge_only', receipt: bill(), reason: 'failed',
      retry: { delayMs: 65_000 } })
    const db = await restart()
    advance(64_999)
    const current = await db.claim(target(r), 'replacement', 10_000)
    assert.deepEqual(current.latest?.retry, { atMs: startMs + 65_000 })
    assert.equal((await db.beginAttempt(begin(current, 2))).kind, 'denied')
    advance(1)
    assert.equal((await db.beginAttempt(begin(current, 2))).kind, 'started')
  })

  check('恢复只能消费原暂停之后紧接着新增的同题用户答复，重复唤醒不升代次', async t => {
    const { left, peer, a, reply } = await setup(t)
    const r = await start(left, a)
    const req = begin(r)
    await left.beginAttempt(req)
    const p = (await left.finishAttempt(commit(req, bill(), paused))).run!
    await reply()
    await assert.rejects(left.resume(target(p), 'bad', 'owner', 5000, 'first'))
    const next = await left.resume(target(p), 'continue', 'owner', 5000, 'reply')
    assert.equal(next.matterVersion, 2)
    assert.deepEqual(next.notes, paused.notes)
    assert.equal((await peer.resume(target(p), 'continue', 'owner', 5000, 'reply')).lease?.generation, next.lease?.generation)
    await assert.rejects(peer.resume(target(p), 'continue', 'owner', 5000, 'first'))
  })

  check('换题后可以终止旧任务，不能取回旧内容或错把编辑当作答复', async t => {
    const { left, a, edit } = await setup(t)
    const r = await start(left, a)
    const req = begin(r)
    await left.beginAttempt(req)
    const p = (await left.finishAttempt(commit(req, bill(), paused))).run!
    await edit(2)
    await assert.rejects(left.resume(target(p), 'wake', 'owner', 5000, 'first'))
    const old = await left.expire(target(p))
    assert.deepEqual([old.status, old.notes, old.plan, old.pause], ['failed', [], [], undefined])
  })

  check('运行请求按本人幂等，异参冲突，与活跃指针一起锁定', async t => {
    const { a, left, peer, other } = await setup(t)
    const [one, two] = await Promise.all([left.create(input(a)), peer.create(input(a))])
    assert.equal(one.runId, two.runId)
    await assert.rejects(peer.create({ ...input(a), plan: ['另一个目标'] }))
    await assert.rejects(left.create(input(a, 'second')))
    await assert.rejects(other.get(a, one.runId))
    await assert.rejects(left.get({ ...a, topicRevision: 2 }, one.runId))
    const chat = await left.create({ ...input(a, 'chat'), profile: { mode: 'chat', funding: 'team' }, plan: [] })
    assert.notEqual(chat.runId, one.runId)
    await left.cancel(target(one))
    assert.notEqual((await left.create(input(a, 'second'))).runId, one.runId)
  })

  check('预留、幂等派发、计划与步骤落盘，双收尾只推进一次', async t => {
    const { left, peer, a } = await setup(t)
    const run = await start(left, a)
    const first = begin(run)
    const arrivals = await Promise.all([left.beginAttempt(first), peer.beginAttempt(first)])
    assert.deepEqual(arrivals.map(r => r.kind).sort(), ['replay', 'started'])
    assert.deepEqual(await left.beginAttempt({ ...first, call: { ...call, maxTokens: 10 } }),
      { kind: 'denied', reason: 'conflict' })
    const snapshot = await peer.get(a, run.runId)
    assert.equal(snapshot.budget.calls, 1)
    assert.equal(snapshot.budget.money.reserved, 46_000)
    const results = await Promise.all([left.finishAttempt(commit(first, bill())), peer.finishAttempt(commit(first, bill()))])
    assert.equal(results.filter(r => r.advanced).length, 1)
    const next = await left.get(a, run.runId)
    assert.deepEqual([next.step, next.version, next.latest], [2, run.version + 1, null])
    assert.deepEqual(next.plan, ['比较校区'])
    assert.equal(next.budget.money.settled, 26_400)
    assert.deepEqual(next.notes, plan.notes)
    assert.equal((await left.beginAttempt(first)).kind, 'denied')
    const final = begin(next)
    assert.equal((await left.beginAttempt(final)).kind, 'started')
    assert.ok((await left.finishAttempt(commit(final, bill(), report))).advanced)
    const done = await peer.get(a, run.runId)
    assert.deepEqual([done.status, done.matterVersion, done.budget.actions, done.lease], ['done', 2, 3, undefined])
    assert.deepEqual(done.notes, [...plan.notes, ...report.notes])
    assert.equal((await peer.finishAttempt(commit(final, bill(), report))).advanced, false)
    assert.equal((await left.get(a, run.runId)).matterVersion, 2)
  })

  for (const layer of ['team', 'user'] as const) check('两条独立连接同时争最后一笔' + layer + '日额', async t => {
    const { left, peer, other, a, b } = await setup(t, layer === 'team' ? { teamLimit: 46_000 } : { userLimit: 46_000 })
    const right = layer === 'team' ? other : peer
    const second = layer === 'team' ? b : { ...a, matterId: 'second' }
    const [x, y] = await Promise.all([start(left, a), start(right, second, 'second')])
    const rows = await Promise.all([left.beginAttempt(begin(x)), right.beginAttempt(begin(y))])
    assert.equal(rows.filter(r => r.kind === 'started').length, 1)
    assert.deepEqual(rows.find(r => r.kind === 'denied'), { kind: 'denied', reason: layer })
    const runs = await Promise.all([left.get(a, x.runId), right.get(second, y.runId)])
    assert.deepEqual(runs.map(r => r.budget.calls).sort(), [0, 1])
    assert.deepEqual(runs.map(r => r.budget.money.reserved).sort(), [0, 46_000])
  })

  check('个人自费跳过团队额度，单次运行余额不因跨日而重置', async t => {
    const { left, a, advance } = await setup(t, { teamLimit: 0 })
    const item = await left.create({ ...input(a), profile: { mode: 'task', tier: 'quick', funding: 'personal' } })
    const run = await left.claim(target(item), 'w', 60_000)
    const first = begin(run)
    assert.equal((await left.beginAttempt(first)).kind, 'started')
    const settled = await left.finishAttempt(commit(first, bill()))
    advance(6_000)
    const expensive = begin(settled.run!, 1, { ...call, inputLimit: 130_000 })
    assert.deepEqual(await left.beginAttempt(expensive), { kind: 'denied', reason: 'run' })
  })

  check('迟到票按原日从待核结算一次，跨日用新日账，异值冻结且保留首票', async t => {
    const { left, peer, a, advance } = await setup(t, { userLimit: 46_000 })
    const run = await start(left, a)
    const one = begin(run)
    const begun = await left.beginAttempt(one)
    assert.equal(begun.kind, 'started')
    assert.equal(begun.charge.day, '2026-12-15')
    const missing = await left.finishAttempt(only(one, null))
    assert.equal(missing.charge.state, 'pending')
    assert.deepEqual((await left.get(a, run.runId)).budget.money, { limit: 300_000, settled: 0, pending: 46_000, reserved: 0 })
    assert.deepEqual(await peer.beginAttempt(begin(run, 2)), { kind: 'denied', reason: 'user' })
    advance(6_000)
    const two = await left.beginAttempt(begin(run, 2))
    assert.equal(two.kind, 'started')
    assert.equal(two.charge.day, '2026-12-16')
    const receipt = bill(run.runId)
    const results = await Promise.all([left.finishAttempt(commit(one, receipt, report)), peer.finishAttempt(only(one, receipt))])
    assert.ok(results.every(e => e.charge.state === 'settled' && !e.advanced))
    const check = await left.get(a, run.runId)
    assert.deepEqual(check.budget.money, { limit: 300_000, settled: 26_400, pending: 0, reserved: 46_000 })
    assert.equal(check.latest?.attempt, 2)
    assert.equal(check.matterVersion, 1)
    const conflict = await peer.finishAttempt(only(one, { ...receipt, usage: { ...receipt.usage, outputTokens: 1 } }))
    assert.equal(conflict.charge.state, 'frozen')
    assert.deepEqual(conflict.charge.receipt, receipt)
    assert.ok((await left.get(a, run.runId)).budget.frozen)
  })

  check('过期租约不能续租、派发或提交，双领取只一方成功，新代次也不能冒用旧结果', async t => {
    const { left, peer, a, advance } = await setup(t)
    const run = await start(left, a, 'a', 1_000)
    const first = begin(run)
    await left.beginAttempt(first)
    advance(1_000)
    await assert.rejects(left.renew(guard(run), 30_000))
    await assert.rejects(left.finish(guard(run), 'done', { callId: 'late', text: '不能发布' }))
    assert.equal((await peer.beginAttempt(first)).kind, 'denied')
    assert.deepEqual(await peer.recoverable(a), [target(run)])
    const claims = await Promise.allSettled([left.claim(target(run), 'worker-b', 3_000), peer.claim(target(run), 'worker-c', 3_000)])
    assert.equal(claims.filter(x => x.status === 'fulfilled').length, 1)
    const next = await peer.get(a, run.runId)
    assert.equal(next.lease?.generation, 2)
    const stale = await peer.finishAttempt(commit(begin(next), bill(), report))
    assert.equal(stale.advanced, false)
    assert.equal(stale.charge.state, 'settled')
    const current = await left.get(a, run.runId)
    assert.deepEqual([current.budget.actions, current.step, current.matterVersion], [0, 1, 1])
    assert.equal((await peer.beginAttempt(begin(next, 2))).kind, 'started')
    const newer = await peer.finishAttempt(commit(begin(next, 2), bill(), report))
    assert.equal(newer.advanced, true)
    assert.equal(newer.run?.budget.money.settled, 52_800)
  })

  check('重建连接后能找回 started 和 pending，非本人不能对账或查看', async t => {
    const { left, a, other, b, restart } = await setup(t)
    const run = await start(left, a)
    const first = begin(run)
    await left.beginAttempt(first)
    await assert.rejects(other.finishAttempt(only(first, bill())))
    await assert.rejects(other.unsettled(a))
    assert.deepEqual(await other.unsettled(b), [])
    const fresh = await restart()
    const [unfinished] = await fresh.unsettled(a)
    assert.deepEqual(key(unfinished), key(first))
    assert.equal(unfinished.state, 'started')
    assert.deepEqual((await fresh.get(a, run.runId)).latest, unfinished)
    await fresh.finishAttempt(only(first, null))
    assert.equal((await fresh.unsettled(a))[0].state, 'pending')
    await fresh.finishAttempt(only(first, bill()))
    assert.deepEqual(await fresh.unsettled(a), [])
  })

  check('取消、撤权、事项改版和换题时迟到票只结账', async t => {
    for (const mode of ['cancel', 'grant', 'version', 'topic']) {
      const { left, a, edit } = await setup(t)
      const run = await start(left, a)
      const first = begin(run)
      assert.equal((await left.beginAttempt(first)).kind, 'started')
      if (mode === 'cancel') await left.cancel(target(run))
      if (mode === 'grant') await left.setGrantVersion(a, 0, 1)
      if (mode === 'version' || mode === 'topic') await edit(mode === 'topic' ? 2 : 1)
      const late = await left.finishAttempt(commit(first, bill(), report))
      assert.equal(late.charge.state, 'settled')
      assert.equal(late.advanced, false)
      assert.equal(late.run, undefined)
      if (mode === 'topic') await assert.rejects(left.get(a, run.runId))
      else {
        const updated = await left.get(a, run.runId)
        assert.deepEqual([updated.budget.money.settled, updated.budget.actions, updated.notes.length], [26_400, 0, 0])
      }
    }
  })

  check('请求号由供应商和账号共同划分，真正撞号时只保留第一笔扣款', async t => {
    const { left, a } = await setup(t)
    let run = await start(left, a)
    for (const model of [call, { ...call, provider: 'different' }, { ...call, billingAccountRef: 'second' }]) {
      const input = begin(run, 1, model)
      assert.equal((await left.beginAttempt(input)).kind, 'started')
      const result = await left.finishAttempt(commit(input, bill(run.runId, model)))
      assert.ok(result.advanced)
      run = result.run!
    }
    const duplicate = begin(run)
    await left.beginAttempt(duplicate)
    const result = await left.finishAttempt(commit(duplicate, bill(run.runId)))
    assert.equal(result.charge.state, 'frozen')
    const current = await left.get(a, run.runId)
    assert.equal(current.budget.money.settled, 3 * 26_400)
    assert.equal(current.budget.money.pending, 46_000)
    assert.equal(current.budget.frozen, true)
  })

  check('两位用户同时交回同一供应商票号，跨主体也只能扣一笔', async t => {
    const { left, other, a, b } = await setup(t)
    async function issue(store: RecoverableRunStore, scope: Scope) {
      const record = await store.create({ ...input(scope), profile: { mode: 'task', tier: 'quick', funding: 'personal' } })
      const job = begin(await store.claim(target(record), 'worker', 30_000))
      assert.equal((await store.beginAttempt(job)).kind, 'started')
      return job
    }
    const [one, two] = await Promise.all([issue(left, a), issue(other, b)])
    const receipt = bill(one.runId)
    const results = await Promise.all([left.finishAttempt(commit(one, receipt)), other.finishAttempt(commit(two, receipt))])
    assert.deepEqual(results.map(x => x.charge.state).sort(), ['frozen', 'settled'])
    assert.equal(results.filter(x => x.advanced).length, 1)
    const budgets = await Promise.all([left.get(a, one.runId), other.get(b, two.runId)])
    assert.deepEqual(budgets.map(x => x.budget.money.settled).sort(), [0, 26_400])
    assert.deepEqual(budgets.map(x => x.budget.money.pending).sort(), [0, 46_000])
  })

  check('租约可续期，活动时间含宕机，超时仅结算且可回收', async t => {
    const { left, a, advance, restart } = await setup(t)
    const run = await start(left, a)
    const job = begin(run)
    advance(50_000)
    const renewed = await left.renew(guard(run), 100_000)
    assert.equal(renewed.generation, run.lease!.generation)
    assert.equal(renewed.untilMs, startMs + 150_000)
    advance(11_000)
    assert.equal((await left.beginAttempt(job)).kind, 'started')
    advance(59_000)
    const fresh = await restart()
    assert.deepEqual(await fresh.recoverable(a), [target(run)])
    const result = await fresh.finishAttempt(commit(job, bill(), report))
    assert.deepEqual([result.advanced, result.charge.state], [false, 'settled'])
    const stopped = await fresh.expire(target(run))
    assert.deepEqual([stopped.status, stopped.activeMs, stopped.budget.actions], ['failed', 120_000, 0])
    assert.equal((await fresh.recoverable(a)).length, 0)
  })

  check('对话回执丢失后再补票也不得重发，明确的校验失败才可另试', async t => {
    const { left, a, restart } = await setup(t)
    const model = { ...call, inputTokens: 7_000, inputLimit: 8_000, maxTokens: 2_000 }
    const receipt = { ...bill(), usage: { inputMissTokens: 2_000, inputHitTokens: 4_000, outputTokens: 1_500 } }
    async function chat(store: RecoverableRunStore, requestId: string) {
      const record = await store.create({ ...input(a, requestId), profile: { mode: 'chat', funding: 'team' }, plan: [] })
      return store.claim(target(record), 'worker', 10_000)
    }
    const run = await chat(left, 'missing')
    const job = begin(run, 1, model)
    assert.equal((await left.beginAttempt(job)).kind, 'started')
    await left.finishAttempt(only(job, null))
    assert.equal((await left.beginAttempt(begin(run, 2, model))).kind, 'denied')
    await left.finishAttempt(only(job, receipt))
    const fresh = await restart()
    assert.equal((await fresh.beginAttempt(begin(run, 2, model))).kind, 'denied')
    const retry = await chat(fresh, 'retry')
    const original = begin(retry, 1, model)
    await fresh.beginAttempt(original)
    await fresh.finishAttempt({ ...key(original), receipt, kind: 'charge_only', reason: 'invalid' })
    const second = begin(retry, 2, model)
    assert.equal((await fresh.beginAttempt(second)).kind, 'started')
    const result = await fresh.finishAttempt(commit(second, receipt, {
      actions: [{ kind: 'answer', payload: { text: '收到', cites: [] } }], notes: [], next: { status: 'done' },
    }))
    assert.deepEqual([result.advanced, result.run?.budget.calls], [true, 2])
  })

  check('同批保留无引文的待确认假设与真实疑问 ID，拒绝跨提案改写同一槽', async t => {
    const { left, a } = await setup(t)
    const run = await start(left, a)
    const first = begin(run)
    await left.beginAttempt(first)
    const fact = { op: 'set_fact', slot: 'time', value: '半天', source: op.source, effects: op.effects }
    const duplicate = { ...fact, value: '1天' }
    const invalid = await left.finishAttempt(commit(first, bill(), {
      ...report, actions: [{ kind: 'propose', ops: [fact] }, { kind: 'propose', ops: [duplicate] }, report.actions[1]],
    }))
    assert.deepEqual([invalid.charge.state, invalid.advanced], ['settled', false])
    const retry = begin(run, 2)
    await left.beginAttempt(retry)
    const condition = {
      op: 'add_condition', name: '场地', routes: ['east'], values: ['开放', '关闭'],
      effects: [{ part: 'content', mode: 'confirm' }],
    }
    const gap = {
      op: 'resolve_gap', gap: 'slot:time', status: 'resolved', source: op.source, effects: [{ part: 'gap', mode: 'direct' }],
    }
    const valid = await left.finishAttempt(commit(retry, bill(), {
      ...report, actions: [{ kind: 'propose', ops: [condition, fact, gap] }, report.actions[1]],
    }))
    assert.deepEqual([valid.advanced, valid.run?.matterVersion], [true, 2])
  })

  check('暂停停表并保留任务指针，恢复和取消只成功一个', async t => {
    const { left, peer, a, advance } = await setup(t)
    const run = await start(left, a)
    const first = begin(run)
    await left.beginAttempt(first)
    advance(2_000)
    const waiting = (await left.finishAttempt(commit(first, bill(), paused))).run!
    assert.equal(waiting.status, 'paused')
    assert.equal(waiting.activeMs, 2_000)
    assert.equal(waiting.lease, undefined)
    advance(6 * 86_400_000)
    assert.equal((await peer.get(a, run.runId)).activeMs, 2_000)
    await assert.rejects(left.create(input(a, 'blocked')))
    const races = await Promise.allSettled([peer.cancel(target(waiting)), left.resume(target(waiting), 'continue', 'w', 8_000)])
    assert.equal(races.filter(r => r.status === 'fulfilled').length, 1)
  })

  check('恢复命令幂等且增加代次，暂停满七天不可恢复并回收指针', async t => {
    const { left, a, advance } = await setup(t)
    const run = await start(left, a)
    const first = begin(run)
    await left.beginAttempt(first)
    const pausedRun = (await left.finishAttempt(commit(first, bill(), paused))).run!
    advance(1_000)
    const resume = () => left.resume(target(pausedRun), 'user-continue', 'worker-b', 5_000)
    const resumed = await resume()
    assert.equal((await resume()).version, resumed.version)
    assert.equal(resumed.lease?.generation, 2)
    assert.equal(resumed.activeMs, 0)
    const second = begin(resumed)
    await left.beginAttempt(second)
    const again = (await left.finishAttempt(commit(second, bill(), paused))).run!
    advance(7 * 86_400_000)
    await assert.rejects(left.resume(target(again), 'too-late', 'worker-c', 5_000))
    assert.deepEqual(await left.recoverable(a), [target(again)])
    assert.equal((await left.expire(target(again))).status, 'failed')
    await left.create(input(a, 'valid'))
  })

  check('旧授权不再展示历史存档，也不能通过重复创建、续租或下一次预留绕过', async t => {
    const { left, a } = await setup(t)
    const run = await start(left, a)
    const first = begin(run)
    await left.beginAttempt(first)
    const next = (await left.finishAttempt(commit(first, bill()))).run!
    await left.setGrantVersion(a, 0, 1)
    for (const row of [await left.get(a, run.runId), await left.create(input(a))]) {
      assert.deepEqual(row.plan, [])
      assert.deepEqual(row.notes, [])
      assert.equal(row.budget.money.settled, 26_400)
    }
    await assert.rejects(left.renew(guard(next), 10_000))
    assert.deepEqual(await left.beginAttempt(begin(next)), { kind: 'denied', reason: 'permission' })
    const stop = await left.expire(target(next))
    assert.deepEqual([stop.status, stop.notes], ['failed', []])
  })

  check('存档仅接受已知字段，额外推理字段只结费，计量字段不携带密钥', async t => {
    const { left, a } = await setup(t)
    const run = await start(left, a)
    const tagged = { ...call, apiKey: 'private', quote: { ...call.quote, messages: ['private'] } }
    const first = begin(run, 1, tagged)
    const started = await left.beginAttempt(first)
    assert.equal(started.kind, 'started')
    assert.deepEqual(started.charge.call, call)
    const update = { ...plan, notes: [{ callId: 'a', text: '摘要', reasoning_content: 'private' }] }
    const receipt = { ...bill(), raw: 'private' }
    const invalid = await left.finishAttempt(commit(first, receipt, update))
    assert.equal(invalid.advanced, false)
    assert.deepEqual(invalid.charge.receipt, bill())
    assert.doesNotMatch(JSON.stringify(await left.get(a, run.runId)), /private/)
    const second = begin(run, 2)
    await left.beginAttempt(second)
    const malformed = await left.finishAttempt(commit(second, bill(), {
      ...report, actions: [{ kind: 'report', payload: { summary: '小结', findings: [], open_questions: [], reasoning: 'private' } }],
    }))
    assert.deepEqual([malformed.advanced, malformed.charge.state], [false, 'settled'])
  })

  check('无效引文和超额回执都不能推进，已收费的无效批次仍会结算', async t => {
    const { left, a } = await setup(t)
    const run = await start(left, a)
    const first = begin(run)
    await left.beginAttempt(first)
    const invalid = { ...op, source: { ...op.source, start: 1 } }
    const update: StepUpdate = { ...report, actions: [{ kind: 'propose', ops: [op, invalid] }, report.actions[1]] }
    const settled = await left.finishAttempt(commit(first, bill(), update))
    assert.equal(settled.advanced, false)
    assert.equal(settled.charge.state, 'settled')
    const retry = begin(run, 2)
    await left.beginAttempt(retry)
    const receipt = bill()
    receipt.usage.outputTokens++
    assert.equal((await left.finishAttempt(commit(retry, receipt))).charge.state, 'frozen')
    const check = await left.get(a, run.runId)
    assert.deepEqual([check.budget.money.settled, check.budget.money.pending, check.budget.actions, check.matterVersion],
      [26_400, 46_000, 0, 1])
  })
}
