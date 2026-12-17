// Isolate only the SQL authorization list after the 10% revocation. No BLOB or text returned.
import { connect } from '@prism/db'
import { sql } from 'kysely'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { permittedRows } from '../../../retrieval/src/mysql.ts'
import { sha256, space } from '../../../retrieval/src/types.ts'
import { deadIds, fractions, permutation } from './bench-data.ts'
import { scopeFor } from './mysql-scale.ts'

async function compare(n: number) {
  const scope = scopeFor(n, true), db = connect(), results = []
  try {
    const { rows: [status] } = await sql<{ n: number, revoked: number, idx: string }>`
      select count(*) n, count(h.revoked_at) revoked, s.index_id as idx from retrieval_scope s
      join retrieval_head h on s.scope_id = h.scope_id where s.scope_id = ${space(scope)}
      group by s.index_id`.execute(db)
    if (status.n !== n || status.revoked !== n / 10) throw Error('expected_revoked_scope')
    const dead = new Set(deadIds(n)), order = permutation(n, 2197301)
    for (const fraction of fractions(n).reverse()) {
      const count = Math.round(n * fraction)
      const expected = order.slice(0, count).filter(i => !dead.has(i)).sort()
      let digest = ''
      // AB then BA. Only two observations per plan. These are not latency percentiles.
      for (const sourceFirst of [false, true, true, false]) {
        const statement = permittedRows(scope, status.idx, n - count, sourceFirst)
        const { rows: plan } = await sql<{ table: string }>`explain ${statement}`.execute(db)
        const t0 = performance.now()
        const { rows } = await statement.execute(db)
        const ms = performance.now() - t0
        if (rows.length !== expected.length ||
            rows.some((r, i) => Number(r.source) !== expected[i] || r.start !== 0)) throw Error('permissions_changed')
        const ids = sha256(JSON.stringify(rows.map(r => r.id)))
        if (digest && digest !== ids) throw Error('plans_disagree')
        digest = ids
        const joinOrder = plan.map(r => r.table).join(','),
          row = { fraction, sourceFirst, joinOrder, ms, returned: rows.length, ids }
        results.push(row)
        console.log(n, fraction, sourceFirst, joinOrder, ms.toFixed(2), rows.length)
      }
    }
    return { n, revoked: status.revoked, results }
  } finally { await db.destroy() }
}

if (import.meta.main) {
  const [dir, size, flag] = process.argv.slice(2)
  if (!/^prism_p1_retrieval_scale(_[a-z0-9_]+)?$/.test(process.env.P1_DB_NAME ?? '') ||
    !dir || !['4000', '10000', '100000'].includes(size) || flag !== '--manual') {
    throw Error('use_dedicated_scale_database')
  }
  const result = await compare(Number(size))
  writeFileSync(join(dir, 'mysql-' + size + '-order.json'), JSON.stringify(result))
}
