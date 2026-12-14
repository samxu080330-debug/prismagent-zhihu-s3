import type { A1, A1Chat, A3 } from '@prism/shared'
import { scenarioGuides } from '@prism/shared/domain/scenarios'
import type { Scenario, ScenarioGuide } from '@prism/shared/domain/types'
import { finishedQuestion } from '../modules/b2/checklist'
import type { RunSpec } from './attempt'

type GuideState = {
  topic?: string
  scenario?: Scenario
  purpose?: string
  requestedSlot?: string
  notes?: { slot: string; value: string; origin: string }[]
  routes?: {id:string;label:string}[]
  checklist?: { slot: string; value_text: string; origin?: string }[]
}

// Use only the team's versioned v4 guide and literal answers from its recorded choices.
// A changed claim, selected profile, personal material, or off-script answer has no recording.
function guideTurn(spec: RunSpec, guide: ScenarioGuide, state: GuideState) {
  if (state.topic !== guide.prompt || state.scenario !== guide.id || state.requestedSlot ||
      spec.blocks[0]?.text !== guide.prompt || spec.blocks.some(b => b.tag !== 'user_said') ||
      spec.manifest.materials.length || spec.manifest.references.length || spec.manifest.profiles.length) return
  const answers = spec.blocks.slice(1)
  const checklist = state.checklist ?? []
  if (answers.length > guide.questions.length || checklist.length !== answers.length + 1 ||
      !checklist.some(row => row.slot === 'topic' && row.value_text === guide.prompt && (!row.origin || row.origin === 'start'))) return
  if (answers.every((block, i) => {
    const question = guide.questions[i]
    return question.choices.includes(block.text) && checklist.some(row => row.slot === question.slot &&
      row.value_text === block.text && (!row.origin || row.origin === 'answer' || row.origin === 'note'))
  })) return answers.length
}

function chatGuideAnswers(spec: RunSpec, guide: ScenarioGuide, state: GuideState) {
  if (state.topic !== guide.prompt || state.scenario !== guide.id || state.requestedSlot || spec.blocks.length ||
      spec.manifest.materials.length || spec.manifest.references.length || spec.manifest.profiles.length) return
  const users = spec.transcript?.filter(row => row.role === 'user')
  if (!users || users[0]?.text !== guide.prompt) return
  const answers = users.slice(1)
  const notes = state.notes ?? []
  if (answers.length > guide.questions.length || !notes.some(row => row.slot === 'topic' && row.value === guide.prompt && row.origin === 'start')) return
  if (answers.every((row, i) => row.id && !row.via && !row.skip && guide.questions[i].choices.includes(row.text) &&
      (i === answers.length - 1 || i===0 && state.routes?.length || notes.some(note => note.slot === guide.questions[i].slot &&
        note.value === row.text && ['note', 'answer'].includes(note.origin))))) return answers
}

const recordedAssessments = [
  [16, '已说明正在考虑的事，还需确认要比较的方向。'],
  [32, '已列出比较方向，仍需了解理由和限制。'],
  [44, '已说明目前的倾向，还需了解背后的理由。'],
  [60, '已说明自己的理由，还需核对现实限制。'],
  [78, '已能说明处境、选项、理由和限制。'],
  [86, '已进一步明确作决定的时间要求。'],
  [94, '已补充作为判断依据的过往经验。'],
] as const

// 仅限预录示例原题。
export function recordedQuestion(guide: ScenarioGuide, confirmed: readonly string[]): A1['next_question'] {
  const question = guide.questions.find(q => !confirmed.includes(q.slot))
  if (!question) return finishedQuestion(false)
  return { slot: question.slot, title: question.title, why: question.why, multi: Boolean(question.multi),
    options: question.choices.map(text => ({ text, alone: Boolean(question.alone?.includes(text)) })) }
}

export function guideConditionCandidates(guide: ScenarioGuide): A1['condition_candidates'] {
  return guide.conditions.map(condition=>({
    label:condition.label,value_a:condition.values[0],value_b:condition.values[1],
    effects:guide.results.filter(result=>result.condition===condition.id).flatMap(result=>{
      const route_index=guide.routes.findIndex(route=>route.id===result.route)
      return [
        {route_index,value_index:0,effect:'favor' as const,note:result.yes},
        {route_index,value_index:1,effect:'against' as const,note:result.no},
      ]
    }),
  }))
}

