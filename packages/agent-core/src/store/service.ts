import { randomUUID } from 'node:crypto'
import { limitsFor, newRunBudget, reserve, settle } from '../budget.ts'
import type {
  BeginAttempt, BeginResult, FinishAttempt, FinishResult, Lease, ModelCall, Receipt, RunRecord, RunTarget, Scope, WriteGuard,
} from '../ports.ts'
import {
  digest, identifier, nonnegative, pauseLimit, reject, sameScope,
  type ChangeSet, type Driver, type Locked, type RecoverableRunStore, type SavedRun,
} from './driver.ts'
import { checkedEffects, sourceIds } from './effects.ts'

function current(s: Locked, scope: Scope) {
  if (!sameScope(scope, s.scope)) reject('not_found')
}

// 即使上游传入了带更多字段的对象，也只允许计量白名单进入存档和冲突记录。
function meter({ provider, billingAccountRef, inputTokens, inputLimit, maxTokens, quote }: ModelCall): ModelCall {
  const { version, period, miss, hit, output } = quote
  return { provider, billingAccountRef, inputTokens, inputLimit, maxTokens, quote: { version, period, miss, hit, output } }
}
function invoice(receipt: Receipt | null): Receipt | null {
  if (!receipt) return null
  const { provider, billingAccountRef, providerRequestId, usage } = receipt
  const { inputMissTokens, inputHitTokens, outputTokens } = usage
  return {
    provider, billingAccountRef, ...(providerRequestId !== undefined && { providerRequestId }),
    usage: { inputMissTokens, inputHitTokens, outputTokens },
  }
}

function load(s: Locked, scope?: Scope) {
  if (!s.saved) reject('not_found')
  if (scope) {
    current(s, scope)
    if (!sameScope(scope, s.saved.record.scope)) reject('not_found')
  }
  const saved = structuredClone(s.saved)
  const r = saved.record
  if (saved.activeSince !== null) {
    r.activeMs = nonnegative(r.activeMs + Math.max(0, s.now - saved.activeSince))
    saved.activeSince = Math.max(saved.activeSince, s.now)
  }
  return saved
}

function visible(s: Locked, r: RunRecord): RunRecord {
  if (sameScope(s.scope, r.scope) && r.matterVersion === s.matterVersion && r.grantVersion === s.grantVersion) return r
  const { pause, ...base } = r
  return { ...base, notes: [], plan: [] }
}

function live(s: Locked, r: RunRecord) {
  return sameScope(r.scope, s.scope) && r.matterVersion === s.matterVersion && r.grantVersion === s.grantVersion
    && (r.budget.profile.mode !== 'task' || s.active === r.runId)
}
function permitted(s: Locked, r: RunRecord, g: Omit<WriteGuard, 'runId'>) {
  return live(s, r) && r.status === 'running' && r.version === g.expectedVersion
    && sameScope(g.scope, r.scope) && g.matterVersion === r.matterVersion && g.grantVersion === r.grantVersion
    && r.lease !== undefined && r.lease.owner === g.owner && r.lease.generation === g.generation && r.lease.untilMs > s.now
}
function lease(s: Locked, generation: number, owner: string, ttl: number): Lease {
  if (!nonnegative(ttl)) reject('invalid')
  return { owner: identifier(owner), generation, untilMs: nonnegative(s.now + ttl) }
}
function acquire(s: Locked, saved: SavedRun, owner: string, ttl: number) {
  const r = saved.record
  if (!live(s, r) || r.budget.frozen || r.activeMs >= limitsFor(r.budget.profile).deadlineMs) reject('permission')
  r.lease = lease(s, ++saved.generation, owner, ttl)
  r.version++
  r.status = 'running'
  delete r.pause
  return r
}
function stop(saved: SavedRun, status: 'done' | 'failed' | 'cancelled' | 'paused') {
  const r = saved.record
  r.status = status
  delete r.lease
  delete r.pause
  saved.activeSince = null
}
function timedOut(r: RunRecord, now: number) {
  return r.status === 'paused' ? !!r.pause && now - r.pause.sinceMs >= pauseLimit
    : r.status === 'running' && r.activeMs >= limitsFor(r.budget.profile).deadlineMs
}

