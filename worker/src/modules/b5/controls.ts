import { CURRENT_TOPIC, LAB_TOPIC } from '../b1/core/topic-revision'
import type { LabVariableSpec } from '@prism/shared/domain/types'
import { ApiError } from '../../lib/errors'
import { uuidv7 } from '../../lib/ids'
import { assertRevision, eventPatch, type CommandContext, type CommandResult } from '../b1/core/command'
import { resetMatterEvents } from '../b1/core/events'
import { projectClues, projectControls, projectCorrections, projectKnown, projectKnownNotes, projectMatter, projectReasons } from '../b1/core/projection'
import { assertLabReady, normalizeVariableValue } from './values'

export function addVariable({ sql, command, matterId: scope, now }: CommandContext): CommandResult {
  const matterId = scope!
  assertLabReady(sql, matterId)
  const { label: rawLabel, kind, hint, initial, rule, ...spec } = command.spec as LabVariableSpec
  const label = rawLabel.trim()
  if ([...label].length > 100 || label.includes('\0') || sql.exec(`SELECT 1 FROM lab_variable WHERE matter_id=? AND topic_revision=${LAB_TOPIC} AND label=?
    UNION ALL SELECT 1 FROM lab_condition WHERE matter_id=? AND in_lab=1 AND label=? LIMIT 1`, matterId, label, matterId, label).toArray().length) {
    throw new ApiError(400, 'INVALID_ARGUMENT', '请填写不超过 100 字且尚未使用的变量名。', { field: 'spec.label' })
  }
  const routes = new Set(sql.exec('SELECT route_id FROM lab_route WHERE matter_id=?', matterId).toArray().map(row => row.route_id))
  const routeIds = [...new Set(rule?.routeIds.filter(id => routes.has(id)))]
  const settings = { ...spec, ...(rule && routeIds.length ? { rule: { ...rule, routeIds } } : {}) }
  const value = JSON.stringify(normalizeVariableValue(kind, spec, initial ?? (kind === 'constraint' ? '' : null), 'spec.initial'))
  sql.exec(`INSERT INTO lab_variable(variable_id,matter_id,origin,label,kind,hint,spec_json,current_value_json,
    baseline_value_json,sort_order,created_at,updated_at,topic_revision) VALUES(?,?,'custom',?,?,?,?,?,?,
    (SELECT COALESCE(MAX(sort_order)+1,0) FROM lab_variable WHERE matter_id=?),?,?,${LAB_TOPIC})`,
    uuidv7(now), matterId, label, kind, hint, JSON.stringify(settings), value, value, matterId, now, now)
  return { data: {}, userCommit: true, events: [eventPatch({ labV2: projectControls(sql, matterId).labV2 })] }
}

export function editVariable({ sql, command, matterId: scope, now }: CommandContext): CommandResult {
  const matterId = scope!, id = String(command.id)
  assertLabReady(sql, matterId)
  const variable = sql.exec(`SELECT kind,spec_json FROM lab_variable
    WHERE matter_id=? AND topic_revision=${LAB_TOPIC} AND variable_id=? AND origin='custom'`, matterId, id).toArray()[0]
  if (!variable) throw new ApiError(404, 'NOT_FOUND', '找不到该自定义变量。')
  const label = String(command.label).trim()
  if (!label || label.includes('\0') || sql.exec(`SELECT 1 FROM lab_variable
    WHERE matter_id=? AND topic_revision=${LAB_TOPIC} AND label=? AND variable_id<>?
    UNION ALL SELECT 1 FROM lab_condition WHERE matter_id=? AND in_lab=1 AND label=? LIMIT 1`,
    matterId, label, id, matterId, label).toArray().length) {
    throw new ApiError(400, 'INVALID_ARGUMENT', '请填写一个尚未使用的变量名。', { field: 'label' })
  }
  const spec = JSON.parse(String(variable.spec_json))
  if (typeof command.unit === 'string') {
    if (variable.kind !== 'number' || command.unit.includes('\0'))
      throw new ApiError(400, 'INVALID_ARGUMENT', '只有数值变量可以编辑单位。', { field: 'unit' })
    spec.unit = command.unit.trim()
  }
  sql.exec('UPDATE lab_variable SET label=?,spec_json=?,updated_at=? WHERE matter_id=? AND variable_id=?',
    label, JSON.stringify(spec), now, matterId, id)
  return { data: { id }, userCommit: true, events: [eventPatch(projectControls(sql, matterId))] }
}

export function removeVariable({ sql, command, matterId: scope, now }: CommandContext): CommandResult {
  const matterId = scope!
  const removed = sql.exec(`DELETE FROM lab_variable WHERE matter_id=? AND topic_revision=${LAB_TOPIC} AND variable_id=? AND origin='custom' RETURNING variable_id`,
    matterId, command.id).toArray()
  if (!removed.length) throw new ApiError(404, 'NOT_FOUND', '找不到该自定义变量。')
  const seq = resetMatterEvents(sql, matterId, projectMatter(sql, matterId, 0), now)
  return { data: { seq }, userCommit: true }
}

