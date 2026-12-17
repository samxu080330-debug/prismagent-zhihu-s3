// 只有服务端装配的命令处理器持有 Memory。未向模型开放写命令和授权入口。
export type Matter = { matterId: string, topic: number }
export type Scope = Matter & { domain: string, purpose: string }
export type Rights = {
  excerpt: boolean
  retain: boolean
  recommend: boolean
  cite: boolean
  crossDomain: boolean
}
export const denied: Readonly<Rights> = Object.freeze({
  excerpt: false, retain: false, recommend: false, cite: false, crossDomain: false,
})
export type Authority = Scope & {
  owner: string, matterVersion: number, consentVersion: number, rights: Rights
}
export type Span = { start: number, end: number, quote: string }
// 由服务端在消息版本写入时记录。历史消息缺少时间时不能借用摘录或迁移时间。
export type Source = { id: string, version: number, role: 'user' | 'third-party', text: string, spokenAt: number | null }
export type Window = {
  validFrom: number | null
  validTo: number | null
  // uncertain 表示终点待确认，仍参与检索和冲突判断。open 只用于明确的长期声明。
  validity: 'bounded' | 'open' | 'uncertain'
}
export type Field = {
  subject: string, slot: string, unit: string, value: string, polarity: 'positive' | 'negative'
}
export type Evidence = {
  owner: string, scope: Matter, purpose: string, domain: string,
  sourceId: string, sourceVersion: number, exactSpan: Span,
}
export type Fact = Field & Window & Evidence & {
  replaces?: string[], dependsOn?: string[]
  id: string, rootId: string, revision: number, recordedAt: number, supersededAt: number | null,
  consentVersion: number, shared: boolean,
}
export type FactView = Fact & { endUncertain: boolean }
export type Visible = FactView & { conflicts: string[] }
export type Moment = { validAt: number, knownAt?: number }
export type Query = Moment & { use: 'cite' | 'recommend', selected?: readonly string[] }
export type Action = 'ADD' | 'UPDATE' | 'DELETE' | 'NOOP'
export type Change = {
  action: Action, ids: string[], reason?: string, at: number, consentVersion: number,
}
export type DateRange = { from?: string, until?: string | 'open' }
export type Term = { from: string, until: string }
// 显式标记由本人提供，日期只接受经过日历校验的 UTC 日界。模型无法提交修订号或时间戳。
export type Mark = {
  ref: string, quote: string, shared?: boolean,
  label?: { subject: string, slot: string, value: string, unit?: string, polarity: Field['polarity'], dates?: DateRange },
}
export type FrozenSource = { ref: string, id: string, version: number }
export type Selection = {
  owner: string, scope: Scope, matterVersion: number, consentVersion: number, capturedAt: number, sources: FrozenSource[]
}
export type LedgerRef = { objectKey: string, revision: number }
export type Outcome = 'satisfied' | 'unsatisfied' | 'neutral'
export type FollowUp = { dueAt: number | null, visitedAt: number | null, outcome: Outcome | null }
export type DecisionInput = {
  validAt?: number,
  options: string[], conditions: string[], questions: { question: string, refused: boolean }[],
  choice: string | null, confirmedReasons: string[], followUp: FollowUp,
  ledger: LedgerRef[], factIds: string[], shared: boolean,
}
export type Decision = DecisionInput & {
  validAt: number,
  id: string, revision: number, owner: string, scope: Matter, domain: string, purpose: string,
  matterVersion: number, consentVersion: number, recordedAt: number,
}
export type DecisionRef = { id: string, revision: number }
export const deleted = '依据已删除，无法复算' as const
export type Removed = DecisionRef & { removed: typeof deleted }
export type Replay = { decision: Decision, evidence: FactView[] } | Removed
export type Purge = 'original' | 'copies' | 'all'
export type Invalidation = {
  eventId: string, owner: string, domain: string, purpose: string, scope: Matter,
  consentVersion: number, reason: 'revoke' | 'delete' | 'correct',
  factIds: string[], decisions: DecisionRef[], targets: readonly string[],
}
// 先在主事务内关闸并写入事件。实现方按 eventId 去重，完成后才确认。
export type Invalidate = (event: Readonly<Invalidation>) => Promise<void>
export type RankItem = Pick<Fact, 'id' | 'subject' | 'slot' | 'value' | 'unit' | 'polarity'> & { quote: string }
export type Ranker = (query: string, items: readonly Readonly<RankItem>[]) => Promise<readonly string[]> | readonly string[]