function reserveAttempt(s: Locked, changes: ChangeSet, input: BeginAttempt): BeginResult {
  const saved = load(s)
  const r = saved.record
  const { guard, runId, call } = input
  if (!permitted(s, r, guard)) return { kind: 'denied', reason: 'permission' }
  if (input.step !== r.step) return { kind: 'denied', reason: 'conflict' }
  if (s.attempt) {
    const old = s.attempt
    if (digest(call) !== digest(old.charge.call) || old.guard.generation !== guard.generation) {
      return { kind: 'denied', reason: 'conflict' }
    }
    return { kind: 'replay', charge: old.charge }
  }
  if (s.frozen) return { kind: 'denied', reason: 'frozen' }
  if (call.provider.length > 100 || call.billingAccountRef.length > 128) return { kind: 'denied', reason: 'input' }
  // 补票会把 pending 改为 settled，不得连同“结果不明”的业务裁定一起改掉。
  if ((s.latestMissingReceipt || r.latest?.state === 'pending') && (r.budget.profile.mode !== 'task' || !r.plan.length)) {
    return { kind: 'denied', reason: 'conflict' }
  }
  const result = reserve({ daily: s.daily!, run: r.budget }, input, call, {
    nowMs: s.now, activeMs: r.activeMs, latest: r.latest,
  })
  if (result.kind !== 'started') return result
  const approved = {
    runId, scope: r.scope, expectedVersion: r.version, matterVersion: r.matterVersion,
    grantVersion: r.grantVersion, owner: guard.owner, generation: guard.generation,
  }
  r.budget = result.accounts.run
  r.latest = result.charge
  changes.save = saved
  changes.ledger = {
    kind: 'reserve', daily: result.accounts.daily,
    attempt: { charge: result.charge, guard: approved, startedAt: s.now },
  }
  return { kind: 'started', charge: result.charge, guard: approved }
}

function closeAttempt(s: Locked, changes: ChangeSet, input: FinishAttempt): FinishResult {
  if (!s.attempt) reject('not_found')
  const saved = load(s)
  const r = saved.record
  const previous = s.attempt.charge
  const { receipt } = input
  // 同时比对发起时的代次和当前持有者。新持有者也不能拿自己的 guard 复活旧尝试。
  const update = input.kind === 'commit' && !s.frozen && r.step === input.step && r.latest?.attempt === input.attempt
    && s.attempt.guard.generation === input.guard.generation && s.attempt.guard.expectedVersion === input.guard.expectedVersion
    && permitted(s, r, input.guard) ? input.update : undefined
  const checked = update && checkedEffects(update, r.budget.profile, s.messages ?? new Map())
  // 超出供应商票号列的异常输入不能截断后认领。保留原始计量，按非法票号隔离。
  const checkedReceipt = receipt?.providerRequestId && [...receipt.providerRequestId].length > 512
    ? { ...receipt, providerRequestId: '' } : receipt
  const result = settle({ daily: s.daily!, run: r.budget }, previous, checkedReceipt,
    checked && update ? { activeMs: r.activeMs, actions: update.actions } : null, s.claimedBy)
  const { charge, advanced } = result
  if (charge === previous) return { charge, advanced: false }
  if (previous.state === 'started' && input.kind === 'charge_only' && input.retry !== undefined &&
    r.lease?.generation === s.attempt.guard.generation && r.version === s.attempt.guard.expectedVersion) {
    charge.retry = typeof input.retry === 'string' ? input.retry
      : { atMs: nonnegative(s.now + nonnegative(input.retry.delayMs)) }
  }
  r.budget = result.accounts.run
  if (input.step === r.step && r.latest?.attempt === input.attempt) r.latest = charge
  changes.save = saved
  changes.ledger = {
    kind: charge.state === 'settled' ? 'settle' : charge.state === 'pending' ? 'pending' : 'freeze',
    attempt: { ...s.attempt, charge, missingReceipt: s.attempt.missingReceipt || !receipt },
    daily: result.accounts.daily, incoming: receipt,
    reason: !receipt ? 'missing' : input.kind === 'charge_only' ? input.reason : !update ? 'stale' : !checked ? 'invalid'
      : advanced ? 'committed' : 'charge_only',
  }
  if (!advanced || !checked || !update) return { charge, advanced: false }
  changes.ledger.update = update
  changes.ledger.operations = checked.operations
  if (checked.operations.length) r.matterVersion++
  if (checked.plan) r.plan = checked.plan
  r.notes = [...r.notes, ...update.notes]
  r.version++
  r.step++
  r.latest = null
  const { next } = update
  if (next.status !== 'running') stop(saved, next.status)
  if (next.status === 'paused') r.pause = { ...next.pause, sinceMs: s.now }
  return { charge, advanced: true, run: r }
}

