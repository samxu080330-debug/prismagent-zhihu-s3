import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'

export const seed = 1215007
export const hashes = {
  v1: '3e11a1939489e01cb9fb5ab37ab8ccc7524f75fd2e5573de2bab8dbd986a1a95',
  v2: 'f22e49092ea27b4aeaaba677927ff976d32c86f230f474e908175d3ed1720ac4',
}
export const read = (path: string) => readFileSync(new URL('../../../' + path, import.meta.url), 'utf8')
export const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export type Split = 'development' | 'calibration' | 'holdout'
export type Bit = 0 | 1
export interface Legacy {
  id: string
  scenario: string
  turns: string[]
  blocked: string[]
}
interface Family {
  family: string
  split: Split
  topic: string
  routes: [string, string]
  reasons: [string, string]
  questions: string[]
  cases: {
    id: string
    context: string
    order: number[]
    pair: boolean
    truth: Bit[]
    weights: number[]
    correctAt: number | null
  }[]
}

export function legacy(): Legacy[] {
  const items: Legacy[] = JSON.parse(read('eval/fixtures/v1/cases.json'))
  assert.equal(hash(items), hashes.v1)
  return items
}

export function families(): Family[] {
  const groups: Family[] = JSON.parse(read('eval/fixtures/v2/families.json'))
  assert.equal(hash(groups), hashes.v2)
  const seen = new Set<string>()
  const ids = new Set<string>()
  for (const group of groups) {
    assert.ok(!seen.has(group.family))
    seen.add(group.family)
    assert.equal(group.cases.length, 3)
    assert.equal(new Set(group.questions).size, 4)
    assert.equal(new Set(group.routes).size, 2)
    for (const item of group.cases) {
      assert.ok(!ids.has(item.id))
      ids.add(item.id)
      assert.deepEqual([...item.order].sort(), [0, 1, 2, 3])
      assert.ok(item.truth.length === 4 && item.truth.every(bit => bit === 0 || bit === 1))
      assert.ok(item.weights.length === 4 && item.weights.every(w => w > 0) && new Set(item.weights).size > 1)
    }
  }
  assert.deepEqual(['development', 'calibration', 'holdout'].map(s => groups.filter(g => g.split === s).length), [12, 4, 4])
  return groups
}

// 按事项、条件和事件类型取独立随机数。交换提问顺序不会替某一策略重新掷骰。
export function uniform(...key: (number | string)[]) {
  return createHash('sha256').update(JSON.stringify(key)).digest().readUInt32BE(0) / 2 ** 32
}

export interface Question {
  id: string
  text: string
  effects: [number, number] // 值为 1 时对两条路线的影响，值为 0 时取反
  cost: number
  prior: number
  weight: number
}

export interface PublicCase {
  topic: string
  routes: [string, string]
  reasons: [string, string]
  lean: 'none'
  assumption: string
  base: [number, number]
  questions: Question[]
}
export interface Scenario {
  id: string
  family: string
  split: Split
  visible: PublicCase
  hidden: { truth: Bit[], weights: number[], correctAt: number | null, pair: boolean }
}

export function scenarios(split: Split): Scenario[] {
  return families().filter(group => group.split === split).flatMap(group => group.cases.map(item => {
    const impacts: [number, number][] = [[0, 1], [0, 1], item.pair ? [0, 0] : [1, 0], [0, 0]]
    const questions = item.order.map((position, index) => ({
      id: 'g' + (index + 1), text: group.questions[position] + '？', effects: impacts[position],
      cost: 0.01, prior: 0.5, weight: 1,
    }))
    return {
      id: item.id, family: group.family, split,
      visible: {
        topic: group.topic + ' · ' + item.context, routes: group.routes, reasons: group.reasons, lean: 'none',
        assumption: '先假定两条路线都可选，条件有变化时重算。', base: item.pair ? [1, 0] : [0, 0], questions,
      },
      hidden: {
        truth: item.order.map(i => item.truth[i]), weights: item.order.map(i => item.weights[i]),
        correctAt: item.correctAt, pair: item.pair,
      },
    } satisfies Scenario
  }))
}
