import { execFileSync } from 'node:child_process'
import { expect, test } from 'vitest'
import * as contract from '@prism/shared'

// 手工取自 04 §4.1–4.10；两条通道分别列出，调换通道不能通过。
const visitor = [
  'start', 'openDraft', 'deleteDraft', 'labUnarchive', 'deleteVersion', 'deleteSeries', 'profile',
  'profileSave', 'removeProfile', 'profileReflect', 'profileRemoveReflection', 'profileClear',
] as const
const matter = [
  'answer', 'retractAnswer', 'undoAnswer', 'reviseAnswer', 'rethink', 'continueChat', 'askSlot', 'editClaim', 'reframeTopic', 'detachProfile', 'carryToExplore',
  'assist', 'resolvePendingChange', 'board', 'clue', 'material', 'geoBegin', 'geoVisit', 'geoAnnotate',
  'labCarry', 'setup', 'configure', 'route', 'labRoutes', 'condition', 'conditionEffect', 'labValue', 'labAdd', 'labEdit', 'labRemove', 'labReset', 'reason', 'linkReason', 'useReference',
  'correct', 'undo', 'labSaveScenario', 'labArchive', 'save', 'decline', 'reference', 'revoke',
] as const
const offline = ['reset', 'profileImport'] as const
const browser = ['profileAppearance'] as const
const retired = ['switch', 'pin', 'factText', 'addClue', 'addCondition', 'labFromBoard'] as const
const always = ['editClaim', 'reframeTopic', 'resolvePendingChange', 'setup', 'configure', 'route', 'labRoutes', 'condition', 'conditionEffect', 'reason', 'linkReason', 'correct', 'undo']
const onEdit = ['clue', 'profile', 'profileSave', 'profileReflect']
const added = ['openDraft', 'reframeTopic', 'resolvePendingChange', 'undoAnswer', 'reviseAnswer', 'rethink', 'linkReason', 'route', 'labRoutes', 'condition', 'conditionEffect', 'labEdit']

const disposition = Object.fromEntries<{ channel: string | null; reject?: string }>([
  ...visitor.map(name => [name, { channel: 'V' }] as const),
  ...matter.map(name => [name, { channel: 'M' }] as const),
  ...offline.map(name => [name, { channel: 'V', reject: 'offline_only' }] as const),
  ...browser.map(name => [name, { channel: null, reject: 'frontend_only' }] as const),
  ...retired.map(name => [name, { channel: null }] as const),
])
const specs = Object.fromEntries(Object.entries(disposition).map(([name, entry]) => [
  name, {
    ...entry,
    revision: always.includes(name) ? 'always' : onEdit.includes(name) ? 'onEdit' : name === 'geoAnnotate' ? 'onReview' : name === 'assist' ? 'onEffects' : 'never',
    ...(added.includes(name) && { added: true }),
  },
]))

