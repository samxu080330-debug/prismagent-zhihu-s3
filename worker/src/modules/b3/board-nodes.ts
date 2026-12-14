import { CURRENT_TOPIC } from '../b1/core/topic-revision'
import { boundedCondition, putCondition, validEffects } from '../b5/condition-ledger'
import { projectRouteLedger } from '../b5/route-ledger'
import { chainMaterials, materialBlocks } from '../b4/material-check'
import { validateToolOutput, type A3 } from '@prism/shared'
import { validationContext, type RunSpec } from '../../ai/attempt'
import { A3_INSTRUCTIONS, A3_VERSION } from '../../ai/prompts/a3'
import { A3_BATCH, a3NodeLayer, repairA3Node, validateBusiness } from '../../ai/validate'
import { uuidv7 } from '../../lib/ids'
import { nodeTextKey } from '../../lib/text'
import type { SqlExecutor } from '../../store/schema'
import { appendMatterEvent } from '../b1/core/events'
import { projectClues, projectConditions, projectLabCandidates } from '../b1/core/projection'

import { emptyBoardSources, boardNodeAllowed, boardSourcesCurrent, privateBoardBlocks, rememberNodeSources } from './board-sources'

type Node = A3['nodes'][number]

export function boardSpec(sql: SqlExecutor, matterId: string, taskId: string, runId: string, batch: 1 | 2,
  guard = emptyBoardSources(matterId), kv?: DurableObjectStorage['kv'], summaries?: ReadonlyMap<string, string>): RunSpec {
  const matter = sql.exec('SELECT topic,scenario FROM matter_state WHERE matter_id=?', matterId).one()
  const messages = sql.exec(`SELECT m.message_id,m.text FROM message m WHERE m.matter_id=? AND m.topic_revision=${CURRENT_TOPIC} AND m.role='user'
    AND NOT EXISTS (SELECT 1 FROM evidence e WHERE e.matter_id=m.matter_id AND e.source_message_id=m.message_id)
    ORDER BY m.created_at DESC,m.message_id DESC LIMIT 20`, matterId).toArray().reverse()
  // A2 可分两批；A3 两批都看到整条链登记的全部材料。
  const chain = sql.exec(`SELECT chain_id FROM gen_task WHERE task_id=? AND matter_id=?
    AND topic_revision=${CURRENT_TOPIC} AND chain_id IS NOT NULL`, taskId, matterId).toArray()[0]
  const evidence = chain ? chainMaterials(sql, matterId, String(chain.chain_id)) : []
  const relations = chain && batch === 2 ? sql.exec(`SELECT r.claim_node_id,r.evidence_id,r.relation FROM evidence_relation r
    JOIN strata_node n ON n.node_id=r.claim_node_id AND n.matter_id=r.matter_id
    JOIN gen_task a ON a.task_id=r.task_id AND a.chain_id=? AND a.chain_step='A2'
    WHERE r.matter_id=? AND r.review_status='valid' AND r.claim_revision=n.revision AND n.visibility='visible' AND n.status<>'irrelevant'
      AND n.reference_id IS NULL ORDER BY r.evidence_id,r.claim_node_id`, chain.chain_id, matterId).toArray() : []
  const nodes = sql.exec(`SELECT node_id AS id,COALESCE((SELECT r.label FROM matter_route r WHERE r.route_id=n.route_id),text) AS text,
    kind,said,origin_task_id FROM strata_node n WHERE matter_id=?
    AND topic_revision=${CURRENT_TOPIC} AND reference_id IS NULL AND origin<>'pending' AND visibility <> 'dropped' AND status <> 'irrelevant'
    ORDER BY created_at,ordinal,node_id`, matterId).toArray().filter(n => boardNodeAllowed(kv, n.origin_task_id, guard, n.id))
  const checklist = sql.exec(`SELECT slot,value_text FROM checklist_item WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC} AND status='confirmed' AND slot<>'routes' AND origin<>'profile'`, matterId).toArray()
  const blocks = privateBoardBlocks(sql, guard) ?? []
  const allowedNodes = new Set(nodes.map(row => row.id))
  const reasons = nodes.filter(row => row.said === 'reason' || row.kind === 'cause').map(row => String(row.id))
  const routes = projectRouteLedger(sql,matterId).filter(r=>!r.basedOnOldTopic && r.origin!=='reference' && r.status!=='withdrawn')
    .map(({id,label,status})=>({id,label,status}))
  const conditions = sql.exec(`SELECT condition_id AS id,label,value_a,value_b FROM lab_condition
    WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC} AND status<>'withdrawn' AND reference_id IS NULL ORDER BY sort_order,condition_id`,matterId)
    .toArray().map(c=>({id:String(c.id),label:String(c.label),values:[String(c.value_a),String(c.value_b)]}))
  const task = batch === 1 ? '补齐第一批剖面节点。' : '结合已有节点和条件补齐第二批。'
  return {
    runId, boardSources: guard, kind: 'A3', batch, promptVersion: A3_VERSION, instructions: A3_INSTRUCTIONS,
    task,
    manifest: { messages: messages.map(row => String(row.message_id)), nodes: nodes.map(row => String(row.id)), reasons,
      materials: evidence.map(row => row.id), references: blocks.filter(b => b.tag === 'reference').map(b => b.id), profiles: blocks.filter(b => b.tag === 'profile').map(b => b.id) },
    ids: { reasons, routes:routes.map(r=>r.id), conditions:conditions.map(c=>c.id) },
    committedNodeCount: nodeCount(sql, taskId),
    state: { ...matter, checklist,routes,conditions, ...(batch === 2 ? { evidence_relations: relations.filter(r => allowedNodes.has(r.claim_node_id)) } : {}),
      existing_nodes: nodes.map(({ id, text, kind, said }) => ({ id, text, kind, ...(said ? { said } : {}) })) },
    blocks: [...blocks, ...messages.map(row => ({ tag: 'user_said' as const, id: String(row.message_id), text: String(row.text) })),
      ...materialBlocks(evidence, summaries)],
  }
}

