import { sql, type Kysely } from 'kysely'
import type { Database } from '../src/schema.ts'

const id = 'varchar(64) not null'
const number = 'int unsigned not null'
const text = 'mediumtext not null'
const matter = { owner_id: id, matter_id: id, topic: number }
const candidate = { ...matter, candidate_id: id }
const ownerKey = 'foreign key (owner_id) references principal(owner_id)'
const matterKey = 'foreign key (owner_id, matter_id) references matter(owner_id, matter_id)'
const candidateKey = 'primary key (owner_id, matter_id, topic, candidate_id)'

type Tables = {
  [T in keyof Database]: { columns: Record<keyof Database[T], string>, keys: string[] }
}

const tables: Tables = {
  principal: {
    columns: { owner_id: id },
    keys: ['primary key (owner_id)'],
  },
  guest_session: {
    columns: { token_hash: 'char(64) not null', owner_id: id },
    keys: ['primary key (token_hash)', ownerKey],
  },
  matter: {
    columns: { ...matter, version: number },
    keys: ['primary key (owner_id, matter_id)', ownerKey],
  },
  matter_message: {
    columns: { ...matter, message_id: id, version: number, position: number, body: text },
    keys: ['primary key (owner_id, matter_id, topic, message_id, version)', matterKey],
  },
  candidate: {
    columns: {
      ...candidate, version: number, status: "enum('pending','accepted','rejected','stale') not null",
      message_id: id, source_version: number, start_offset: number, end_offset: number,
      quote: text, claim: text, expires_at_ms: 'bigint unsigned not null',
    },
    keys: [candidateKey, `foreign key (owner_id, matter_id, topic, message_id, source_version)
      references matter_message(owner_id, matter_id, topic, message_id, version)`],
  },
  ledger_entry: {
    columns: { ...candidate, accepted_version: number },
    keys: [candidateKey, `foreign key (owner_id, matter_id, topic, candidate_id)
      references candidate(owner_id, matter_id, topic, candidate_id)`],
  },
  request_receipt: {
    columns: { ...matter, request_id: id, digest: 'char(64) not null', version: number },
    keys: ['primary key (owner_id, request_id)', matterKey],
  },
}

// MySQL 的 DDL 会隐式提交。可从中断处重跑，只有全部建表和列检查成功才记迁移。
export async function up(db: Kysely<unknown>) {
  for (const [name, table] of Object.entries(tables)) {
    // SQL 片段完全来自本文件的静态定义，不接收调用方参数。
    const cols = Object.entries(table.columns).map(([key, definition]) => sql`${sql.id(key)} ${sql.raw(definition)}`)
    const ddl = sql.join([...cols, ...table.keys.map(key => sql.raw(key))])
    await sql`create table if not exists ${sql.table(name)} (${ddl})
      engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin`.execute(db)
  }
  const actual = await db.introspection.getTables()
  for (const [name, table] of Object.entries(tables)) {
    const columns = actual.find(t => t.name === name)?.columns.map(c => c.name)
    if (!columns || !Object.keys(table.columns).every(column => columns.includes(column))) {
      throw new Error(`001 表结构不完整 ${name}`)
    }
  }
}