export function resetLab({ sql, matterId: scope, now }: CommandContext): CommandResult {
  const matterId = scope!
  assertLabReady(sql, matterId)
  sql.exec('UPDATE lab_condition SET current_value=COALESCE(verified_value,baseline_value),updated_at=? WHERE matter_id=? AND in_lab=1', now, matterId)
  sql.exec(`UPDATE lab_variable SET current_value_json=baseline_value_json,updated_at=? WHERE matter_id=? AND topic_revision=${LAB_TOPIC}`, now, matterId)
  return { data: {}, userCommit: true, events: [eventPatch(projectControls(sql, matterId))] }
}

export function editReason({ sql, command, matterId: scope, now, expectedRevision }: CommandContext): CommandResult {
  const matterId = scope!, id = String(command.id)
  const row = sql.exec("SELECT revision,node_id,text,origin FROM lab_reason WHERE matter_id=? AND reason_id=? AND status='active'", matterId, id).toArray()[0]
  if (!row) throw new ApiError(404, 'NOT_FOUND', '找不到这条理由。')
  assertRevision(Number(row.revision), expectedRevision, '理由')
  if (command.op === 'edit') {
    const text = String(command.text).trim()
    if (!text || [...text].length>1000 || text.includes('\0'))
      throw new ApiError(400,'INVALID_ARGUMENT','理由须为 1–1000 字。',{field:'text'})
    sql.exec('DELETE FROM reason_condition WHERE reason_id=?',id)
    sql.exec('UPDATE lab_reason SET text=?,route_id=NULL,suggested_route_id=NULL,check_kind=NULL,revision=revision+1,updated_at=? WHERE reason_id=?',text,now,id)
    if (row.node_id) sql.exec(`UPDATE strata_node SET original_text=COALESCE(original_text,text),text=?,status='edited',
      revision=revision+1,updated_at=? WHERE matter_id=? AND node_id=?`,text,now,matterId,row.node_id)
    if (row.origin==='user') sql.exec(`UPDATE checklist_item SET value_text=?,origin='answer',source_message_id=NULL,
      note_status=NULL,updated_at=? WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC} AND slot='reason' AND status='confirmed' AND value_text=?`,text,now,matterId,row.text)
    return {data:{id},revision:Number(row.revision)+1,userCommit:true,
      events:[eventPatch({reasons:projectReasons(sql,matterId),clues:projectClues(sql,matterId),
        known:projectKnown(sql,matterId),knownNotes:projectKnownNotes(sql,matterId)})]}
  }
  const remove = command.op === 'remove'
  if (!remove && command.condition && !sql.exec('SELECT 1 FROM lab_condition WHERE matter_id=? AND in_lab=1 AND condition_id=?',
    matterId, command.condition).toArray().length) throw new ApiError(404, 'NOT_FOUND', '找不到这项比较条件。')
  sql.exec('DELETE FROM reason_condition WHERE reason_id=?', id)
  if (!remove && command.condition) sql.exec('INSERT INTO reason_condition VALUES(?,?,?)', id, command.condition, command.value ?? 0)
  sql.exec('UPDATE lab_reason SET check_kind=CASE WHEN ? THEN check_kind ELSE NULL END,status=?,removed_at=?,revision=revision+1,updated_at=? WHERE reason_id=?',
    Number(remove), remove ? 'removed' : 'active', remove ? now : null, now, id)
  return { data: {}, revision: Number(row.revision) + 1, userCommit: true, events: [eventPatch({ reasons: projectReasons(sql, matterId),
    ...(remove ? { audit: projectCorrections(sql, matterId).audit } : {}) })] }
}

export function linkReason({ sql, command, matterId: scope, now, expectedRevision }: CommandContext): CommandResult {
  const matterId = scope!, reasonId = String(command.reasonId), routeId = String(command.routeId)
  const route = sql.exec(`SELECT status,topic_revision>=${CURRENT_TOPIC} AS current FROM matter_route
    WHERE matter_id=? AND route_id=?`,matterId,routeId).toArray()[0]
  if (!route) throw new ApiError(404,'NOT_FOUND','路线不存在。')
  if (route.status !== 'accepted' || !route.current)
    throw new ApiError(422,'RULE_VIOLATION','请选择当前题目的已认可路线。',{reason:'route_status'})
  const reason = sql.exec(`SELECT r.reason_id,r.revision FROM lab_reason r LEFT JOIN strata_node n ON n.node_id=r.node_id
    WHERE r.matter_id=? AND r.topic_revision=${CURRENT_TOPIC} AND r.status='active' AND r.reason_id=?
      AND (n.node_id IS NULL OR n.visibility='visible' AND n.status<>'irrelevant')`,matterId,reasonId).toArray()[0]
  if (!reason) throw new ApiError(404,'NOT_FOUND','找不到这条理由。')
  assertRevision(Number(reason.revision),expectedRevision,'理由')
  sql.exec('UPDATE lab_reason SET route_id=?,suggested_route_id=NULL,revision=revision+1,updated_at=? WHERE matter_id=? AND reason_id=?',
    routeId,now,matterId,reasonId)
  return {data:{id:reasonId},revision:Number(reason.revision)+1,userCommit:true,events:[eventPatch({reasons:projectReasons(sql,matterId)})]}
}