const literals = {
  CONTRACT_VERSION: '2026-12-04.v21-review.1',
  API_BASE: '/api',
  API_ROUTES: {
    session: { method: 'POST', path: '/session' },
    workspace: { method: 'GET', path: '/workspace' },
    workspaceEvents: { method: 'GET', path: '/workspace/events' },
    visitorCommands: { method: 'POST', path: '/commands' },
    matterCommands: { method: 'POST', path: '/matters/{matterId}/commands' },
    matterEvents: { method: 'GET', path: '/matters/{matterId}/events' },
    explanations: { method: 'POST', path: '/versions/{versionId}/explanations' },
    export: { method: 'GET', path: '/me/export' },
    adminMetrics: { method: 'GET', path: '/admin/metrics' },
    adminMode: { method: 'POST', path: '/admin/mode' },
  },
  SESSION_COOKIE: { name: 'prism_session', path: '/api', httpOnly: true, secure: true, sameSite: 'Lax', maxAgeDays: 30 },
  SESSION_HMAC_KEY_ENV: 'SESSION_HMAC_KEY',
  ADMIN_AUTHORIZATION: { header: 'Authorization', scheme: 'Bearer', envVar: 'ADMIN_TOKEN', rateLimitPerMinute: 30 },
  SSE_HEARTBEAT_SECONDS: 15,
  SSE_IDLE_TIMEOUT_SECONDS: 300,
  EVENT_RETENTION_MAX_COUNT: 2000,
  EVENT_RETENTION_HOURS: 24,
  EXPLAIN_CHANGES_COMMAND: 'explainChanges',
  ERROR_CODES: [
    'INVALID_ARGUMENT', 'UNAUTHENTICATED', 'FORBIDDEN', 'NOT_FOUND', 'REVISION_CONFLICT',
    'IDEMPOTENCY_CONFLICT', 'RULE_VIOLATION', 'RATE_LIMITED', 'UPSTREAM_ERROR',
    'MODEL_OUTPUT_INVALID', 'UPSTREAM_TIMEOUT', 'INTERNAL_ERROR',
  ],
  ERROR_HTTP_STATUS: {
    INVALID_ARGUMENT: 400, UNAUTHENTICATED: 401, FORBIDDEN: 403, NOT_FOUND: 404, REVISION_CONFLICT: 409,
    IDEMPOTENCY_CONFLICT: 409, RULE_VIOLATION: 422, RATE_LIMITED: 429, UPSTREAM_ERROR: 502,
    MODEL_OUTPUT_INVALID: 502, UPSTREAM_TIMEOUT: 504, INTERNAL_ERROR: 500,
  },
  ERROR_DETAIL_KEYS: ['reason', 'currentRevision', 'field', 'retryAfterMs', 'callKind', 'chainStep', 'upstream'],
  INVALID_ARGUMENT_DETAIL_REASONS: ['unknown_command', 'request_expired', 'use_route_command'],
  RULE_VIOLATION_REASONS: [
    'offline_only', 'frontend_only', 'turn_limit', 'turn_limit_not_reached', 'understanding_below_threshold',
    'route_count', 'condition_limit', 'duplicate_condition_label',
    'condition_verified', 'snapshot_current', 'reference_revoked', 'same_value', 'undo_not_latest', 'undo_unavailable', 'lab_not_ready',
    'chain_running', 'matter_saved', 'judgment_incomplete', 'reason_not_approved', 'version_required',
    'already_resolved', 'not_authorized', 'deleting', 'route_status', 'pick_routes', 'condition_status', 'effects_pending',
  ],
  RATE_LIMIT_REASONS: ['session_rate', 'budget_exhausted'],
  UPSTREAM_KINDS: ['model', 'zhihu', 'web'],
  PATCH_NULLABLE_KEYS: ['setup', 'missingMaterial', 'pendingChanges', 'generation', 'geoV2'],
  MATTER_EVENT_TYPES: ['snapshot', 'patch', 'message', 'text', 'node', 'gone', 'thinking'],
  WORKSPACE_CHANGED_KEYS: ['matters', 'versions', 'profiles', 'reflections', 'experiments'],
  CALL_KINDS: ['A1', 'A2', 'A3', 'A4', 'A5', 'A6'],
  CHAIN_STEPS: ['A2', 'A3_1', 'A3_2', 'A4'],
  MODEL_MODES: ['live', 'replay'],
  MODEL_TOOL_GROUPS: {
    A1: { toolName: 'a1_understand', purpose: 'start_candidates / classify_fact；ask_next 用 ask_user', streamField: 'next_question.title' },
    A2: { toolName: 'a2_material_check', purpose: '材料与主张关系核对' },
    A3: { toolName: 'a3_strata_nodes', purpose: '剖面节点（两批）', streamField: 'nodes[]' },
    A4: { toolName: 'a4_blind_review', purpose: '盲点审查' },
    A5: { toolName: 'a5_explain', purpose: '情景解释 + 助手问答', streamField: 'text' },
    A6: { toolName: 'a6_change_explain', purpose: '变化解释（只返回不入库）' },
  },
  MODEL_CALL_BUDGET: {
    A1: { maxAttempts: 2, timeoutSeconds: 40, fallback: 'retry_entry' },
    A2: { maxAttempts: 2, timeoutSeconds: 60, perBatch: true, fallback: 'unknown_relation' },
    A3: { maxAttempts: 2, timeoutSeconds: 60, perBatch: true, fallback: 'keep_partial_nodes' },
    A4: { maxAttempts: 2, timeoutSeconds: 45, fallback: 'hide_blind_layer' },
    A5: { maxAttempts: 2, timeoutSeconds: 15, fallback: 'template_explanation' },
    A6: { maxAttempts: 2, timeoutSeconds: 20, fallback: 'program_comparison' },
  },
  STRICT_TOOL_CONSTRAINTS: {
    allPropertiesRequired: true, additionalProperties: false,
    allowedFormats: ['email', 'hostname', 'ipv4', 'ipv6', 'uuid'],
    forbiddenKeywords: ['$ref', '$defs', 'oneOf', 'allOf', 'minLength', 'maxLength', 'minItems', 'maxItems'],
    forbiddenTypes: ['null'],
  },
  ADMIN_METRICS_KEYS: ['mode', 'dayBudgetCny', 'daySpentCny', 'dayReservedCny', 'dayAvailableCny', 'quota', 'estimatedDoGbSeconds', 'groups'],
  EXPORT_FORMAT: { format: 'PrismAgent.export', schemaVersion: 1 },
  EXPORT_TOP_LEVEL_KEYS: ['format', 'schemaVersion', 'exportedAt', 'userId', 'profiles', 'profileRevisions', 'matters', 'versions', 'reflections', 'experiments'],
} as const