export function storeFor(driver: Driver): RecoverableRunStore {
  // 在异步加锁之前复制输入。调用方在等待期间修改参数不会改变已经申请的派发或结算。
  function end(target: RunTarget, command: 'cancel' | 'expire') {
    const { runId, scope, expectedVersion } = structuredClone(target)
    return driver.execute({ runId, scope }, (s, changes) => {
      // 允许按原运行和原题目的精确键回收过期任务，绝不将旧内容返回新题。
      const saved = load(s, command === 'cancel' ? scope : undefined)
      const r = saved.record
      if (!sameScope(scope, r.scope)) reject('not_found')
      if (r.version !== expectedVersion || !['running', 'paused'].includes(r.status)) reject('conflict')
      if (command === 'expire' && live(s, r) && !timedOut(r, s.now)) reject('conflict')
      stop(saved, command === 'cancel' ? 'cancelled' : 'failed')
      r.version++
      changes.save = saved
      return visible(s, r)
    })
  }
  return {
    create(args) {
      const command = structuredClone(args)
      const { matterVersion, profile, origin, plan } = command
      const { protocolHash } = command
      if (protocolHash !== undefined && (profile.mode !== 'task' || !/^[a-f0-9]{64}$/.test(protocolHash))) reject('invalid')
      const { userId, matterId, topicRevision } = command.scope
      const scope = { userId, matterId, topicRevision }
      if (origin.kind !== 'user' || !nonnegative(matterVersion) || !nonnegative(scope.topicRevision)
        || !Object.keys(profile).every(k => ['mode', 'funding', 'tier'].includes(k))
        || !Array.isArray(plan) || plan.some(item => typeof item !== 'string' || !item.trim())) reject('invalid')
      const requestId = identifier(origin.requestId)
      const hash = digest({ kind: 'create', command })
      return driver.execute({ scope, requestId }, (s, changes) => {
        current(s, scope)
        if (s.prior) {
          if (s.prior.digest !== hash) reject('conflict')
          return visible(s, load(s, scope).record)
        }
        const grantVersion = nonnegative(command.grantVersion ?? s.grantVersion ?? 0)
        if (s.matterVersion !== matterVersion || (s.grantVersion !== undefined && s.grantVersion !== grantVersion)
          || (profile.mode === 'task' && s.active)) reject('conflict')
        const runId = randomUUID()
        const record: RunRecord = {
          runId, origin: { kind: 'user', requestId }, scope, matterVersion, grantVersion, version: 1, status: 'running', step: 1,
          budget: newRunBudget(runId, profile), latest: null,
          notes: protocolHash ? [{ callId: 'task-spec', text: protocolHash }] : [], plan, activeMs: 0,
        }
        changes.save = { record, activeSince: s.now, generation: 0 }
        changes.create = true
        changes.request = { id: requestId, digest: hash }
        if (s.grantVersion === undefined) changes.grantVersion = grantVersion
        return record
      })
    },
    get(input, runId) {
      const scope = structuredClone(input)
      return driver.execute({ runId, scope }, s => visible(s, load(s, scope).record))
    },
    claim(target, owner, ttl) {
      const { runId, scope, expectedVersion } = structuredClone(target)
      return driver.execute({ runId, scope }, (s, changes) => {
        const saved = load(s, scope)
        const r = saved.record
        if (r.version !== expectedVersion || r.status !== 'running' || (r.lease && r.lease.untilMs > s.now)) reject('conflict')
        changes.save = saved
        return acquire(s, saved, owner, ttl)
      })
    },
    renew(input, ttl) {
      const guard = structuredClone(input)
      return driver.execute(guard, (s, changes) => {
        const saved = load(s, guard.scope)
        const r = saved.record
        if (!permitted(s, r, guard) || r.budget.frozen || timedOut(r, s.now)) reject('permission')
        const renewed = lease(s, guard.generation, guard.owner, ttl)
        renewed.untilMs = Math.max(r.lease!.untilMs, renewed.untilMs)
        r.lease = renewed
        changes.save = saved
        return renewed
      })
    },
    beginAttempt(args) {
      const input = structuredClone(args)
      input.call = meter(input.call)
      return driver.execute({ runId: input.runId, accounting: { stage: 'begin', key: input } },
        (s, changes) => reserveAttempt(s, changes, input))
    },
    finishAttempt(args) {
      const input = structuredClone(args)
      input.receipt = invoice(input.receipt)
      const sources = input.kind === 'commit' ? sourceIds(input.update) : []
      return driver.execute({ runId: input.runId, accounting: { stage: 'finish', key: input, receipt: input.receipt, sources } },
        (s, changes) => closeAttempt(s, changes, input))
    },
    resume(target, id, owner, ttl, replyId) {
      const { runId, scope, expectedVersion } = structuredClone(target)
      const requestId = identifier(id)
      if (replyId !== undefined) identifier(replyId)
      const hash = digest({ kind: 'resume', runId, scope, expectedVersion, owner, ttl, replyId })
      return driver.execute({ runId, scope, requestId, replyId }, (s, changes) => {
        const saved = load(s, scope)
        const r = saved.record
        if (s.prior) {
          if (s.prior.digest !== hash || s.prior.runId !== runId) reject('conflict')
          return visible(s, r)
        }
        if (r.version !== expectedVersion || r.status !== 'paused' || !r.pause) reject('conflict')
        if (timedOut(r, s.now)) reject('expired')
        if (replyId !== undefined) {
          if (s.replyPosition !== s.matterVersion || r.matterVersion + 1 !== s.matterVersion) reject('conflict')
          r.matterVersion = s.matterVersion
        }
        saved.activeSince = s.now
        changes.save = saved
        changes.request = { id: requestId, digest: hash }
        return acquire(s, saved, owner, ttl)
      })
    },
    cancel: target => end(target, 'cancel'),
    expire: target => end(target, 'expire'),
    finish(input, status, observation) {
      const guard = structuredClone(input)
      const note = { callId: observation.callId, text: observation.text }
      return driver.execute(guard, (s, changes) => {
        const saved = load(s, guard.scope)
        const r = saved.record
        if (!permitted(s, r, guard) || r.latest?.state === 'started' || r.budget.frozen) reject('permission')
        if (status !== 'failed' && (status !== 'done' || timedOut(r, s.now))) reject('expired')
        stop(saved, status)
        r.version++
        r.notes = [...r.notes, note]
        changes.save = saved
        return r
      })
    },
    setGrantVersion(input, expected, next) {
      const scope = structuredClone(input)
      return driver.execute({ scope }, (s, changes) => {
        current(s, scope)
        if ((s.grantVersion ?? 0) !== nonnegative(expected) || nonnegative(next) <= expected) reject('conflict')
        changes.grantVersion = next
      })
    },
    unsettled: scope => driver.unsettled(structuredClone(scope)),
    recoverable: scope => driver.recoverable(structuredClone(scope)),
  }
}
