// #7 合入前仅约定本段用到的名字。具体参数由 contracts 解析。
export type ActionKind = 'answer' | 'ask_user' | 'request_permission' | 'propose' | 'plan' | 'report' | 'delegate'
export type Purpose = 'search' | 'start_task' | 'use_memory' | 'read_history'
export type Role = 'main' | 'research'
export type Funding = 'team' | 'personal'
export type RunProfile =
  | { mode: 'chat', funding: Funding }
  | { mode: 'task', tier: 'quick' | 'standard', funding: Funding }
  | { mode: 'task', tier: 'deep', funding: 'personal' }
export type RunOrigin =
  | { kind: 'user', requestId: string }
  | { kind: 'schedule', scheduleId: string }
  | { kind: 'event', eventId: string }

// 服务端解析。题目版本对应 matter.topic，事项版本另做写入校验。
export interface Scope { userId: string, matterId: string, topicRevision: number }
export interface TokenUsage { inputMissTokens: number, inputHitTokens: number, outputTokens: number }
export interface Receipt { usage: TokenUsage, providerRequestId?: string }

// 单价单位为百分之一微元/token。跨日回执沿用开始时冻结的价表。
export interface Quote { version: string, period: string, miss: number, hit: number, output: number }
export interface Pricing { quote(atMs: number): Quote | null }
export interface ModelCall {
  inputTokens: number // 完整序列化请求，含模板、工具、续传及历史
  inputLimit: number
  maxTokens: number
  quote: Quote
}

// 金额均为整数微元。一次事务只载入相关运行和某一天的额度。
export interface Balance { limit: number, settled: number, reserved: number, pending: number }
export interface RunBudget {
  runId: string
  profile: RunProfile
  calls: number
  actions: number
  money: Balance
  frozen: boolean
}
export interface DailyBudget { day: string, funding: Funding, user: Balance, team: Balance }
export interface Accounts { run: RunBudget, daily: DailyBudget }
export interface AttemptKey { runId: string, step: number, attempt: 1 | 2 }
export interface AttemptCharge extends AttemptKey {
  day: string
  funding: Funding
  call: ModelCall
  amount: number
  state: 'started' | 'pending' | 'settled' | 'frozen'
  receipt?: Receipt
}
export type BudgetDenial = 'conflict' | 'frozen' | 'time' | 'calls' | 'actions' | 'input' | 'team' | 'user' | 'run'

// 时间戳为 Unix 毫秒。租约和活动时间以数据库时间为准。
export interface Lease { owner: string, generation: number, untilMs: number }
export interface RunTarget { runId: string, scope: Scope, expectedVersion: number }
export interface WriteGuard extends RunTarget {
  matterVersion: number
  grantVersion: number
  owner: string
  generation: number
}
export interface Observation { callId: string, text: string }
export interface Pause { action: 'ask_user' | 'request_permission', payload: unknown }
export interface RunRecord {
  runId: string
  origin: RunOrigin
  scope: Scope
  matterVersion: number
  version: number
  status: 'running' | 'paused' | 'done' | 'failed' | 'cancelled'
  lease?: Lease
  pause?: Pause & { sinceMs: number }
  activeMs: number
  budget: RunBudget
  step: number
  latest: AttemptCharge | null // 当前步骤最后一次尝试，恢复时先处理 started
  plan: readonly string[]
  notes: readonly Observation[]
}

// 仅接收整批校验并解析完引用的内部操作。外部读取先登记意图，提交后才派发。
export type CheckedAction =
  | { kind: 'propose', ops: readonly unknown[] }
  | { kind: Exclude<ActionKind, 'propose'>, payload: unknown }
  | { kind: 'tool', name: string, callId: string, args: unknown }
export interface StepUpdate {
  actions: readonly CheckedAction[]
  notes: readonly Observation[]
  next: { status: 'running' | 'done' } | { status: 'paused', pause: Pause }
}
export interface BeginAttempt extends AttemptKey {
  guard: Omit<WriteGuard, 'runId'>
  call: ModelCall
}
export type BeginResult =
  | { kind: 'started', charge: AttemptCharge, guard: WriteGuard }
  | { kind: 'replay', charge: AttemptCharge } // 不可再次发请求
  | { kind: 'denied', reason: BudgetDenial | 'permission' }