const expected = {
  ...literals,
  COMMAND_SPECS: specs,
  COMMAND_DISPOSITION: disposition,
  COMMAND_COUNTS: { original: 51, added: 12, total: 63, exposed: 54, visitorScope: 14, visitorExposed: 12, matterExposed: 42 },
  COMMANDS_IMPLEMENTED: [
    'start', 'openDraft', 'deleteDraft', 'answer', 'retractAnswer', 'undoAnswer', 'reviseAnswer', 'rethink', 'continueChat', 'askSlot', 'editClaim', 'reframeTopic',
    'detachProfile', 'carryToExplore', 'assist', 'resolvePendingChange', 'board', 'clue', 'material', 'geoBegin',
    'geoVisit', 'geoAnnotate', 'labCarry', 'setup', 'configure', 'route', 'labRoutes', 'condition', 'conditionEffect', 'labValue', 'labAdd', 'labEdit', 'labRemove', 'labReset',
    'reason', 'linkReason', 'useReference', 'correct', 'undo', 'labSaveScenario', 'labArchive', 'labUnarchive', 'save',
    'decline', 'reference', 'revoke', 'deleteVersion', 'deleteSeries', 'profile', 'profileSave', 'removeProfile',
    'profileReflect', 'profileRemoveReflection', 'profileClear',
  ],
  COMMANDS_VISITOR_SCOPE: [...visitor, ...offline],
  COMMANDS_MATTER_SCOPE: matter,
  COMMANDS_REJECTED_ONLINE: offline,
  COMMANDS_BROWSER_ONLY: browser,
  COMMANDS_NO_INTERFACE: retired,
  REVISION_REQUIRED_COMMANDS: always,
} as const

test('04 的契约值和包的全部公开常量', () => {
  const { requiresRevision, ...constants } = contract
  expect(typeof requiresRevision).toEqual('function')
  for (const [key, value] of Object.entries(expected)) expect((constants as Record<string, unknown>)[key]).toStrictEqual(value)
})

