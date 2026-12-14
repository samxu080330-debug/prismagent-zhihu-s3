import type { A3 } from '@prism/shared'
import type { RunSpec } from '../../ai/attempt'
import { CALL_POLICY } from '../../ai/config'
import { ApiError } from '../../lib/errors'
import { uuidv7 } from '../../lib/ids'
import type { SqlExecutor } from '../../store/schema'
import { assertRevision, eventPatch, type CommandContext, type CommandResult } from '../b1/core/command'
import { appendMatterEvent } from '../b1/core/events'
import { currentTopicRevision } from '../b1/core/topic-revision'
import { projectConditions, projectFacts, projectGeneration } from '../b1/core/projection'
import { conditionById, validEffects, writeEffect } from './condition-ledger'
import { projectRouteLedger } from './route-ledger'

export function queueEffects(context: CommandContext, kv: DurableObjectStorage['kv']): CommandResult {
  const {sql,userId,now,requestId,command,expectedRevision}=context,matterId=context.matterId!
  const row=conditionById(sql,matterId,command.conditionId)
  assertRevision(Number(row.revision),expectedRevision,'条件')
  const currentCandidate = row.status==='candidate' && Number(row.topic_revision)===currentTopicRevision(sql,matterId) &&
    sql.exec('SELECT lab_ready FROM matter_state WHERE matter_id=?',matterId).one().lab_ready===1
  if (row.status==='withdrawn' || (!row.in_lab && !currentCandidate) || row.reference_id)
    throw new ApiError(422,'RULE_VIOLATION','请选择本事项的候选或实验条件。',{reason:'condition_status'})
  if (sql.exec(`SELECT 1 FROM gen_task WHERE matter_id=? AND target_id=? AND call_kind='A3' AND purpose='board_nodes'
    AND chain_id IS NULL AND status IN ('pending','running','uncertain')`,matterId,row.condition_id).toArray().length)
    throw new ApiError(422,'RULE_VIOLATION','AI 正在补全这项条件。',{reason:'effects_pending'})
  const taskId=uuidv7(now)
  sql.exec(`INSERT INTO gen_task(task_id,user_id,matter_id,call_kind,purpose,target_id,trigger_request_id,status,max_attempts,
    deadline_at,created_at,updated_at) VALUES(?,?,?,'A3','board_nodes',?,?,'pending',1,?,?,?)`,
    taskId,userId,matterId,row.condition_id,requestId,now+CALL_POLICY.A3.timeoutMs,now,now)
  kv.put('effect-revision:'+taskId,Number(row.revision))
  return {data:{taskId},userCommit:true,events:[eventPatch({generating:true})]}
}

export function effectsSpec(sql: SqlExecutor,matterId: string,conditionId: string,runId: string): RunSpec {
  const row=conditionById(sql,matterId,conditionId)
  const routes=projectRouteLedger(sql,matterId).filter(r=>r.inLab && r.status==='accepted' && r.origin!=='reference')
    .map(({id,label})=>({id,label}))
  return {kind:'A3',runId,promptVersion:'A3.effects.v1',effectsFor:conditionId,ids:{routes:routes.map(r=>r.id)},
    instructions:'只补全当前条件影响表。给每条路线和两个取值分别判断 favor、against 或 none，并给出 40 字以内的中文理由。把内容提交在一个 nodes 元素的 depends_on_condition.effects，condition_id 填已有条件编号。kind=cause，layer_hint=variable，其余字段用空字符串或空数组，depth=middle。',
    task:'返回当前条件的路线影响表。',state:{routes,condition:{id:conditionId,label:row.label,detail:row.detail,values:[row.value_a,row.value_b]}},
    blocks:[],manifest:{messages:[],nodes:[],materials:[],references:[],profiles:[]}}
}

export function finishEffects(sql: SqlExecutor,matterId: string,spec: RunSpec,revision: number | undefined,output: A3 | undefined) {
  const id = spec.effectsFor!
  const row = sql.exec('SELECT status,revision FROM lab_condition WHERE matter_id=? AND condition_id=?',matterId,id).toArray()[0]
  const active=new Set(projectRouteLedger(sql,matterId).filter(r=>r.inLab&&r.status==='accepted').map(r=>r.id))
  const matrix=output && row?.status!=='withdrawn' && row?.revision===revision
    ? validEffects(output.nodes[0]?.depends_on_condition.effects ?? [],active) : []
  const now=Date.now()
  for (const e of matrix) writeEffect(sql,id,e.route_id,e.value_index,e.effect,e.note,'ai',now)
  if (matrix.length) sql.exec('UPDATE lab_condition SET revision=revision+1,updated_at=? WHERE condition_id=?',now,id)
  appendMatterEvent(sql,matterId,'patch',{set:{conditions:projectConditions(sql,matterId),facts:projectFacts(sql,matterId),
    ...projectGeneration(sql,matterId)}})
  return matrix.length
}
