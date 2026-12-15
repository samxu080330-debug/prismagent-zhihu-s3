import { beijingDay, limitsFor, receiptKey } from '../budget.ts'
import type { AttemptKey, Balance, Scope } from '../ports.ts'
import {
  identifier, newDaily, nonnegative, pauseLimit, reject, sameScope,
  type ChangeSet, type Driver, type Locked, type Message, type OperationRecord,
  type SavedRun, type StoredAttempt, type StoreOptions,
} from './driver.ts'
import { storeFor } from './service.ts'

const key = (...args: (number | string)[]) => JSON.stringify(args)
const matterKey = (s: Scope) => key(s.userId, s.matterId)
const scopeKey = (s: Scope) => key(s.userId, s.matterId, s.topicRevision)
const attemptKey = (a: AttemptKey) => key(a.runId, a.step, a.attempt)

interface Matter {
  scope: Scope
  version: number
  messages: Map<string, Message>
}

export function memoryRunDatabase() {
  const matters = new Map<string, Matter>()
  return {
    matters,
    seed(scope: Scope, version: number, messages: readonly Message[] = []) {
      matters.set(matterKey(scope), {
        scope: { ...scope }, version, messages: new Map(messages.map(m => [m.id, { ...m }])),
      })
    },
    grants: new Map<string, number>(),
    tasks: new Map<string, string>(),
    requests: new Map<string, { runId: string, digest: string }>(),
    runs: new Map<string, SavedRun>(),
    teams: new Map<string, string>(),
    attempts: new Map<string, StoredAttempt>(),
    receipts: new Map<string, AttemptKey>(),
    balances: new Map<string, Balance>(),
    frozen: new Set<string>(),
    operations: new Map<string, OperationRecord>(),
  }
}

export interface MemoryOptions extends StoreOptions {
  database: ReturnType<typeof memoryRunDatabase>
  now?: () => number
}

export function memoryRunStore(userId: string, options: MemoryOptions) {
  const { database: db, now = Date.now } = options
  const teamId = identifier(options.teamId ?? 'team')
  function matter(scope: Scope) {
    const row = db.matters.get(matterKey(scope))
    if (scope.userId !== userId || !row) reject('not_found')
    return row
  }
  function rows(scope: Scope) {
    const row = matter(scope)
    if (!sameScope(row.scope, scope)) reject('not_found')
    return [...db.runs.values()].filter(r => db.teams.get(r.record.runId) === teamId && sameScope(r.record.scope, scope))
  }

  const driver: Driver = {
    // 同步裁定完成后一次提交，不在读快照与写回之间让出执行权。
    async execute(input, decide) {
      const prior = input.requestId ? db.requests.get(key(userId, input.requestId)) : undefined
      const runId = input.runId ?? prior?.runId
      const saved = runId ? db.runs.get(runId) : undefined
      if (runId && (!saved || saved.record.scope.userId !== userId || db.teams.get(runId) !== teamId)) reject('not_found')
      const scope = input.scope ?? saved?.record.scope
      if (!scope) reject('invalid')
      const item = matter(scope)
      const sk = scopeKey(scope)
      const s: Locked = {
        scope: item.scope, matterVersion: item.version, active: db.tasks.get(sk), prior, saved,
        now: nonnegative(now()), grantVersion: db.grants.get(sk),
      }
      if (input.replyId) {
        const response = item.messages.get(input.replyId)
        if (response?.version === 1) s.replyPosition = response.position
      }
      const keys: [string, 'team' | 'user'][] = []
      if (input.accounting && saved) {
        const { stage, key: attempt, receipt } = input.accounting
        const { funding } = saved.record.budget.profile
        s.attempt = db.attempts.get(attemptKey(attempt))
        if (saved.record.latest) s.latestMissingReceipt = db.attempts.get(attemptKey(saved.record.latest))?.missingReceipt
        const day = stage === 'finish' ? s.attempt?.charge.day : beijingDay(s.now)
        if (!day) reject('not_found')
        s.daily = { ...newDaily(s.now, funding, options), day }
        if (funding === 'team') keys.push([key('team', teamId, day), 'team'])
        keys.push([key('user', funding, userId, day), 'user'])
        for (const [k, layer] of keys) {
          s.daily[layer] = db.balances.get(k) ?? s.daily[layer]
          if (db.frozen.has(k)) s.frozen = true
        }
        const bill = receipt && receiptKey(receipt)
        if (bill) s.claimedBy = db.receipts.get(bill)
        s.messages = item.messages
      }
      const changes: ChangeSet = {}
      const value = decide(s, changes)
      if (changes.grantVersion !== undefined) db.grants.set(sk, changes.grantVersion)
      if (changes.save) {
        const { record: r } = changes.save
        db.runs.set(r.runId, changes.save)
        if (changes.create) db.teams.set(r.runId, teamId)
        if (r.budget.profile.mode === 'task') {
          if (changes.create) db.tasks.set(sk, r.runId)
          else if (r.status !== 'running' && r.status !== 'paused' && db.tasks.get(sk) === r.runId) db.tasks.delete(sk)
        }
        if (changes.request) db.requests.set(key(userId, changes.request.id), { runId: r.runId, digest: changes.request.digest })
        if (changes.ledger) {
          const { attempt, daily, kind, operations } = changes.ledger
          db.attempts.set(attemptKey(attempt.charge), attempt)
          const bill = attempt.charge.receipt && receiptKey(attempt.charge.receipt)
          if (bill) db.receipts.set(bill, attempt.charge)
          for (const [k, layer] of keys) {
            db.balances.set(k, daily[layer])
            if (kind === 'freeze') db.frozen.add(k)
          }
          if (operations?.length) {
            item.version = r.matterVersion
            operations.forEach((op, index) => db.operations.set(key(r.runId, attempt.charge.step, index), op))
          }
        }
      }
      return structuredClone(value)
    },
    async unsettled(scope) {
      const allowed = new Set(rows(scope).map(r => r.record.runId))
      return [...db.attempts.values()].map(a => a.charge).filter(a =>
        allowed.has(a.runId) && (a.state === 'pending' || a.state === 'started')).map(c => structuredClone(c))
    },
    async recoverable(scope) {
      const ms = now()
      return rows(scope).filter(({ record: r, activeSince }) =>
        (r.status === 'running' && (!r.lease || r.lease.untilMs <= ms
          || r.activeMs + ms - (activeSince ?? ms) >= limitsFor(r.budget.profile).deadlineMs))
        || (r.status === 'paused' && !!r.pause && ms - r.pause.sinceMs >= pauseLimit))
        .map(({ record: r }) => ({ runId: r.runId, expectedVersion: r.version, scope: { ...scope } }))
    },
  }
  return storeFor(driver)
}
