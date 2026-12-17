import { randomUUID } from 'node:crypto'
import { deleted, type Decision, type DecisionInput, type DecisionRef, type FactView, type Replay } from './types.ts'
import { advance, invalidate, matter, mayRead, refOf, rights, sameMatter, sameRef, type Tx } from './store.ts'
import { applies, check, instant, validText, view } from './rules.ts'

function strings(list: string[]) {
  check(Array.isArray(list) && list.length <= 128 && list.every(s => validText(s, 2048)))
  return [...list]
}
export async function archive(tx: Tx, expected: number, input: DecisionInput, previous?: DecisionRef): Promise<DecisionRef> {
  const { state } = tx
  const access = rights(tx)
  check(expected === state.version && access.retain && access.cite, 'stale')
  const old = previous && state.decisions.filter(d => d.id === previous.id).sort((a, b) => b.revision - a.revision)[0]
  if (previous) check(old && sameMatter(old.scope, tx.scope) && mayRead(tx, old, 'cite') && sameRef(previous, old), 'stale')
  const validAt = input.validAt ?? tx.now
  check(instant(validAt))
  const options = strings(input.options)
  check(options.length > 0 && new Set(options).size === options.length)
  check(input.choice === null || options.includes(input.choice))
  const { dueAt, visitedAt, outcome } = input.followUp
  check(dueAt === null || instant(dueAt))
  check(visitedAt === null ? outcome === null : instant(visitedAt) && visitedAt <= tx.now &&
    (outcome === 'satisfied' || outcome === 'unsatisfied' || outcome === 'neutral'))
  const questions = input.questions.map(({ question, refused }) => {
    check(validText(question) && typeof refused === 'boolean')
    return { question, refused }
  })
  const ledger = input.ledger.map(({ objectKey, revision }) => {
    check(validText(objectKey, 64) && Number.isSafeInteger(revision) && revision > 0)
    return { objectKey, revision }
  })
  for (const ref of ledger) check(await tx.ledger(ref), 'ledger')
  const factIds = strings(input.factIds)
  check(factIds.length + ledger.length > 0 && new Set(factIds).size === factIds.length)
  for (const id of factIds) {
    const f = state.facts.find(f => f.id === id)
    check(f && mayRead(tx, f, 'cite') && applies(f, { validAt }) &&
      (input.shared !== true || f.shared), 'evidence')
  }
  const decision: Decision = {
    id: old?.id ?? randomUUID(), revision: (old?.revision ?? 0) + 1,
    owner: tx.owner, scope: matter(tx.scope), domain: tx.scope.domain, purpose: tx.scope.purpose,
    matterVersion: tx.matterVersion, consentVersion: state.version, recordedAt: advance(tx), validAt,
    options, conditions: strings(input.conditions), questions, choice: input.choice,
    confirmedReasons: strings(input.confirmedReasons), followUp: { dueAt, visitedAt, outcome },
    ledger, factIds, shared: input.shared === true,
  }
  if (old) invalidate(tx, 'correct', [], [refOf(old)])
  state.decisions.push(decision)
  return refOf(decision)
}

export function replay(tx: Tx, ref: DecisionRef, knownAt = tx.state.tick): Replay | null {
  check(instant(knownAt))
  if (!rights(tx).cite) return null
  const d = tx.state.decisions.find(d => sameRef(d, ref))
  if (!d) {
    const removed = tx.state.erasures.some(e => e.decisions.some(old => sameRef(old, ref)))
    return removed ? { ...refOf(ref), removed: deleted } : null
  }
  if (d.recordedAt > knownAt || !mayRead(tx, d, 'cite')) return null
  const evidence: FactView[] = []
  for (const id of d.factIds) {
    const f = tx.state.facts.find(f => f.id === id)
    if (!f || !mayRead(tx, f, 'cite') || !applies(f, { validAt: d.validAt, knownAt: d.recordedAt })) return null
    // 不向旧回放透露后来发生的更正。
    evidence.push({ ...view(f), supersededAt: null })
  }
  return { decision: d, evidence }
}
