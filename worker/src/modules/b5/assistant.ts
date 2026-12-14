import { LEDGER_ROUTE_LABEL_MAX } from '@prism/shared/domain/ledger'
import { putRoute, syncRouteNodes } from './route-ledger'
import type { A5 } from '@prism/shared'
import { V2LabFillValues, V2LabPlans, V2LabStateLabels, V2LabValues, V2LabVariables, V2LabVariableText, scenarioGuides, labExplanationFallback, labExplanationKey, labRouteContext, type LabAsk } from '@prism/shared/domain'
import { CALL_POLICY } from '../../ai/config'
import type { RunSpec } from '../../ai/attempt'
import { A5_INSTRUCTIONS, A5_VERSION, A5_ROUTE_INSTRUCTIONS, A5_ROUTE_VERSION } from '../../ai/prompts/a5'
import { ApiError } from '../../lib/errors'
import { uuidv7 } from '../../lib/ids'
import type { SqlExecutor } from '../../store/schema'
import { eventMessage, eventNode, eventPatch, type CommandContext, type CommandResult } from '../b1/core/command'
import { appendMatterEvent } from '../b1/core/events'
import { projectGeo } from '../b3/board-geo'
import { projectClues, projectConditions, projectControls, projectGeneration, projectKnown, projectKnownNotes, projectLabInputs } from '../b1/core/projection'
import { checkConditionCapacity, checkConditionLabel } from './reference-conditions'
import { boardEligible } from '../b2/checklist'

type LabAskRecord = LabAsk & { references: string[] }
const parseAsk = (value: unknown): LabAskRecord | undefined => value ? JSON.parse(String(value)) : undefined

function labContext(sql: SqlExecutor, matterId: string) {
  const matter = projectLabInputs(sql, matterId, undefined, 'active')
  const guide = scenarioGuides[matter.scenario]
  const variables = V2LabVariables(matter, guide), values = V2LabValues(matter, variables)
  return { matter, guide, variables, values, plans: V2LabPlans(matter, guide, variables, values) }
}

export function routeAskCurrent(sql: SqlExecutor, matterId: string, target: string) {
  const source = sql.exec('SELECT is_done,lab_ask_json FROM message WHERE matter_id=? AND message_id=?', matterId,target).one()
  if (source.is_done) return false
  const ask = parseAsk(source.lab_ask_json)
  if (!ask) return true
  const { matter, plans } = labContext(sql, matterId)
  return matter.labReady && plans.some(plan => plan.route.id === ask.routeId && labExplanationKey(plan) === ask.signature)
}

