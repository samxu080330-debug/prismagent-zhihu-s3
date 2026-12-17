import { sql, type Kysely } from 'kysely'

// 一个主体、领域、用途与维度映射一行。批准计数独立保留，撤销不能复用旧版本号。
export async function up<DB>(db: Kysely<DB>) {
  await sql`create table if not exists memory_profile (
    owner_id varchar(64) not null, domain_id varchar(64) not null, purpose_id varchar(64) not null,
    row_key char(64) not null, prior_version int unsigned not null, payload mediumtext not null,
    primary key (owner_id, domain_id, purpose_id, row_key),
    foreign key (owner_id, domain_id, purpose_id) references memory_head(owner_id, domain_id, purpose_id),
    check (json_valid(payload)),
    check (prior_version = cast(json_unquote(json_extract(payload, '$.serial')) as unsigned))
  ) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin`.execute(db)
  const { rows } = await sql<{ cols: string, linked: number }>`
    select group_concat(if(CONSTRAINT_NAME='PRIMARY', COLUMN_NAME, null) order by ORDINAL_POSITION) cols,
      sum(if(REFERENCED_TABLE_NAME='memory_head' and REFERENCED_COLUMN_NAME = COLUMN_NAME, 1, 0)) linked
    from information_schema.KEY_COLUMN_USAGE
    where TABLE_SCHEMA = database() and TABLE_NAME = 'memory_profile'`.execute(db)
  if (rows[0].cols !== 'owner_id,domain_id,purpose_id,row_key' || Number(rows[0].linked) !== 3) {
    throw new Error('memory_002 表结构不完整')
  }
  await sql`select prior_version, payload from memory_profile limit 0`.execute(db)
}