export type FinishAttempt = AttemptKey & {
  receipt: Receipt | null // 缺回执不代表免费
} & (
  | { kind: 'commit', guard: Omit<WriteGuard, 'runId'>, update: StepUpdate }
  | { kind: 'charge_only', reason: 'invalid' | 'cancelled' | 'expired' | 'stale' | 'failed' | 'reconcile' }
)
export interface FinishResult { charge: AttemptCharge, advanced: boolean, run?: RunRecord }

// 适配器绑定已鉴权的会话。锁序为会话/主体、事项、团队日额、个人日额、运行、步骤/尝试。
// 转手递增 generation。任务含暂停期，同一事项最多一个。
export interface RunStore {
  create(input: { scope: Scope, matterVersion: number, origin: RunOrigin, profile: RunProfile, plan: readonly string[] }): Promise<RunRecord>
  get(scope: Scope, runId: string): Promise<RunRecord>
  claim(target: RunTarget, owner: string, ttlMs: number): Promise<RunRecord>
  renew(guard: WriteGuard, ttlMs: number): Promise<Lease>
  // 短事务一核对版本、租约、状态、权限和重试次数，预留并写 started。
  beginAttempt(input: BeginAttempt): Promise<BeginResult>
  // 短事务二按原预留日结算。仅首次且校验仍有效时提交动作、存档和推进（含暂停）。
  finishAttempt(input: FinishAttempt): Promise<FinishResult>
  resume(target: RunTarget, requestId: string, owner: string, ttlMs: number): Promise<RunRecord>
  cancel(target: RunTarget): Promise<RunRecord>
  finish(guard: WriteGuard, status: 'done' | 'failed', result: Observation): Promise<RunRecord>
}

export interface ScopedReader {
  relevant(query: { text: string, purpose: string, limit: number }): Promise<readonly { id: string, version: number, text: string }[]>
  readSource(id: string, version: number): Promise<string | null>
}
export interface ReadPort { scoped(scope: Scope): ScopedReader }
export interface ToolSpec { name: string, description: string, parameters: Readonly<Record<string, unknown>> }
export interface ToolScope {
  role: Role
  allowedTools: readonly string[]
  readableRefs: readonly string[]
  grantVersion: number
}
export interface Tools {
  list(profile: RunProfile, scope: ToolScope): readonly ToolSpec[]
  call(name: string, args: unknown, context: { scope: ToolScope, reader: ScopedReader, signal: AbortSignal }): Promise<Observation>
}
export interface ModelRequest {
  system: string
  messages: readonly { role: 'user' | 'assistant' | 'tool', content: string, callId?: string }[]
  tools: readonly ToolSpec[]
  maxTokens: number
  effort: 'low' | 'high'
  timeoutMs: number
}
export type ModelEvent =
  | { type: 'text_delta', text: string }
  | { type: 'tool_call_delta', index: number, callId?: string, name?: string, argsJson: string }
  | { type: 'tool_call', index: number, callId: string, name: string, argsJson: string }
  | ({ type: 'usage' } & Receipt)
  | { type: 'done', reason: 'stop' | 'length' | 'tool_calls' | 'content_filter' | 'insufficient_system_resource' | 'aborted' | 'unknown' }
export interface Model {
  // 参数 JSON 原样交给核心。先交出已收到的 usage，再 done 或抛 AbortError / TimeoutError。
  generate(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelEvent>
}
export interface Clock {
  now(): number
  sleep(ms: number, signal: AbortSignal): Promise<void>
}
export interface TraceSink {
  emit(event: AttemptKey & { type: string, atMs: number, code?: string }): void
}
export interface AgentPorts {
  model: Model
  read: ReadPort
  tools: Tools
  runs: RunStore
  clock: Clock
  trace: TraceSink
  pricing: Pricing
}
