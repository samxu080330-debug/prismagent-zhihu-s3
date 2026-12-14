import { CURRENT_TOPIC, currentTopicRevision } from '../b1/core/topic-revision'
import { LEDGER_ROUTE_LABEL_MAX } from '@prism/shared/domain/ledger'
import { boundedCondition, putCondition, trimLedgerText, validEffects } from '../b5/condition-ledger'
import { applyLedgerOps } from './ledger-ops'
import { projectRouteLedger, putRoute } from '../b5/route-ledger'
import type { Slot } from '@prism/shared/domain/types'
import { fallbackQuestion, limitUnderstanding, missingCoreSlots, slots } from '@prism/shared/domain/rules'
import { V2ProfileChecklist } from '@prism/shared/domain/profile'
import { canUpdateReason, classifyUtterance, localConditions, type ClassificationGuard } from './fact-classification'
import { currentReasons } from './pending-change'
import { boardEligible, FAILED_TURN_TEXT, finishedQuestion, questionOptions, saveAnswerSlot, saveNote, understoodChecklist } from './checklist'
import { answerTurns, projectGeneration, projectKnown, projectKnownNotes, projectLabCandidates, projectLabInputs } from '../b1/core/projection'
import { locateQuote } from '../../ai/validate'
import type { A1, A1Chat } from '@prism/shared'
import type { RunSpec } from '../../ai/attempt'
import type { TranscriptEntry } from '../../ai/assemble'
import { A1_INSTRUCTIONS, A1_VERSION } from '../../ai/prompts/a1'
import { A1_CHAT_INSTRUCTIONS, A1_CHAT_VERSION } from '../../ai/prompts/a1-chat'
import type { SqlExecutor } from '../../store/schema'
import { appendMatterEvent } from '../b1/core/events'

/**
 * A1.chat 的完整对话历史（P1.1）：从 message 表按插入顺序现算，不截断。AI 已完成的问题与用户原话交替排列，
 * 用户粘贴的材料原文另走材料通道，不进 transcript。sourceId 之后写入的消息不属于这一轮。
 */
export function chatTranscript(sql: SqlExecutor, matterId: string, target: string, sourceId?: string) {
  const rows = sql.exec(`SELECT message_id,role,kind,text,options_json,reply_to_message_id,via,slot,topic_revision FROM message m WHERE matter_id=?
    AND ((role='ai' AND kind IN ('question','limit','complete') AND is_done=1 AND text<>'' AND message_id<>?)
      OR (role='user' AND kind IN ('answer','skip') AND text<>''
        AND NOT EXISTS(SELECT 1 FROM evidence e WHERE e.matter_id=m.matter_id AND e.source_message_id=m.message_id)))
    AND (? IS NULL OR rowid <= (SELECT rowid FROM message WHERE message_id=? AND matter_id=?))
    ORDER BY rowid`, matterId, target, sourceId ?? null, sourceId ?? null, matterId).toArray()
  const basis = currentTopicRevision(sql,matterId)
  const turns = new Map<number,number>()
  return rows.map((row): TranscriptEntry => {
    const revision = Number(row.topic_revision)
    const scope = revision < basis ? { basedOnOldTopic: true as const } : {}
    const answered = turns.get(revision) ?? 0
    if (row.role === 'ai') {
      const options = row.options_json ? (JSON.parse(String(row.options_json)) as { items: { text: string }[] }).items.map(item => item.text) : []
      return { role: 'ai', text: String(row.text), turn: answered + 1, ...scope, ...(options.length ? { options } : {}) }
    }
    const reply = row.reply_to_message_id !== null && row.via === null
    if (reply) turns.set(revision, answered + 1)
    return { role: 'user', id: String(row.message_id), text: String(row.text), turn: reply ? answered + 1 : row.via ? answered : 0, ...scope,
      ...(row.kind === 'skip' ? { skip: true as const } : {}), ...(row.slot ? { slot: String(row.slot) as Slot } : {}), ...(row.via ? { via: 'assistant' as const } : {}) }
  })
}

/** 改答挂在历史回答上，仍需保留这一问排队前已提交的后续回答。 */
function questionTranscript(sql: SqlExecutor, matterId: string, target: string, sourceId?: string) {
  if (!sourceId) return chatTranscript(sql, matterId, target)
  const latest = sql.exec(`SELECT message_id FROM message WHERE matter_id=? AND role='user'
    AND kind IN ('answer','skip') AND via IS NULL AND rowid < (SELECT rowid FROM message WHERE message_id=?)
    ORDER BY rowid DESC LIMIT 1`, matterId, target).toArray()[0]
  return chatTranscript(sql, matterId, target, latest ? String(latest.message_id) : sourceId)
}