test('第二批导出的常量与入口类型仍在根入口', () => {
  const additional = [
    'uid', 'A1_SCHEMA', 'A2_SCHEMA', 'A3_SCHEMA', 'A4_SCHEMA', 'A5_SCHEMA', 'A6_SCHEMA',
    'TOOL_KINDS', 'MODEL_TOOL_DEFINITIONS', 'MODEL_TOOL_VALIDATORS', 'validateToolOutput',
    'CommandRequestSchema', 'KNOWN_COMMAND_TYPES', 'checkCommandRequest', 'validateCommandRequest',
    'appendTextChunk', 'appendTextChunkOrThrow', 'utf16Length',
  ]
  for (const key of additional) expect(key in contract).toBe(true)
})

test('04 §4 按操作和编辑目标决定 expectedRevision', () => {
  // 分别检查普通参数和具有编辑特征的参数，覆盖 53 个命令的判定分支。
  for (const type of [...visitor, ...matter, ...offline, ...browser, ...retired]) {
    if (onEdit.includes(type)) continue
    expect(contract.requiresRevision({ type }), type).toEqual(always.includes(type))
    expect(contract.requiresRevision({ type, op: 'edit', id: 'id1' }), type).toEqual(always.includes(type))
  }
  for (const [op, required] of [['pick', false], ['accept', false], ['remove', false], ['edit', true]] as const) {
    expect(contract.requiresRevision({ type: 'clue', id: 'c1', op }), op).toEqual(required)
  }
  expect(contract.requiresRevision({
    type: 'profileReflect', matter: '0195684b-e000-7000-8000-000000000002',
    version: '0195684b-e000-7000-8000-000000000003', text: '这次更看重带教。',
  })).toEqual(false)
  for (const type of ['profile', 'profileSave', 'profileReflect'] as const) {
    expect(contract.requiresRevision({ type })).toEqual(false)
    expect(contract.requiresRevision({ type, id: '0195684b-e000-7000-8000-000000000001' })).toEqual(true)
  }
})

test('editClaim 使用编辑器打开时的 topicRevision 作为 expectedRevision', () => {
  const snapshot = { type: 'snapshot', seq: 21, matter: { topic: '旧主张', topicRevision: 3 } } satisfies contract.MatterEvent
  const request = {
    requestId: '0195684b-e000-7000-8000-000000000001',
    expectedRevision: snapshot.matter.topicRevision,
    command: { type: 'editClaim', changeType: 'wording', text: '新主张' },
  } satisfies contract.CommandEnvelope
  expect(request.expectedRevision).toBe(snapshot.matter.topicRevision)
  expect(contract.requiresRevision(request.command)).toBe(true)
  expect(contract.COMMAND_SPECS.editClaim.revision).toBe('always')
})

test('04 §1.4 未知命令和参数错误回包', () => {
  const unknownCommand = {
    ok: false, traceId: 't1', error: { code: 'INVALID_ARGUMENT', message: '未知命令', details: { reason: 'unknown_command' } },
  } as const satisfies contract.ApiResponse
  const badField = {
    ok: false, traceId: 't2', error: { code: 'INVALID_ARGUMENT', message: '参数错误', details: { field: 'command.id' } },
  } as const satisfies contract.ApiResponse
  expect(unknownCommand.error.details.reason).toEqual(contract.INVALID_ARGUMENT_DETAIL_REASONS[0])
  for (const packet of [unknownCommand, badField]) {
    expect(contract.ERROR_HTTP_STATUS[packet.error.code]).toEqual(400)
    expect(contract.ERROR_DETAIL_KEYS).toContain(Object.keys(packet.error.details)[0])
  }
})

