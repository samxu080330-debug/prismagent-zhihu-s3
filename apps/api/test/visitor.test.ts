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
  const endpoint = '/api/session'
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
})
