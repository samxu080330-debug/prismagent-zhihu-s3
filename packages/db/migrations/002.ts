import { sql, type Kysely } from 'kysely'
import type { RunTables } from '../src/run/schema.ts'

const id = 'varchar(64) not null'
const n = 'int unsigned not null'
const big = 'bigint unsigned not null'
const signed = 'bigint not null'
const text = 'mediumtext not null'
const matter = { owner_id: id, matter_id: id, topic: n }
const step = { run_id: id, step_no: n }
const attempt = { ...step, attempt_no: n }
const op = { ...step, op_no: n }
const bucket = { layer: id, payer: id, subject_key: id, period: 'varchar(10) not null' }
const head = { ...matter, object_key: id, revision: n }
const scope = 'owner_id, matter_id, topic'
const stepKey = 'run_id, step_no'
const attemptKey = stepKey + ', attempt_no'
const bucketKey = 'layer, payer, subject_key, period'
const holdKey = attemptKey + ', ' + bucketKey
const opKey = stepKey + ', op_no'
const headKey = scope + ', object_key'
const pk = (cols: string) => 'primary key (' + cols + ')'
const fk = (cols: string, table: string, parent = cols) => 'foreign key (' + cols + ') references ' + table + '(' + parent + ')'
const matterRef = fk('owner_id, matter_id', 'matter')
const runRef = fk(scope + ', run_id', 'agent_run')
const stepRef = fk(stepKey, 'run_step')
const attemptRef = fk(attemptKey, 'run_attempt')

type Tables = { [K in keyof RunTables]: { columns: Record<keyof RunTables[K], string>, keys: string[] } }

const tables: Tables = {
  agent_grant: { columns: { ...matter, version: n }, keys: [pk(scope), matterRef] },
  agent_run: {
    columns: {
      ...matter, ...step, team_id: id, origin: text, profile: text, mode: id, funding: id, status: id,
      expected_matter_version: n, grant_version: n, version: n, generation: n,
      lease_owner: 'varchar(64)', lease_until: 'bigint unsigned', active_used_ms: big, active_since: 'bigint unsigned',
      deadline_ms: big, paused_at: 'bigint unsigned', pause: 'mediumtext', plan: text, notes: text,
      calls: n, actions: n, snapshot_version: n,
    },
    keys: [pk('run_id'), `unique key run_scope (${scope}, run_id)`, matterRef,
      'key reclaim (status, lease_until, run_id)', 'key old_pauses (status, paused_at, run_id)',
      "check (status in ('running','paused','done','failed','cancelled'))",
      'check ((lease_owner is null) = (lease_until is null))',
      "check ((status = 'running') = (active_since is not null))",
      "check ((status = 'paused') = (paused_at is not null))"],
  },
  active_task: {
    columns: { ...matter, run_id: id }, keys: [pk(scope), 'unique key task_run (run_id)', runRef],
  },
  run_request: {
    columns: { owner_id: id, request_id: id, run_id: id },
    keys: [pk('owner_id, request_id'), fk('owner_id, request_id', 'request_receipt'), fk('run_id', 'agent_run')],
  },
  run_step: {
    columns: { ...step, logical_key: id, attempts: n, winner: 'int unsigned', result: 'mediumtext' },
    keys: [pk(stepKey), 'unique key step_identity (run_id, logical_key)', fk('run_id', 'agent_run'),
      'check (attempts between 1 and 2)', 'check (winner is null or winner between 1 and attempts)'],
  },
  run_attempt: {
    columns: {
      ...attempt, guard: text, model_call: text, billing_day: 'char(10) not null', amount: big,
      settlement: id, started_at: big, closed_at: 'bigint unsigned', decision: 'varchar(64)',
    },
    keys: [pk(attemptKey), stepRef, 'check (attempt_no between 1 and 2)',
      'key unfinished (settlement, started_at, run_id)', "check (settlement in ('started','pending','settled','frozen'))"],
  },
  attempt_receipt: {
    columns: {
      ...attempt, provider: 'varchar(100) not null', billing_account_ref: 'varchar(128) not null',
      provider_request_id: 'varchar(512)', input_miss: big, input_hit: big, output_tokens: big, paid: big, received_at: big,
    },
    keys: [pk(attemptKey), attemptRef, 'unique key one_bill (provider, billing_account_ref, provider_request_id)'],
  },
  attempt_conflict: {
    columns: { ...attempt, incoming: text, received_at: big }, keys: [pk(attemptKey), attemptRef],
  },
  budget_bucket: {
    columns: { ...bucket, cap: big, settled: big, reserved: big, pending: big, frozen: n, version: n },
    keys: [pk(bucketKey), 'check (settled + reserved + pending <= cap)', 'check (frozen in (0, 1))'],
  },
  attempt_hold: {
    columns: { ...attempt, ...bucket, original: big, reserved: big, settled: big, pending: big, released: big, state: id },
    keys: [pk(holdKey), attemptRef, fk(bucketKey, 'budget_bucket'), `key reconcile (${bucketKey}, state)`,
      'check (settled + reserved + pending + released = original)'],
  },
  budget_event: {
    columns: {
      ...attempt, ...bucket, kind: id, event_no: n, reserved_delta: signed, pending_delta: signed,
      settled_delta: signed, at_ms: big,
    },
    keys: [pk(holdKey + ', kind, event_no'), fk(holdKey, 'attempt_hold')],
  },
  matter_op: {
    columns: {
      ...matter, ...op, op_kind: id, schema_v: n, payload: text, payload_hash: 'char(64) not null',
      expected_matter_version: n, grant_version: n,
    },
    keys: [pk(opKey), runRef, stepRef, `unique key scoped_op (${scope}, ${opKey})`],
  },
  op_source: {
    columns: { ...matter, ...op, message_id: id, source_version: n, start_offset: n, end_offset: n, quote: text },
    keys: [pk(opKey), fk(scope + ', ' + opKey, 'matter_op'),
      fk(scope + ', message_id, source_version', 'matter_message', scope + ', message_id, version'),
      'check (start_offset < end_offset)'],
  },
  op_effect: {
    columns: { ...op, part: id, mode: id, state: id },
    keys: [pk(opKey + ', part'), fk(opKey, 'matter_op'),
      "check ((mode = 'direct' and state = 'applied') or (mode = 'confirm' and state = 'pending'))"],
  },
  ledger_revision: {
    columns: { ...head, ...op, part: id, matter_version: n },
    keys: [pk(headKey + ', revision'), `unique key one_revision (${opKey}, part)`,
      fk(opKey + ', part', 'op_effect'), fk(scope + ', ' + opKey, 'matter_op')],
  },
  ledger_head: {
    columns: head, keys: [pk(headKey), fk(headKey + ', revision', 'ledger_revision')],
  },
}

