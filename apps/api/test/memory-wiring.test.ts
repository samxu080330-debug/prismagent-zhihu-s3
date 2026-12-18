import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import test from 'node:test'
import { changeMatter, connect, createGuest, mysqlRunStore } from '@prism/db'
import { denied } from '@prism/memory'
import { migrateMemory } from '@prism/memory/mysql'
import { memoryBinding, memoryCommand, recallMemory, validMemories, invalidateMemory } from '../src/adapters/memory.ts'

test('MySQL 记忆仅本人可写，跨事项撤权即失效，失败补投只推进一次', async t => {
  const db = connect(), peer = connect()
  t.after(async () => { await Promise.all([db.destroy(),peer.destroy()]) })
  await migrateMemory(db)
  const session = {tokenHash:createHash('sha256').update(randomUUID()).digest('hex')}
  await createGuest(db,session)
  const { owner_id:userId } = await db.selectFrom('guest_session').select('owner_id').where('token_hash','=',session.tokenHash).executeTakeFirstOrThrow()
  const scope = {userId,matterId:'a',topicRevision:1}, other = {...scope,matterId:'b'}
  const text = '我喜欢清晨'
  for (const {matterId} of [scope,other]) await changeMatter(db,session,randomUUID(),{kind:'open',matterId,messageId:'m',text})
  const notify = invalidateMemory(peer,session,() => {})
  const here = memoryBinding(db,session,scope,'m',notify), there = memoryBinding(db,session,other,'m',notify)
  const rights = {...denied,excerpt:true,retain:true,recommend:true,cite:true}
  assert.deepEqual(await recallMemory(here,scope,text),[])
  await memoryCommand(here,{kind:'memory_grant',expectedConsentVersion:0,rights})
  await memoryCommand(here,{kind:'memory_save',messageId:'m',sourceVersion:1,quote:text,expectedConsentVersion:1,shared:true})
  assert.deepEqual(await recallMemory(there,other,text),[])
  await memoryCommand(there,{kind:'memory_grant',expectedConsentVersion:1,rights})
  const rows = await recallMemory(there,other,text)
  assert.equal(rows.length,1)
  assert.equal(rows[0].evidence?.quote,text)
  assert.ok(await validMemories(there,[rows[0].evidence!],Date.now()))
  const store = mysqlRunStore(db,session)
  const run = await store.create({scope:other,origin:{kind:'user',requestId:'start'},matterVersion:1,profile:{mode:'chat',funding:'team'},plan:[]})
  const failed = memoryBinding(db,session,scope,'m',async () => {throw Error('offline')})
  await memoryCommand(failed,{kind:'memory_grant',expectedConsentVersion:2,rights:denied})
  assert.equal(await validMemories(there,[rows[0].evidence!],Date.now()),false)
  await Promise.all([here.flush(),there.flush()])
  const value = await store.get(other,run.runId)
  await assert.rejects(store.claim({scope:other,runId:value.runId,expectedVersion:value.version},'worker',5000))
  await store.setGrantVersion(other,run.grantVersion + 1,run.grantVersion + 2)
})
