import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { blind, load, splits, type Split } from './corpus.ts'
import { run } from './replay.ts'
import { arms, enforce, join as pair, metrics } from './score.ts'

export async function compare(split: Split) {
  const people = load(split)
  const timelines = people.map(blind)
  const dir = mkdtempSync(join(tmpdir(), 'prism-memory-'))
  try {
    const armsResult = []
    for (const arm of arms) {
      const samples = []
      const trace = []
      for (const [index, p] of timelines.entries()) {
        const twin = timelines.find(t => t.owner === p.twin)!
        const output = await run(arm, p, twin, dir)
        const sample = pair(people[index], output)
        samples.push(sample)
        trace.push({
          owner: p.owner, actions: sample.actions, queries: sample.observations.map(o => ({
            index: o.index, allowed: o.query.allowed, hits: o.actual.hits.map(h => h.owner + '/' + h.id),
            visible: o.actual.visible,
          })),
        })
      }
      const result = metrics(samples)
      enforce(result)
      if (arm === 'memory') assert.equal(result.visibilityErrors, 0, '双时间与授权可见集合错误')
      armsResult.push({ arm, result, trace })
    }
    return { split, arms: armsResult }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const out = process.argv[2]
  const requested = process.argv[3] ?? 'development'
  const use = splits.filter(s => s === requested || requested === 'all')
  assert.ok(use.length)
  const seen = new Set<string>()
  const reports = []
  for (const split of use) {
    const result = await compare(split)
    for (const row of result.arms[0].trace) {
      assert.ok(!seen.has(row.owner))
      seen.add(row.owner)
    }
    for (const { arm, result: m } of result.arms) console.log(split, arm, JSON.stringify(m))
    reports.push(result)
  }
  if (out && out !== '-') {
    const target = resolve(out)
    mkdirSync(target, { recursive: true })
    writeFileSync(join(target, 'timeline.json'), JSON.stringify({ synthetic: true, protocol: 'v2', reports }, null, 2) + '\n')
  }
}
