import { sql } from 'kysely'
import { DataError, decisionData, type Db } from '@prism/db'
import { retention, type lifecycle } from './lifecycle.ts'
import { evaluation, type Matter } from './purge.ts'
import { targetKey } from './journal.ts'

type Lifecycle = Awaited<ReturnType<typeof lifecycle>>

// Export user-authored data and approved results. Never serialize an entire
// session, checkpoint, review sample, billing record, or model input.
export async function privacy(
  db: Db, key: Matter, life: Lifecycle, download = false,
) {
  const { owner, matter } = key
  return db.transaction().setIsolationLevel('repeatable read').execute(async tx => {
    await life.readable(tx,owner,matter)
    const where = sql`owner_id=${owner} and matter_id=${matter}`
    const { rows: [item] } = await sql<{version:number,topic:number,active_at:number}>`
      select version,topic,active_at from matter join isolation_activity using(owner_id,matter_id)
      where ${where}`.execute(tx)
    if (!item) throw new DataError('not_found')
    const { rows: [counts] } = await sql<Record<string,number>>`select
      (select count(*) from matter_message where ${where}) messages,
      (select count(*) from memory_fact where ${where}) memories,
      (select count(distinct d.source_id,d.scope_id) from retrieval_source d join retrieval_scope s using(scope_id)
        where s.owner_id=${owner} and s.matter_id=${matter}) materials,
      (select count(*) from agent_run where ${where} and mode='task') tasks,
      (select count(*) from decision_version where ${where}) decisions,
      (select count(*) from decision_reference where owner_id=${owner}
        and (source_matter_id=${matter} or matter_id=${matter})) as ${sql.id('references')}`.execute(tx)
    const result = {
      version: item.version, expiresAt: item.active_at + retention.matterDays * 86_400_000,
      retention, counts, readonly: !life.gate.writable(owner),
    }
    if (!download) return result
    const { rows: messages } = await sql`select topic,message_id id,version,position,body text from matter_message
      where ${where} order by topic,position,version`.execute(tx)
    const { rows: materials } = await sql`select s.topic,d.source_id id,d.source_version version,d.original_text text
      from retrieval_scope s join retrieval_head h using(scope_id,grant_version)
      join retrieval_source d using(scope_id,source_id,source_version)
      where s.owner_id=${owner} and s.matter_id=${matter} and h.revoked_at is null and h.deleted_at is null
        and d.valid_from<=${Date.now()} and (d.valid_to is null or d.valid_to>${Date.now()})`.execute(tx)
    const { rows: facts } = await sql<{payload:string}>`select payload from memory_fact where ${where}`.execute(tx)
    const { rows: archives } = await sql<{payload:string}>`select payload from memory_decision where ${where}`.execute(tx)
    const contents = (rows: {payload:string}[]) => rows.map(row => {
      const { owner, ...item } = JSON.parse(row.payload)
      return item
    })
    const { rows: candidates } = await sql`select topic,candidate_id id,version,status,claim,quote,message_id,source_version
      from candidate where ${where}`.execute(tx)
    const { rows: ledger } = await sql`select topic,object_key,revision,part,matter_version from ledger_revision
      where ${where}`.execute(tx)
    const { rows: steps } = await sql<{topic:number,result:string}>`select r.topic,s.result from agent_run r
      join run_step s using(run_id) where r.owner_id=${owner} and r.matter_id=${matter}
      and r.status='done' and s.winner is not null and s.result is not null and json_valid(s.result)
      order by r.expected_matter_version,s.step_no`.execute(tx)
    const answers = steps.flatMap(({ topic,result }) => {
      const row = JSON.parse(result)
      const actions: {kind:string,payload:unknown}[] = row?.update?.actions ?? row?.actions ?? []
      return actions.filter(a => a.kind === 'answer' || a.kind === 'report').map(a => ({ topic,kind:a.kind,body:a.payload }))
    })
    const decision = await decisionData(tx,owner,matter)
    const { rows: states } = await sql<{topic:number,payload:string}>`select topic,payload from decision_state where ${where}`.execute(tx)
    const working = states.map(({ topic,payload }) => {
      const { config,values,corrections,draft,board,research,scenarios,comparison } = JSON.parse(payload)
      return { topic,config,values,corrections,draft,board,research,scenarios,comparison }
    })
    checkVisible(life,key)
    return {
      ...result, matterId: matter, topic:item.topic, messages, candidates, ledger, materials,
      memories: contents(facts), archives: contents(archives), answers, decision: { ...decision,working },
    }
  })
}

function checkVisible(life: Lifecycle, { owner,matter }: Matter) {
  if (life.gate.sealed(owner,matter)) throw new DataError('not_found')
}

export async function traces(db: Db, database: string, key: Matter, life: Lifecycle) {
  await life.readable(db,key.owner,key.matter)
  const { rows } = await sql`select mode,step,attempt,at_ms from isolation_trace
    where owner_id=${key.owner} and matter_id=${key.matter} order by at_ms desc limit 100`.execute(db)
  const { rows: reviews } = await sql`select at_ms,outcome,call_count from ${evaluation(database)}
    where target=${targetKey(key.owner,key.matter)} order by at_ms desc limit 100`.execute(db)
  checkVisible(life,key)
  return { traces: rows, reviews }
}
