import { memoryFor, type Binding, type Invalidate, type LedgerRef, type Matter, type Ranker, type Source } from '../src/index.ts'
import { check } from '../src/rules.ts'
import { empty, validateBinding, type Driver, type State, type Tx } from '../src/store.ts'

// 仅测试和离线合成评测装配。时钟、来源和身份均在命令外建立，模拟事务回滚与跨连接竞争。
export function laboratory(start: number) {
  const states = new Map<string, State>()
  const matters = new Map<string, { version: number, rows: Map<string, Source>, ledger: LedgerRef[] }>()
  let queue = Promise.resolve()
  let now = start
  const name = (owner: string, scope: Matter) => JSON.stringify([owner, scope.matterId, scope.topic])
  type Input = Omit<Source, 'spokenAt'> & { spokenAt?: number | null }
  function seed(owner: string, scope: Matter, rows: Input[], ledger: LedgerRef[] = []) {
    const key = name(owner, scope)
    const data = matters.get(key) ?? { version: 0, rows: new Map<string, Source>(), ledger: [] }
    for (const row of rows) data.rows.set(row.id, {
      ...structuredClone(row), spokenAt: row.spokenAt === undefined ? now : row.spokenAt,
    })
    data.version++
    data.ledger = structuredClone(ledger)
    matters.set(key, data)
  }
  function driver(owner: string, binding: Binding): Driver {
    const config = structuredClone(binding)
    validateBinding(config)
    const key = JSON.stringify([owner, config.scope.domain, config.scope.purpose])
    return {
      transaction<T>(write: boolean, fn: (tx: Tx) => T | Promise<T>) {
        const result = queue.then(async () => {
          const data = matters.get(name(owner, config.scope))
          check(data, 'not_found')
          const state = structuredClone(states.get(key) ?? empty())
          const tx: Tx = {
            ...config, now, owner, state, matterVersion: data.version,
            source: async id => data.rows.get(id),
            ledger: async ref => data.ledger.some(r => r.objectKey === ref.objectKey && r.revision === ref.revision),
          }
          const value = structuredClone(await fn(tx))
          if (write) states.set(key, state)
          return value
        })
        queue = result.then(() => {}, () => {})
        return result
      },
    }
  }
  return {
    seed, driver, clock: (ms: number) => { now = ms },
    open: (owner: string, binding: Binding, notify?: Invalidate) => memoryFor(driver(owner, binding), notify),
  }
}

// 只用于测试排序端口。业务包不承担检索。
export const keyword: Ranker = (q, items) => {
  const terms = q.split(/\s+/u).filter(Boolean)
  return items.map(item => {
    const text = [item.subject, item.slot, item.unit, item.value, item.quote].join(' ')
    return { id: item.id, score: terms.filter(t => text.includes(t)).length }
  }).filter(r => r.score > 0).sort((a, b) => b.score - a.score).map(r => r.id)
}