function chatSpec(sql: SqlExecutor, matterId: string, runId: string, target: string): RunSpec {
  const state = sql.exec('SELECT topic,scenario,understanding,turn_allowance FROM matter_state WHERE matter_id=?', matterId).one()
  const targetRow = sql.exec('SELECT reply_to_message_id,slot FROM message WHERE matter_id=? AND message_id=?', matterId, target).toArray()[0]
  const sourceId = targetRow?.reply_to_message_id ? String(targetRow.reply_to_message_id) : undefined
  const transcript = questionTranscript(sql, matterId, target, sourceId)
  const currentMessages = transcript.filter(entry => entry.role === 'user' && !entry.basedOnOldTopic)
  const said = currentMessages.map(entry => entry.id!)
  const selected = sql.exec('SELECT profile_id,text,slot,category FROM profile_snapshot WHERE matter_id=? ORDER BY selected_at,profile_id', matterId).toArray()
  const profiles = selected.map(row => ({ tag: 'profile' as const, id: String(row.profile_id), text: String(row.text) }))
  const turns = answerTurns(sql, matterId)
  const rows = sql.exec(`SELECT slot,value_text,origin,note_status,source_message_id,carried_from_topic_revision FROM checklist_item WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC} AND status='confirmed'`, matterId).toArray()
  const notes = rows.filter(row=>row.slot!=='routes' || ['none','unsure'].includes(String(row.note_status))).map(row => ({ slot: String(row.slot), value: String(row.value_text), origin: String(row.origin),
    status: row.note_status ? String(row.note_status) : 'answered',
    ...(row.carried_from_topic_revision ? { carriedFromTopicRevision: Number(row.carried_from_topic_revision) } : {}),
    ...(row.source_message_id && turns.has(String(row.source_message_id)) ? { turn: turns.get(String(row.source_message_id)) } : {}) }))
  const retractedSlots = sql.exec(`SELECT slot FROM checklist_item WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC} AND status='retracted'`, matterId)
    .toArray().map(row => String(row.slot))
  const facts = understoodChecklist(sql, matterId)
  const reasons = currentReasons(sql, matterId), reasonIds = reasons.map(row => String(row.id))
  const conditions = localConditions(sql, matterId), conditionIds = conditions.map(row => String(row.id))
  const routes = projectRouteLedger(sql,matterId).filter(r=>r.origin!=='reference' && r.status!=='withdrawn' && !r.basedOnOldTopic)
    .map(({id,label,status,lean})=>({id,label,status,lean}))
  const lean = routes.find(route=>route.lean && route.status==='accepted')
  const reasonText = reasons.map(reason=>String(reason.text)).join(' / ')
  if (lean && !notes.some(note=>note.slot==='lean')) notes.push({slot:'lean',value:lean.label,origin:'ledger',status:'answered'})
  if (reasonText && !notes.some(note=>note.slot==='reason')) notes.push({slot:'reason',value:reasonText,origin:'ledger',status:'answered'})
  const accepted = routes.filter(route=>route.status==='accepted').map(route=>route.label)
  if (accepted.length) {
    const recorded = notes.findIndex(note=>note.slot==='routes')
    if (recorded>=0) notes.splice(recorded,1)
    notes.push({slot:'routes',value:accepted.join(' / '),origin:'ledger',status:'answered'})
  }
  const requestedSlot = targetRow?.slot ? String(targetRow.slot) as Slot : undefined
  const carriedSlots = rows.filter(row => row.origin === 'lab' || row.carried_from_topic_revision || row.note_status === 'none' || row.note_status === 'unsure').map(row => String(row.slot))
  const answered = transcript.filter(entry => entry.role === 'user' && entry.turn > 0 && !entry.via && !entry.basedOnOldTopic).length
  const task = requestedSlot ? `用户点了了解清单里的「${slots[requestedSlot]}」，本轮只围绕这一项提问。`
    : `这是第 ${answered + 1} 轮提问。先判断了解程度，再提出下一个问题，并更新本轮有变化的了解笔记。优先澄清当前题的路线、自述理由和影响选择的现实约束，目标是在约 6 轮内问清。三项明确且无新矛盾时，按评分规则给 60–70 分（仍遵守单轮增幅），时间期限、倾向和经验留待后续有需要时补充。`
  return { ids: { reasons: reasonIds, conditions: conditionIds }, kind: 'A1', chat: true, runId,
    instructions: A1_CHAT_INSTRUCTIONS, promptVersion: A1_CHAT_VERSION, transcript,
    manifest: { messages: said, materials: [], references: [], profiles: profiles.map(b => b.id), nodes: [], reasons: reasonIds,
      conditions: conditionIds }, blocks: profiles,
    state: { topic: state.topic, scenario: state.scenario, purpose: 'ask_next', turn: answered, allowance: Number(state.turn_allowance),
      understanding: Number(state.understanding), boardReady: boardEligible(sql, matterId, Number(state.understanding)),
      notes, routes, ...(retractedSlots.length ? { retractedSlots } : {}), missingCoreSlots: missingCoreSlots(facts), reasons, conditions, ...(sourceId ? { utteranceId: sourceId } : {}),
      ...(requestedSlot ? { requestedSlot } : {}), ...(carriedSlots.length ? { carriedSlots } : {}) }, task }
}

