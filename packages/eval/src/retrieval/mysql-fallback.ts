// Confirm the production SQL branch after a cache revision mismatch. The marker
// never had a source row. It advances the revision without changing any gold IDs.
import { connect } from '@prism/db'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { localEncoder } from '../../../retrieval/manual/local.ts'
import { mysqlRetrieval } from '../../../retrieval/src/index.ts'
import { scan } from '../../../retrieval/src/ann/index.ts'
import { calibrationSize, deadIds, fractions, loadCorpus, permutation } from './bench-data.ts'
import { scopeFor } from './mysql-scale.ts'

async function verify(dir: string, n: number) {
  const { data, queries, meta } = loadCorpus(dir, n)
  const scope = scopeFor(n, true), dead = new Set(deadIds(n)), order = permutation(n, 2197301)
  const model = await localEncoder(), db = connect(), other = connect()
  let at = 0
  try {
    const api = mysqlRetrieval(db, model.encoder, () => at, { strategy: 'exact', eligibility: 'revision' })
    const cache = await api.rebuildCache(scope)
    if (cache.count !== n - dead.size) throw Error('expected_revoked_scope')
    const writer = mysqlRetrieval(other, model.encoder, () => at)
    if (!await writer.invalidate(scope, 'synthetic-check-' + randomUUID(), 'revoke')) {
      throw Error('revision_not_changed')
    }
    const records = []
    for (const [j, fraction] of fractions(n).entries()) {
      const allowed = Math.round(n * fraction), qid = calibrationSize + j
      at = n - allowed
      const visible = order.slice(0, allowed).filter(i => !dead.has(i)).sort()
      const truth = scan(visible, data.score(queries.row(qid)), 10).map(r => r.id)
      const t = performance.now()
      const out = await api.search(scope, meta.queries[qid], { mode: 'vector', limit: 10 })
      const ms = performance.now() - t
      const top = out.hits.map(h => Number(h.id))
      if (String(top) !== String(truth)) throw Error('mismatch_after_revision_change')
      records.push({ qid, fraction, ms, top, truth })
    }
    return { n, cache, records }
  } finally { await Promise.all([db.destroy(), other.destroy(), model.close()]) }
}

if (import.meta.main) {
  const [dir, size, flag] = process.argv.slice(2)
  if (!/^prism_p1_retrieval_scale(_[a-z0-9_]+)?$/.test(process.env.P1_DB_NAME ?? '') ||
    !dir || !['4000', '10000', '100000'].includes(size) || flag !== '--manual') {
    throw Error('use_dedicated_scale_database')
  }
  const result = await verify(dir, Number(size))
  writeFileSync(join(dir, 'mysql-' + size + '-fallback.json'), JSON.stringify(result))
  console.log(size, result.records.map(r => r.ms.toFixed(2)))
}