export function nodeCount(sql: SqlExecutor, taskId: string): number {
  return Number(sql.exec('SELECT COUNT(*) AS n FROM strata_node WHERE origin_task_id=?', taskId).one().n)
}

function nodeCondition(sql: SqlExecutor, matterId: string, node: Node, spec: RunSpec, now: number) {
  const { condition_id, label, values, effects } = node.depends_on_condition
  if (condition_id) {
    const existing = sql.exec(`SELECT 1 FROM lab_condition WHERE matter_id=? AND condition_id=?
      AND topic_revision=${CURRENT_TOPIC} AND status<>'withdrawn' AND reference_id IS NULL`,matterId,condition_id).toArray()
    return existing.length ? condition_id : undefined
  }
  const condition = boundedCondition(label,values)
  if (!condition) return
  const existingRoutes = new Set(projectRouteLedger(sql,matterId).filter(r=>!r.basedOnOldTopic && r.status!=='withdrawn' &&
    r.origin!=='reference' && spec.ids?.routes?.includes(r.id)).map(r=>r.id))
  const matrix = validEffects(effects,existingRoutes)
  if (!matrix.length) return
  return putCondition(sql,matterId,now,{...condition,detail:node.text,status:'candidate',origin:'ai',effects:matrix})
}

/** Called in the owner's transaction for both streaming fragments and result recovery. */
export function commitBoardNode(sql: SqlExecutor, matterId: string, taskId: string, spec: RunSpec, raw: unknown, kv?: DurableObjectStorage['kv']) {
  if (spec.boardSources && !boardSourcesCurrent(sql, spec.boardSources)) return
  const parsed = validateToolOutput('A3', { nodes: [raw] })
  if (!parsed.ok) return
  const ctx = validationContext(spec)
  const { node } = repairA3Node(parsed.value.nodes[0], ctx)
  if (validateBusiness('A3', { nodes: [node] }, ctx).length) return
  const key = nodeTextKey(node.text)
  if (!key || Array.from(node.text).length > 2000 || Array.from(node.depends_on_condition.label).length > 200) return
  const existing = sql.exec(`SELECT node_id,COALESCE((SELECT r.label FROM matter_route r WHERE r.route_id=n.route_id),text) AS text,
    original_text FROM strata_node n WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC}`, matterId).toArray()
  if (existing.some(row => nodeTextKey(String(row.text)) === key || nodeTextKey(String(row.original_text ?? '')) === key)) return
  const ordinal = nodeCount(sql, taskId)
  if (ordinal >= A3_BATCH[spec.batch ?? 1].max) return
  const linked = [...node.basis_ids, ...(node.reason_id ? [node.reason_id] : [])]
  if (!linked.every(id => spec.manifest.nodes.includes(id) && existing.some(row => row.node_id === id))) return
  if (!node.material_ids.every(id => id && sql.exec('SELECT 1 FROM evidence WHERE matter_id=? AND evidence_id=?', matterId, id).toArray().length)) return
  const now = Date.now()
  const id = uuidv7(now)
  const layer = a3NodeLayer(node)
  const conditionId = layer === 'variable' ? nodeCondition(sql,matterId,node,spec,now) : null
  if (layer==='variable' && !conditionId) return
  sql.exec(`INSERT INTO strata_node(node_id,matter_id,origin_task_id,ordinal,layer,kind,depth,origin,text,quote,how_to_verify,
    status,condition_id,visibility,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'ai',?,?,?,'candidate',?,?,?,?)`,
    id, matterId, taskId, ordinal, layer, node.kind, node.depth, node.text, node.quote, node.how_to_verify,
    conditionId, node.kind === 'blind' ? 'pending_review' : 'visible', now, now)
  if (kv) rememberNodeSources(kv, taskId, id, spec.boardSources ?? emptyBoardSources(matterId))
  for (const basis of new Set(node.basis_ids)) sql.exec("INSERT INTO node_basis VALUES(?,?,'basis')", id, basis)
  if (node.reason_id) sql.exec("INSERT INTO node_basis VALUES(?,?,'reason')", id, node.reason_id)
  for (const evidence of new Set(node.material_ids)) sql.exec('INSERT INTO node_material VALUES(?,?)', id, evidence)
  sql.exec('UPDATE gen_task SET output_count=?,updated_at=? WHERE task_id=?', ordinal + 1, now, taskId)
  if (node.kind !== 'blind') appendMatterEvent(sql, matterId, 'node', { node: projectClues(sql, matterId, id)[0] }, now)
  if (conditionId) appendMatterEvent(sql,matterId,'patch',{set:{
    conditions:projectConditions(sql,matterId),labCandidates:projectLabCandidates(sql,matterId),
  }},now)
}