export function questionSpec(sql: SqlExecutor, matterId: string, runId: string, purpose: string, target?: string): RunSpec {
  if (purpose === 'ask_next' && target) return chatSpec(sql, matterId, runId, target)
  const state = sql.exec('SELECT topic, scenario, understanding FROM matter_state WHERE matter_id = ?', matterId).one()
  const targetRow = target ? sql.exec('SELECT reply_to_message_id,slot FROM message WHERE matter_id=? AND message_id=?', matterId, target).toArray()[0] : undefined
  const sourceId = purpose === 'classify_fact' ? target : targetRow?.reply_to_message_id
  const recent = sql.exec(`SELECT message_id,text FROM message m WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC} AND role='user'
    AND NOT EXISTS(SELECT 1 FROM evidence e WHERE e.matter_id=m.matter_id AND e.source_message_id=m.message_id)
    AND (? IS NULL OR rowid <= (SELECT rowid FROM message WHERE message_id=? AND matter_id=?))
    ORDER BY rowid DESC LIMIT 7`, matterId, sourceId ?? null, sourceId ?? null, matterId).toArray().reverse()
  const said = recent.map(row => ({ tag: 'user_said' as const, id: String(row.message_id), text: String(row.text) }))
  const selected = sql.exec(`SELECT profile_id,text,slot,category FROM profile_snapshot WHERE matter_id=? ORDER BY selected_at,profile_id`, matterId)
    .toArray()
  const profiles = selected.map(row => ({ tag: 'profile' as const, id: String(row.profile_id), text: String(row.text) }))
  const known = sql.exec(`SELECT slot,value_text,origin FROM checklist_item WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC} AND status='confirmed'`, matterId).toArray()
  const facts = V2ProfileChecklist({ profiles: selected, known: Object.fromEntries(known.map(row => [row.slot, row.value_text])) })
  const reasons = currentReasons(sql, matterId), reasonIds = reasons.map(row => String(row.id))
  const conditions = localConditions(sql, matterId), conditionIds = conditions.map(row => String(row.id))
  const requestedSlot = null
  const carriedSlots: string[] = []
  const task = purpose === 'classify_fact' ? '分类当前 utteranceId 的用户原话。' : '从本事项原话提取路线与两值条件候选。'
  return { ids: { reasons: reasonIds, conditions: conditionIds }, kind: 'A1', runId, instructions: A1_INSTRUCTIONS, promptVersion: A1_VERSION,
    manifest: { messages: said.map(b => b.id), materials: [], references: [], profiles: profiles.map(b => b.id), nodes: [], reasons: reasonIds,
      conditions: conditionIds }, blocks: [...said, ...profiles],
    state: { ...state, purpose, checklist: known, missingCoreSlots: missingCoreSlots(facts), reasons, conditions, ...(sourceId ? { utteranceId: sourceId } : {}),
      ...(requestedSlot ? { requestedSlot } : {}), ...(carriedSlots.length ? { carriedSlots } : {}) }, task }
}

export function questionRetired(sql: SqlExecutor, matterId: string, target: string): boolean {
  return sql.exec("SELECT 1 FROM message WHERE matter_id=? AND message_id=? AND kind='note' AND is_done=1", matterId, target).toArray().length > 0
}

