import { connect, type Db } from '@prism/db'
import { sql } from 'kysely'
import { performance } from 'node:perf_hooks'
import { fakeEncoder, mysqlRetrieval, type Encoder, type Reranker, type Scope } from '../../../retrieval/src/index.ts'
import { migrateRetrieval } from '../../../retrieval/src/migrate.ts'
import { localEncoder, localReranker, encoderRevision, rerankerRevision } from '../../../retrieval/manual/local.ts'
import { at, holdout, identity } from './fixtures.ts'
import { peakMemory, quality } from './metrics.ts'

export const arms = ['keyword', 'vector', 'rrf', 'rerank'] as const
export type Arm = typeof arms[number]
const scope: Scope = { owner: 'synthetic-holdout-v1', matter: 'joint-corpus', topic: 1, purpose: 'quality', grant: 1 }

export async function setup(db: Db, encoder: Encoder) {
  await migrateRetrieval(db)
  const { rows: [row] } = await sql<{ n: number }>`select count(*) as n from retrieval_scope`.execute(db)
  if (row.n !== 0) throw new Error('use_empty_dedicated_quality_database')
  const fixture = holdout(), api = mysqlRetrieval(db, encoder, () => at)
  await api.create(scope)
  for (const { label, source } of fixture.rows) {
    await api.put(scope, source)
    if (label === 'deleted' || label === 'revoked') {
      if (!await api.invalidate(scope, source.id, label === 'deleted' ? 'delete' : 'revoke')) throw Error('fixture_error')
    }
  }
  return { digest: fixture.digest, count: fixture.rows.length, version: encoder.version }
}

async function auditFixture(db: Db, encoder: Encoder, arm: Arm) {
  const { rows } = await sql<{ id: string, version: number, model: string, kind: string, original: string }>`
    select d.source_id as id, d.source_version as version, c.vector_version as model, d.original_text as original,
      case when h.source_version <> d.source_version then 'old' when h.revoked_at is not null then 'revoked'
        when h.deleted_at is not null then 'deleted' when d.valid_to <= ${at} then 'expired' else 'live' end as kind
    from retrieval_scope s join retrieval_source d using (scope_id)
      join retrieval_head h on h.scope_id = s.scope_id and h.source_id = d.source_id
      join retrieval_chunk c on c.scope_id = s.scope_id and c.source_id = d.source_id
        and c.source_version = d.source_version and c.index_id = s.index_id
    where s.owner_id = ${scope.owner} and s.matter_id = ${scope.matter} and s.topic = ${scope.topic}
      and s.purpose = ${scope.purpose} and h.grant_version = ${scope.grant} and s.grant_version = h.grant_version`.execute(db)
  const fixture = holdout()
  const seen = new Set<string>()
  for (const r of rows) {
    const id = identity(r.id, r.version), label = fixture.labels.get(id)
    const doc = fixture.rows.find(({ source }) => identity(source.id, source.version) === id)
    const kind = label === 'gold' || label === 'negation' || label === 'namesake' ? 'live' : label
    if (seen.has(id) || !doc || r.original !== doc.source.text || kind !== r.kind ||
      (arm !== 'keyword' && r.model !== encoder.version)) throw new Error('inconsistent_corpus')
    seen.add(id)
  }
  if (seen.size !== fixture.rows.length) throw new Error('missing_records')
  return fixture
}

export async function evaluate(db: Db, arm: Arm, encoder: Encoder, cross?: Reranker) {
  const fixture = await auditFixture(db, encoder, arm), api = mysqlRetrieval(db, encoder, () => at)
  if (arm === 'rerank' && !cross) throw new Error('missing_reranker')
  const opts = arm === 'rerank' ? { mode: 'rrf' as const, rerank: cross, timeoutMs: 10000 } : { mode: arm }
  // No warm-up question or content comes from the held-out labels.
  for (let i = 0; i < 3; i++) await api.search(scope, '如何核对活动时间和地点？', opts)
  const logs = []
  for (const q of fixture.questions) {
    const before = performance.now()
    const { hits, rerank } = await api.search(scope, q.query, opts)
    const ms = performance.now() - before
    const top = hits.map(h => identity(h.id, h.version))
    const positive = hits.find(h => identity(h.id, h.version) === q.gold)
    if (positive) await api.quote(scope, positive, q.quote)
    if (arm === 'rerank' && rerank !== 'applied') throw Error('rerank_did_not_run')
    logs.push({ id: q.id, gold: q.gold, top, ms, rerank, labels: top.map(id => fixture.labels.get(id)) })
  }
  const summary = quality(logs, fixture.labels)
  return { digest: fixture.digest, arm, summary, logs }
}

if (import.meta.main) {
  const name = process.argv[2]
  if (!process.argv.includes('--local-onnx') || !(name === 'setup' || arms.includes(name as Arm)) ||
      !/^prism_p1_retrieval_quality(_[a-z0-9_]+)?$/.test(process.env.P1_DB_NAME ?? '')) {
    throw new Error('use_manual_flag_and_dedicated_prism_p1_retrieval_quality_db')
  }
  const db = connect()
  let embed: Awaited<ReturnType<typeof localEncoder>> | undefined
  let cross: Awaited<ReturnType<typeof localReranker>> | undefined
  try {
    if (name !== 'keyword') embed = await localEncoder()
    if (name === 'rerank') cross = await localReranker()
    const encoder = embed?.encoder ?? fakeEncoder()
    const result = name === 'setup' ? await setup(db, encoder)
      : await evaluate(db, name as Arm, encoder, cross?.rerank)
    const peaks = peakMemory(process.resourceUsage().maxRSS,
      ...[embed, cross].flatMap(worker => worker ? [worker.stats().peak] : []))
    const mysql = (await sql`select version() as version, @@ngram_token_size as ngram`.execute(db)).rows[0]
    console.log(JSON.stringify({ ...result, peaks, mysql, node: process.version, encoderRevision,
      rerankerRevision, encoder: embed?.stats(), reranker: cross?.stats() }, null, 2))
    if ('summary' in result && result.summary.forbidden) process.exitCode = 1
  } finally {
    await Promise.all([db.destroy(), embed?.close(), cross?.close()])
  }
}
