import { sql, type Kysely } from 'kysely'

// 只在数据库满足约束时记录 000。业务表从 001 开始。
export async function up(db: Kysely<unknown>) {
  const { rows: [row] } = await sql<{
    version: string, engine: string, charset: string, zone: string, mode: string
  }>`select version() as version, @@default_storage_engine as engine,
    @@character_set_database as charset, @@session.time_zone as zone, @@session.sql_mode as mode`.execute(db)
  if (!/^8\.4\./.test(row.version) || row.engine !== 'InnoDB' || row.charset !== 'utf8mb4'
      || row.zone !== '+00:00' || !/STRICT_(TRANS|ALL)_TABLES/.test(row.mode)) {
    throw new Error('需要 MySQL 8.4、InnoDB、utf8mb4、UTC 和严格模式')
  }
}
