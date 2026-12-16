import { sql, type Kysely } from 'kysely'

// 001 只有位置和消息版本。先给旧行保留 NULL，再仅为后续 INSERT 设置默认值。
// 编辑消息的旧代码会复制 SELECT * 的整行，INVISIBLE 确保新版本不会继承上一版的时间。
export async function up<DB>(db: Kysely<DB>) {
  async function inspect() {
    const { rows } = await sql<{ kind: string, nullable: string, def: string | null, extra: string }>`
      select COLUMN_TYPE kind, IS_NULLABLE nullable, COLUMN_DEFAULT def, EXTRA extra
      from information_schema.COLUMNS
      where TABLE_SCHEMA = database() and TABLE_NAME = 'matter_message'
        and COLUMN_NAME = 'memory_spoken_at'`.execute(db)
    const col = rows[0]
    if (col && (col.kind !== 'datetime(3)' || col.nullable !== 'YES' || !col.extra.includes('INVISIBLE') ||
      /on update/i.test(col.extra) || (col.def !== null && col.def.toLowerCase() !== 'current_timestamp(3)'))) {
      throw new Error('memory_spoken_at 列定义不匹配')
    }
    return col
  }
  let column = await inspect()
  if (!column) {
    try {
      await sql`alter table matter_message add column memory_spoken_at datetime(3) null default null invisible`.execute(db)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ER_DUP_FIELDNAME') throw error
    }
    column = await inspect()
  }
  if (!column?.def) {
    await sql`alter table matter_message modify column memory_spoken_at datetime(3)
      null default current_timestamp(3) invisible`.execute(db)
    if (!(await inspect())?.def) throw new Error('memory_spoken_at 未设置默认时间')
  }
}
