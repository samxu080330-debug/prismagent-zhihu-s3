import { check } from './rules.ts'

// 正参数的 log Γ。Beta 比值用对数域计算，避免成百次回访后分子分母同时溢出。
function logGamma(z: number): number {
  if (z < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z)
  const c = [
    676.5203681218851, -1259.1392167224028, 771.3234287776531, -176.6150291621406,
    12.507343278686905, -0.13857109526572012, 9.984369578019572e-6, 1.5056327351493116e-7,
  ]
  let sum = 0.9999999999998099
  for (let j = 0; j < c.length; j++) sum += c[j] / (z + j)
  const t = z + 6.5
  return 0.5 * Math.log(2 * Math.PI) + (z - 0.5) * Math.log(t) - t + Math.log(sum)
}

function fraction(x: number, a: number, b: number) {
  const safe = (z: number) => Math.abs(z) < 1e-280 ? 1e-280 : z
  let c = 1
  let d = 1 / safe(1 - (a + b) * x / (a + 1))
  let result = d
  for (let n = 1; n <= 512; n++) {
    const a2 = a + 2 * n
    const first = n * (b - n) * x / ((a2 - 1) * a2)
    d = 1 / safe(1 + first * d)
    c = safe(1 + first / c)
    result *= c * d
    const second = -(a + n) * (a + b + n) * x / (a2 * (a2 + 1))
    d = 1 / safe(1 + second * d)
    c = safe(1 + second / c)
    result *= c * d
    if (Math.abs(c * d - 1) < 2e-14) return result
  }
  throw new Error('beta-convergence')
}

export function betaCDF(x: number, a: number, b: number): number {
  check([x, a, b].every(Number.isFinite) && x >= 0 && x <= 1 && a > 0 && b > 0)
  if (x === 0 || x === 1) return x
  const front = Math.exp(logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log1p(-x))
  const cdf = x < (a + 1) / (a + b + 2)
    ? front * fraction(x, a, b) / a
    : 1 - front * fraction(1 - x, b, a) / b
  return Math.min(1, Math.max(0, cdf))
}
function quantile(p: number, a: number, b: number) {
  let lo = 0, hi = 1
  for (let i = 0; i < 52; i++) {
    const x = (lo + hi) / 2
    if (betaCDF(x, a, b) < p) lo = x
    else hi = x
  }
  return (lo + hi) / 2
}

export const kappa = 12
export function posterior(g: number, s: number, n: number, strength = kappa) {
  check([g, s, n, strength].every(Number.isFinite) && g > 0 && g < 1 && strength > 0 && n >= s && s >= 0)
  const a = strength * g + s
  const b = strength * (1 - g) + (n - s)
  const mean = a / (a + b)
  return { a, b, mean, sd: Math.sqrt(mean * (1 - mean) / (a + b + 1)) }
}
export function marginal(a: number, b: number) {
  const mean = a / (a + b)
  return {
    a, b, sd: Math.sqrt(mean * (1 - mean) / (a + b + 1)),
    low: quantile(0.025, a, b), high: quantile(0.975, a, b),
  }
}