export function questionMessage(sql: SqlExecutor, matterId: string, target: string, retry = false) {
  const row = sql.exec('SELECT * FROM message WHERE matter_id = ? AND message_id = ?', matterId, target).one()
  appendMatterEvent(sql, matterId, 'message', { message: { id: target, role: 'ai', place: 'chat',
    kind: row.kind, text: row.text, done: row.is_done === 1, ...(row.slot ? { slot: row.slot } : {}),
    ...(row.why ? { why: row.why } : {}), ...(row.options_json ? { options: JSON.parse(String(row.options_json)) } : {}),
    ...(row.reflection_text ? { reflection: row.reflection_text } : {}), ...(retry ? { retry: true } : {}) } })
}

/** 分数每轮最多 +20（PRD 原规则）；understandingEnough 记录的是按新规则（≥60 且路非空）是否可以生成剖面。 */
function saveAssessment(sql: SqlExecutor, matterId: string, taskId: string, topicRevision: number | undefined,
  output?: Pick<A1, 'understanding' | 'understanding_reason'>) {
  // A recovered A1.v3 receipt has no absolute score.
  if (!output || !Number.isInteger(output.understanding) || typeof output.understanding_reason !== 'string') return
  const state = sql.exec('SELECT understanding,topic_revision,topic_basis_revision FROM matter_state WHERE matter_id=?', matterId).one()
  if (topicRevision !== state.topic_basis_revision) return
  const newer = sql.exec(`SELECT 1 FROM gen_task WHERE matter_id=? AND call_kind='A1'
    AND rowid > (SELECT rowid FROM gen_task WHERE task_id=?) LIMIT 1`, matterId, taskId).toArray()
  if (newer.length) return
  const understanding = limitUnderstanding(Number(state.understanding), output.understanding)
  const understandingReason = output.understanding_reason.trim()
  const understandingEnough = boardEligible(sql, matterId, understanding)
  sql.exec('UPDATE matter_state SET understanding=?,understanding_reason=?,is_understanding_enough=? WHERE matter_id=?',
    understanding, understandingReason, Number(understandingEnough), matterId)
  return { understanding, understandingReason, understandingEnough }
}

/**
 * A1.chat 的收尾：先写笔记，再按写好的清单记了解程度，最后发布问题。
 * 没有有效提交时只显示「这一轮没想好」与重试入口，不插入模板问题（C5）。
 */
