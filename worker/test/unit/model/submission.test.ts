import { expect, it } from 'vitest'
import { sampleOutput } from '../../../src/ai/fake'
import { validateSubmission, type RunSpec } from '../../../src/ai/attempt'
import type { A1, A3, A5, A6 } from '@prism/shared'

const spec: RunSpec = { kind: 'A1', runId: 'internal', promptVersion: 'A1.v1', instructions: '', task: '',
  state: {}, blocks: [{ tag: 'user_said', id: 'm', text: '职业方向' }],
  manifest: { nodes: ['n'], messages: ['m'], materials: [], references: [], profiles: [] } }

it('DC01 转用户研究的首问围绕事项原话', () => {
  const output = sampleOutput({
    ...spec, state: { scenario: 'career' },
    blocks: [{ tag: 'user_said', id: 'm', text: '我做了两年品牌设计，想转用户研究。' }],
  }) as A1
  expect(output.next_question).toMatchObject({ slot: 'routes', options: [],
    title: '关于「我做了两年品牌设计，想转用户研究。」，你正在比较哪些选项？' })
})

it('A1 截断超出本轮上限的方案、条件、检索词', () => {
  const a1 = sampleOutput(spec) as A1
  a1.route_candidates = Array(4).fill({ text: '产品' })
  a1.condition_candidates = Array(9).fill({ label: '渠道', value_a: '已有', value_b: '待定', effects: [] })
  a1.search_queries = ['x'.repeat(41)]
  const result = validateSubmission(spec, a1)
  expect(result.output).toMatchObject({ route_candidates: a1.route_candidates.slice(0, 3),
    condition_candidates: a1.condition_candidates.slice(0, 8), search_queries: [] })
  expect(result.dropped).toEqual(['route_candidates: too_many', 'condition_candidates: too_many', 'search_queries[0]: out_of_range'])
})
it('A3 去掉没有依据的盲点及未引原话的一般节点', () => {
  const s = { ...spec, kind: 'A3', batch: 2 } as const
  const a3 = sampleOutput(s) as A3
  a3.nodes[0].basis_ids = []
  a3.nodes.push({ ...a3.nodes[0], kind: 'cause', text: '无引句的原因' })
  expect(validateSubmission(s, a3)).toEqual({ output: { nodes: [] },
    dropped: ['nodes[0].basis_ids: missing_field', 'nodes[1].quote: missing_field'] })
})
it('A5 保留依据编号，过滤本轮没有提供的编号和占位', () => {
  const s: RunSpec = { ...spec, kind: 'A5', ids: { conditions: ['c'] } }
  const a5 = { ...sampleOutput(s) as A5, cited_ids: ['m', 'c', '', 'n'] }
  expect(validateSubmission(s, a5)).toEqual({ output: { ...a5, cited_ids: ['c', 'n'] },
    dropped: ['cited_ids[0]: unknown_id', 'cited_ids[2]: unknown_id'] })
})

it('A5 允许复述用户用词，仍拦截其他禁用词', () => {
  const s: RunSpec = { ...spec, kind: 'A5', blocks: [{ tag: 'user_said' as const, id: 'm', text: '分数线哪里能查到？' }] }
  const a5 = { ...sampleOutput(s) as A5, text: '可到官方渠道核实分数线。' }
  expect(validateSubmission(s, a5)).toEqual({ output: a5 })
  expect(validateSubmission(s, { ...a5, text: '我不能替你推荐，请先核实分数线。' }).issues)
    .toEqual(['text: forbidden_wording'])
})

it.each([[null,false],[200,false],[99,true]])('A6 BR-19 根据保存时的取得时间 %s 核实解释', (knownAt, justified) => {
  const s: RunSpec = { ...spec, kind: 'A6', ids: { diffs: ['d'] },
    knownAtSave: { savedAt: 100, evidence: [{ diffId: 'd', basis: '导师来信', acquiredAt: knownAt as number | null }] } }
  const output: A6 = { items: [{ diff_id:'d', suggested_type:'misunderstood', basis:'导师来信' }] }
  expect(validateSubmission(s, output).output).toMatchObject({ items:[{ suggested_type: justified ? 'misunderstood' : 'condition_changed' }] })
})
