import { connect, type Db } from '@prism/db'
import { sql, type RawBuilder } from 'kysely'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { CHUNK_VERSION, chunks, mysqlRetrieval, type CacheOptions, type Encoder } from '../../../retrieval/src/index.ts'
import { migrateRetrieval } from '../../../retrieval/src/migrate.ts'
import { asBlob, keyOf, sha256, space } from '../../../retrieval/src/types.ts'
import { localEncoder } from '../../../retrieval/manual/local.ts'
import { scan, type Dense } from '../../../retrieval/src/ann/index.ts'
import { calibrationSize, deadIds, fractions, loadCorpus, machine, permutation } from './bench-data.ts'
import { mean, quantile, recall } from './metrics.ts'

export const scopeFor = (n: number, revision = false) => ({ owner: 'local-benchmark-only', matter: (revision ? 'rev-' : 'sim-') + n,
  topic: 1, purpose: 'scale', grant: 1 })
const id = (i: number) => String(i).padStart(6, '0')
const strategies: [string, CacheOptions?][] = [
  ['mysql'], ['cached-exact', { strategy: 'exact' }], ['cached-auto', { strategy: 'auto' }],
  ['int8x4', { strategy: 'exact', format: 'int8', factor: 4 }],
  ['binaryx16', { strategy: 'exact', format: 'binary', factor: 16 }],
  ['rev-rows', { strategy: 'exact', eligibility: 'rows' }],
  ['rev-exact', { strategy: 'exact', eligibility: 'revision' }],
  ['rev-auto', { strategy: 'auto', eligibility: 'revision' }],
  ['rev-int8x4', { strategy: 'exact', format: 'int8', factor: 4, eligibility: 'revision' }],
  ['rev-binaryx16', { strategy: 'exact', format: 'binary', factor: 16, eligibility: 'revision' }],
]

// This test-only loader avoids 100,000 single-row inference and transaction round trips.
// Every row uses the same key derivation, BLOB representation, chunker and version as the package.
async function populate(db: Db, encoder: Encoder, data: Dense, texts: string[], order: Uint32Array,
  revision: boolean) {
  const n = data.count, s = scopeFor(n, revision), sid = space(s)
  const owner = mysqlRetrieval(db, encoder, () => 0)
  const snap = await owner.create(s)
  const { rows: [existing] } = await sql<{ n: number }>`select count(*) n from retrieval_source
    where scope_id = ${sid}`.execute(db)
  if (existing.n) throw Error('fresh_scale_scope_required')
  const expires = new Uint32Array(n)
  order.forEach((pos, i) => { expires[pos] = n - i })
  const started = performance.now()
  for (let start = 0; start < n; start += 200) {
    const sources: RawBuilder<unknown>[] = [], heads: RawBuilder<unknown>[] = [], parts: RawBuilder<unknown>[] = []
    for (let i = start; i < Math.min(n, start + 200); i++) {
      const text = texts[i], hash = sha256(text), source = id(i), split = chunks(text)
      if (split.length !== 1 || split[0].body !== text) throw Error('wrong_corpus_boundary')
      const key = keyOf(snap.index, source, 1, hash, 0, text.length, CHUNK_VERSION, encoder.version)
      sources.push(sql`(${sid}, ${source}, 1, ${hash}, ${text}, 0, ${expires[i]}, 0)`)
      heads.push(sql`(${sid}, ${source}, 1, 1)`)
      parts.push(sql`(${key}, ${sid}, ${source}, 1, ${snap.index}, ${hash}, 1, 0, ${text.length},
        ${CHUNK_VERSION}, ${encoder.version}, ${text}, ${JSON.stringify(split[0].anchors)}, ${asBlob(data.row(i))})`)
    }
    await db.transaction().execute(async tx => {
      await sql`insert into retrieval_source
        (scope_id, source_id, source_version, content_hash, original_text, valid_from, valid_to, recorded_at)
        values ${sql.join(sources)}`.execute(tx)
      await sql`insert into retrieval_head (scope_id, source_id, source_version, grant_version)
        values ${sql.join(heads)}`.execute(tx)
      await sql`insert into retrieval_chunk (chunk_id, scope_id, source_id, source_version,
        index_id, content_hash, grant_version, start_offset, end_offset, chunk_version,
        vector_version, body, anchors, embedding) values ${sql.join(parts)}`.execute(tx)
      await sql`update retrieval_scope set revision = revision + 1 where scope_id = ${sid}`.execute(tx)
    })
    if ((start + 200) % 10000 === 0) console.error('inserted', start + 200)
  }
  return { n, importMs: performance.now() - started }
}

