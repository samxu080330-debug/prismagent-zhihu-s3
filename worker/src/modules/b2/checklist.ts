import { CURRENT_TOPIC } from '../b1/core/topic-revision'
import { uuidv7 } from '../../lib/ids'
import { appendMatterEvent } from '../b1/core/events'
import { projectClues, projectKnown } from '../b1/core/projection'
import { V2ProfileChecklist } from '@prism/shared/domain/profile'
import type { Slot } from '@prism/shared/domain/types'
import { BOARD_UNDERSTANDING, boardLimitText, filterQuestionOptions } from '@prism/shared/domain/rules'
import type { A1, A1Chat } from '@prism/shared'
import type { SqlExecutor } from '../../store/schema'
import { A1_NOTE_VALUE_MAX } from '../../ai/validate'

export function saveAnswerSlot(sql: SqlExecutor, matterId: string, slot: string, value: string, messageId: string, now: number) {
  sql.exec(`INSERT INTO checklist_item(matter_id,slot,value_text,status,origin,source_message_id,updated_at,topic_revision)
    VALUES(?,?,?,'confirmed','answer',?,?,${CURRENT_TOPIC}) ON CONFLICT(matter_id,topic_revision,slot) DO UPDATE SET carried_from_topic_revision=NULL, value_text=excluded.value_text,
    status='confirmed',origin='answer',source_message_id=excluded.source_message_id,profile_id=NULL,note_status=NULL,
    updated_at=excluded.updated_at`,
    matterId, slot, value, messageId, now)
  const removed = sql.exec(`DELETE FROM strata_node WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC} AND origin='pending' AND missing_slot=? RETURNING node_id`,
    matterId, slot).toArray()
  if (removed.length) appendMatterEvent(sql, matterId, 'patch', { set: { clues: projectClues(sql, matterId) } }, now)
}

export function understoodChecklist(sql: SqlExecutor, matterId: string): Partial<Record<Slot, string>> {
  const profiles = sql.exec('SELECT slot,text,category FROM profile_snapshot WHERE matter_id=?', matterId).toArray()
  return V2ProfileChecklist({ profiles, known: projectKnown(sql, matterId) })
}

export function boardEligible(sql: SqlExecutor, matterId: string, understanding: number) {
  return understanding >= BOARD_UNDERSTANDING && sql.exec(`SELECT 1 FROM matter_state m
    JOIN matter_route r ON r.matter_id=m.matter_id AND r.topic_revision=m.topic_basis_revision
    WHERE m.matter_id=? AND m.dialogue_topic_revision=m.topic_basis_revision AND r.status='accepted' LIMIT 1`,
    matterId).toArray().length > 0
}

const backgroundSlots = new Set(['limit', 'deadline', 'experience'])
const noteParts = (text: string) => text.split('；').map(part => part.trim()).filter(Boolean)

function mergeBackground(sql: SqlExecutor, matterId: string, note: A1Chat['notes'][number], value: string) {
  const prior = sql.exec(`SELECT current.value_text,current.carried_from_topic_revision,old.value_text AS carried_value
    FROM checklist_item current LEFT JOIN checklist_item old
      ON old.matter_id=current.matter_id AND old.slot=current.slot AND old.topic_revision=current.carried_from_topic_revision
    WHERE current.matter_id=? AND current.topic_revision=${CURRENT_TOPIC} AND current.slot=?
      AND current.status='confirmed' AND COALESCE(current.note_status,'answered')='answered'
      AND (current.origin<>'answer' OR current.source_message_id IS NOT ?)`, matterId, note.slot, note.source_message_id).toArray()[0]
  const latest = new Set(noteParts(value))
  const previous = new Set(noteParts(String(prior?.value_text ?? '')).filter(part => !latest.has(part)))
  const merged = [...[...previous, ...latest].join('；')].slice(-A1_NOTE_VALUE_MAX).join('').replace(/^；/u, '').trimStart()
  const carried = noteParts(String(prior?.carried_value ?? ''))
  // 只可能截断第一段；后面的段要与旧题原值完全相同才算仍带有旧题内容。
  const hasCarried = noteParts(merged).some((part, index) => carried.includes(part)
    || index === 0 && !latest.has(part) && carried.some(old => old.endsWith(part)))
  return { value: merged || value, carriedFrom: hasCarried ? Number(prior.carried_from_topic_revision) : null }
}

/**
 * 清单只存合并后的值与末段来源。按现有清单变更还原每次新增的段落，免得
 * A1 改写措辞后认不出旧段，或凭相似字句删掉另一条回答。只读当前题的变更。
 * 事件有保留期限。若首帧已是合并值，只认末段，不猜前面各段属于谁。
 */
