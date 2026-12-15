import { memoryRunDatabase, memoryRunStore } from '@prism/agent-core/run-store'
import { firstMessage, startMs, storeContract } from './store-contract.ts'

storeContract('memory', async (_, options) => {
  let ms = startMs
  const a = { userId: 'u1', matterId: 'same', topicRevision: 1 }
  const b = { ...a, userId: 'u2' }
  const database = memoryRunDatabase()
  for (const scope of [a, b, { ...a, matterId: 'second' }]) database.seed(scope, 1, [firstMessage])
  const client = (userId: string) => memoryRunStore(userId, { ...options, database, now: () => ms })
  return {
    a, b, left: client(a.userId), peer: client(a.userId), other: client(b.userId),
    advance(amount) { ms += amount },
    async dailyHolds() { return [...database.balances.values()].map(b => [b.reserved, b.pending, b.settled]) },
    async restart() { return client(a.userId) },
    async reply() { database.seed(a, 2, [firstMessage, { id: 'reply', version: 1, text: '周日', position: 2 }]) },
    async edit(topicRevision) { database.seed({ ...a, topicRevision }, 2, [{ ...firstMessage, version: 2 }]) },
  }
})