test.each([
  ['continueChat 未到上限', 422, 'RULE_VIOLATION', 'turn_limit_not_reached'],
  ['assist 在岔路中添加同名条件', 422, 'RULE_VIOLATION', 'duplicate_condition_label'],
  ['openDraft 无有效回执且 UUIDv7 请求时间已超过 24 小时', 400, 'INVALID_ARGUMENT', 'request_expired'],
] as const)('%s 的分类与原因', (_scenario, status, code, reason) => {
  const reasons = code === 'INVALID_ARGUMENT' ? contract.INVALID_ARGUMENT_DETAIL_REASONS : contract.RULE_VIOLATION_REASONS
  expect(contract.ERROR_HTTP_STATUS[code]).toBe(status)
  expect(reasons).toContain(reason)
})

// 编译验收。期望联合取自上方按 04 手写的向量，保持与包导出的类型独立。
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false
type Assert<T extends true> = T
type Values<T> = T[keyof T]
type Implemented = typeof visitor[number] | typeof matter[number]
type Name = Implemented | typeof offline[number] | typeof browser[number] | typeof retired[number]
type Command = { type: 'start'; topic: string }
type Envelope<C> = { requestId: string; expectedRevision?: number; matterId?: string; command: C }
type Data = {
  seq?: number; revision?: number; created?: string; taskId?: string; versionId?: string; versionNumber?: number; notice?: string
}
type Kind = typeof expected.CALL_KINDS[number]
type Code = typeof expected.ERROR_CODES[number]
type ErrorBody<C> = {
  code: C; message: string; details?: {
    reason?: string; currentRevision?: number; field?: string; retryAfterMs?: number
    callKind?: Kind; chainStep?: typeof expected.CHAIN_STEPS[number]; upstream?: typeof expected.UPSTREAM_KINDS[number]
    [key: string]: unknown
  }
}
type Response<T> = { ok: true; data: T; traceId: string } | { ok: false; error: ErrorBody<Code>; traceId: string }
type Changed = typeof expected.WORKSPACE_CHANGED_KEYS[number]
type Event<M, Patch, Msg, C> =
  | ({type:'thinking';message:string} & ({offset:number;chunk:string} | {done:true;ms:number}))
  | { type: 'snapshot'; seq: number; matter: M }
  | { type: 'patch'; seq: number; set: Patch }
  | { type: 'message'; seq: number; message: Msg }
  | { type: 'text'; seq: number; message: string; offset: number; chunk: string }
  | { type: 'node'; seq: number; node: C }
  | { type: 'gone'; seq: number }
type Matter = { topic: string; seq: number; setup?: { title: string } }
type Patch = { seq?: number; setup?: { title: string } | null } & (
  | { topic?: never; topicRevision?: never; known?: Record<string, unknown> }
  | { topic: string; topicRevision: number; known: Record<string, unknown> }
)
type Message = { text: string }
type Clue = { layer: string }

// @ts-expect-error HTTP 错误码的泛型参数只能是字符串。
type InvalidErrorBody = contract.ApiErrorBody<400>