function backgroundSources(sql: SqlExecutor, matterId: string, slot: string) {
  const updates = sql.exec(`SELECT
      json_extract(payload_json, CASE event_type WHEN 'snapshot' THEN '$.matter.known.' ELSE '$.set.known.' END || ?) AS value,
      json_extract(payload_json, CASE event_type WHEN 'snapshot' THEN '$.matter.knownNotes.' ELSE '$.set.knownNotes.' END || ? || '.source') AS source
    FROM event_log WHERE scope_id=? AND (event_type='snapshot' OR (event_type='patch' AND json_type(payload_json,'$.set.known')='object'))
    AND seq>=COALESCE((SELECT MAX(seq) FROM event_log WHERE scope_id=? AND event_type='patch'
      AND json_extract(payload_json,'$.set.topicBasis.revision')=${CURRENT_TOPIC}
      AND json_extract(payload_json,'$.set.topicBasis.needsReframe')=1),0)
    ORDER BY seq`, slot, slot, matterId, matterId).toArray()
  let previous: Map<string, string | null> | undefined
  for (const update of updates) {
    const value = String(update.value ?? '')
    const parts = noteParts(value)
    const source = update.source ? String(update.source) : null
    const next = new Map<string, string | null>()
    for (const part of parts) {
      const added = previous && !previous.has(part)
      // 合并达到字数上限时，首段可能是此前一段的尾部，不能把它错算到新回答。
      if (previous && added && part === parts[0] && parts.length > 1 && [...value].length === A1_NOTE_VALUE_MAX) {
        const prior = [...previous].filter(([text]) => text.endsWith(part))
        if (prior.length) {
          next.set(part, prior.length === 1 ? prior[0][1] : null)
          continue
        }
      }
      next.set(part, source && (added || part === parts.at(-1)) ? source : previous?.get(part) ?? null)
    }
    previous = next
  }
  return previous ?? new Map<string, string | null>()
}

export function dropAnswerFromBackground(sql: SqlExecutor, matterId: string, messageId: string, now: number) {
  const rows = sql.exec(`SELECT slot,value_text,source_message_id,note_status,origin FROM checklist_item WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC}
    AND slot IN ('limit','deadline','experience') AND status='confirmed' AND origin IN ('answer','note')`, matterId).toArray()
  const where = `WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC} AND slot=?`
  for (const row of rows) {
    const parts = noteParts(String(row.value_text))
    // 原话直记、单段与整项标记都有明确的唯一来源。
    if (row.origin === 'answer' || (row.note_status ?? 'answered') !== 'answered' || parts.length < 2) {
      if (row.source_message_id === messageId) sql.exec(`DELETE FROM checklist_item ${where}`, matterId, row.slot)
      continue
    }
    const sources = backgroundSources(sql, matterId, String(row.slot))
    sources.set(parts.at(-1)!, row.source_message_id ? String(row.source_message_id) : null)
    const keep = parts.filter(part => sources.get(part) !== messageId)
    if (keep.length === parts.length) continue
    if (keep.length) sql.exec(`UPDATE checklist_item SET value_text=?,source_message_id=?,updated_at=? ${where}`,
      keep.join('；'), sources.get(keep.at(-1)!) ?? null, now, matterId, row.slot)
    else sql.exec(`DELETE FROM checklist_item ${where}`, matterId, row.slot)
  }
}

/** 仅累积 A1 补充的三项背景；明确标记没有或不确定时仍整体更新。 */
export function saveNote(sql: SqlExecutor, matterId: string, note: A1Chat['notes'][number], now: number) {
  const value = note.value || (note.status === 'none' ? '没有' : '还不确定')
  const background = note.status === 'answered' && backgroundSlots.has(note.slot)
    ? mergeBackground(sql, matterId, note, value) : { value, carriedFrom: null }
  sql.exec(`INSERT INTO checklist_item(matter_id,slot,value_text,status,origin,source_message_id,note_status,updated_at,topic_revision,carried_from_topic_revision)
    VALUES(?,?,?,'confirmed','note',?,?,?,${CURRENT_TOPIC},?) ON CONFLICT(matter_id,topic_revision,slot) DO UPDATE SET
    carried_from_topic_revision=excluded.carried_from_topic_revision,value_text=excluded.value_text,
    status='confirmed',origin='note',source_message_id=excluded.source_message_id,note_status=excluded.note_status,
    profile_id=NULL,updated_at=excluded.updated_at`,
    matterId, note.slot, background.value, note.source_message_id, note.status, now, background.carriedFrom)
  if (note.slot==='reason' && note.status==='answered') {
    const source=sql.exec(`SELECT text FROM message WHERE matter_id=? AND message_id=? AND topic_revision=${CURRENT_TOPIC} AND role='user'`,matterId,note.source_message_id).toArray()[0]
    if (source && !sql.exec(`SELECT 1 FROM strata_node WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC} AND said='reason' AND status<>'irrelevant'`,matterId).toArray().length) {
      const id=uuidv7(now)
      sql.exec(`INSERT INTO strata_node(node_id,matter_id,kind,layer,depth,origin,said,text,quote,status,source_message_id,created_at,updated_at)
        VALUES(?,?,'cause','claim','surface','user','reason',?,?,'accepted',?,?,?)`,id,matterId,note.value,source.text,note.source_message_id,now,now)
      appendMatterEvent(sql,matterId,'node',{node:projectClues(sql,matterId,id)[0]},now)
    }
  }
  const removed = sql.exec(`DELETE FROM strata_node WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC} AND origin='pending' AND missing_slot=? RETURNING node_id`,
    matterId, note.slot).toArray()
  if (removed.length) appendMatterEvent(sql, matterId, 'patch', { set: { clues: projectClues(sql, matterId) } }, now)
}

/** 本轮提问失败（两次尝试都没有有效的 ask_user）时显示的文字；不插入模板问题（C5）。 */
export const FAILED_TURN_TEXT = '这一轮没想好，请重试。'

export function finishedQuestion(atLimit: boolean, eligible = false): A1['next_question'] {
  return { slot: 'none', title: atLimit ? boardLimitText(eligible) : '已梳理完当前清单。',
    why: '', options: [], multi: false }
}

export function questionOptions(q: Pick<A1['next_question'], 'options' | 'multi'>) {
  const items = filterQuestionOptions(q.options)
  return items.length ? { multi: q.multi, items } : null
}
