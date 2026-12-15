import assert from 'node:assert/strict'
import { hash, hashes, read, scenarios, seed, type Split } from './fixtures.ts'
import { branch, tenCases } from './replay.ts'
import { fakeReference, runReference, skill } from './reference.ts'
import { defaults, fixed, random, runCase } from './simulator.ts'
import { paired, summary } from './statistics.ts'
import { comparePlanners } from './planning.ts'
import { replayB1 } from './b1.ts'

export async function run(split: Split) {
  const cases = scenarios(split)
  const ids = cases.map(s => s.id)
  const left = [], right = [], b1 = [], b2 = []
  for (const item of cases) {
    left.push(await runCase(item, fixed))
    right.push(await runCase(item, random(seed)))
    b1.push(await runReference(item, fakeReference('B1')))
    b2.push(await runReference(item, fakeReference('B2')))
  }
  const ten = tenCases()
  const branches = [branch('S1'), branch('S2')]
  const result = {
    manifest: {
      commit: process.env.GITHUB_SHA ?? 'local', split, environment: defaults, hashes,
      annotation: hash(JSON.parse(read('eval/fixtures/v2/observed.json'))), skill: hash(skill),
      model: 'fake', priceBook: null, concurrency: 1, capability: 'offline-v2', clock: 'unmeasured',
    },
    v1: ten.map(({ id, winner, left, right }) => ({
      id, winner, left: left.uselessTurns, right: right.uselessTurns,
      turns: left.turns, questionTurns: [left.questionTurns, right.questionTurns],
    })),
    branches, fixed: summary(ids, left), random: summary(ids, right), fixedMinusRandom: paired(left, right),
    planning: split === 'development' ? await comparePlanners() : null,
    genericB1: split === 'development' ? await replayB1() : null,
    references: { mode: 'fake', B1: summary(ids, b1), B2: summary(ids, b2), blindScore: null, costMicroCny: null, elapsedMs: null },
    fingerprint: hash([left, right, b1, b2, branches, ten]),
  }
  return result
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  if (args.some(a => !['--ci', '--calibration', '--unlock-holdout'].includes(a)) || args.length > 1) throw new Error('invalid_arguments')
  const split = args.includes('--calibration') ? 'calibration' : args.includes('--unlock-holdout') ? 'holdout' : 'development'
  if (process.env.CI && split !== 'development') throw new Error('ci_development_only')
  const report = await run(split)
  console.log(JSON.stringify(report, null, 2))
  if (args.includes('--ci')) {
    assert.ok(report.branches.every(b => b.pass))
    assert.ok(report.genericB1?.scope === 'transport-only' && report.genericB1.attempts >= scenarios('development').length
      && !report.genericB1.pending)
    assert.ok(report.v1.every(row => !row.left.length && !row.right.length))
    assert.ok(report.planning && Object.values(report.planning.summaries).every(s => !s.afterRefusal && !s.policyErrors))
    assert.deepEqual({ fingerprint: report.fingerprint, skill: report.manifest.skill, annotation: report.manifest.annotation },
      JSON.parse(read('eval/fixtures/v2/development-lock.json')), 'Review changed traces before updating the development lock')
  }
}
