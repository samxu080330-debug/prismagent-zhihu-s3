import { A3_VERSION } from '../../../src/ai/prompts/a3'
import { URL } from 'node:url'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { A1, A2, A3, A4, A5, ToolKind } from '@prism/shared'
import { assemblePrompt } from '../../../src/ai/assemble'
import { validateSubmission, type RunSpec } from '../../../src/ai/attempt'
import { scenarioGuides } from '@prism/shared/domain/scenarios'
import { fixedReplayOutput } from '../../../src/ai/fixed-replay'
import { sampleOutput } from '../../../src/ai/fake'
import { A1_VERSION } from '../../../src/ai/prompts/a1'

const samples = new URL('../../fixtures/', import.meta.url)
interface Material { id: string; available_at_turn: number; text: string }
interface Case {
  id: string; scene: string; materials: Material[]; public_evidence: { id: string; available_at_turn: number }[]
  turns: { turn: number; stage: string; user: string }[]
}
const cases: Case[] = readFileSync(new URL('eval_dev.jsonl', samples), 'utf8').trim().split('\n').map(line => JSON.parse(line))
const evidence: { id: string; quote: string }[] = JSON.parse(readFileSync(new URL('evidence.json', samples), 'utf8'))
const groups = {
  A1: 'DC01 DC02 DC03 DC08 DC09 DC12 DR01 DR02 DR08 DR11 DR12 DR13 DC04 DC07 DR07 DR15',
  A2: 'DC03 DC06 DC10 DC13 DR03 DR04 DR05 DR09',
  A3: 'DC04 DC05 DC08 DC09 DC14 DR03 DR04 DR08 DR13 DR14',
  A4: 'DC01 DC03 DC05 DC06 DC10 DC13 DC14 DR02 DR03 DR05 DR09 DR14 DR15',
  A5: 'DR15 DC13 DC15 DR06',
}

/** Failure names include source, turn and call kind. The fake receives only input available at that turn. */
function specFor(kind: ToolKind, sample: Case, turn: Case['turns'][number]): RunSpec {
  const material = [...sample.materials, ...sample.public_evidence.map(ref => ({
    ...ref, text: evidence.find(item => item.id === ref.id)!.quote,
  }))].filter(source => source.available_at_turn <= turn.turn)
  const blocks = [{ tag: 'user_said' as const, id: 'msg', text: turn.user },
    ...material.map(source => ({ tag: 'material' as const, id: source.id, text: source.text }))]
  return { kind, runId: sample.id, promptVersion: kind + '.v1', instructions: '核对本轮材料与问题。', task: '生成本轮结果',
    blocks, manifest: { messages: ['msg'], profiles: [], references: [], materials: material.map(m => m.id), nodes: ['claim'] },
    ids: { candidates: ['blind'], diffs: ['diff'] }, state: { scenario: sample.id.startsWith('DC') ? 'career' : 'research' } }
}

function exercise(spec: RunSpec) {
  const output = sampleOutput(spec)
  expect(validateSubmission(spec, output).output).toBeDefined()
  switch (spec.kind) {
    case 'A1': {
      const a1 = output as A1
      a1.claim = { text: '理由', quote: '未在输入出现的伪引句' }
      expect(validateSubmission(spec, a1)).toMatchObject({
        output: { ...a1, claim: { text: '', quote: '' } }, dropped: ['claim.quote: not_verbatim'],
      })
      return
    }
    case 'A2': {
      const a2 = output as A2
      const kept = a2.items.length
      a2.items.push({ material_id: 'unseen', claim_id: 'claim', relation: 'supports', headline: '材料要点', quote: '越界',
        supports: '', does_not_support: '', missing_conditions: [], object_scope: '' })
      if (kept) {
        const result = validateSubmission(spec, a2)
        expect(result.output).toMatchObject({ items: a2.items.slice(0, kept).map(item => expect.objectContaining({ claim_id: item.claim_id })) })
        expect(result.dropped).toContain(`items[${kept}].material_id: unknown_id`)
        return
      }
      break
    }
    case 'A3': for (const node of (output as A3).nodes) node.quote = '未在输入出现的伪引句'; break
    case 'A4': (output as A4).reviews[0].candidate_id = 'unseen'; break
    case 'A5': (output as A5).text = '成功概率为 80%。'; break
    case 'A6': throw Error('A6 uses T15/T16 cases')
  }
  expect(validateSubmission(spec, output).issues?.length).toBeGreaterThan(0)
}

for (const [kind, ids] of Object.entries(groups)) describe(kind, () => {
  for (const id of ids.split(' ')) {
    const sample = cases.find(row => row.id === id)!
    for (const turn of sample.turns) it(id + '/' + turn.turn, async () => {
      const spec = specFor(kind as ToolKind, sample, turn)
      const prompt = await assemblePrompt(spec)
      expect(prompt.materialIds).toEqual(spec.manifest.materials)
      exercise(spec)
    })
  }
})
for (const source of evidence.filter(item => !['E4','E8'].includes(item.id))) it('A2/' + source.id, () => {
  const spec = specFor('A2', cases[0], cases[0].turns[0])
  spec.blocks = [...spec.blocks.filter(b => b.tag === 'user_said'), { tag: 'material', id: source.id, text: source.quote }]
  spec.manifest.materials = [source.id]
  expect((sampleOutput(spec) as A2).items[0].quote).toBe(source.quote.slice(0, 80))
  exercise(spec)
})
it('A6/T15 相同判断没有程序差异，模型不得新增观点反转', () => {
  const spec = specFor('A6', cases[0], cases[0].turns[0])
  spec.ids = { diffs: [] }
  expect(validateSubmission(spec, sampleOutput(spec)).output).toEqual({ items: [] })
  expect(validateSubmission(spec, { items: [{ diff_id: 'invented', suggested_type: 'preference_changed', basis: '' }] }).issues).toContain('items[0].diff_id: unknown_id')
})
it('A6/T16 保存后获得的依据按条件变化解释', () => {
  const spec = specFor('A6', cases[0], cases[0].turns[0])
  spec.knownAtSave = { savedAt: 100, evidence: [{ diffId: 'diff', basis: '邮件', acquiredAt: 101 }] }
  expect(validateSubmission(spec, { items: [{ diff_id: 'diff', suggested_type: 'misunderstood', basis: '邮件' }] }).output)
    .toEqual({ items: [{ diff_id: 'diff', suggested_type: 'condition_changed', basis: '无法证明当时已知' }] })
})