// In a fresh process, keep the reference matrix and corpus alive on both sides.
// RSS can include allocator reservations, so report heap + ArrayBuffers separately.
async function retained() {
  if (!global.gc) return
  for (let i = 0; i < 3; i++) { await nextTurn(); global.gc() }
  const { heapUsed, arrayBuffers, rss } = process.memoryUsage()
  return { heapUsed, arrayBuffers, rss, tracked: heapUsed + arrayBuffers }
}

async function evaluate(db: Db, encoder: Encoder, data: Dense, questions: string[], order: Uint32Array,
  texts: string[], step: string) {
  const n = data.count, scope = scopeFor(n, step.startsWith('rev-')), sid = space(scope)
  const variant = strategies.find(([name]) => name === step)
  if (!variant) throw Error('unknown_method')
  let at = 0, query: Float32Array | undefined
  const api = mysqlRetrieval(db, { ...encoder, async query(text) {
    query = await encoder.query(text)
    return query
  } }, () => at, variant[1])
  const { rows: [status] } = await sql<{ n: number, revoked: number }>`select count(*) n, count(revoked_at) revoked
    from retrieval_head where scope_id = ${sid}`.execute(db)
  if (status.n !== n || status.revoked) throw Error('wrong_initial_state')
  const baseline = await retained()
  const start = performance.now()
  const cache = variant[1] ? await api.rebuildCache(scope) : undefined
  if (cache && cache.count !== n) throw Error('cache_not_complete')
  const buildMs = performance.now() - start
  const loaded = await retained()
  const memory = loaded && baseline ? {
    baseline, loaded, trackedDelta: loaded.tracked - baseline.tracked, rssDelta: loaded.rss - baseline.rss,
  } : undefined
  const results = []
  for (const fraction of fractions(n)) {
    const count = Math.round(n * fraction)
    at = n - count
    const allowed = order.slice(0, count).sort(), mask = new Set(allowed)
    const rows = []
    for (let i = -2; i < 24; i++) {
      const qid = calibrationSize + i, text = questions[qid]
      const t = performance.now()
      const result = await api.search(scope, text, { mode: 'vector', limit: 10 })
      const ms = performance.now() - t
      if (i < 0) continue
      const top = result.hits.map(h => Number(h.id))
      const truth = scan(allowed, data.score(query!), 10).map(r => r.id)
      const leaks = result.hits.filter(h => !mask.has(Number(h.id)) ||
        h.version !== 1 || h.text !== texts[Number(h.id)] || h.hash !== sha256(h.text)).length
      rows.push({ query: qid, top, truth, ms, recall: recall(top, truth), leaks })
    }
    const report = { n, fraction, step, recall10: mean(rows.map(r => r.recall)), p50Ms: quantile(rows.map(r => r.ms), 0.5),
      p95Ms: quantile(rows.map(r => r.ms), 0.95), forbidden: rows.reduce((s, r) => s + r.leaks, 0) }
    console.error(JSON.stringify(report))
    results.push({ ...report, rows })
  }
  return { results, cache, buildMs, memory, nodePeak: process.resourceUsage().maxRSS * 1024 }
}