function guideQuestion(guide: ScenarioGuide, turn: number, candidates: boolean, state: GuideState): A1 {
  const [score, reason] = recordedAssessments[turn]
  const unclearRoutes = state.checklist?.some(row => row.slot === 'routes' && row.value_text === '我还想梳理一下选项')
  const unclearThisTurn = unclearRoutes && turn === 1
  return {
    utterance_kind: 'answer', slot_updates: [], claim: { text: '', quote: '' },
    understanding: unclearThisTurn ? 8 : score,
    understanding_reason: unclearRoutes ? '还需弄清你想比较哪些选项。' : reason,
    enough: turn >= 4 && !unclearRoutes,
    next_question: recordedQuestion(guide, guide.questions.slice(0, turn).map(q => q.slot)),
    route_candidates: candidates ? guide.routes.map(({ text }) => ({ text })) : [],
    condition_candidates: candidates ? guideConditionCandidates(guide) : [],
    search_queries: [], correction: { condition_id: '', value: -1, quote: '' },
    pending_change: { from_reason_id: '', to_text: '', quote: '' },
  }
}

export function fixedReplayOutput(spec: RunSpec, sample: Scenario) {
  if ((spec.kind !== 'A1' && spec.kind !== 'A3') || !spec.state || typeof spec.state !== 'object') return
  const guide = scenarioGuides[sample]
  const state = spec.state as GuideState
  if (spec.chat) {
    const answers = chatGuideAnswers(spec, guide, state)
    if (!answers) return
    const turn = answers.length
    const last = answers.at(-1)
    const fixed = guideQuestion(guide, turn, false, { ...state,
      checklist: answers.map((row, i) => ({ slot: guide.questions[i].slot, value_text: row.text })) })
    const question = fixed.next_question
    const next_question = question.slot === 'none'
      ? { ...question, title: '如果之后出现新的情况，什么变化会让你重新考虑？' }
      : question
    const answeredSlot = turn ? guide.questions[turn - 1].slot : undefined
    const notes: A1Chat['notes'] = last?.id && answeredSlot && ['limit','deadline','experience'].includes(answeredSlot)
      ? [{ slot: answeredSlot, value: last.text, source_message_id:last.id,status:'answered' }] : []
    const ledger_ops: A1Chat['ledger_ops'] = turn===1 && last?.id ? guide.routes.filter(r=>last.text.includes(r.text)).map(r=>({
      op:'add_route',route_id:'',label:r.text,detail:'',quote:r.text,source_message_id:last.id!,slot:'',route_quote:'',
      condition:{label:'',values:[],effects:[]},
    })) : []
    if (last?.id && answeredSlot && (last.text==='我还想梳理一下选项' || answeredSlot==='reason'))
      ledger_ops.push({op:answeredSlot==='reason' ? 'add_reason' : 'mark_unsure',slot:answeredSlot,route_id:'',
        label:'',detail:last.text,quote:last.text,source_message_id:last.id,route_quote:'',condition:{label:'',values:[],effects:[]}})
    return { understanding: fixed.understanding, understanding_reason: fixed.understanding_reason, reflection: '',
      next_question, notes, ledger_ops, utterance_kind: fixed.utterance_kind, correction: fixed.correction,
      pending_change: fixed.pending_change, search_queries: [] } satisfies A1Chat
  }
  const turn = guideTurn(spec, guide, state)
  if (turn === undefined) return
  if (spec.kind === 'A1') {
    if (state.purpose === 'ask_next') return guideQuestion(guide, turn, false, state)
    if (state.purpose === 'start_candidates' && turn === 0) return guideQuestion(guide, 0, true, state)
  }
  if (spec.kind === 'A3') {
    // The recorded routes and reasons refer only to the canonical topic.
    const nodes: A3['nodes'] = spec.batch === 2 ? [] : [
      ...guide.reasons.map(r => ({ text: r.text, kind: 'cause' as const })),
    ].map(node => ({ ...node, quote: guide.prompt, depth: 'surface', layer_hint: 'none', reason_id: '',
      material_ids: [], basis_ids: [], depends_on_condition: { condition_id:'',label:'',values:[],effects:[] }, how_to_verify: '' }))
    return { nodes }
  }
  // A user's pasted evidence, saved settings or authorized history require the task-specific fallback.
}
