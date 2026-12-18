import { memoryRead, sameScope, type ContextRead, type ContextRow, type ResolvedSource, type Scope } from '@prism/agent-core'
import { mysqlRunStore, type Db, type Session } from '@prism/db'
import { memoryBinding, recallMemory, validMemories } from './memory.ts'

export interface Wiring {
  db:Db, session:Session, scope:Scope, currentId:string, rows:ContextRow[], memory:boolean
}

// 每轮新建。排序只执行一次，后续步骤、重试和出段均重验原绑定，不把换版条目配到旧代号。
export async function chatWiring({db,session,scope,currentId,rows,memory}:Wiring) {
  const current = rows.find(r => r.id === currentId && r.kind === 'message' && r.role === 'user')
  if (!current) throw new Error('missing_current')
  const at = (connection:Db) => memoryBinding(connection,session,scope,currentId)
  const memories = memory ? await recallMemory(at(db),scope,current.text) : []
  const dependencies = memories.map(m => m.evidence!)
  const verifyExternal = async (tx:Db, target:Scope, sources:ResolvedSource[], now:number) =>
    sameScope(scope,target) && memory && await validMemories(at(tx),sources,now)
  const runs = mysqlRunStore(db,session,{verifyExternal})
  const read:ContextRead = {scoped(target,signal) {
    if (!sameScope(scope,target)) throw new Error('stale_authority')
    const reader = memoryRead([...rows,...memories]).scoped(target)
    return { ...reader, async snapshot(filter) {
      signal?.throwIfAborted()
      if (dependencies.length && !await verifyExternal(db,target,dependencies,filter.nowMs)) throw new Error('stale_reference')
      return reader.snapshot(filter)
    }}
  }}
  return {runs,read}
}
