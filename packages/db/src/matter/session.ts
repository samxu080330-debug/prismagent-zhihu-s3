import { randomUUID } from 'node:crypto'
import type { Db } from '../index.ts'

export interface Session { readonly tokenHash: string }
export class DataError extends Error {
  readonly code: 'unauthenticated' | 'not_found' | 'invalid' | 'conflict'
  constructor(code: DataError['code']) {
    super(code)
    this.code = code
  }
}

export async function createGuest(db: Db, session: Session) {
  const owner_id = randomUUID()
  await db.transaction().execute(async trx => {
    await trx.insertInto('principal').values({ owner_id }).execute()
    await trx.insertInto('guest_session').values({ owner_id, token_hash: session.tokenHash }).execute()
  })
}

// 写事务先锁定当前会话和主体，保证同一访客跨事项的请求号也只有一个结果。
export async function owner(db: Db, session: Session, lock = false) {
  if (typeof session?.tokenHash !== 'string' || !/^[a-f0-9]{64}$/.test(session.tokenHash)) {
    throw new DataError('unauthenticated')
  }
  let query = db.selectFrom('guest_session as s').innerJoin('principal as p', 'p.owner_id', 's.owner_id')
    .select('p.owner_id').where('s.token_hash', '=', session.tokenHash)
  if (lock) query = query.forUpdate()
  const row = await query.executeTakeFirst()
  if (!row) throw new DataError('unauthenticated')
  return row.owner_id
}

export async function verifySession(db: Db, session: Session) {
  await owner(db, session)
}