function finishChat(sql: SqlExecutor, matterId: string, taskId: string, target: string, output?: A1Chat,
  guard?: ClassificationGuard, keepCurrentReason = false) {
  if (questionRetired(sql, matterId, target)) return
  const basis = currentTopicRevision(sql,matterId)
  const source = sql.exec(`SELECT a.* FROM message q JOIN message a
    ON a.message_id=q.reply_to_message_id AND a.matter_id=q.matter_id WHERE q.message_id=? AND q.matter_id=? AND a.role='user'`,
    target, matterId).toArray()[0]
  let knownChanged = false
  let ledgerChanged = false
  if (output && guard && (guard.topicBasisRevision ?? guard.topicRevision) === basis) {
    if (source?.kind === 'answer' && output.utterance_kind !== 'answer') classifyUtterance(sql, matterId, taskId, source, guard, output)
    // Reason changes after the ledger exists still go through the pending-change card.
    const reasonOpen = !keepCurrentReason && canUpdateReason(sql, matterId, guard)
    const firstReason = currentReasons(sql, matterId).length === 0
    const existing = new Map(sql.exec(`SELECT slot,origin,status,updated_at FROM checklist_item WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC}`, matterId)
      .toArray().map(row => [String(row.slot), row]))
    const now = Date.now()
    const sourceId = source ? String(source.message_id) : undefined
    const said = new Map(questionTranscript(sql,matterId,target,sourceId)
      .filter(entry=>entry.role==='user' && entry.id && !entry.skip && !entry.basedOnOldTopic).map(entry=>[entry.id!,entry.text]))
    const ops = (output.ledger_ops ?? []).filter(op => op.op !== 'add_reason' ||
      reasonOpen && (output.utterance_kind === 'answer' || firstReason && output.utterance_kind === 'preference_change'))
    ledgerChanged = applyLedgerOps(sql,matterId,taskId,ops,said,sourceId,guard,now)
    for (const note of output.notes) {
      const legacy = output.next_question.slot === undefined
      if (!legacy && (note.status !== 'answered' || !['limit','deadline','experience'].includes(note.slot))) continue
      if (!said.has(note.source_message_id) || note.slot === 'reason' && !(reasonOpen && firstReason && output.utterance_kind === 'answer')) continue
      // Lab-carried rows keep the lab as their source.
      const prior = existing.get(note.slot)
      if (prior?.origin === 'lab' && prior.status === 'confirmed') continue
      // A withdrawn note can only be restored using a new answer after the withdrawal.
      if (prior?.status === 'retracted') {
        const basis = sql.exec("SELECT created_at FROM message WHERE message_id=? AND matter_id=? AND role='user' AND kind='answer'",
          note.source_message_id, matterId).toArray()[0]
        if (source?.message_id !== note.source_message_id || !basis || Number(basis.created_at) < Number(prior.updated_at)) continue
      }
      saveNote(sql, matterId, note, now)
      knownChanged = true
    }
  }
  const inputs = ledgerChanged ? projectLabInputs(sql,matterId) : undefined
  const ledgerPatch = inputs && {routeLedger:inputs.routeLedger,labEntry:inputs.labEntry,clues:inputs.clues,routes:inputs.routes,
    reasons:inputs.reasons,conditions:inputs.conditions,labReady:inputs.labReady}
  const assessment = saveAssessment(sql, matterId, taskId, guard?.topicBasisRevision ?? guard?.topicRevision, output)
  const targetRow = sql.exec('SELECT kind,slot FROM message WHERE message_id=?', target).one()
  if (!output) {
    sql.exec(`UPDATE message SET kind='note',text=?,why=NULL,options_json=NULL,reflection_text=NULL,is_done=1,updated_at=?
      WHERE message_id=? AND task_id=?`, FAILED_TURN_TEXT, Date.now(), target, taskId)
    questionMessage(sql, matterId, target, true)
    appendMatterEvent(sql, matterId, 'patch', { set: projectGeneration(sql, matterId) })
    return
  }
  const atLimit = targetRow.kind === 'limit'
  const eligible = assessment?.understandingEnough ?? boardEligible(sql, matterId,
    Number(sql.exec('SELECT understanding FROM matter_state WHERE matter_id=?', matterId).one().understanding))
  let q = atLimit ? finishedQuestion(true, eligible) : output.next_question
  const notes = projectKnownNotes(sql,matterId)
  const prior = q.slot === 'none' ? undefined : notes[q.slot]
  const repeated = prior && (prior.carriedFromTopicRevision || prior.status !== 'answered')
  if (!atLimit && !targetRow.slot && (repeated || q.slot === 'lean' && projectKnown(sql, matterId).lean)) {
    const known = understoodChecklist(sql,matterId)
    const next = (['routes','lean','reason','limit','deadline','experience'] as const)
      .find(slot => !known[slot] && !notes[slot])
    q = next ? fallbackQuestion(String(sql.exec('SELECT topic FROM matter_state WHERE matter_id=?',matterId).one().topic),known,next)
      : { slot:'none',title:'还有什么情况会改变你的判断？',why:'',options:[],multi:false }
  }
  const choices = atLimit ? null : questionOptions(q)
  const acceptedRoutes = choices?.items.length
    ? projectRouteLedger(sql,matterId).filter(route=>route.status==='accepted' && !route.basedOnOldTopic) : []
  const routeAliases: Record<string,string> = {}
  const ambiguousAliases = new Set<string>()
  for (const option of choices?.items ?? []) {
    const label = /^([ABC])[、.．:：\s]+(.+)$/u.exec(option.text.trim())
    if (!label) continue
    const matches = acceptedRoutes.filter(route=>route.label===label[2])
    const key = label[1]
    if (matches.length !== 1 || routeAliases[key] && routeAliases[key] !== matches[0].id) {
      ambiguousAliases.add(key)
      delete routeAliases[key]
    } else if (!ambiguousAliases.has(key)) routeAliases[key] = matches[0].id
  }
  const options = choices && { ...choices, ...(Object.keys(routeAliases).length ? {routeAliases} : {}) }
  const offersBoard = /(?:可|能|准备好).{0,8}(?:生成|进入|查看).{0,6}剖面/u.test(output.reflection)
  const reflection = !eligible && offersBoard ? null
    : [...output.reflection.trim()].slice(0, 40).join('') || null
  sql.exec(`UPDATE message SET kind=?,text=?,slot=?,why=?,options_json=?,reflection_text=?,is_done=1,updated_at=?
    WHERE message_id=? AND task_id=?`, atLimit ? 'limit' : 'question', q.title, targetRow.slot, q.why || null,
    options ? JSON.stringify(options) : null, reflection, Date.now(), target, taskId)
  questionMessage(sql, matterId, target)
  appendMatterEvent(sql, matterId, 'patch', { set: { ...projectGeneration(sql, matterId), ...assessment, ...ledgerPatch, labCandidates:projectLabCandidates(sql,matterId),
    ...(knownChanged || ledgerChanged ? { known: projectKnown(sql, matterId), knownNotes: projectKnownNotes(sql, matterId) } : {}) } })
}