export function assistLab({ sql, userId, requestId, command, expectedRevision, now, matterId: scope }: CommandContext): CommandResult {
  const matterId = scope!, id = uuidv7(now), text = String(command.text).trim()
  const place = String(command.place), mode = String(command.mode)
  let routed: LabAskRecord | undefined
  if (typeof command.routeId === 'string') {
    const { matter, plans } = labContext(sql, matterId)
    const currentSeq = Number(sql.exec('SELECT seq_high FROM matter_state WHERE matter_id=?', matterId).one().seq_high)
    const plan = matter.labReady && plans.find(plan => plan.route.id === command.routeId)
    if (!plan || expectedRevision !== undefined && currentSeq !== expectedRevision)
      throw new ApiError(409, 'REVISION_CONFLICT', '路线结果已变化，请查看最新的实验结果。')
    routed = {
      routeId: plan.route.id, signature: labExplanationKey(plan),
      references: sql.exec("SELECT reference_id FROM history_reference WHERE matter_id=? AND status='active'", matterId)
        .toArray().map(row => String(row.reference_id)),
    }
  }
  const limit = mode === 'add' && place === 'board' ? 2000 : 20000
  if ([...text].length > limit || text.includes('\0')) throw new ApiError(400, 'INVALID_ARGUMENT', '消息过长或含空字符。', { field: 'text' })
  sql.exec(`INSERT INTO message(message_id,matter_id,role,kind,text,via,place,assist_mode,created_at,updated_at)
    VALUES(?,?,'user','answer',?,'assistant',?,?,?,?)`, id, matterId, text, place, mode, now, now)
  const events = [eventMessage({ id, role: 'user', kind: 'answer', text, done: true, via: 'assistant', place, assistMode: mode })]
  if (mode === 'ask') {
    const taskId = uuidv7(now), target = uuidv7(now + 1)
    sql.exec(`INSERT INTO gen_task(task_id,user_id,matter_id,call_kind,purpose,target_id,trigger_request_id,status,max_attempts,
      deadline_at,created_at,updated_at) VALUES(?,?,?,'A5','assist_answer',?,?,'pending',?,?,?,?)`,
      taskId,userId,matterId,target,requestId,CALL_POLICY.A5.maxAttempts,now + CALL_POLICY.A5.timeoutMs,now,now)
    sql.exec(`INSERT INTO message(message_id,matter_id,role,kind,text,is_done,via,place,assist_mode,task_id,reply_to_message_id,created_at,updated_at,lab_ask_json)
      VALUES(?,?,'ai','explain','',0,'assistant',?,'ask',?,?,?,?,?)`, target,matterId,place,taskId,id,now + 1,now + 1, routed ? JSON.stringify(routed) : null)
    events.push(eventMessage(askMessage(sql, matterId, target)), eventPatch({ generating: true }))
    return { data: { taskId }, userCommit: true, events }
  }
  if (place === 'board') {
    const kind = ({ '可能原因':'cause', '可能没想到':'blind', '可选方向':'route', '可以试做':'trial' } as Record<string,string>)[String(command.kind)] ?? 'cause'
    if (kind==='route') {
      if ([...text].length>LEDGER_ROUTE_LABEL_MAX) throw new ApiError(400,'INVALID_ARGUMENT','路线短名须为 1–16 字。',{field:'text'})
      const route=putRoute(sql,matterId,now,{label:text,quote:text,sourceMessageId:id,status:'accepted',origin:'user'})
      syncRouteNodes(sql,matterId,now)
      const {clues,routeLedger,labEntry}=projectLabInputs(sql,matterId)
      const understanding=Number(sql.exec('SELECT understanding FROM matter_state WHERE matter_id=?',matterId).one().understanding)
      const understandingEnough = boardEligible(sql,matterId,understanding)
      sql.exec('UPDATE matter_state SET is_understanding_enough=? WHERE matter_id=?',Number(understandingEnough),matterId)
      return {data:{id:route},userCommit:true,events:[...events,eventPatch({clues,routeLedger,labEntry,
        understandingEnough,known:projectKnown(sql,matterId)})]}
    }
    const node = uuidv7(now)
    sql.exec(`INSERT INTO strata_node(node_id,matter_id,kind,depth,origin,text,quote,status,is_explicit,source_message_id,created_at,updated_at)
      VALUES(?,?,?,?,'user',?,?,'accepted',1,?,?,?)`, node,matterId,kind,kind === 'blind' ? 'deep' : 'middle',text,text,id,now,now)
    events.push(eventNode(projectClues(sql, matterId, node)[0]))
  } else {
    checkConditionLabel(text,12)
    checkConditionCapacity(sql, matterId)
    if (sql.exec('SELECT 1 FROM lab_condition WHERE matter_id=? AND in_lab=1 AND label=?', matterId,text).toArray().length) {
      throw new ApiError(422, 'RULE_VIOLATION', '已有同名条件。', { reason: 'duplicate_condition_label' })
    }
    sql.exec(`INSERT INTO lab_condition(condition_id,matter_id,label,value_a,value_b,in_lab,origin,sort_order,created_at,updated_at)
      VALUES(?,?,?,'成立','不成立',1,'user',(SELECT COALESCE(MAX(sort_order)+1,0) FROM lab_condition WHERE matter_id=? AND in_lab=1),?,?)`,
      uuidv7(now),matterId,text,matterId,now,now)
    events.push(eventPatch({ conditions: projectConditions(sql, matterId), ...projectControls(sql, matterId) }))
  }
  return { data: {}, userCommit: true, events }
}

