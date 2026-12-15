import type { Transaction } from 'kysely'
import type { AttemptCharge, Funding, RunRecord } from '@prism/agent-core/ports'
import type { Database } from '../schema.ts'

export type MatterKey = { owner_id: string, matter_id: string, topic: number }
type StepKey = { run_id: string, step_no: number }
export type AttemptId = StepKey & { attempt_no: 1 | 2 }
export type BucketKey = { layer: 'team' | 'user' | 'run', payer: Funding, subject_key: string, period: string }
export type OpKey = StepKey & { op_no: number }
type HeadKey = MatterKey & { object_key: string, revision: number }

export type RunTables = {
  agent_grant: MatterKey & { version: number }
  agent_run: MatterKey & StepKey & {
    team_id: string, origin: string, profile: string, mode: 'chat' | 'task', funding: Funding, status: RunRecord['status'],
    expected_matter_version: number, grant_version: number, version: number, generation: number,
    lease_owner: string | null, lease_until: number | null, active_used_ms: number, active_since: number | null,
    deadline_ms: number, paused_at: number | null, pause: string | null, plan: string, notes: string,
    calls: number, actions: number, snapshot_version: number,
  }
  active_task: MatterKey & { run_id: string }
  run_request: { owner_id: string, request_id: string, run_id: string }
  run_step: StepKey & { logical_key: string, attempts: number, winner: number | null, result: string | null }
  run_attempt: AttemptId & {
    guard: string, model_call: string, billing_day: string, amount: number,
    settlement: AttemptCharge['state'], started_at: number, closed_at: number | null, decision: string | null,
  }
  attempt_receipt: AttemptId & {
    provider: string, billing_account_ref: string, provider_request_id: string | null,
    input_miss: number, input_hit: number, output_tokens: number, paid: number, received_at: number,
  }
  attempt_conflict: AttemptId & { incoming: string, received_at: number }
  budget_bucket: BucketKey & {
    cap: number, settled: number, reserved: number, pending: number, frozen: number, version: number,
  }
  attempt_hold: AttemptId & BucketKey & {
    original: number, reserved: number, settled: number, pending: number, released: number, state: AttemptCharge['state'],
  }
  budget_event: AttemptId & BucketKey & {
    kind: 'reserve' | 'pending' | 'settle' | 'release' | 'freeze', event_no: number,
    reserved_delta: number, pending_delta: number, settled_delta: number, at_ms: number,
  }
  matter_op: MatterKey & OpKey & {
    op_kind: string, schema_v: number, payload: string, payload_hash: string,
    expected_matter_version: number, grant_version: number,
  }
  op_source: MatterKey & OpKey & {
    message_id: string, source_version: number, start_offset: number, end_offset: number, quote: string,
  }
  op_effect: OpKey & { part: string, mode: string, state: 'applied' | 'pending' }
  ledger_revision: HeadKey & OpKey & { part: string, matter_version: number }
  ledger_head: HeadKey
}

// 002 单独扩展事务类型，001 迁移的映射类型和旧表保持不动。
export type RunTx = Transaction<Database & RunTables>