// One independent writer invalidates exactly ten percent using a single atomic scope revision.
// Intentionally do not notify the reader's graph. MySQL must win even with a stale cache.
async function revoke(db: Db, encoder: Encoder, data: Dense, questions: string[], order: Uint32Array,
  revision: boolean) {
  const n = data.count, scope = scopeFor(n, revision), sid = space(scope), dead = deadIds(n)
  const ids = new Set(dead), other = connect()
  let at = 0
  const api = mysqlRetrieval(db, encoder, () => at, revision
    ? { strategy: 'auto', eligibility: 'revision' } : { strategy: 'exact' })
  const before = await api.rebuildCache(scope)
  if (before.count !== n) throw Error('unexpected_start_count')
  try {
    await other.transaction().execute(async tx => {
      await sql`select revision from retrieval_scope where scope_id = ${sid} for update`.execute(tx)
      for (let i = 0; i < dead.length; i += 500) {
        const targets = Array.from(dead.subarray(i, i + 500), id)
        await sql`update retrieval_head set revoked_at = 0
          where scope_id = ${sid} and source_id in (${sql.join(targets)})`.execute(tx)
      }
      await sql`update retrieval_scope set revision = revision + 1 where scope_id = ${sid}`.execute(tx)
    })
  } finally { await other.destroy() }
  const { rows: [actual] } = await sql<{ n: number }>`select count(*) n from retrieval_head
    where scope_id = ${sid} and revoked_at is not null`.execute(db)
  if (actual.n !== n / 10) throw Error('wrong_revocation_count')
  const checks = []
  for (const fraction of fractions(n)) {
    const count = Math.round(n * fraction), allow = new Set(order.slice(0, count))
    at = n - count
    let total = 0, stale = 0, outside = 0
    const returnedIds: number[][] = []
    for (const q of questions.slice(calibrationSize, calibrationSize + 12)) {
      const results = (await api.search(scope, q, { mode: 'vector', limit: 10 })).hits
      returnedIds.push(results.map(h => Number(h.id)))
      total += results.length
      stale += results.filter(h => ids.has(Number(h.id))).length
      outside += results.filter(h => !allow.has(Number(h.id))).length
      const expected = Math.min(10, [...allow].filter(i => !ids.has(i)).length)
      if (results.length !== expected) throw Error('no_results_or_partial')
    }
    checks.push({ fraction, total, stale, outside, returnedIds })
  }
  at = 0
  const after = await api.rebuildCache(scope)
  if (after.count !== n - dead.length) throw Error('unexpected_end_count')
  return { revoked: actual.n, before, after, checks }
}

if (import.meta.main) {
  const [dir, size, step, flag] = process.argv.slice(2)
  if (!/^prism_p1_retrieval_scale(_[a-z0-9_]+)?$/.test(process.env.P1_DB_NAME ?? '') ||
    flag !== '--manual' || !dir) throw Error('use_dedicated_scale_database')
  const n = Number(size), { data, meta } = loadCorpus(dir, n), order = permutation(n, 2197301)
  const text = readFileSync(join(dir, 'texts.txt'), 'utf8')
  if (sha256(text) !== meta.sha256) throw Error('invalid_corpus_text')
  const texts = text.trimEnd().split('\n'), db = connect(), model = await localEncoder()
  try {
    await migrateRetrieval(db)
    const info = (await sql`select version() as version, @@ngram_token_size as ngram,
      @@innodb_buffer_pool_size as bufferBytes`.execute(db)).rows[0]
    const revision = step.startsWith('rev-')
    const result = ['setup', 'rev-setup'].includes(step) ? await populate(db, model.encoder, data, texts, order, revision)
      : ['revoke', 'rev-revoke'].includes(step) ? await revoke(db, model.encoder, data, meta.queries, order, revision)
      : await evaluate(db, model.encoder, data, meta.queries, order, texts, step)
    writeFileSync(join(dir, 'mysql-' + n + '-' + step + '.json'),
      JSON.stringify({ ...result, machine: machine(), info, python: model.stats(), n, step }))
    if (('checks' in result && result.checks.some(c => c.outside || c.stale)) ||
        ('results' in result && result.results.some(r => r.forbidden))) throw Error('forbidden_hits')
    console.log(n, step, 'done')
  } finally { await Promise.all([db.destroy(), model.close()]) }
}
