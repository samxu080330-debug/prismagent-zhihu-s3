import { CALL_POLICY } from '../../ai/config'
// A2 的清单与核对结果共用 evidence_relation；重试按 task_id 取回已经登记的材料。
import type { A2 } from '@prism/shared'
import type { RunSpec } from '../../ai/attempt'
import type { ContextBlock } from '../../ai/assemble'
import { A2_INSTRUCTIONS, A2_VERSION } from '../../ai/prompts/a2'
import { locateQuote } from '../../ai/validate'
import { uuidv7 } from '../../lib/ids'
import type { SqlExecutor } from '../../store/schema'
import { appendMatterEvent } from '../b1/core/events'
import { CURRENT_TOPIC } from '../b1/core/topic-revision'
import { projectClues, projectGeneration } from '../b1/core/projection'

/** 每次 A2 调用最多核对的材料数；剖面检索最多登记 `BOARD_MATERIALS` 条，分两批并行核对。 */
export const MATERIALS_PER_CALL = 10
export const BOARD_MATERIALS = 20
const HEADLINE_MAX = 20

// 用户在本事项手动改写的原始主张仍属本人。AI 节点（含已改写的）可能源自历史授权。
// A2 对照原始主张、当前倾向、已确认理由和其他可选方向；自身限制不是待证的主张，不参与对照。
const ORIGINAL_CLAIM = "layer='claim' AND origin='user' AND reference_id IS NULL AND visibility='visible' AND status<>'irrelevant'"
const A2_CLAIM = ORIGINAL_CLAIM + ` AND topic_revision=${CURRENT_TOPIC} AND COALESCE(said,'')<>'limit'`

// 粘贴卡沿用源消息的决定范围。搜索卡没有用户消息，仍由本次检索和登记链约束。
const CURRENT_PASTE = `(e.source_message_id IS NULL OR EXISTS (
  SELECT 1 FROM message m WHERE m.matter_id=e.matter_id AND m.message_id=e.source_message_id AND m.topic_revision=${CURRENT_TOPIC}))`
// 三处排队与实际登记使用同一范围，避免仅剩旧题卡片时反复生成空批次。
export const UNASSIGNED_MATERIAL = `${CURRENT_PASTE}
  AND NOT EXISTS (SELECT 1 FROM evidence_relation r WHERE r.evidence_id=e.evidence_id)`

export function hasMaterialClaim(sql: SqlExecutor, matterId: string): boolean {
  return sql.exec(`SELECT 1 FROM strata_node WHERE matter_id=? AND ${A2_CLAIM} LIMIT 1`, matterId).toArray().length > 0
}

type ClaimRole = '当前倾向' | '原始主张' | '理由' | '可选方向'
function claimRole(said: unknown, lean: unknown): ClaimRole {
  if (said === 'route') return Number(lean) === 1 ? '当前倾向' : '可选方向'
  return said === 'reason' ? '理由' : '原始主张'
}

/** 顺序即优先级：当前倾向、原始主张、理由、其他方向。登记时的临时挂载用第一条。 */
function claimNodes(sql: SqlExecutor, matterId: string) {
  return sql.exec(`SELECT node_id AS id,COALESCE((SELECT r.label FROM matter_route r WHERE r.route_id=n.route_id),text) AS text,
    revision,said,COALESCE((SELECT r.is_lean FROM matter_route r WHERE r.route_id=n.route_id),is_lean) AS is_lean
    FROM strata_node n WHERE matter_id=? AND ${A2_CLAIM}
    ORDER BY CASE WHEN said='route' AND is_lean=1 THEN 0 WHEN said IS NULL THEN 1 WHEN said='reason' THEN 2 ELSE 3 END,
      created_at,ordinal,node_id`, matterId).toArray()
    .map(row => ({ id: String(row.id), role: claimRole(row.said, row.is_lean), text: String(row.text), revision: Number(row.revision) }))
}

function clampHeadline(text: string | undefined): string {
  const chars = Array.from((text ?? '').trim())
  return chars.length > HEADLINE_MAX ? chars.slice(0, HEADLINE_MAX - 1).join('') + '…' : chars.join('')
}

