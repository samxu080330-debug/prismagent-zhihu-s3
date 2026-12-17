import { randomUUID } from 'node:crypto'
import type { Change, Fact, Mark, Query, Selection, Visible } from './types.ts'
import { advance, grantFor, invalidate, matter, mayRead, noop, rights, sameMatter, sameScope, type Tx } from './store.ts'
import { applies, check, extract, instant, overlaps, remainder, sameSlot, sameValue, validText, view } from './rules.ts'

export async function freeze(tx: Tx, ids: readonly string[]): Promise<Selection> {
  const sources: Selection['sources'] = []
  if (rights(tx).excerpt) {
    check(ids.length <= 64)
    for (const id of new Set(ids)) {
      check(validText(id, 64))
      const row = await tx.source(id)
      if (row?.role === 'user' && !blocked(tx, id, row.version)) {
        sources.push({ ref: 'm' + (sources.length + 1), id, version: row.version })
      }
    }
  }
  return {
    sources, owner: tx.owner, scope: tx.scope, matterVersion: tx.matterVersion, consentVersion: tx.state.version,
    capturedAt: tx.state.tick,
  }
}
function blocked(tx: Tx, id: string, version: number) {
  return tx.state.erasures.some(e => sameMatter(e.scope, tx.scope) &&
    e.sources.some(s => s.id === id && s.version === version))
}

export async function writeFact(tx: Tx, frozen: Selection, mark: Mark, replace?: readonly string[]): Promise<Change> {
  const { state } = tx
  const grant = rights(tx)
  if (!grant.excerpt || !grant.retain || frozen.owner !== tx.owner || !sameScope(frozen.scope, tx.scope) ||
      frozen.consentVersion !== state.version || frozen.matterVersion !== tx.matterVersion) return noop(tx, 'unauthorized')
  const ref = frozen.sources.find(s => s.ref === mark.ref)
  if (!ref || !validText(ref.id, 64) || blocked(tx, ref.id, ref.version)) return noop(tx, 'unavailable')
  const source = await tx.source(ref.id)
  if (!source || source.version !== ref.version) return noop(tx, 'source-changed')
  const base = replace?.length === 1 ? state.facts.find(f => f.id === replace[0] &&
    sameMatter(f.scope, tx.scope) && f.supersededAt === null && mayRead(tx, f, 'cite')) : undefined
  const result = extract(source, mark, tx.term, base)
  if (!result) return noop(tx, 'select-exact-quote')
  const { additive, ...parsed } = result
  const cutoff = grantFor(tx, tx.scope)!.cutoff
  const history = state.facts.filter(f => sameMatter(f.scope, tx.scope) &&
    sameSlot(f, parsed) && f.consentVersion >= cutoff)
  if (history.some(f => f.supersededAt !== null && (f.supersededAt > frozen.capturedAt ||
    (!replace && f.sourceId === source.id && f.sourceVersion === source.version &&
    f.exactSpan.start === parsed.exactSpan.start && f.exactSpan.end === parsed.exactSpan.end)))) {
    return noop(tx, 'superseded')
  }
  const slot = history.filter(f => f.supersededAt === null)
  const overlapping = slot.filter(f => overlaps(f, parsed))
  const selected = replace ? slot.filter(f => replace.includes(f.id)) : []
  if (replace && (!replace.length || selected.length !== replace.length ||
    selected.some(f => f.validFrom !== null && !overlaps(f, parsed)))) return noop(tx, 'stale-correction')
  const duplicate = slot.find(f => sameValue(f, parsed) && f.validFrom === parsed.validFrom &&
    f.validTo === parsed.validTo && f.validity === parsed.validity)
  if (duplicate && (!replace || selected.every(f => sameValue(f, parsed)))) return noop(tx, 'duplicate')
  const at = advance(tx)
  const id = randomUUID()
  const next: Fact = {
    ...parsed, id, rootId: id, revision: 1, owner: tx.owner, scope: matter(tx.scope),
    domain: tx.scope.domain, purpose: tx.scope.purpose, sourceId: source.id, sourceVersion: source.version,
    recordedAt: at, supersededAt: null, consentVersion: state.version, shared: mark.shared === true,
  }
  for (const old of selected) {
    old.supersededAt = at
    if (old.validFrom === null) continue
    for (const part of remainder(old, next)) {
      state.facts.push({ ...old, ...part, id: randomUUID(), revision: old.revision + 1, recordedAt: at, supersededAt: null })
    }
  }
  if (selected.length) {
    next.revision = 1 + Math.max(...selected.map(f => f.revision))
    next.replaces = selected.map(f => f.id)
    if (additive) {
      next.dependsOn = [selected[0].rootId]
      // 补充句只授权了新片段，不能放宽被引用原句的跨事项范围。
      next.shared = next.shared && selected[0].shared
    }
    invalidate(tx, 'correct', selected.map(f => f.id), [])
  }
  if (!duplicate || selected.includes(duplicate)) state.facts.push(next)
  const conflict = overlapping.some(f => !selected.includes(f) && !sameValue(f, next))
  return {
    action: selected.length ? 'UPDATE' : 'ADD', at, consentVersion: state.version,
    ids: [duplicate && !selected.includes(duplicate) ? duplicate.id : id],
    ...(conflict && { reason: 'conflict' }),
  }
}

export function visible(tx: Tx, q: Query): Visible[] {
  check(instant(q.validAt) && (q.knownAt === undefined || instant(q.knownAt)))
  check(q.use === 'recommend' || q.use === 'cite')
  const all = tx.state.facts.filter(f => mayRead(tx, f, q.use) && applies(f, q))
  const bySlot = new Map<string, Fact[]>()
  const key = (f: Fact) => JSON.stringify([f.scope.matterId, f.scope.topic, f.subject, f.slot, f.unit])
  for (const f of all) {
    const group = key(f)
    const values = bySlot.get(group)
    if (values) values.push(f)
    else bySlot.set(group, [f])
  }
  // 选择某条不能把同段的相反证据伪装成没有冲突。
  return all.filter(f => q.selected === undefined || q.selected.includes(f.id)).map(f => ({
    ...view(f), supersededAt: null, conflicts: bySlot.get(key(f))!.filter(b => !sameValue(f, b))
      .map(b => b.id),
  }))
}
