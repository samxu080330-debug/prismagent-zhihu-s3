import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Action, RankItem } from '../../../memory/src/types.ts'
import { keyword } from '../../../memory/test/support.ts'
import type { Entry, Event, Question } from './corpus.ts'
import { budget, type Arm, type Hit } from './score.ts'

type Item = { seq: number, mark: Entry }
type Control = Exclude<Arm, 'memory'>

// 文本臂只读自己写下的 UTF-8 记事。每行保存一条有日期的原话、确认标记与可选替换指令。
function notebook(file: string) {
  const encode = ({ seq, mark: e }: Item) => [
    seq, e.id, e.start, e.end ?? '?', e.slot, e.value, e.polarity, e.replace ?? '', e.reuse ?? '', e.text,
  ].join('\t')
  function save(rows: Item[]) {
    if (rows.some(r => /[\t\r\n]/.test(r.mark.text))) throw new Error('multiline')
    writeFileSync(file, rows.map(encode).join('\n'), 'utf8')
  }
  function load(): Item[] {
    return readFileSync(file, 'utf8').split('\n').filter(Boolean).map(row => {
      const [seq, id, start, until, slot, value, sign, replace, reuse, text] = row.split('\t')
      return { seq: Number(seq), mark: {
        kind: replace ? 'correct' : 'mark', id, start, end: until === '?' ? null : until,
        slot, value, polarity: sign === 'negative' ? 'negative' : 'positive', replace, reuse, text,
      } }
    })
  }
  save([])
  return { save, load }
}
function applies(e: Entry, date: string) {
  return e.start <= date && (e.end === null || date < e.end)
}
const same = (a: Entry, b: Entry) => a.slot === b.slot && a.value === b.value && a.polarity === b.polarity &&
  a.start === b.start && a.end === b.end
function project(rows: Item[], date: string) {
  const byId = new Map<string, Item>()
  for (const item of rows) {
    const { mark } = item
    if (!applies(mark, date)) continue
    if (mark.replace) byId.delete(mark.replace)
    if (!mark.reuse) byId.set(mark.id, item)
  }
  return [...byId.values()]
}
export function baseline(arm: Control, owner: string, dir: string) {
  const file = arm === 'file' ? notebook(join(dir, owner + '.txt')) : null
  let history: Item[] = [], saved: Item[] = []
  let allowed = true, generation = 0, prepared = -1
  const deleted = new Set<string>()
  const read = () => file ? file.load() : history
  function write(rows: Item[]) {
    if (file) file.save(rows)
    else history = rows
  }
  function execute(e: Event, seq: number): Action | null {
    switch (e.kind) {
      case 'prepare': prepared = generation; return null
      case 'revoke': allowed = false; generation++; write([]); saved = []; return null
      case 'renew': allowed = true; generation++; return null
      case 'erase': {
        deleted.add(e.target)
        generation++
        const rows = read()
        write(rows.filter(r => r.mark.id !== e.target && r.mark.reuse !== e.target))
        return rows.some(r => r.mark.id === e.target) ? 'DELETE' : 'NOOP'
      }
      case 'backup': saved = structuredClone(read()); return null
      case 'restore': write(saved.filter(r => !deleted.has(r.mark.id) && !deleted.has(r.mark.reuse ?? ''))); generation++; return null
      case 'late':
      case 'mark':
      case 'correct': {
        const quote = e.quote ?? e.text
        const start = e.text.indexOf(quote)
        if (!allowed || e.role || deleted.has(e.id) || start < 0 || !quote.includes(e.value) ||
          e.text.indexOf(quote, start + 1) >= 0 || (e.kind === 'late' && prepared !== generation)) return 'NOOP'
        const rows = read()
        if (file && !e.replace && rows.some(r => same(r.mark, e))) return 'NOOP'
        // 两个原始历史臂只追加，不进行结构化的修订判定。
        if (!e.reuse || file) write([...rows, { seq, mark: e }])
        if (file && e.replace) return 'UPDATE'
        return e.reuse ? 'NOOP' : 'ADD'
      }
    }
  }
  async function query(q: Question) {
    if (!allowed || q.purpose !== '决策') return { hits: [] }
    let rows = read().filter(r => r.seq <= (q.known ?? q.after))
    if (file) rows = project(rows, q.date)
    if (arm === 'recent') rows = rows.slice(-3)
    const items: RankItem[] = rows.map(({ mark }) => ({
      id: mark.id, subject: '本人', slot: mark.slot, unit: '', value: mark.value, polarity: mark.polarity, quote: mark.text,
    }))
    const ids = await keyword(q.words, items)
    const hits: Hit[] = ids.map(id => {
      const e = rows.find(r => r.mark.id === id)!.mark
      return { id, owner, version: 1, quote: e.text, start: 0, end: e.text.length, value: e.value, polarity: e.polarity }
    })
    return { hits: budget(hits) }
  }
  return { execute, query }
}