/** 由新建 A2 的事务调用。独立粘贴只登记指定卡；已有批次不吸收后来的卡片。 */
export function registerMaterialBatch(sql: SqlExecutor, matterId: string, taskId: string, now: number, evidenceId?: string): number {
  const prior = sql.exec('SELECT COUNT(DISTINCT evidence_id) AS n FROM evidence_relation WHERE matter_id=? AND task_id=?', matterId, taskId).one()
  if (Number(prior.n)) return Number(prior.n)
  const claim = claimNodes(sql, matterId)[0]
  if (!claim) return 0
  const cards = sql.exec(`SELECT e.evidence_id FROM evidence e JOIN material_source s ON s.source_id=e.source_id AND s.matter_id=e.matter_id
    WHERE e.matter_id=? AND ${UNASSIGNED_MATERIAL}
    ${evidenceId ? 'AND e.evidence_id=?' : ''}
    ORDER BY (e.source_message_id IS NOT NULL) DESC,e.created_at DESC,e.evidence_id LIMIT ?`,
    matterId, ...(evidenceId ? [evidenceId] : []), MATERIALS_PER_CALL).toArray()
  for (const card of cards) {
    sql.exec(`INSERT INTO evidence_relation(relation_id,matter_id,evidence_id,claim_node_id,claim_revision,relation,review_status,task_id,created_at)
      VALUES(?,?,?,?,?,'undetermined','needs_review',?,?)`, uuidv7(now), matterId, card.evidence_id, claim.id, claim.revision, taskId, now)
    sql.exec('INSERT OR IGNORE INTO node_material(node_id,evidence_id) VALUES(?,?)', claim.id, card.evidence_id)
  }
  return cards.length
}

// Continue remaining pastes and search results one batch at a time. All registrations
// share the previous batch's terminal transaction and survive a restart.
export function enqueueRemainingMaterials(sql: SqlExecutor, matterId: string, previous: string) {
  const now = Date.now(), id = uuidv7(now)
  if (!hasMaterialClaim(sql, matterId)) return
  const queued = sql.exec(`INSERT INTO gen_task(task_id,user_id,matter_id,call_kind,purpose,trigger_request_id,status,
    max_attempts,deadline_at,created_at,updated_at)
    SELECT ?,user_id,matter_id,'A2','material_check',trigger_request_id,'pending',?,?,?,? FROM gen_task
    WHERE task_id=? AND matter_id=? AND topic_revision=${CURRENT_TOPIC} AND target_id IS NULL AND EXISTS(
      SELECT 1 FROM evidence e WHERE e.matter_id=? AND ${UNASSIGNED_MATERIAL}) RETURNING task_id`,
    id,CALL_POLICY.A2.maxAttempts,now+CALL_POLICY.A2.timeoutMs,now,now,previous,matterId,matterId).toArray()
  if (queued.length) registerMaterialBatch(sql, matterId, id, now)
}

function recheckTarget(claim: { id: string; revision: number }) {
  return `${claim.id}/${claim.revision}`
}

