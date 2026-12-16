import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { RunProfile } from '@prism/agent-core/ports'
import { allowedActions, allowedTools, checkAction, checkTool, type PolicyContext } from '../src/policy.ts'

const chat: RunProfile = { mode: 'chat', funding: 'team' }
const task: RunProfile = { mode: 'task', funding: 'team', tier: 'quick' }
const scope = { userId: 'u1', matterId: 'm', topicRevision: 1 }
const grant = {
  scope, version: 3, expiresAtMs: 200, queries: ['读研成本'], platforms: ['zhihu'], readOriginal: true,
} as const
const context: PolicyContext = {
  role: 'main', scope, grantVersion: 3, nowMs: 100, grant,
  tools: [
    { name: 'locate_quote', kind: 'read' },
    { name: 'search', kind: 'search' },
    { name: 'read_source', kind: 'original' },
  ],
  allowedTools: ['locate_quote', 'search', 'read_source'], readableRefs: ['s1'],
  remainingActions: 4, canAffordSearch: true, canStartTask: true,
  purposes: ['search', 'start_task', 'use_memory', 'read_history'], denied: [], reopened: [],
  askable: ['lean'], ready: false, maxImpact: 0.5, continueRequested: false,
}
const request = { kind: 'request_permission', purpose: 'search' } as const
const search = {
  name: 'search', digest: 'hash', resultVersion: 2, grantVersion: 3,
  platform: 'zhihu', query: '读研成本',
} as const

test('按模式筛选。对话仅开放已授权本地读取，检索与原文授权仍只给任务', () => {
  assert.deepEqual(allowedActions(chat, context), ['answer', 'ask_user', 'request_permission', 'propose'])
  assert.deepEqual(allowedActions(task, context), ['ask_user', 'request_permission', 'propose', 'plan', 'report'])
  assert.deepEqual(allowedTools(chat, context), ['locate_quote'])
  assert.deepEqual(allowedTools(chat, { ...context, allowedTools: [] }), [])
  assert.deepEqual(allowedTools(chat, { ...context, role: 'expert' }), [])
  assert.deepEqual(allowedTools(task, context), ['locate_quote', 'search', 'read_source'])
  assert.deepEqual(allowedActions(task, { ...context, nowMs: 110 }), allowedActions(task, context))
  assert.equal(checkAction(chat, context, { kind: 'plan' }), 'action_denied')
  assert.equal(checkAction(task, context, { kind: 'answer' }), 'action_denied')
  assert.equal(checkAction(task, context, { kind: 'delegate' }), 'action_denied')
})

test('没有未关闭的可问疑问就不提问，有其他疑问时也不可问已知项', () => {
  for (const p of [chat, task]) {
    assert.ok(!allowedActions(p, { ...context, askable: [] }).includes('ask_user'))
    assert.equal(checkAction(p, context, { kind: 'ask_user', fills: 'routes' }), 'not_askable')
    assert.equal(checkAction(p, context, { kind: 'ask_user', fills: 'lean' }), null)
  }
})

test('可生成且最大影响力严格低于 0.3 时只问是否深挖，用户主动继续时恢复', () => {
  const low = { ...context, ready: true, maxImpact: 0.29 }
  const question = { kind: 'ask_user', fills: 'lean' } as const
  assert.equal(checkAction(chat, low, question), 'offer_generation')
  assert.equal(checkAction(chat, low, { kind: 'ask_user', choice: 'continue_or_generate' }), null)
  for (const override of [{ maxImpact: 0.3 }, { continueRequested: true }, { ready: false }]) {
    assert.equal(checkAction(chat, { ...low, ...override }, question), null)
  }
  assert.equal(checkAction(chat, { ...low, askable: [] }, { kind: 'ask_user', choice: 'continue_or_generate' }), 'action_denied')
})

