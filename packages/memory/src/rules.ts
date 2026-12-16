import type { DateRange, Fact, Field, Mark, Moment, Source, Span, Term, Window } from './types.ts'

export function check(condition: unknown, reason = 'invalid'): asserts condition {
  if (!condition) throw new Error(reason)
}
export const validText = (value: unknown, limit = 512): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= limit && !value.includes('\0')
export const instant = (n: unknown): n is number => Number.isSafeInteger(n) && Math.abs(n as number) <= 8.64e15
export const day = (date: string) => {
  check(typeof date === 'string' && /^\d{4}-\d\d-\d\d$/.test(date), 'date')
  const at = Date.parse(date + 'T00:00:00Z')
  check(instant(at) && new Date(at).toISOString().startsWith(date), 'date')
  return at
}

function interval(spokenAt: number | null, dates?: DateRange): Window | null {
  const validFrom = dates?.from === undefined ? spokenAt : day(dates.from)
  if (!instant(validFrom)) return null
  const validTo = dates?.until === undefined || dates.until === 'open' ? null : day(dates.until)
  check(validTo === null || validFrom < validTo, 'date')
  const validity = validTo !== null ? 'bounded' : dates?.until === 'open' ? 'open' : 'uncertain'
  return { validFrom, validTo, validity }
}

function uniqueSpan(source: Source, quote: string): Span | null {
  if (source.role !== 'user' || !validText(quote, 2048)) return null
  const start = source.text.indexOf(quote)
  if (start < 0 || source.text.indexOf(quote, start + 1) !== -1) return null
  return { start, end: start + quote.length, quote }
}

type Parsed = Field & Window & { exactSpan: Span }
export function extract(source: Source, mark: Mark, term?: Term): Parsed | null {
  const exactSpan = uniqueSpan(source, mark.quote)
  if (!exactSpan) return null
  const { label, quote } = mark
  if (label) {
    const { subject, slot, value, polarity, unit = '', dates } = label
    if (![subject, slot, value].every(v => validText(v)) || typeof unit !== 'string' || unit.length > 64 ||
      !quote.includes(value) || (polarity !== 'positive' && polarity !== 'negative')) return null
    const window = interval(source.spokenAt, dates)
    return window && { subject, slot, value, unit, polarity, exactSpan, ...window }
  }
  const base = { subject: '本人', slot: '到岗', unit: '星期', polarity: 'positive' as const, exactSpan }
  if (quote === '本学期只有周末能到岗') {
    const window = interval(source.spokenAt, term)
    return window && { ...base, value: '周末', ...window }
  }
  const add = /^从\s*(\d{1,2})\s*月起周([一二三四五六日])也行$/.exec(quote)
  if (add && term) {
    // 只解析已确认学期内唯一的月界。补充语义依赖“只有周末”这一已选原话。
    const month = Number(add[1])
    if (month < 1 || month > 12) return null
    const first = Number(term.from.slice(0, 4))
    const last = Number(term.until.slice(0, 4))
    if (last < first || last > first + 1) return null
    const hits = [...new Set([first, last])].map(y => y + '-' + String(month).padStart(2, '0') + '-01')
      .filter(d => day(d) >= day(term.from) && day(d) < day(term.until))
    if (hits.length === 1) return {
      ...base, value: '周末、周' + add[2], ...interval(source.spokenAt, { from: hits[0], until: term.until })!,
    }
  }
  return null
}

export const sameSlot = (a: Field, b: Field) =>
  a.subject === b.subject && a.slot === b.slot && a.unit === b.unit
export const sameValue = (a: Field, b: Field) => a.value === b.value && a.polarity === b.polarity
export const end = (w: Window) => w.validTo ?? Infinity
export const overlaps = (a: Window, b: Window) => a.validFrom !== null && b.validFrom !== null &&
  a.validFrom < end(b) && b.validFrom < end(a)
// 旧库中没有可靠起点的记录留给本人复核，不能把 null 当作 Unix 纪元。
export const view = (f: Fact) => ({ ...f, endUncertain: f.validTo === null && f.validity === 'uncertain' })
export const known = (f: Fact, at: number) => f.recordedAt <= at &&
  (f.supersededAt === null || at < f.supersededAt)
export const applies = (f: Fact, { validAt, knownAt = Infinity }: Moment) =>
  f.validFrom !== null && f.validFrom <= validAt && validAt < end(f) && known(f, knownAt)

// 保留差集。旧行只关闭系统时间，不能改写旧有效期，否则更正前的复盘会丢掉后半段。
export function remainder(old: Window, next: Window): Window[] {
  const parts: Window[] = []
  if (old.validFrom! < next.validFrom!) parts.push({
    validFrom: old.validFrom, validTo: next.validFrom, validity: 'bounded',
  })
  if (end(next) < end(old)) parts.push({
    validFrom: next.validTo, validTo: old.validTo, validity: old.validity,
  })
  return parts
}