type PublicContractChecks = [
  Assert<Equal<typeof contract.COMMAND_SPECS.editClaim.revision, 'always'>>,
  Assert<Equal<typeof contract.requiresRevision, <C extends { type: Name; op?: string; id?: string; key?: string; mode?: string; routeId?: string }>(command: C) => boolean>>,
  Assert<Equal<{ readonly [K in keyof typeof literals]: (typeof contract)[K] }, typeof literals>>,
  Assert<Equal<keyof typeof contract.COMMAND_DISPOSITION, Name>>,
  Assert<Equal<(typeof contract.COMMAND_DISPOSITION)[Name], Readonly<{
    channel: 'V' | 'M' | null; reject?: 'offline_only' | 'frontend_only'
  }>>>,
  Assert<Equal<typeof contract.COMMANDS_IMPLEMENTED[number], Implemented>>,
  Assert<Equal<typeof contract.COMMANDS_MATTER_SCOPE[number], Implemented>>,
  Assert<Equal<typeof contract.COMMANDS_VISITOR_SCOPE[number], Name>>,
  Assert<Equal<typeof contract.COMMANDS_REJECTED_ONLINE[number], Name>>,
  Assert<Equal<typeof contract.COMMANDS_BROWSER_ONLY[number], Name>>,
  Assert<Equal<typeof contract.COMMANDS_NO_INTERFACE[number], Name>>,
  Assert<Equal<typeof contract.REVISION_REQUIRED_COMMANDS[number], Name>>,
  Assert<Equal<contract.ApiRoute, Values<typeof expected.API_ROUTES>>>,
  Assert<Equal<contract.RequestId, string>>,
  Assert<Equal<contract.CommandName, Name>>,
  Assert<Equal<contract.ImplementedCommand, Implemented>>,
  Assert<Equal<contract.CommandEnvelope, Envelope<{ type: Name; [key: string]: unknown }>>>,
  Assert<Equal<contract.CommandEnvelope<Command>, Envelope<Command>>>,
  Assert<Equal<contract.ExplainChangesCommand, { type: 'explainChanges'; target: string; authorized: boolean; matterId: string | null }>>,
  Assert<Equal<contract.CommandData, Data>>,
  Assert<Equal<contract.ApiResponse, Response<Data>>>,
  Assert<Equal<contract.ApiResponse<Command>, Response<Command>>>,
  Assert<Equal<contract.ApiErrorBody, ErrorBody<string>>>,
  Assert<Equal<contract.ApiErrorBody<'NOT_FOUND'>['code'], 'NOT_FOUND'>>,
  Assert<Equal<NonNullable<contract.ApiErrorBody['details']>['callKind'], Kind | undefined>>,
  Assert<Equal<contract.ErrorCode, Code>>,
  Assert<Equal<contract.RuleViolationReason, typeof expected.RULE_VIOLATION_REASONS[number]>>,
  Assert<Equal<contract.RateLimitReason, typeof expected.RATE_LIMIT_REASONS[number]>>,
  Assert<Equal<contract.UpstreamKind, typeof expected.UPSTREAM_KINDS[number]>>,
  Assert<Equal<contract.CallKind, Kind>>,
  Assert<Equal<contract.ModelToolGroup, Kind>>,
  Assert<Equal<contract.ChainStep, typeof expected.CHAIN_STEPS[number]>>,
  Assert<Equal<contract.ModelMode, typeof expected.MODEL_MODES[number]>>,
  Assert<Equal<contract.MatterEventType, typeof expected.MATTER_EVENT_TYPES[number]>>,
  Assert<Equal<Exclude<contract.MatterEvent, { type: 'snapshot' | 'patch' }>,
    Exclude<Event<unknown, never, unknown, unknown>, { type: 'snapshot' | 'patch' }>>>,
  Assert<Equal<contract.MatterEvent<Matter, Message, Clue>, Event<Matter & { topicRevision: number }, Patch, Message, Clue>>>,
  Assert<Equal<contract.WorkspaceChangedKey, Changed>>,
  Assert<Equal<contract.WorkspaceEvent, { type: 'workspace'; seq: number; changed: Changed[] }>>,
]

test('Node 24 按包名加载，入口及传递依赖独立于 React、DOM 和应用代码', () => {
  execFileSync(process.execPath, ['--input-type=module', '--eval', String.raw`
    import assert from 'node:assert/strict'
    import { registerHooks } from 'node:module'
    const entry = import.meta.resolve('@prism/shared')
    const apps = ['web/', 'worker/'].map(dir => new URL('../../../' + dir, entry).href)
    const browserPackage = /\/node_modules\/(?:react(?:-dom)?|jsdom|happy-dom|linkedom)(?:\/|$)/
    registerHooks({
      resolve(specifier, context, next) {
        const result = next(specifier, context)
        if (browserPackage.test(result.url) || apps.some(dir => result.url.startsWith(dir))) {
          throw Error('unexpected shared dependency: ' + result.url)
        }
        return result
      }
    })
    assert.equal(typeof document, 'undefined')
    await import('@prism/shared')
    assert.equal(typeof document, 'undefined')
  `])
})
