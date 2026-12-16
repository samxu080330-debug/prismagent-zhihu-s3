// Read-only follow-up after rev-revoke. Use a fresh process with no inherited cache.
import { connect } from '@prism/db'
import { sql } from 'kysely'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { mysqlRetrieval } from '../../../retrieval/src/index.ts'
import { sha256, space } from '../../../retrieval/src/types.ts'
import { localEncoder } from '../../../retrieval/manual/local.ts'
import { scan } from '../../../retrieval/src/ann/index.ts'
import { calibrationSize, deadIds, fractions, loadCorpus, permutation } from './bench-data.ts'
import { recall } from './metrics.ts'
import { scopeFor } from './mysql-scale.ts'

async function restart(dir: string, n: number) {
  const prior = JSON.parse(readFileSync(join(dir, 'mysql-' + n + '-rev-revoke.json'), 'utf8'))
  if (prior.revoked !== n / 10 || !prior.after.fingerprint) throw Error('revoke_first')
  const { data, meta, queries } = loadCorpus(dir, n)
  const scope = scopeFor(n, true), order = permutation(n, 2197301), dead = new Set(deadIds(n))
  const text = readFileSync(join(dir, 'texts.txt'), 'utf8')
  if (sha256(text) !== meta.sha256) throw Error('wrong_corpus')
  const bodies = text.trimEnd().split('\n')
  const model = await localEncoder(), db = connect()
  let at = 0
  try {
    const { rows: [status] } = await sql<{ n: number, revoked: number }>`
      select count(*) n, count(revoked_at) revoked from retrieval_head where scope_id = ${space(scope)}`.execute(db)
    if (status.n !== n || status.revoked !== dead.size) throw Error('expected_revoked_scope')
    const api = mysqlRetrieval(db, model.encoder, () => at, { strategy: 'auto', eligibility: 'revision' })
    async function inspect(query: number, fraction: number) {
      const count = Math.round(n * fraction)
      at = n - count
      const visible = order.slice(0, count).filter(i => !dead.has(i)).sort()
      const allowed = new Set(visible)
      const result = await api.search(scope, meta.queries[query], { mode: 'vector', limit: 10 })
      const ids = result.hits.map(h => Number(h.id))
      if (result.hits.some((h, i) => !allowed.has(ids[i]) || h.version !== 1 ||
        h.text !== bodies[ids[i]] || h.hash !== sha256(h.text))) throw Error('unauthorized_or_wrong_text')
      if (ids.length !== Math.min(10, allowed.size) || new Set(ids).size !== ids.length) throw Error('missing_hits')
      const truth = scan(visible, data.score(queries.row(query)), 10).map(r => r.id)
      return { query, fraction, ids, truth, recall10: recall(ids, truth) }
    }
    type Check = Awaited<ReturnType<typeof inspect>>
    const during: Check[] = [], after: Check[] = []
    const recovered = await api.rebuildCache(scope, async inserted => {
      if (inserted !== 128) return
      try { during.push(await inspect(calibrationSize, 0.01)) } finally { at = 0 }
    })
    if (recovered.fingerprint !== prior.after.fingerprint || recovered.count !== n - dead.size ||
        await api.settleCache() !== 'idle') throw Error('recovery_conflict')
    for (const f of fractions(n)) {
      for (let i = 0; i < 12; i++) after.push(await inspect(calibrationSize + i, f))
    }
    if (during.length !== 1 || during[0].recall10 !== 1) throw Error('no_cold_exact')
    return { n, recovered, during, after }
  } finally { await Promise.all([db.destroy(), model.close()]) }
}

if (import.meta.main) {
  const [dir, size, flag] = process.argv.slice(2)
  if (!/^prism_p1_retrieval_scale(_[a-z0-9_]+)?$/.test(process.env.P1_DB_NAME ?? '') ||
      !dir || flag !== '--manual') throw Error('use_dedicated_scale_database')
  const report = await restart(dir, Number(size))
  writeFileSync(join(dir, 'mysql-' + report.n + '-recovery.json'), JSON.stringify(report))
  console.log(report.n, report.recovered.count, report.during.length, report.after.length,
    report.recovered.fingerprint)
}