export function finishQuestion(sql: SqlExecutor, matterId: string, taskId: string, target: string,
  purpose: string, output?: A1 | A1Chat, guard?: ClassificationGuard, keepCurrentReason = false) {
  if (purpose === 'ask_next')
    return finishChat(sql, matterId, taskId, target, output && 'notes' in output ? output : undefined, guard, keepCurrentReason)
  return finishFixed(sql, matterId, taskId, target, purpose, output as A1 | undefined, guard)
}

/** classify_fact / start_candidates 仍是固定工作流的原 A1（关闭思考，单次调用）。 */
function finishFixed(sql: SqlExecutor, matterId: string, taskId: string, target: string,
  purpose: string, output?: A1, guard?: ClassificationGuard) {
  if (purpose === 'classify_fact') {
    const assessment = saveAssessment(sql, matterId, taskId, guard?.topicBasisRevision ?? guard?.topicRevision, output)
    const source = sql.exec("SELECT * FROM message WHERE matter_id=? AND message_id=? AND role='user'", matterId, target).one()
    classifyUtterance(sql, matterId, taskId, source, guard, output)
    appendMatterEvent(sql, matterId, 'patch', { set: { ...assessment, ...projectGeneration(sql, matterId) } })
    return
  }
  if (purpose === 'start_candidates') {
    const now=Date.now()
    if (output && (guard?.topicBasisRevision ?? guard?.topicRevision)===currentTopicRevision(sql,matterId)) {
      const source=sql.exec(`SELECT message_id,text FROM message WHERE matter_id=? AND role='user' AND slot='topic'
        AND topic_revision=${CURRENT_TOPIC} ORDER BY rowid DESC LIMIT 1`,matterId).toArray()[0]
      const routes=new Map(projectRouteLedger(sql,matterId).filter(route=>route.status!=='withdrawn'&&!route.basedOnOldTopic)
        .map(route=>[route.label,route.id]))
      const routeIds=output.route_candidates.map(proposal=>{
        const label=trimLedgerText(proposal.text,LEDGER_ROUTE_LABEL_MAX)
        if (!label) return undefined
        const existing=routes.get(label)
        if (existing) return existing
        const quote=String(source?.text ?? '').includes(proposal.text.trim()) ? proposal.text.trim() : ''
        const id=putRoute(sql,matterId,now,{label,detail:proposal.text,quote,sourceMessageId:quote ? String(source.message_id) : undefined,
          status:quote ? 'accepted' : 'candidate',origin:quote ? 'user' : 'ai'})
        routes.set(label,id)
        return id
      })
      const allowed=new Set(routes.values())
      for (const proposal of output.condition_candidates) {
        const fields=boundedCondition(proposal.label,[proposal.value_a,proposal.value_b])
        if (!fields) continue
        const effects=validEffects((proposal.effects ?? []).flatMap(({route_index,...effect})=>{
          const route_id=routeIds[route_index]
          return route_id ? [{...effect,route_id}] : []
        }),allowed)
        putCondition(sql,matterId,now,{...fields,detail:proposal.label,status:'candidate',origin:'ai',effects})
      }
    }
    const {routeLedger,labEntry,conditions}=projectLabInputs(sql,matterId)
    const assessment = saveAssessment(sql, matterId, taskId, guard?.topicBasisRevision ?? guard?.topicRevision, output)
    appendMatterEvent(sql,matterId,'patch',{set:{...assessment,routeLedger,labEntry,conditions,labCandidates:projectLabCandidates(sql,matterId),known:projectKnown(sql,matterId),...projectGeneration(sql,matterId)}})
    return
  }
}