/** Queue only stale card–claim pairs, keeping the original board batch intact. */
export function enqueueMaterialRechecks(sql: SqlExecutor, matterId: string, now = Date.now(), deferTaskId?: string): void {
  const claims = claimNodes(sql, matterId)
  for (const claim of claims) {
    const target = recheckTarget(claim)
    const stale = sql.exec(`SELECT r.relation_id,r.recheck_task_id,t.target_id FROM evidence_relation r
      LEFT JOIN gen_task t ON t.task_id=r.recheck_task_id
      WHERE r.matter_id=? AND r.claim_node_id=? AND r.claim_revision IS NOT ? AND r.review_status<>'invalid'
        AND NOT EXISTS (SELECT 1 FROM gen_task t WHERE t.task_id IN (r.task_id,r.recheck_task_id)
          AND t.status IN ('pending','running','uncertain'))
      ORDER BY r.created_at,r.relation_id`, matterId, claim.id, claim.revision).toArray()
    const retries = new Set(stale.filter(row => row.target_id === target).map(row => String(row.recheck_task_id)))
    retries.delete(deferTaskId ?? '')
    for (const id of retries) {
      sql.exec(`UPDATE gen_task SET status='pending',deadline_at=?,updated_at=?,completed_at=NULL,error_code=NULL
        WHERE task_id=? AND status='failed' AND attempt_count<MIN(max_attempts,?)`,
        now+CALL_POLICY.A2.timeoutMs,now,id,CALL_POLICY.A2.maxAttempts)
    }
    const fresh = stale.filter(row => row.target_id !== target)
    for (let offset = 0; offset < fresh.length; offset += MATERIALS_PER_CALL) {
      const id = uuidv7(now)
      sql.exec(`INSERT INTO gen_task(task_id,user_id,matter_id,call_kind,purpose,target_id,status,max_attempts,deadline_at,created_at,updated_at)
        SELECT ?,user_id,matter_id,'A2','material_check',?,'pending',?,?,?,? FROM matter_state WHERE matter_id=?`,
        id,target,CALL_POLICY.A2.maxAttempts,now+CALL_POLICY.A2.timeoutMs,now,now,matterId)
      for (const row of fresh.slice(offset, offset + MATERIALS_PER_CALL)) {
        sql.exec('UPDATE evidence_relation SET recheck_task_id=? WHERE relation_id=?', id, row.relation_id)
      }
    }
  }
}

/** A reason replacement has a new node ID. Carry only its predecessor’s cards as unreviewed inputs. */
export function carryMaterialRechecks(sql: SqlExecutor, matterId: string, previous: string, replacement: string, now: number) {
  const cards = sql.exec(`SELECT evidence_id FROM evidence_relation WHERE matter_id=? AND claim_node_id=? AND review_status<>'invalid'`,
    matterId,previous).toArray()
  for (const card of cards) {
    sql.exec(`INSERT INTO evidence_relation(relation_id,matter_id,evidence_id,claim_node_id,relation,review_status,created_at)
      VALUES(?,?,?,?,'undetermined','needs_review',?)`, uuidv7(now),matterId,card.evidence_id,replacement,now)
    sql.exec('INSERT OR IGNORE INTO node_material(node_id,evidence_id) VALUES(?,?)', replacement,card.evidence_id)
  }
}

/** A2 的输入取自自己已提交的批次；并行的 A3 用 `chainMaterials` 取同一条链全部批次。 */
export function materialBatch(sql: SqlExecutor, matterId: string, taskId: string) {
  return registeredMaterials(sql, matterId, '(r.task_id=? OR r.recheck_task_id=?)', [taskId, taskId], MATERIALS_PER_CALL)
}

export function chainMaterials(sql: SqlExecutor, matterId: string, chainId: string) {
  return registeredMaterials(sql, matterId,
    `r.task_id IN (SELECT task_id FROM gen_task WHERE matter_id=e.matter_id AND topic_revision=${CURRENT_TOPIC} AND chain_id=? AND chain_step='A2')`, [chainId], BOARD_MATERIALS)
}

function registeredMaterials(sql: SqlExecutor, matterId: string, scope: string, bindings: unknown[], limit: number) {
  return sql.exec(`SELECT e.evidence_id AS id,s.url,s.platform,e.card_status AS status,s.title,s.author,s.published_at,e.is_sample,e.source_message_id,
      COALESCE(e.user_text,e.quote_text,'') AS text
    FROM evidence e JOIN material_source s ON s.source_id=e.source_id AND s.matter_id=e.matter_id
    WHERE e.matter_id=? AND ${CURRENT_PASTE} AND EXISTS(SELECT 1 FROM evidence_relation r
      JOIN strata_node n ON n.node_id=r.claim_node_id AND n.matter_id=r.matter_id AND n.topic_revision=${CURRENT_TOPIC}
      WHERE r.evidence_id=e.evidence_id AND r.matter_id=e.matter_id AND ${scope})
    ORDER BY e.created_at DESC,e.evidence_id LIMIT ?`, matterId, ...bindings, limit).toArray()
    .map(row => ({ id: String(row.id), platform: String(row.platform), status: String(row.status), text: String(row.text), url: String(row.url ?? ''),
      title: String(row.title ?? ''), author: String(row.author ?? ''), publishedAt: row.published_at == null ? null : Number(row.published_at),
      canStoreQuote: Number(row.is_sample) === 1 || row.source_message_id != null }))
}