export function askSpec(sql: SqlExecutor, matterId: string, target: string, runId: string): RunSpec {
  const source = sql.exec(`SELECT u.message_id,u.text,m.place,m.lab_ask_json FROM message m JOIN message u ON m.reply_to_message_id=u.message_id
    WHERE m.matter_id=? AND m.message_id=? AND u.matter_id=m.matter_id`, matterId,target).one()
  const ask = parseAsk(source.lab_ask_json)
  const { matter, guide, plans: results, values, variables } = labContext(sql, matterId)
  const selectedPlans = results.filter(p => !ask || p.route.id === ask.routeId)
  const known = ask ? projectKnown(sql, matterId) : undefined
  const knownNotes = ask ? projectKnownNotes(sql, matterId) : undefined
  const routePlan = ask && selectedPlans[0]
  const topic = routePlan ? String(sql.exec('SELECT topic FROM matter_state WHERE matter_id=?',matterId).one().topic) : undefined
  const context = routePlan && topic ? labRouteContext({...matter,topic,geoV2:projectGeo(sql,matterId)},routePlan) : undefined
  const plans = selectedPlans.map(({ route, feasibility, reasons, conditions, effects, verification }) => ({
    route, feasibility, reasons: reasons.map(reason => ({ ...reason, state: V2LabStateLabels[reason.state] })),
    conditions, effects, verification,
  }))
  const conditions = [...new Map([...matter.conditions, ...Object.values(matter.facts)].map(c => [c.id,c])).values()]
  const reasonIds = new Set(selectedPlans.flatMap(plan => plan.reasons.map(reason => reason.id)))
  const contextIds = new Set(context ? [...context.premises, ...context.blindSpots].map(item => item.id) : [])
  const nodes = matter.clues.filter(n => n.status !== '不相关' && !n.basedOnOldTopic &&
    (ask ? contextIds.has(n.id) || n.kind !== '可能没想到' &&
      (n.routeId === ask.routeId || Boolean(n.condition && reasonIds.has(n.condition)) || reasonIds.has(n.id))
      : source.place === 'board' || n.picked)).slice(0, 12)
  const materials = [...new Map(nodes.flatMap(n => n.materials.filter(m => m.quote).map(m => [m.id,m] as const))).values()].slice(0,6)
  const refs = sql.exec(`SELECT reference_id FROM lab_reason WHERE matter_id=? AND status='active'
    UNION SELECT n.reference_id FROM lab_route r JOIN strata_node n ON n.route_id=r.route_id WHERE r.matter_id=?`, matterId,matterId).toArray()
  const references = [...new Set([...nodes.map(n => n.ref), ...conditions.map(c => c.ref), ...refs.map(r => r.reference_id)]
    .filter((id): id is string => typeof id === 'string'))]
  const question = { tag: 'user_said' as const, id: String(source.message_id), text: String(source.text) }
  const conditionIds = conditions.map(c => c.id).filter(id => /^[A-Za-z0-9_-]{1,64}$/.test(id))
  const baseline = V2LabFillValues(matter, variables, matter.labV2?.baseline ?? {})
  const baselinePlans = V2LabPlans(matter, guide, variables, baseline)
  const comparison = source.place === 'lab' && matter.labReady ? {
    reference: '初始试算条件',
    changed_variables: variables
      .filter((v: { id: string; locked?: boolean }) => !v.locked && !Object.is(baseline[v.id], values[v.id]))
      .map((v: { id: string; label: string; custom?: boolean }) => ({
        label: v.label, from: V2LabVariableText(v, baseline[v.id]), to: V2LabVariableText(v, values[v.id]),
        ...(v.custom ? { checked_on_routes: selectedPlans.filter(plan => plan.reasons.some(reason => reason.id === v.id))
          .map(plan => plan.route.text) } : {}),
      })),
    routes: selectedPlans.flatMap(plan => {
      const before = baselinePlans.find(item => item.route.id === plan.route.id)
      if (!before) return []
      const previous = new Map(before.reasons.map(reason => [reason.id, reason]))
      const reasons = plan.reasons.flatMap(reason => {
        const prior = previous.get(reason.id)
        if (!prior || prior.state === reason.state) return []
        return [{ text: reason.text, from: V2LabStateLabels[prior.state], to: V2LabStateLabels[reason.state] }]
      })
      return [{ route: plan.route.text, changed: before.signature !== plan.signature, reasons }]
    }),
  } : undefined
  const realityConstraints = (['deadline', 'limit'] as const).flatMap(slot =>
    known?.[slot] && !knownNotes?.[slot]?.carriedFromTopicRevision ? [{slot,text:known[slot]}] : [])
  return { kind: 'A5', runId, ask: { matterId, target }, detailedRouteAnalysis: Boolean(context),
    instructions: context ? A5_ROUTE_INSTRUCTIONS : A5_INSTRUCTIONS, promptVersion: context ? A5_ROUTE_VERSION : A5_VERSION,
    task: ask ? '解释指定路线的程序结果、适用的依据和具体的核实办法。' : '直接回答用户对当前结果的提问。',
    manifest: { messages: [question.id], nodes: nodes.map(n => n.id), materials: materials.map(m => m.id), profiles: [], references, conditions: conditionIds },
    blocks: [question, ...materials.map(m => ({tag:'material' as const, id:m.id,text:m.quote!}))], ids: { conditions: conditionIds },
    state: { topic, plans, values, conditions, comparison, reality_constraints: realityConstraints,
      route_reasons: context?.routeReasons, premises: context?.premises,
      blind_spots: context?.blindSpots.map(({id,text,scope,premise,experimentIds,verification,notes,howToVerify}) => ({id,text,scope,premise,experimentIds,verification,notes,howToVerify})),
      variables: variables.map(({ id, label, kind, unit, options, locked, verified }) => ({ id, label, kind, unit, options,
      input_kind: verified != null ? '已核实' : locked ? '固定输入' : '实验假设', display_value: V2LabVariableText({ kind, unit, options }, values[id]) })),
      nodes: nodes.map(n => ({ id:n.id,text:n.text,quote:n.quote })) } }
}

