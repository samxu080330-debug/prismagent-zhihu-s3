import type { A4 } from '@prism/shared'
import type { RunSpec } from '../../ai/attempt'
import { A4_INSTRUCTIONS, A4_VERSION } from '../../ai/prompts/a4'
import type { SqlExecutor } from '../../store/schema'
import { appendMatterEvent } from '../b1/core/events'
import { CURRENT_TOPIC } from '../b1/core/topic-revision'
import { projectClues, projectConditions, projectLabCandidates } from '../b1/core/projection'

import { boardNodeAllowed, emptyBoardSources } from './board-sources'

function candidates(sql: SqlExecutor, matterId: string, chainId: string) {
  return sql.exec(`SELECT n.node_id AS id,n.text,n.origin_task_id FROM strata_node n JOIN gen_task t ON t.task_id=n.origin_task_id
    WHERE n.matter_id=? AND t.matter_id=? AND t.chain_id=? AND n.topic_revision=${CURRENT_TOPIC} AND t.topic_revision=n.topic_revision
    AND n.kind='blind' AND n.origin<>'pending' AND n.status<>'irrelevant' AND n.visibility='pending_review'
    ORDER BY n.ordinal,n.node_id`, matterId, matterId, chainId).toArray()
}

export function reviewSpec(sql: SqlExecutor, matterId: string, chainId: string, runId: string,
  guard = emptyBoardSources(matterId), kv?: DurableObjectStorage['kv']): RunSpec {
  const selected = candidates(sql, matterId, chainId).filter(n => boardNodeAllowed(kv, n.origin_task_id, guard, n.id))
  const ids = JSON.stringify(selected.map(n => n.id))
  const links = sql.exec(`SELECT n.node_id AS id,COALESCE(r.label,n.text) AS text,n.origin_task_id,b.node_id AS candidate_id
    FROM node_basis b JOIN strata_node n ON n.node_id=b.target_node_id
    LEFT JOIN matter_route r ON r.route_id=n.route_id AND r.matter_id=n.matter_id
    WHERE b.node_id IN (SELECT value FROM json_each(?))
    AND b.role='basis' AND n.matter_id=? AND n.topic_revision=${CURRENT_TOPIC} AND n.reference_id IS NULL AND n.visibility='visible'
    AND n.status<>'irrelevant' AND n.origin<>'pending' ORDER BY n.node_id,b.node_id`, ids, matterId).toArray()
    .filter(n => boardNodeAllowed(kv, n.origin_task_id, guard, n.id))
  const evidence = [...new Map(links.map(n => [n.id, { id: String(n.id), text: n.text }])).values()]
  const pending = selected.map(n => ({ id: String(n.id), text: n.text, basis_ids: links.filter(b => b.candidate_id === n.id).map(b => b.id) }))
  return { kind: 'A4', runId, boardSources: guard, instructions: A4_INSTRUCTIONS, promptVersion: A4_VERSION,
    task: '逐项提交本批候选的审查结论。', ids: { candidates: pending.map(n => n.id) },
    manifest: { messages: [], nodes: evidence.map(n => String(n.id)), materials: [], profiles: [], references: [] },
    blocks: [], state: { candidates: pending, bases: evidence } }
}

export function finishReview(sql: SqlExecutor, matterId: string, chainId: string, taskId: string, output: A4, submittedIds?: readonly string[]) {
  const eligible = submittedIds && new Set(submittedIds)
  const reviews = new Map(output.reviews.map(review => [review.candidate_id, review]))
  const visible = []
  let variablesChanged = false
  for (const candidate of candidates(sql, matterId, chainId)) {
    const id = String(candidate.id)
    if (eligible && !eligible.has(id)) continue
    const review = reviews.get(id)
    const keep = review?.verdict === 'keep'
    const now = Date.now()
    sql.exec(`UPDATE strata_node SET review_verdict=?,visibility=?,review_basis=?,review_impact=?,review_uncertainty=?,
      drop_reason=?,review_task_id=?,reviewed_at=?,updated_at=?,revision=revision+1 WHERE node_id=?`, keep ? 'keep' : 'drop',
      keep ? 'visible' : 'dropped', review?.basis ?? '', review?.impact ?? '', review?.uncertainty ?? '',
      keep ? null : review?.drop_reason || '审查未返回', taskId, now, now, id)
    if (keep) visible.push(id)
    else {
      const dependencies = sql.exec(`SELECT n.node_id,n.condition_id FROM strata_node n JOIN node_basis b ON b.node_id=n.node_id
        WHERE b.target_node_id=? AND n.matter_id=? AND n.layer='variable' AND n.status='candidate'`, id, matterId).toArray()
      for (const dependent of dependencies) {
        variablesChanged = true
        sql.exec("UPDATE strata_node SET status='irrelevant',updated_at=?,revision=revision+1 WHERE node_id=?", now, dependent.node_id)
        sql.exec(`DELETE FROM lab_condition WHERE condition_id=? AND in_lab=0 AND verified_value IS NULL
          AND NOT EXISTS(SELECT 1 FROM strata_node WHERE condition_id=lab_condition.condition_id AND status<>'irrelevant')
          AND NOT EXISTS(SELECT 1 FROM fact_correction WHERE condition_id=lab_condition.condition_id)`, dependent.condition_id)
      }
    }
  }
  for (const id of visible) appendMatterEvent(sql, matterId, 'node', { node: projectClues(sql, matterId, id)[0] })
  if (variablesChanged) appendMatterEvent(sql, matterId, 'patch', { set: {
    clues: projectClues(sql, matterId), conditions: projectConditions(sql, matterId),labCandidates:projectLabCandidates(sql,matterId),
  } })
  return visible.length
}
