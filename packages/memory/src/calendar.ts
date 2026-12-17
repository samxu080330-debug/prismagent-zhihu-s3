import type { DateRange, Term, Window } from './types.ts'

export const instant = (n: unknown): n is number => Number.isSafeInteger(n) && Math.abs(n as number) <= 8.64e15
export function day(date: string) {
  if (typeof date !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(date)) throw new Error('date')
  const at = Date.parse(date + 'T00:00:00Z')
  if (!instant(at) || !new Date(at).toISOString().startsWith(date)) throw new Error('date')
  return at
}

const month = String.raw`(?:\d{1,2}|十[一二]?|[一二三四五六七八九])`
const date = String.raw`(?:\d{4}-\d{2}-\d{2}|(?:\d{4}\s*年\s*)?${month}\s*月(?:\s*\d{1,2}\s*[日号]|底)?)`
const qualifier = new RegExp(
  String.raw`本学期|(?:从|自)\s*(${date})\s*(?:开始|起|(?=到|至))|(?:截至|到|至)\s*(${date})\s*(?:为止|止)?`, 'gu')
const names = '一 二 三 四 五 六 七 八 九 十 十一 十二'.split(' ')

// 自然语言的“到某日/月为止”包含该日/月。统一换成次日或次月的排他上界。
function boundary(raw: string, upper: boolean, spokenAt: number | null, term?: Term) {
  const token = raw.replace(/\s/g, '')
  const iso = /^(\d{4})-(\d\d)-(\d\d)$/.exec(token)
  const parts = iso ?? /^(?:(\d{4})年)?(.+?)月(?:(\d{1,2})[日号]|底)?$/.exec(token)
  if (!parts || (!upper && token.endsWith('底'))) return null
  const m = Number(parts[2]) || names.indexOf(parts[2]) + 1
  const d = Number(parts[3] ?? 1)
  if (m < 1 || m > 12 || d < 1 || d > 31) return null
  const at = (year: number) => {
    const t = Date.UTC(year, m - 1, d)
    return new Date(t).getUTCMonth() === m - 1 ? t : null
  }
  let year = parts[1] ? Number(parts[1]) : null
  if (year === null && term) {
    const lo = day(term.from), hi = day(term.until)
    const start = new Date(lo).getUTCFullYear(), last = new Date(hi - 1).getUTCFullYear()
    if (last < start || last > start + 1) return null
    const possible = [...new Set([start, last])].filter(y => {
      const t = at(y)
      return t !== null && t < hi && (parts[3] ? t >= lo : Date.UTC(y, m, 1) > lo)
    })
    if (possible.length > 1) return null
    year = possible[0] ?? null
  }
  if (year === null && instant(spokenAt)) year = new Date(spokenAt).getUTCFullYear()
  if (year === null || year < 100 || at(year) === null) return null
  if (!upper) return at(year)
  return parts[3] ? Date.UTC(year, m - 1, d + 1) : Date.UTC(year, m, 1)
}

export const trimClause = (s: string) => s.replace(/^[，,。；;\s]+|[，,。；;\s]+$/gu, '')

// 日期和槽位分开解析。只在解析用的文本上移除日期，引用仍指向逐字原文。
export function timing(quote: string, spokenAt: number | null, term?: Term, dates?: DateRange) {
  let semester = false, start: string | undefined, through: string | undefined
  for (const match of quote.matchAll(qualifier)) {
    if (match[1]) {
      if (start) return null
      start = match[1]
    } else if (match[2]) {
      if (through) return null
      through = match[2]
    } else semester = true
  }
  const clause = trimClause(quote.replace(qualifier, ''))
  // 无法解析的限定词不能混进槽值，尤其不能把“从某月起”误扩展成一个新选项。
  if (!clause || /(?:从|自)[^，,。；;]{1,20}(?:月|日|年|周|号)(?:起|开始)|(?:截至|到|至)[^，,。；;]{1,20}为止/.test(clause)) return null
  const from = start ? boundary(start, false, spokenAt, term) : undefined
  const until = through ? boundary(through, true, spokenAt, term) : undefined
  if (from === null || until === null) return null
  const calendar = semester ? term : undefined
  const lower = calendar && day(calendar.from), upper = calendar && day(calendar.until)
  let validFrom = from ?? lower ?? spokenAt
  let validTo = until ?? upper ?? null
  if (dates?.from !== undefined) {
    const confirmed = day(dates.from)
    validFrom = from === undefined ? confirmed : Math.max(confirmed, from)
  }
  if (dates?.until !== undefined && dates.until !== 'open') {
    validTo = Math.min(validTo ?? Infinity, day(dates.until))
  }
  if (!instant(validFrom)) return null
  if (lower !== undefined) validFrom = Math.max(validFrom, lower)
  if (upper !== undefined) validTo = Math.min(validTo ?? Infinity, upper)
  if (validTo !== null && validFrom >= validTo) {
    if (dates?.from && dates.until && dates.until !== 'open') throw new Error('date')
    return null
  }
  const window: Window = { validFrom, validTo,
    validity: validTo !== null ? 'bounded' : dates?.until === 'open' ? 'open' : 'uncertain' }
  return { clause, window }
}
