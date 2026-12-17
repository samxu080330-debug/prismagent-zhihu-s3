// 运维端口，绝不挂到用户的 Memory 上。内容备份与最新控制清单必须分开保管。
import { applyErasure } from './erase.ts'
import { check } from './rules.ts'
import { advance, invalidate, refOf, type Content, type Driver, type State, type Tx } from './store.ts'

type Partition = { owner: string, domain: string, purpose: string }
type Backup = Partition & Content & { tick: number }
type Manifest = Partition & Pick<State, 'version' | 'tick' | 'erasures' | 'grants'> & {
  counters: { id: string, serial: number }[]
}
const key = (tx: Tx) => ({ owner: tx.owner, domain: tx.scope.domain, purpose: tx.scope.purpose })
const matches = (tx: Tx, other: Partition) => other.owner === tx.owner && other.domain === tx.scope.domain &&
  other.purpose === tx.scope.purpose
export function backup(driver: Driver): Promise<Backup> {
  return driver.transaction(false, tx => ({ ...key(tx), tick: tx.state.tick, facts: tx.state.facts, decisions: tx.state.decisions }))
}
export function manifest(driver: Driver): Promise<Manifest> {
  return driver.transaction(false, tx => ({
    ...key(tx), tick: tx.state.tick, version: tx.state.version, erasures: tx.state.erasures, grants: tx.state.grants,
    counters: tx.state.profiles.map(({ id, serial }) => ({ id, serial })),
  }))
}

export function restore(driver: Driver, input: Backup, current: Manifest) {
  const content = structuredClone(input)
  const gate = structuredClone(current)
  return driver.transaction(true, tx => {
    check(gate && matches(tx, gate) && matches(tx, content), 'wrong-partition')
    check(gate.version >= tx.state.version && gate.tick >= Math.max(content.tick, tx.state.tick) &&
      tx.state.erasures.every(e => gate.erasures.some(g => g.id === e.id)), 'stale-manifest')
    check([...content.facts, ...content.decisions].every(row => matches(tx, row)), 'wrong-partition')
    // 在内容可见前先应用独立保管的最新清单。所有未完成的任务和旧写票据一并失效。
    for (const entry of gate.erasures) applyErasure(content, entry)
    Object.assign(tx.state, {
      tick: gate.tick, version: gate.version + 1, grants: gate.grants, erasures: gate.erasures,
      facts: content.facts, decisions: content.decisions,
      profiles: gate.counters.map(({ id, serial }) => ({
        id, serial, active: null, votes: [], points: [], pending: null, dirty: true, skipped: [],
      })),
    })
    advance(tx)
    invalidate(tx, 'delete', gate.erasures.flatMap(e => [...e.originals, ...e.copies]),
      gate.erasures.flatMap(e => e.decisions.map(refOf)))
  })
}
