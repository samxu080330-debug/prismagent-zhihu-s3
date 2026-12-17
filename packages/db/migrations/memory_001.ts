import { sql, type Kysely } from 'kysely'

// 独立迁移入口见 packages/memory/src/migrate.ts。沿用 001 的主体与事项及 002 的账本。
const id = 'varchar(64) not null'
const n = 'int unsigned not null'
const at = 'bigint not null'
const part = { owner_id: id, domain_id: id, purpose_id: id }
const keys = 'owner_id, domain_id, purpose_id'
const matter = { matter_id: id, topic: n }
const row = { ...part, row_key: id, payload: 'mediumtext not null' }
const pk = 'primary key (' + keys + ', row_key)'
const partition = 'foreign key (' + keys + ') references memory_head(' + keys + ')'
const matterFK = 'foreign key (owner_id, matter_id) references matter(owner_id, matter_id)'
const valid = 'check (json_valid(payload))'

const tables: Record<string, { cols: Record<string, string>, constraints: string[] }> = {
  memory_head: {
    cols: { ...part, tick: at, consent_version: n, grants_json: 'mediumtext not null' },
    constraints: ['primary key (' + keys + ')', 'foreign key (owner_id) references principal(owner_id)',
      'check (json_valid(grants_json))'],
  },
  memory_fact: {
    cols: {
      ...row, ...matter, root_id: id, message_id: id, source_version: n, revision: n, consent_version: n,
      valid_from: 'bigint', valid_to: 'bigint', recorded_at: at, superseded_at: 'bigint',
    },
    constraints: [pk, partition, valid,
      'foreign key (owner_id, matter_id, topic, message_id, source_version) references matter_message(owner_id, matter_id, topic, message_id, version)',
      'check (valid_to is null or valid_from is null or valid_from < valid_to)',
      'check (superseded_at is null or recorded_at < superseded_at)',
      'key visible (' + keys + ', matter_id, topic, superseded_at, valid_from, valid_to)',
      'key lineage (' + keys + ', root_id)'],
  },
  memory_decision: {
    cols: { ...row, ...matter, decision_id: id, revision: n, recorded_at: at },
    constraints: [pk, partition, matterFK, valid,
      'unique key frozen_revision (' + keys + ', decision_id, revision)'],
  },
  memory_effect_dependency: {
    cols: { ...part, ...matter, dependent_key: id, target_kind: id, target_key: id, target_revision: n },
    constraints: ['primary key (' + keys + ', dependent_key, target_kind, target_key, target_revision)',
      partition, matterFK, 'key reverse_edge (' + keys + ', target_kind, target_key, target_revision)'],
  },
  memory_erasure: {
    cols: { ...row, consent_version: n },
    constraints: [pk, partition, valid, 'unique key deletion_order (' + keys + ', consent_version)'],
  },
  memory_outbox: {
    cols: row,
    constraints: [pk, partition, valid],
  },
}

// MySQL DDL 可在断点重试。拒绝把缺少主键、反向索引、外键或时间约束的半成品标作成功。
export async function up<DB>(db: Kysely<DB>) {
  for (const [name, { cols, constraints }] of Object.entries(tables)) {
    const fields = Object.entries(cols).map(([key, type]) => sql`${sql.id(key)} ${sql.raw(type)}`)
    const definitions = sql.join([...fields, ...constraints.map(s => sql.raw(s))])
    await sql`create table if not exists ${sql.table(name)} (${definitions})
      engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin`.execute(db)
  }
  const columns = await db.introspection.getTables()
  const { rows: indexes } = await sql<{ tbl: string, cols: string, name: string, non_unique: number }>`
    select TABLE_NAME tbl, INDEX_NAME name, NON_UNIQUE non_unique,
      group_concat(COLUMN_NAME order by SEQ_IN_INDEX separator ', ') cols
    from information_schema.STATISTICS where TABLE_SCHEMA = database() and IS_VISIBLE = 'YES'
    group by TABLE_NAME, INDEX_NAME, NON_UNIQUE`.execute(db)
  const { rows: checks } = await sql<{ tbl: string, kind: string, cols: string, parent: string }>`
    select t.TABLE_NAME tbl, t.CONSTRAINT_TYPE kind,
      group_concat(k.COLUMN_NAME order by k.ORDINAL_POSITION separator ', ') cols,
      concat(max(k.REFERENCED_TABLE_NAME),'(',group_concat(k.REFERENCED_COLUMN_NAME order by k.ORDINAL_POSITION separator ', '),')') parent
    from information_schema.TABLE_CONSTRAINTS t
    left join information_schema.KEY_COLUMN_USAGE k on t.TABLE_SCHEMA = k.TABLE_SCHEMA and t.TABLE_NAME = k.TABLE_NAME
      and t.CONSTRAINT_NAME = k.CONSTRAINT_NAME
    where t.TABLE_SCHEMA = database() and t.ENFORCED = 'YES'
    group by t.TABLE_NAME, t.CONSTRAINT_TYPE, t.CONSTRAINT_NAME`.execute(db)
  for (const [name, { cols, constraints }] of Object.entries(tables)) {
    const actual = columns.find(t => t.name === name)?.columns.map(c => c.name)
    const local = checks.filter(c => c.tbl === name)
    const missing = constraints.some(s => {
      const fk = /^foreign key \((.+?)\) references (.+)$/.exec(s)
      if (fk) return !local.some(c => c.kind === 'FOREIGN KEY' && c.cols === fk[1] && c.parent === fk[2])
      const index = /^(primary key|unique key|key) ?(\w*) \((.+)\)$/.exec(s)
      return index && !indexes.some(i => i.tbl === name && i.name === (index[2] || 'PRIMARY') &&
        i.cols === index[3] && (index[1] === 'key' || !Number(i.non_unique)))
    })
    if (missing || !actual || !Object.keys(cols).every(c => actual.includes(c)) ||
      local.filter(c => c.kind === 'CHECK').length < constraints.filter(c => c.startsWith('check')).length) {
      throw new Error('memory_001 表结构不完整 ' + name)
    }
  }
}