test('同轮按用途拒绝，换检索词无效，只有用户主动重提才能重开', () => {
  const denied = { ...context, denied: ['search'] as const }
  assert.equal(checkAction(chat, denied, request), 'purpose_denied')
  assert.equal(checkAction(chat, denied, { ...request, purpose: 'read_history' }), null)
  assert.equal(checkAction(chat, { ...denied, reopened: ['search'] }, request), null)
  assert.ok(!allowedActions(chat, { ...denied, purposes: ['search'] }).includes('request_permission'))
  assert.ok(!allowedActions(chat, { ...context, canStartTask: false }).includes('request_permission'))
})

test('检索授权须仍匹配本人、事项、题目、版本、有效期和额度，撤权后连结果也不能用', () => {
  for (const change of [
    { grant: undefined }, { nowMs: 200 }, { grantVersion: 4 }, { canAffordSearch: false },
    { scope: { ...scope, userId: 'other' } }, { scope: { ...scope, matterId: 'other' } },
    { scope: { ...scope, topicRevision: 2 } },
  ]) {
    const current = { ...context, ...change }
    assert.deepEqual(allowedTools(task, current), ['locate_quote'])
    assert.equal(checkTool(task, current, search, 'dispatch'), 'tool_denied')
    assert.equal(checkTool(task, current, search, 'use'), 'tool_denied')
  }
  assert.deepEqual(allowedTools(task, { ...context, grant: { ...grant, readOriginal: false } }), ['locate_quote', 'search'])
  assert.equal(checkTool(task, context, search, 'dispatch'), null)
  assert.equal(checkTool(task, context, { ...search, grantVersion: 2 }, 'use'), 'grant_changed')
  assert.equal(checkTool(task, context, { ...search, query: '额外词' }, 'dispatch'), 'outside_grant')
  assert.equal(checkTool(task, context, { ...search, platform: 'web' }, 'dispatch'), 'outside_grant')
  assert.equal(checkTool(task, context, { ...search, name: 'read_source', platform: 'web' }, 'dispatch'), 'outside_grant')
})

test('读原文只能用授权范围内的来源，引用失效后不能展示旧结果', () => {
  const original = { ...search, name: 'read_source', ref: 's1' }
  assert.equal(checkTool(task, context, original, 'dispatch'), null)
  assert.equal(checkTool(task, context, { ...original, ref: 's2' }, 'dispatch'), 'outside_grant')
  assert.equal(checkTool(task, { ...context, readableRefs: [] }, original, 'use'), 'outside_grant')
})

test('工具和参数相同且无新结果时拒绝再次派发，使用已有结果不当成重复派发', () => {
  const previous = [{ name: 'search', digest: 'hash', resultVersion: 2 }]
  assert.equal(checkTool(task, context, search, 'dispatch', previous), 'repeated_tool')
  assert.equal(checkTool(task, context, search, 'use', previous), null)
  assert.equal(checkTool(task, context, { ...search, resultVersion: 3 }, 'dispatch', previous), null)
  assert.equal(checkTool(task, context, { ...search, digest: 'other' }, 'dispatch', previous), null)
  assert.equal(checkTool(task, context, { ...search, name: 'locate_quote' }, 'dispatch', previous), null)
})

test('角色、工具白名单和动作余量逐次取交集，专家只读', () => {
  const expert = { ...context, role: 'expert' as const, allowedTools: ['locate_quote'] }
  assert.deepEqual(allowedActions(task, expert), [])
  assert.deepEqual(allowedTools(task, expert), ['locate_quote'])
  assert.deepEqual(allowedTools(task, { ...context, remainingActions: 0 }), [])
  assert.deepEqual(allowedActions(task, { ...context, remainingActions: 0 }), [])
  assert.equal(checkTool(task, expert, search, 'dispatch'), 'tool_denied')
})

test('§11.6 净值覆盖旧的 0.3 阈值，两个方向都能覆盖', () => {
  const ctx = { ...context, ready: true }
  assert.equal(checkAction(chat, { ...ctx, suggestStop: true }, { kind: 'ask_user', fills: 'lean' }), 'offer_generation')
  assert.equal(checkAction(chat, { ...ctx, maxImpact: 0.01, suggestStop: false }, { kind: 'ask_user', fills: 'lean' }), null)
})
