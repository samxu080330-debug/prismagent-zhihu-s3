import { localEncoder, localReranker, encoderRevision, rerankerRevision } from '../../../retrieval/manual/local.ts'
import { bm25, fuse } from '../../../retrieval/src/rank.ts'
import { dot, type Encoder, type Ranked, type Reranker } from '../../../retrieval/src/types.ts'
import { appendix } from './fixtures.ts'
import { quality, type Label } from './metrics.ts'

export async function replay(encoder: Encoder, rerank: Reranker) {
  const { questions, docs, digest, excluded } = appendix()
  const order = new Map(docs.map((d, i) => [d.key, i]))
  const compare = (a: Ranked, b: Ranked) => b.score - a.score || order.get(a.key)! - order.get(b.key)!
  const vectors = await encoder.documents(docs.map(r => r.body))
  const logs: (typeof questions[number] & {
    top5: Record<'bm25' | 'vector' | 'rrf' | 'rerank', string[]>
  })[] = []
  for (const row of questions) {
    const q = await encoder.query(row.query)
    const left = bm25(row.query, docs, compare)
    const right = docs.map(({ key }, i) => ({ key, score: dot(q, vectors[i]) })).sort(compare).slice(0, 20)
    const top = (p: Ranked[]) => p.slice(0, 5).map(r => r.key)
    const rrf = top(fuse([left, right], compare))
    const logits = await rerank(row.query, rrf.map(k => docs[order.get(k)!].body), new AbortController().signal)
    if (logits.length !== rrf.length || !logits.every(Number.isFinite)) throw Error('invalid_reranker')
    const reordered = rrf.map((id, i) => ({ id, score: logits[i] })).sort((a, b) => b.score - a.score).map(v => v.id)
    logs.push({ ...row, top5: { bm25: top(left), vector: top(right), rrf, rerank: reordered } })
  }
  const labels = new Map<string, Label>(docs.map(d => [d.key, 'gold']))
  const methods = ['bm25', 'vector', 'rrf', 'rerank'] as const
  const summary = Object.fromEntries(methods.map(key => {
    const { ndcg5, hit1, hit3, hit5 } = quality(logs.map(r => ({ gold: r.gold, top: r.top5[key], ms: 0 })), labels)
    return [key, { ndcg5, hit1, hit3, hit5 }]
  }))
  return { purpose: 'development-reproduction-only', digest, excluded, candidates: docs.length, summary, logs }
}

if (import.meta.main) {
  if (!process.argv.includes('--local-onnx')) throw new Error('manual_only')
  const embed = await localEncoder()
  try {
    const cross = await localReranker()
    try {
      const data = await replay(embed.encoder, cross.rerank)
      console.log(JSON.stringify({ ...data, encoderRevision, rerankerRevision,
        encoder: embed.stats(), reranker: cross.stats() }, null, 2))
    } finally { await cross.close() }
  } finally { await embed.close() }
}
