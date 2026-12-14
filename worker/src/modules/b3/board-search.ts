import type { Env } from '../../env'
import { guardedSearch } from '../../sources/search-quota'
import { SEARCH_LIMITS } from '../../sources/zhihu'
import { registerMaterialBatch, BOARD_MATERIALS, materialBatch, UNASSIGNED_MATERIAL } from '../b4/material-check'
import { CURRENT_TOPIC } from '../b1/core/topic-revision'
import { canonicalSource, publishMaterials, registerSearchItem, searchSummaryText } from '../b4/materials'
import { appendMatterEvent } from '../b1/core/events'
import { uuidv7 } from '../../lib/ids'

const endpoints = ['zhihu_search', 'global_search'] as const
type SearchBatch = { topicRevision: number; queries: string[] }
type SearchAttempts = { query: string; count: number }[]

/** Search responses and summaries stay in memory. Only keywords and reservations survive eviction. */
export class BoardSearch {
  private cache = new Map<string, { until: number; results: ReturnType<BoardSearch['lookup']> }>()
  private summaries = new Map<string, string>()
  constructor(private state: DurableObjectState, private env: Env, private open: (matterId: string, sending?: boolean) => Promise<boolean>) {}

  private registering?: Promise<void>
  private epoch = 0

  clear(changedTopic = false) {
    this.epoch++
    this.cache.clear()
    this.summaries.clear()
    this.state.storage.kv.delete('boardSearchLatest')
    this.state.storage.kv.delete('boardSearchAttempts')
    if (changedTopic) this.state.storage.kv.delete('boardAwaitingMaterials')
  }

  materialSummaries(matterId: string): ReadonlyMap<string, string> | undefined {
    return this.state.id.name === matterId ? this.summaries : undefined
  }

  /** Recover only the registered URLs for this recheck. Search text remains in memory. */
  async recoverRecheckSummaries(matterId: string, taskId: string) {
    const { kv, sql } = this.state.storage
    const missing = materialBatch(sql, matterId, taskId).filter(card =>
      card.status === 'summary_only' && !card.canStoreQuote && !this.summaries.has(card.id) && card.url)
    const latest = kv.get<SearchBatch>('boardSearchLatest')
    const current = sql.exec('SELECT topic_revision FROM matter_state WHERE matter_id=?', matterId).one()
    if (!missing.length || !latest || latest.topicRevision !== current.topic_revision) return
    const keys = new Map(missing.map(card => [canonicalSource(card.url), card]))
    const epoch = this.epoch
    const results = await this.collect(matterId, latest.queries, epoch, true)
    if (epoch !== this.epoch || !await this.open(matterId)) return
    for (const hit of results.flatMap(pair => pair ?? [])) {
      if (!hit.result.ok) continue
      for (const item of hit.result.items) {
        const card = item.url ? keys.get(canonicalSource(item.url)) : undefined
        const summary = searchSummaryText(item.summary)
        if (card?.platform === hit.platform && summary) this.summaries.set(card.id, summary)
      }
    }
  }

  // Called in the A1 completion transaction so even an immediate eviction preserves the latest batch.
  remember(queries: string[], topicRevision: number) {
    const normalized = [...new Set(queries.map(query => query.trim()).filter(Boolean))].slice(0, SEARCH_LIMITS.queries)
    const { kv } = this.state.storage
    if (!normalized.length || kv.get('boardAwaitingMaterials')) return []
    kv.put('boardSearchLatest', { queries: normalized, topicRevision } satisfies SearchBatch)
    return normalized
  }

  prefetch(matterId: string, queries: string[]) {
    return this.collect(matterId, queries, this.epoch, false)
  }

  private async collect(matterId: string, queries: string[], epoch: number, atBoard: boolean) {
    if (!queries.length || !await this.open(matterId, true) || epoch !== this.epoch) return []
    const { kv } = this.state.storage
    const attempts = kv.get<SearchAttempts>('boardSearchAttempts') ?? []
    let prefetched = kv.get<number>('boardSearchQueryCount') ?? 0
    const pending = queries.map(query => {
      const entry = this.cache.get(query)
      if (entry && entry.until > Date.now()) return entry.results
      const previous = attempts.find(attempt => attempt.query === query)
      if (atBoard) {
        if (previous && previous.count >= 2) return undefined
      } else if (previous || prefetched >= SEARCH_LIMITS.queries) return undefined
      // Reserve before sending. At board time a missing response gets at most one extra lookup;
      // the account-level per-endpoint quota still guards every request.
      if (previous) previous.count++
      else attempts.push({ query, count: 1 })
      kv.put('boardSearchAttempts', attempts)
      if (!atBoard) kv.put('boardSearchQueryCount', ++prefetched)
      const results = this.lookup(query, async () => await this.open(matterId, true) && this.epoch === epoch)
      this.cache.set(query, { until: Date.now() + 30 * 60_000, results })
      return results
    })
    return Promise.all(pending)
  }