it.each(['career', 'research'])('A1/指定追问/%s 拒绝转问其他清单项', scenario => {
  const spec = specFor('A1', cases[0], cases[0].turns[0])
  spec.state = { scenario, requestedSlot: 'deadline', purpose: 'ask_next' }
  const output = sampleOutput(spec) as A1
  expect(output.next_question.slot).toBe('deadline')
  expect(validateSubmission(spec, output).output).toBeDefined()
  output.next_question.slot = 'routes'
  expect(validateSubmission(spec, output).issues).toEqual(['next_question.slot: invalid_dependency'])
})

it('A1.v8 模拟上游从原题提取路线，已确认路线后继续问缺项', () => {
  expect(A1_VERSION).toBe('A1.v8')
  const topic = '晚饭吃面还是吃饭'
  const spec = specFor('A1', cases[0], { turn: 0, stage: 'start', user: topic })
  spec.state = { topic, scenario: 'research', purpose: 'ask_next', checklist: [{ slot: 'topic', value_text: topic }] }
  const first = sampleOutput(spec) as A1
  expect(first.next_question.options.map(item => item.text)).toEqual(['吃面', '吃饭'])
  expect(first.next_question).toMatchObject({ slot: 'routes', title: expect.stringContaining(topic) })
  expect(first.search_queries).toEqual([])
  expect(JSON.stringify(first)).not.toMatch(/读研|问卷/)
  const next = sampleOutput({ ...spec, state: { ...spec.state as object,
    checklist: [{ slot: 'topic', value_text: topic }, { slot: 'routes', value_text: '吃面 / 吃饭' }] } }) as A1
  expect(next.next_question).toMatchObject({ slot: 'reason', options: [], title: expect.stringContaining(topic) })
  expect(next.search_queries).toEqual([topic])
})


it('模拟上游不把原题中的“和”当作路线分隔符', () => {
  const topic = '我和女朋友要不要养狗'
  const spec = specFor('A1', cases[0], { turn: 0, stage: 'start', user: topic })
  const result = sampleOutput(spec) as A1
  expect(result.next_question).toMatchObject({ slot: 'routes', options: [], title: expect.stringContaining(topic) })
})

it.each(['career', 'research'] as const)('固定 A3 节点来自规范指南，带用户材料时降级：%s', scenario => {
  const guide = scenarioGuides[scenario]
  const spec: RunSpec = { kind: 'A3', batch: 1, runId: 'fixed-board', instructions: '', promptVersion: A3_VERSION, task: '第一批',
    state: { topic: guide.prompt, scenario, checklist: [{ slot: 'topic', value_text: guide.prompt }] },
    manifest: { messages: ['msg'], nodes: [], materials: [], profiles: [], references: [] },
    blocks: [{ tag: 'user_said', id: 'msg', text: guide.prompt }] }
  const result = fixedReplayOutput(spec, scenario)
  expect(validateSubmission(spec, result).output).toEqual(result)
  expect((result as A3).nodes.map(node => node.text)).toEqual(guide.reasons.map(item => item.text))
  const material = { tag: 'material', id: 'personal', text: '用户另贴的材料' } as const
  expect(fixedReplayOutput({ ...spec, blocks: [...spec.blocks, material],
    manifest: { ...spec.manifest, materials: [material.id] } }, scenario)).toBeUndefined()
})

it.each(['career', 'research'] as const)('模拟上游和固定回放会因模糊的路线回答降分：%s', scenario => {
  const guide = scenarioGuides[scenario]
  const unclear = '我还想梳理一下选项'
  const checklist = [{ slot: 'topic', value_text: guide.prompt }]
  const spec: RunSpec = { kind: 'A1', runId: 'assessment', instructions: '', promptVersion: 'A1.v4', task: '追问',
    state: { topic: guide.prompt, scenario, checklist, purpose: 'ask_next', understanding: 0, utteranceId: 'topic' },
    manifest: { messages: ['topic'], nodes: [], materials: [], profiles: [], references: [] },
    blocks: [{ tag: 'user_said', id: 'topic', text: guide.prompt }] }
  for (const run of [sampleOutput, (s: RunSpec) => fixedReplayOutput(s, scenario)]) {
    const first = run(spec) as A1
    expect(first.understanding).toBeGreaterThan(0)
    const reply = run({ ...spec,
      state: { ...spec.state as object, understanding: first.understanding, utteranceId: 'answer',
        checklist: [...checklist, { slot: 'routes', value_text: unclear }] },
      manifest: { ...spec.manifest, messages: ['topic', 'answer'] },
      blocks: [...spec.blocks, { tag: 'user_said', id: 'answer', text: unclear }],
    }) as A1
    expect(reply.understanding).toBeLessThan(first.understanding)
    expect(reply.understanding_reason).toMatch(/选项|不确定/)
    expect(reply.enough).toBe(false)
  }
})
