import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { connect, migrate, changeMatter, readMatter, type Change, type Session } from '@prism/db'
import { sessionFor } from '../src/session/index.ts'
import { startApi } from '../src/start.ts'

const db = connect()
before(async () => { await migrate(db) })
after(() => db.destroy())

const open = { kind: 'open', matterId: 'same', messageId: 'first', text: '📋周六可以访谈两人。' } as const
const base = { matterId: 'same', topic: 1 }
const propose = () => ({
  ...base, kind: 'propose' as const, expectedVersion: 1, candidateId: 'c1',
  messageId: 'first', sourceVersion: 1, start: 6, end: 10, quote: '访谈两人',
  claim: '可访谈两人', expiresAt: Date.now() + 60_000,
})
const accept = { ...base, kind: 'accept', expectedVersion: 2, candidateId: 'c1', candidateVersion: 1 } as const
const edit = { ...base, kind: 'edit', expectedVersion: 2, messageId: 'first', sourceVersion: 1, text: '改为五人' } as const
const write = (session: Session, id: string, command: Change) => changeMatter(db, session, id, command)
async function ready() {
  const { session } = await sessionFor(db)
  await write(session, 'open', open)
  await write(session, 'propose', propose())
  return session
}

test('只用会话识别访客，业务 ID 和请求号相同也不能互读或代为采纳', async () => {
  const a = await ready()
  const { session: b } = await sessionFor(db)
  await assert.rejects(readMatter(db, b, base.matterId), { code: 'not_found' })
  await assert.rejects(write(b, 'accept', accept), { code: 'not_found' })
  await write(b, 'open', { ...open, text: '乙的原话' })
  await write(a, 'accept', accept)
  const own = await readMatter(db, b, base.matterId)
  assert.deepEqual(own.messages.map(m => m.text), ['乙的原话'])
  assert.deepEqual([own.candidates.length, own.ledger.length, own.version], [0, 0, 1])
  assert.equal((await readMatter(db, a, base.matterId)).messages[0].text, open.text)
  await assert.rejects(write(b, 'reuse', { ...accept, expectedVersion: 1 }), { code: 'not_found' })
  await assert.rejects(write(a, 'other_topic', { ...edit, topic: 2, expectedVersion: 3 }), { code: 'conflict' })
})

test('重复采纳只新增一条账本记录，旧版本、同号异参和跨事项复用均冲突', async () => {
  const session = await ready()
  const receipts = await Promise.all(Array.from({ length: 8 }, () => write(session, 'confirm', accept)))
  assert.deepEqual(receipts, Array(8).fill({ ...base, version: 3 }))
  await assert.rejects(write(session, 'other', accept), { code: 'conflict' })
  await assert.rejects(write(session, 'confirm', { ...accept, kind: 'reject' }), { code: 'conflict' })
  await assert.rejects(write(session, 'open', { ...open, matterId: 'other' }), { code: 'conflict' })
  const result = await readMatter(db, session, 'same')
  assert.deepEqual(result.ledger.map(e => e.claim), ['可访谈两人'])
  assert.deepEqual(result.candidates.map(c => c.status), ['accepted'])
  assert.equal((await write(session, 'open', open)).version, 1)
})

test('两名访客有相同候选 ID，各自的来源和确认状态互不影响', async () => {
  const a = await ready()
  const { session: b } = await sessionFor(db)
  await write(b, 'open', { ...open, text: '📋周六可以访谈五人。' })
  await write(b, 'propose', { ...propose(), claim: '可访谈五人', quote: '访谈五人' })
  await Promise.all([write(a, 'answer', accept), write(b, 'answer', { ...accept, kind: 'reject' })])
  const left = await readMatter(db, a, 'same')
  const right = await readMatter(db, b, 'same')
  assert.deepEqual(left.ledger.map(e => e.claim), ['可访谈两人'])
  assert.equal(left.candidates[0].quote, '访谈两人')
  assert.deepEqual(right.ledger, [])
  assert.equal(right.candidates[0].quote, '访谈五人')
  assert.equal(right.candidates[0].status, 'rejected')
})

test('编辑保留原始版本，使依赖旧原文的候选失效，过期后也不能写入', async () => {
  const session = await ready()
  await write(session, 'edit', edit)
  await assert.rejects(write(session, 'late', { ...accept, expectedVersion: 3, candidateVersion: 2 }), { code: 'conflict' })
  const row = await db.selectFrom('guest_session').select('owner_id')
    .where('token_hash', '=', session.tokenHash).executeTakeFirstOrThrow()
  const versions = await db.selectFrom('matter_message').select('body').where('owner_id', '=', row.owner_id)
    .where('matter_id', '=', 'same').orderBy('version').execute()
  assert.deepEqual(versions.map(m => m.body), [open.text, edit.text])
  const another = await ready()
  const actor = await db.selectFrom('guest_session').select('owner_id')
    .where('token_hash', '=', another.tokenHash).executeTakeFirstOrThrow()
  await db.updateTable('candidate').set({ expires_at_ms: 1 }).where('owner_id', '=', actor.owner_id)
    .where('matter_id', '=', 'same').where('topic', '=', 1).where('candidate_id', '=', 'c1').execute()
  await assert.rejects(write(another, 'late', accept), { code: 'conflict' })
  assert.equal((await readMatter(db, another, 'same')).version, 2)
})