  private lookup(query: string, allowed: () => Promise<boolean>) {
    return Promise.all(endpoints.map(async endpoint => ({
      platform: endpoint === 'zhihu_search' ? 'zhihu' as const : 'web' as const,
      result: await guardedSearch(this.env, endpoint, query, allowed),
    })))
  }

  register(matterId: string, chainId: string) {
    return this.registering ??= this.registerLatest(matterId, chainId).finally(() => { this.registering = undefined })
  }

  private async registerLatest(matterId: string, chainId: string) {
    const { kv, sql } = this.state.storage
    const latest = kv.get<SearchBatch>('boardSearchLatest')
    const revision = sql.exec('SELECT topic_revision FROM matter_state WHERE matter_id=?', matterId).toArray()[0]?.topic_revision
    const queries = latest && latest.topicRevision === revision ? latest.queries : []
    const epoch = this.epoch
    const results = await this.collect(matterId, queries, epoch, true)
    if (!await this.open(matterId)) return
    const summaries = new Map<string, string>()
    this.state.storage.transactionSync(() => {
      const { kv, sql } = this.state.storage
      if (kv.get('purging') || kv.get('boardAwaitingMaterials') !== chainId) return
      const task = sql.exec(`SELECT task_id FROM gen_task WHERE matter_id=? AND chain_id=? AND topic_revision=${CURRENT_TOPIC}
        AND chain_step='A2' AND status='pending'`, matterId, chainId).toArray()[0]
      if (!task) return
      const now = Date.now()
      const carried = sql.exec(`SELECT e.evidence_id FROM evidence e WHERE e.matter_id=? AND ${UNASSIGNED_MATERIAL}`, matterId).toArray()
      const seen = new Set(carried.map(row => String(row.evidence_id)))
      const sample = this.env.ZHIHU_MODE !== 'live'
      if (epoch === this.epoch) {
        // Pick one leading result per keyword first, alternating sources across keywords.
        for (let rank = 0; rank < SEARCH_LIMITS.count && seen.size < BOARD_MATERIALS; rank++) {
          for (let pass = 0; pass < endpoints.length && seen.size < BOARD_MATERIALS; pass++) {
            for (const [index, pair] of results.entries()) {
              if (seen.size >= BOARD_MATERIALS) break
              const hit = pair?.[(index + pass + rank) % endpoints.length]
              const item = hit?.result.ok ? hit.result.items[rank] : undefined
              if (!hit || !item) continue
              const card = registerSearchItem(sql, matterId, hit.platform, item, now, { sample })
              const summary = searchSummaryText(item.summary)
              if (!sample && summary && card.status === 'summary_only' && !summaries.has(card.evidenceId)) summaries.set(card.evidenceId, summary)
              seen.add(card.evidenceId)
            }
          }
        }
      }
      registerMaterialBatch(sql, matterId, String(task.task_id), now)
      // The rest goes to a second A2 step of the same chain. Both run in parallel with A3_1;
      // A3_2 waits for every A2 step of the chain.
      const rest = sql.exec(`SELECT 1 FROM evidence e WHERE e.matter_id=? AND ${UNASSIGNED_MATERIAL} LIMIT 1`, matterId).toArray()
      if (rest.length) {
        const second = uuidv7(now)
        sql.exec(`INSERT INTO gen_task(task_id,user_id,matter_id,call_kind,purpose,chain_id,chain_step,trigger_request_id,status,
          max_attempts,deadline_at,created_at,updated_at) SELECT ?,user_id,matter_id,call_kind,purpose,chain_id,chain_step,
          trigger_request_id,'pending',max_attempts,deadline_at,?,? FROM gen_task WHERE task_id=?`, second, now, now, task.task_id)
        registerMaterialBatch(sql, matterId, second, now)
      }
      const n = Number(sql.exec("SELECT count(*) AS n FROM evidence WHERE matter_id=? AND card_status<>'link_only'", matterId).one().n)
      const status = n ? `已登记 ${n} 份材料，正在核对适用的主张。` : '暂未找到可核对的材料，可以贴一段文字或一个链接。'
      sql.exec('UPDATE matter_state SET status_text=? WHERE matter_id=?', status, matterId)
      publishMaterials(sql, matterId, !n, now)
      appendMatterEvent(sql, matterId, 'patch', { set: { status } }, now)
      kv.delete('boardAwaitingMaterials')
    })
    for (const [evidenceId, summary] of summaries) this.summaries.set(evidenceId, summary)
  }
}