export function materialBlocks(cards: ReturnType<typeof materialBatch>, summaries?: ReadonlyMap<string, string>): ContextBlock[] {
  return cards.map(card => {
    const summary = !card.canStoreQuote && card.status === 'summary_only' ? summaries?.get(card.id) : undefined
    return { tag: 'material', id: card.id, text: summary ?? card.text,
      ...(summary ? { transient: true } : {}),
      attrs: { platform: card.platform, status: card.status, title: card.title, author: card.author,
        ...(summary ? { content: 'search_summary' } : {}),
        ...(card.publishedAt === null ? {} : { published_at: String(card.publishedAt) }) } }
  })
}

export function materialSpec(sql: SqlExecutor, matterId: string, taskId: string, runId: string,
  summaries?: ReadonlyMap<string, string>): RunSpec {
  const state = sql.exec('SELECT topic,scenario FROM matter_state WHERE matter_id=?', matterId).one()
  const evidence = materialBatch(sql, matterId, taskId)
  const target = sql.exec(`SELECT r.claim_node_id,t.target_id FROM evidence_relation r JOIN gen_task t ON t.task_id=r.recheck_task_id
    WHERE r.matter_id=? AND r.recheck_task_id=? LIMIT 1`, matterId, taskId).toArray()[0]
  const claims = claimNodes(sql, matterId).filter(claim => !target || claim.id === target.claim_node_id &&
    (target.target_id === recheckTarget(claim) || target.target_id === claim.id))
  return { kind: 'A2', runId, instructions: A2_INSTRUCTIONS, promptVersion: A2_VERSION,
    task: '逐条核对材料与主张的关系，每项写 headline。',
    manifest: { messages: [], profiles: [], references: [], materials: evidence.map(row => row.id), nodes: claims.map(row => row.id) },
    state: { ...state, claims },
    blocks: materialBlocks(evidence, summaries) }
}

/** 人工重跑失败步骤时，已有有效关系保留，未通过的卡片重新显示核对中。 */
export function reopenMaterialCheck(sql: SqlExecutor, matterId: string, taskId: string): void {
  sql.exec("UPDATE evidence_relation SET review_status='needs_review' WHERE matter_id=? AND task_id=? AND review_status='invalid'",
    matterId, taskId)
}

