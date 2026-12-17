import { evidenceDir, register, requirePilot, run } from './run.ts'
import { frozenRevision } from './registration.ts'
import type { PilotCard } from './gates.ts'
import { join } from 'node:path'
import { existsSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { deepSeekModel } from '@prism/model/deepseek'
import { ledger, type Ledger } from './budget.ts'

async function probe(book: Ledger) {
  const model = book.wrap(deepSeekModel(), 'probe')
  const types: string[] = []
  let usage, requestId = false, valid = false, stop
  try {
    for await (const e of model.generate({
      system: '只调用一次 ping 工具，参数 word 填好。', messages: [{ role: 'user', content: '请调用 ping。' }],
      maxTokens: 200, effort: 'low', timeoutMs: 15000,
      tools: [{ type: 'function', function: { name: 'ping', description: '连通检查', strict: true,
        parameters: { type: 'object', properties: { word: { type: 'string', enum: ['好'] } },
          required: ['word'], additionalProperties: false } } }],
    }, new AbortController().signal)) {
      types.push(e.type)
      if (e.type === 'usage') { usage = e.usage; requestId = !!e.providerRequestId }
      if (e.type === 'tool_call') valid = e.name === 'ping' && JSON.parse(e.argsJson).word === '好'
      if (e.type === 'done') stop = e.stopReason
    }
    if (!valid || !requestId || !types.includes('tool_call_delta') || types.at(-2) !== 'usage' || stop !== 'tool_calls') {
      throw new Error('probe_failed')
    }
    return { types, valid, requestId, usage, stop }
  } finally { model.discardReasoning() }
}

process.umask(0o077)
const dir = evidenceDir()
const phase = process.argv[2]
if (!['probe', 'pilot', 'register', 'full'].includes(phase)) throw new Error('usage')
if (process.env.CI || (phase !== 'register' && (!process.argv.includes('--live') ||
  !process.env.DEEPSEEK_API_KEY?.trim()))) throw new Error('manual_only')
const path = join(dir, 'budget.sqlite')
// 独立的互斥锁只保护工作队列，不长时间锁总账。进程退出后 SQLite 自动释放。
const lock = new DatabaseSync(join(dir, 'runner.lock'))
lock.exec('BEGIN EXCLUSIVE')
if (phase === 'probe' && (existsSync(join(dir, 'probe.json')) || existsSync(path))) throw new Error('already_probed')
if (phase !== 'probe' && !existsSync(path)) throw new Error('missing_ledger')
const book = ledger(path, process.argv.includes('--approved-above-five'))
try {
  const reported = process.argv.includes('--reported')
  if (phase === 'register') {
    requirePilot(dir, book, reported, 'live')
    register(dir, true, frozenRevision())
  }
  if (phase === 'pilot' || phase === 'full') {
    const { pilot }: { pilot: PilotCard } = await import(new URL('./pilot.ts', import.meta.url).href)
    const result = await run(dir, book, phase, { mode: 'live', pilot, reported,
      model: label => deepSeekModel({ thinking: label.includes('/chat/') }),
      bugfix: process.argv.find(x => x.startsWith('--bugfix='))?.slice(9) })
    if (result) console.log(result)
  }
  if (phase === 'probe') {
    const result = await probe(book)
    writeFileSync(join(dir, 'probe.json'), JSON.stringify({ mode: 'live', ...result }, null, 2), { flag: 'wx' })
    console.log(result)
  }
} catch (e) {
  const error = e as { name: string, message: string, status?: number }
  const permitted = ['probe_failed', 'reconciliation_required', 'protocol_changed', 'budget_denied', 'pilot_required', 'pilot_finished', 'check_budget_or_http',
    'review_required', 'freeze_required', 'approval_required', 'pilot_failed', 'pilot_changed', 'invalid_bugfix',
    'raw_review_required', 'pilot_must_be_new', 'raw_missing', 'raw_changed', 'actor_failed', 'judge_failed', 'invalid_usage', 'upstream_http', 'upstream_connection_failed']
  console.error(permitted.includes(error.message) ? error.message : 'failed', Number(error.status) || '')
  process.exitCode = 1
} finally { console.log(book.totals()); book.db.close(); lock.close() }