test('两个编辑与重复确认争同一版本，只有一个变更生效', async () => {
  const session = await ready()
  const results = await Promise.allSettled([
    write(session, 'left', edit), write(session, 'confirm', accept),
    write(session, 'right', { ...edit, text: '改为三人' }), write(session, 'confirm', accept),
  ])
  const snapshot = await readMatter(db, session, 'same')
  assert.equal(snapshot.version, 3)
  assert.equal(results[1].status, results[3].status)
  for (const result of results) {
    if (result.status === 'rejected') assert.equal(result.reason.code, 'conflict')
    else assert.equal(result.value.version, 3)
  }
  const accepted = results[1].status === 'fulfilled'
  assert.equal(results.filter(r => r.status === 'fulfilled').length, accepted ? 2 : 1)
  assert.equal(snapshot.ledger.length, accepted ? 1 : 0)
  assert.equal(snapshot.candidates[0].status, accepted ? 'accepted' : 'stale')
  assert.equal(snapshot.messages[0].version, accepted ? 1 : 2)
})

test('多名新访客在相同请求号下并发开题和确认，互不阻塞回执插入', async () => {
  const sessions = await Promise.all(Array.from({ length: 24 }, () => sessionFor(db)))
  await Promise.all(sessions.map(({ session }) => write(session, 'start', open)))
  await Promise.all(sessions.map(({ session }) => write(session, 'p', propose())))
  const receipts = await Promise.all(sessions.flatMap(({ session }) =>
    [write(session, 'confirm', accept), write(session, 'confirm', accept)]))
  assert.equal(receipts.length, 48)
  for (const receipt of receipts) assert.equal(receipt.version, 3)
})

test('错误切片、过期引用和旧候选版本不落账，失败请求不会占用回执', async () => {
  const { session } = await sessionFor(db)
  await write(session, 'open', open)
  await assert.rejects(write(session, 'p', { ...propose(), quote: '访谈五人' }), { code: 'invalid' })
  await assert.rejects(write(session, 'p', { ...propose(), sourceVersion: 2 }), { code: 'conflict' })
  await assert.rejects(write(session, 'p', { ...propose(), expiresAt: Date.now() - 1 }), { code: 'conflict' })
  await write(session, 'p', propose())
  await assert.rejects(write(session, 'a', { ...accept, candidateVersion: 2 }), { code: 'conflict' })
  await write(session, 'reject', { ...accept, kind: 'reject' })
  await assert.rejects(write(session, 'a', { ...accept, expectedVersion: 3, candidateVersion: 2 }), { code: 'conflict' })
  assert.deepEqual((await readMatter(db, session, 'same')).ledger, [])
})

test('重新启动 API 和数据库连接后会话与多轮原话仍然可读，伪造会话无效', async (t) => {
  const first = await startApi(process.env, 0)
  t.after(first.close)
  const endpoint = '/api/session'
  const injected = await fetch(first.origin + endpoint, { method: 'POST', body: JSON.stringify({ ownerId: 'other' }) })
  assert.equal(injected.status, 400)
  assert.equal(injected.headers.has('set-cookie'), false)
  const res = await fetch(first.origin + endpoint, { method: 'POST' })
  assert.equal(res.status, 204)
  const header = res.headers.get('set-cookie')!
  assert.match(header, /HttpOnly/)
  assert.match(header, /SameSite=Strict/)
  const cookie = header.split(';')[0]
  const { session } = await sessionFor(first.db, cookie)
  await changeMatter(first.db, session, 'start', open)
  await changeMatter(first.db, session, 'next', {
    ...base, kind: 'append', expectedVersion: 1, messageId: 'next', text: '  保留空格\n和换行。 ',
  })
  await first.close()
  const again = await startApi(process.env, 0)
  t.after(again.close)
  const resumed = await sessionFor(again.db, cookie)
  assert.equal(resumed.setCookie, undefined)
  const saved = await readMatter(again.db, resumed.session, 'same')
  assert.deepEqual(saved.messages.map(m => m.text), [open.text, '  保留空格\n和换行。 '])
  for (const bad of [cookie + 'X', cookie + '; ' + cookie, 'prism_visitor=' + 'A'.repeat(43)]) {
    const response = await fetch(again.origin + endpoint, { method: 'POST', headers: { cookie: bad } })
    assert.equal(response.status, 401)
    assert.equal(response.headers.has('set-cookie'), false)
  }
  await again.db.deleteFrom('guest_session').where('token_hash', '=', session.tokenHash).execute()
  await assert.rejects(readMatter(again.db, session, 'same'), { code: 'unauthenticated' })
  await assert.rejects(changeMatter(again.db, session, 'start', open), { code: 'unauthenticated' })
})