// 只从静态表定义生成 DDL。每张表可重复建，校验被中断的迁移，尤其主键、唯一性、外键和检查约束。
export async function up<DB>(db: Kysely<DB>) {
  for (const [name, table] of Object.entries(tables)) {
    const columns = Object.entries(table.columns).map(([key, type]) => sql`${sql.id(key)} ${sql.raw(type)}`)
    const fields = sql.join([...columns, ...table.keys.map(k => sql.raw(k))])
    await sql`create table if not exists ${sql.table(name)} (${fields})
      engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin`.execute(db)
  }
  const actual = await db.introspection.getTables()
  const { rows } = await sql<{ tbl: string, kind: string, cols: string, parent: string | null }>`
    select tc.TABLE_NAME as tbl, tc.CONSTRAINT_TYPE as kind,
      group_concat(k.COLUMN_NAME order by k.ORDINAL_POSITION separator ', ') as cols,
      concat(max(k.REFERENCED_TABLE_NAME), '(',
        group_concat(k.REFERENCED_COLUMN_NAME order by k.ORDINAL_POSITION separator ', '), ')') as parent
    from information_schema.TABLE_CONSTRAINTS tc
    left join information_schema.KEY_COLUMN_USAGE k on k.TABLE_SCHEMA = tc.TABLE_SCHEMA and k.TABLE_NAME = tc.TABLE_NAME
      and k.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
    where tc.TABLE_SCHEMA = database() and tc.ENFORCED = 'YES'
    group by tc.TABLE_NAME, tc.CONSTRAINT_TYPE, tc.CONSTRAINT_NAME`.execute(db)
  const { rows: indexes } = await sql<{ tbl: string, idx: string, cols: string }>`
    select TABLE_NAME as tbl, INDEX_NAME as idx,
      group_concat(COLUMN_NAME order by SEQ_IN_INDEX separator ', ') as cols
    from information_schema.STATISTICS
    where TABLE_SCHEMA = database() and IS_VISIBLE = 'YES'
    group by TABLE_NAME, INDEX_NAME`.execute(db)
  for (const [name, table] of Object.entries(tables)) {
    const columns = actual.find(t => t.name === name)?.columns.map(c => c.name)
    const constraints = rows.filter(r => r.tbl === name)
    const incomplete = table.keys.some(k => {
      const index = /^key (\w+) \(([^)]+)\)/.exec(k)
      if (index) return !indexes.some(i => i.tbl === name && i.idx === index[1] && i.cols === index[2])
      const match = /^(primary key|unique|foreign key).*?\(([^)]+)\)(?: references (.+))?$/.exec(k)
      return match && !constraints.some(c => c.kind === match[1].toUpperCase() && c.cols === match[2]
        && (!match[3] || match[3] === c.parent))
    })
    if (incomplete || !columns || !Object.keys(table.columns).every(key => columns.includes(key))
      || constraints.filter(c => c.kind === 'CHECK').length < table.keys.filter(k => k.startsWith('check')).length) {
      throw new Error('002 表结构不完整 ' + name)
    }
  }
}