/** 仅已完成的复核能替换旧版本；失败的复核保留待复核和原任务的剩余预算。 */
export function finishMaterialCheck(sql: SqlExecutor, matterId: string, taskId: string, output: A2, spec?: RunSpec,
  checkedSearchQuotes: readonly number[] = [], sentRevisions?: Readonly<Record<string, number>>, completed = true): number {
  const now = Date.now()
  const original = spec ? (spec.state as { claims: ReturnType<typeof claimNodes> }).claims : undefined
  const claims = new Map(claimNodes(sql, matterId).filter(claim => sentRevisions
    ? sentRevisions[claim.id] === claim.revision
    : !original || original.some(sent => sent.id === claim.id && sent.text === claim.text && sent.revision === claim.revision)
  ).map(claim => [claim.id, claim.revision]))
  const recheck = sql.exec(`SELECT claim_node_id FROM evidence_relation WHERE matter_id=? AND recheck_task_id=? LIMIT 1`,
    matterId,taskId).toArray()[0]
  if (recheck && !completed) return 0
  const recheckClaim = recheck && String(recheck.claim_node_id)
  const materials = spec && new Map(spec.blocks.filter(block => block.tag === 'material').map(block => [block.id, block]))
  const checked = new Set(checkedSearchQuotes)
  let written = 0
  for (const card of materialBatch(sql, matterId, taskId)) {
    const block = materials?.get(card.id)
    const text = materials ? block?.text ?? '' : card.text
    const matched = new Set<string>()
    let excerpt = ''
    for (const [index, item] of output.items.entries()) {
      const revision = claims.get(item.claim_id)
      if (!text || item.material_id !== card.id || revision === undefined || matched.has(item.claim_id) ||
          recheckClaim && item.claim_id !== recheckClaim) continue
      const hit = locateQuote(text, item.quote)
      const checkedSummary = block?.transient && checked.has(index)
      if (!hit && !checkedSummary && (item.relation !== 'undetermined' || item.quote)) continue
      const accepted = sql.exec(`INSERT INTO evidence_relation(relation_id,matter_id,evidence_id,claim_node_id,
        claim_revision,relation,headline_text,supports_text,does_not_support_text,missing_conditions_json,object_scope,review_status,task_id,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,'valid',?,?) ON CONFLICT(evidence_id,claim_node_id) DO UPDATE SET
          claim_revision=excluded.claim_revision,relation=excluded.relation,headline_text=excluded.headline_text,
          supports_text=excluded.supports_text,does_not_support_text=excluded.does_not_support_text,
          missing_conditions_json=excluded.missing_conditions_json,object_scope=excluded.object_scope,review_status='valid'
          WHERE evidence_relation.recheck_task_id=excluded.task_id OR (evidence_relation.task_id=excluded.task_id AND
            evidence_relation.review_status IN ('needs_review','invalid') AND evidence_relation.recheck_task_id IS NULL)
        RETURNING relation_id`, uuidv7(now), matterId, card.id, item.claim_id, revision, item.relation, clampHeadline(item.headline) || null,
        item.supports, item.does_not_support, JSON.stringify(item.missing_conditions), item.object_scope || null, taskId, now).toArray()
      if (!accepted.length) continue
      matched.add(item.claim_id)
      if (hit && card.canStoreQuote && !excerpt) excerpt = text.slice(hit.start, hit.end)
      sql.exec('INSERT OR IGNORE INTO node_material(node_id,evidence_id) VALUES(?,?)', item.claim_id, card.id)
      written++
    }
    if (excerpt && card.status !== 'verified') {
      sql.exec('UPDATE evidence SET quote_text=?,updated_at=? WHERE matter_id=? AND evidence_id=?', excerpt, now, matterId, card.id)
    }
    if (recheckClaim) {
      const revision = claims.get(recheckClaim)
      if (!matched.size && revision !== undefined) {
        sql.exec(`UPDATE evidence_relation SET claim_revision=?,review_status='invalid',relation='undetermined',
          headline_text=NULL,supports_text='',does_not_support_text='',missing_conditions_json='[]',object_scope=NULL
          WHERE recheck_task_id=? AND evidence_id=?`, revision,taskId,card.id)
      }
      continue
    }
    // Resolve only temporary registrations reviewed at the current revision; stale ones can be requeued.
    const temporary = sql.exec(`SELECT claim_node_id,claim_revision FROM evidence_relation
      WHERE task_id=? AND evidence_id=? AND review_status='needs_review'`, taskId,card.id).toArray()
    for (const row of temporary) {
      const revision = claims.get(String(row.claim_node_id))
      if (revision === undefined && (original?.some(claim => claim.id === row.claim_node_id) || sentRevisions)) continue
      if (matched.size) {
        sql.exec('DELETE FROM evidence_relation WHERE task_id=? AND evidence_id=? AND claim_node_id=?', taskId,card.id,row.claim_node_id)
        sql.exec('DELETE FROM node_material WHERE node_id=? AND evidence_id=?', row.claim_node_id,card.id)
      } else {
        sql.exec(`UPDATE evidence_relation SET claim_revision=COALESCE(?,claim_revision),review_status='invalid',relation='undetermined'
          WHERE task_id=? AND evidence_id=? AND claim_node_id=?`, revision ?? null,taskId,card.id,row.claim_node_id)
      }
    }
  }
  appendMatterEvent(sql, matterId, 'patch', { set: { clues: projectClues(sql, matterId), ...projectGeneration(sql, matterId) } })
  return written
}
