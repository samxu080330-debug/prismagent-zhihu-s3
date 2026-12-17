// 只接收同域已确认票数和本次比较阈值。隐藏真值、未来答案、其他用户与跨域票数都留在评委侧。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { betaCDF, posterior } from '../../../memory/src/beta.ts'
import { calculate, type Vote } from '../../../memory/src/weights.ts'

const spec = { dimensions: ['a', 'b'] }
function vote(i: number, yes: boolean): Vote {
  return { key: String(i), sources: [String(i)], ref: { id: String(i), revision: 1 },
    score: { a: Number(yes), b: Number(!yes) } }
}
export function update(s: number, n: number, t: number) {
  assert.ok(Number.isInteger(n) && Number.isInteger(s) && s >= 0 && n >= s && n <= 20 && t >= 0.2 && t <= 0.8)
  const votes = Array.from({ length: n }, (_, i) => vote(i, i < s))
  const { alpha: { a, b } } = calculate(spec, votes, [])
  const scalar = posterior(0.5, s, n)
  assert.equal(scalar.a, a)
  assert.equal(scalar.b, b)
  if (n === 0 || scalar.sd > 0.278) return [0.5, 1 - t, (1 - t * t) / 2]
  const mean = a / (a + b)
  return [mean, betaCDF(1 - t, b, a), mean * betaCDF(1 - t, b, a + 1)]
}

if (import.meta.main) {
  const rows: [number, number, number][] = JSON.parse(readFileSync(0, 'utf8'))
  process.stdout.write(JSON.stringify(rows.map(args => update(...args))))
}