export function askMessage(sql: SqlExecutor, matterId: string, target: string) {
  const row = sql.exec('SELECT text,is_done,place,action,lab_ask_json,explanation_json FROM message WHERE matter_id=? AND message_id=?',matterId,target).one()
  const ask = parseAsk(row.lab_ask_json)
  return { id: target, role: 'ai', kind: 'explain', via: 'assistant', assistMode: 'ask', place: row.place, text: String(row.text),
    done: !!row.is_done, ...(row.action ? { action: row.action } : {}),
    ...(ask ? { labAsk: { routeId: ask.routeId, signature: ask.signature } } : {}),
    ...(row.explanation_json ? { explanation: JSON.parse(String(row.explanation_json)) } : {}) }
}

export function askDelta(sql: SqlExecutor, matterId: string, target: string, chunk: string, offset: number) {
  const row = sql.exec("SELECT text FROM message WHERE matter_id=? AND message_id=? AND kind='explain' AND is_done=0 AND slot IS NULL",
    matterId, target).toArray()[0]
  if (!row) return
  const existing = String(row.text)
  if (offset + chunk.length <= existing.length) return
  if (offset > existing.length || existing.slice(offset) !== chunk.slice(0, existing.length - offset)) throw Error('fragment_gap')
  const newText = chunk.slice(existing.length - offset)
  sql.exec('UPDATE message SET text = text || ?, updated_at = ? WHERE message_id = ?', newText, Date.now(), target)
  appendMatterEvent(sql, matterId, 'text', { message: target, offset: existing.length, chunk: newText })
}

export function finishAsk(sql: SqlExecutor, matterId: string, target: string, output?: A5) {
  const row = sql.exec('SELECT text,lab_ask_json FROM message WHERE matter_id=? AND message_id=? AND is_done=0',matterId,target).toArray()[0]
  if (row) {
    const ask = parseAsk(row.lab_ask_json)
    const plan = ask ? labContext(sql, matterId).plans.find(p => p.route.id === ask.routeId && labExplanationKey(p) === ask.signature) : undefined
    const text = output?.text ?? (plan ? 'AI 解释暂不可用。程序结果：' + plan.feasibility + '。'
      : '当前比较只能说明已填条件下的结果。尚未核实的前提，需要向相关人员确认。')
    const explanation = output ? {
      basis: output.uncertainty.basis,
      cannotJudge: output.uncertainty.cannot_judge,
      howToVerify: output.uncertainty.how_to_verify,
      citedIds: [...new Set(output.cited_ids)],
    } : labExplanationFallback(plan)
    const existing = String(row.text)
    if (text.startsWith(existing) && text.length > existing.length)
      appendMatterEvent(sql,matterId,'text',{message:target,offset:existing.length,chunk:text.slice(existing.length)})
    sql.exec('UPDATE message SET text=?,is_done=1,action=?,explanation_json=?,updated_at=? WHERE matter_id=? AND message_id=?',
      text,output?.history_hint ? 'history' : null,JSON.stringify(explanation),Date.now(),matterId,target)
    appendMatterEvent(sql,matterId,'message',{message:askMessage(sql,matterId,target)})
  }
  appendMatterEvent(sql,matterId,'patch',{set:projectGeneration(sql,matterId)})
}
