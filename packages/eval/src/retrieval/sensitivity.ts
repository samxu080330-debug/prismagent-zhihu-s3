// A diagnostic after the main benchmark. Do not fit parameters on these observations.
// Hold the number of permitted IDs fixed and change their correlation with the query.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { AnnIndex, Hnsw, measuredEf, measuredPolicy, scan } from '../../../retrieval/src/ann/index.ts'
import { sha256 } from '../../../retrieval/src/types.ts'
import { calibrationSize, loadCorpus, permutation } from './bench-data.ts'
import { mean, recall } from './metrics.ts'

const size = 30_000, keep = 3_000
const cases = ['uniform', 'same-topic-first', 'exclude-topic'] as const
const routes = ['post', 'pre', 'graph', 'auto'] as const

export async function diagnose(dir: string) {
  const { data, queries, meta } = loadCorpus(dir, size)
  const text = readFileSync(join(dir, 'texts.txt'), 'utf8')
  if (sha256(text) !== meta.sha256) throw Error('invalid_text')
  // The generator starts with a two-character place and a two-character area.
  const names = text.split('\n').slice(0, size).map(line => line.slice(4, line.indexOf('发布')))
  const dictionary = [...new Set(names)].sort()
  if (dictionary.length !== 24 || dictionary.some(name => !name)) throw Error('unexpected_topics')
  const topics = names.map(name => dictionary.indexOf(name))
  const control = JSON.parse(readFileSync(join(dir, 'normal-30000.json'), 'utf8'))
  const graph = await Hnsw.build(data), index = new AnnIndex(data, graph)
  if (graph.fingerprint() !== control.fingerprint ||
      JSON.stringify(measuredPolicy) !== JSON.stringify(control.policy) || measuredEf !== control.efSearch) {
    throw Error('changed_parameters')
  }
  const orders = Array.from({ length: 12 }, (_, i) => permutation(size, 2197301 + 17011 * i))
  const records: {
    qid: number, topic: number, condition: typeof cases[number], truth: number[],
    hits: { strategy: typeof routes[number], ids: number[], recall: number }[],
    unrestricted: number[], unrestrictedGraph: number[],
  }[] = []
  const all = Uint32Array.from({ length: size }, (_, i) => i)
  for (let qid = calibrationSize; qid < queries.count; qid++) {
    const q = queries.row(qid), order = orders[qid % 12]
    const target = dictionary.filter(topic => meta.queries[qid].includes(topic))
    if (target.length !== 1) throw Error('ambiguous_topic')
    const topic = dictionary.indexOf(target[0])
    const related = order.filter(i => topics[i] === topic), rest = order.filter(i => topics[i] !== topic)
    if (related.length >= keep || rest.length < keep) throw Error('unbalanced_size')
    const unrestricted = scan(all, data.score(q), 10).map(r => r.id)
    const unrestrictedGraph = index.search(q, all, 10, { strategy: 'graph' }).rows.map(r => r.id)
    for (const condition of cases) {
      const allowed = condition === 'uniform' ? order.slice(0, keep)
        : condition === 'exclude-topic' ? rest.slice(0, keep)
        : Uint32Array.from([...related, ...rest.slice(0, keep - related.length)])
      allowed.sort()
      const mask = new Set(allowed)
      const truth = scan(allowed, data.score(q), 10).map(r => r.id)
      const hits = routes.map(strategy => {
        const ids = index.search(q, allowed, 10, { strategy }).rows.map(r => r.id)
        if (ids.some(i => !mask.has(i)) || new Set(ids).size !== ids.length) throw Error('forbidden_hit')
        if (condition === 'uniform') {
          const baseline = control.groups.find((g: { fraction: number, name: string, revokedPhase: boolean }) =>
            !g.revokedPhase && g.fraction === keep / size && g.name === strategy)
          const expected = baseline.rows[qid - calibrationSize]
          if (expected.query !== qid || String(expected.ids) !== String(ids) || String(expected.truth) !== String(truth)) {
            throw Error('not_reproducible')
          }
        }
        return { strategy, ids, recall: recall(ids, truth) }
      })
      records.push({ qid, topic, condition, truth, hits, unrestricted, unrestrictedGraph })
    }
  }
  const summary = cases.flatMap(condition => routes.map(strategy => {
    const group = records.filter(r => r.condition === condition)
    const values = group.map(r => r.hits.find(t => t.strategy === strategy)!.recall)
    return { condition, strategy, n: values.length, recall10: mean(values),
      zero: values.filter(v => !v).length, perfect: values.filter(v => v === 1).length }
  }))
  return { size, keep, policy: measuredPolicy, efSearch: measuredEf, fingerprint: graph.fingerprint(),
    dictionary, topics, summary, records }
}

if (import.meta.main) {
  const [dir, manual] = process.argv.slice(2)
  if (!dir || manual !== '--manual') throw Error('manual_only')
  const result = await diagnose(dir)
  writeFileSync(join(dir, 'filter-sensitivity.json'), JSON.stringify(result))
  console.log(JSON.stringify(result.summary))
}
