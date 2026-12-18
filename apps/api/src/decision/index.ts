import { sql } from 'kysely'
import { sweepTasks, type RunRecord } from '@prism/agent-core'
import type { Decision, DecisionCommand, DecisionReceipt, Source } from '@prism/contracts/decision'
import { mysqlRunStore, withDecision, type Db, type DecisionRecord, type DecisionRepository } from '@prism/db'
import { blank, calculate, gate, parseDecision, requireState } from '@prism/decision'
import { claimChecker } from '@prism/verify'
import { readMaterial } from '../adapters/materials.ts'
import { manual } from './manual.ts'
import { enabled, jobView, ownsTask, preflight, start, tasks, type Work } from './tasks.ts'
import type { CommandContext, Context, Options } from './types.ts'

function parse(ctx:CommandContext) {
  const c=parseDecision(ctx.command)
  if (ctx.scope.topicRevision!==c.topic) throw new Error('conflict')
  return c
}
async function previous(r:DecisionRepository,c:DecisionCommand,ctx:Context) {
  const old=await r.prior(c)
  if (old?.runId && old.status==='running') {
    const run=await r.runs.get(ctx.scope,old.runId)
    const job=r.state?.job
    old.status=job?.runId===old.runId ? jobView(run,job).status:'stale'
  }
  return old
}
async function snapshot(env:NodeJS.ProcessEnv,ctx:Context,r:DecisionRepository):Promise<Decision> {
  const s:DecisionRecord=r.state ?? blank()
  const {config,values,corrections,scenarios,draft,comparison,job}=s
  const readiness=gate(ctx.scope,config,r.latest)
  const staleResearch=readiness.stale || s.researchGrant!==undefined && s.researchGrant!==r.grantVersion
  const staleBoard=readiness.stale || s.boardGrant!==undefined && (s.boardGrant!==r.grantVersion ||
    !s.research?.some(x=>x.runId===s.board?.runId))
  async function evidence(x:Source):Promise<Source> {
    if (x.provider!=='personal' || x.status!=='original') return x
    if (x.version && x.start!==undefined && x.end!==undefined && env.FEATURE_RETRIEVAL_CHAT==='true') {
      const text=await r.read(tx=>readMaterial(tx,ctx.scope,x.id,x.version!))
      if (text && x.end<=text.length) return {...x,quote:text.slice(x.start,x.end)}
    }
    return {...x,status:'expired',reason:'未能重新确认原文或授权',relation:undefined}
  }
  const research=!staleResearch && s.research ? await Promise.all(s.research.map(evidence)):undefined
  const run=job && await r.runs.get(ctx.scope,job.runId)
  const task=run && job ? jobView(run,job):undefined
  if (run && task && ['running','paused'].includes(task.status) && (run.matterVersion!==r.version || run.grantVersion!==r.grantVersion))
    task.status='stale'
  return {
    enabled:enabled(env),config,gate:readiness,values,corrections,scenarios,draft,comparison,research,task,
    board:staleBoard?undefined:s.board,result:config && !readiness.stale?calculate(config,values):[],
    references:await r.references(),versions:await r.versions(),history:await r.history(),
  }
}
function ongoing(r?:RunRecord) {
  return r && (r.status==='running' || r.status==='paused') ? r : undefined
}

export function decisionOptions(env:NodeJS.ProcessEnv,options:Options={}) {
  const worker=tasks(env,options)
  const access=<T>(ctx:Context,f:(r:DecisionRepository)=>Promise<T>)=>withDecision(ctx.db,ctx.session,ctx.scope,options,f)
  async function command(ctx:CommandContext) {
    const c=parse(ctx)
    let work:Work|undefined, stop:string|undefined
    const out=await access(ctx,async r=>{
      const old=await previous(r,c,ctx)
      if (old) return old
      const cancel=c.kind==='decision_cancel'
      if (!cancel) {
        if (!enabled(env)) throw Object.assign(new Error('disabled'),{statusCode:503})
        await r.writable()
        requireState(r.version===c.expectedVersion)
      }
      const s:DecisionRecord=r.state ?? blank()
      const active=ongoing(s.job && await r.runs.get(ctx.scope,s.job.runId))
      const out:DecisionReceipt={requestId:c.requestId,kind:c.kind,version:r.version}
      async function cancelRun(run:RunRecord) {
        stop=run.runId
        await r.runs.cancel({runId:stop,scope:ctx.scope,expectedVersion:run.version})
      }
      if (c.kind==='decision_run' || c.kind==='decision_resume') {
        if (c.kind==='decision_run' && active &&
            (active.matterVersion!==r.version || active.grantVersion!==r.grantVersion)) await cancelRun(active)
        work=await start(env,ctx.scope,r,s,c)
        out.runId=work.run.runId
        out.status='running'
        await r.save(s)
      } else if (c.kind==='decision_cancel') {
        if (!active || ('runId' in c ? active.runId!==c.runId : s.job?.requestId!==c.targetRequestId)) throw new Error('conflict')
        await cancelRun(active)
        out.runId=active.runId
        out.status='cancelled'
      } else {
        await manual(r,s,c,ctx.scope,out)
        // 当前草稿对照只保留到一次相关输入变化。版本对版本的独立比较仍可回看。
        if (s.comparison?.rightId==='current' && ['decision_configure','decision_draft','decision_decline',
          'decision_save','decision_value','decision_correct','decision_undo','decision_reset','decision_history_use',
          'decision_history_revoke','decision_revoke'].includes(c.kind)) delete s.comparison
        if (active) await cancelRun(active)
        out.version++
        await r.save(s,true)
      }
      await r.record(c,out)
      return out
    })
    if (stop) worker.stop(stop)
    return work ? worker.execute(ctx,work,out):out
  }

  // 超时后没有在内存中保留授权原文，不在重启时重新发起外部请求。显式暂停可按原计划续审。
  async function sweep(db:Db) {
    const {rows}=await sql<{tokenHash:string,userId:string,matterId:string,topicRevision:number}>`
      select distinct g.token_hash tokenHash,d.owner_id userId,d.matter_id matterId,d.topic topicRevision
      from decision_state d join guest_session g using(owner_id)
      join agent_run r using(owner_id,matter_id,topic) where r.mode='task' and r.status='running'
      and (r.lease_until is null or r.lease_until<=unix_timestamp(current_timestamp(3))*1000)`.execute(db)
    for (const {tokenHash,...scope} of rows) {
      const runs=mysqlRunStore(db,{tokenHash})
      for (const {target,state} of await sweepTasks(runs,scope)) {
        if (state!=='ready') continue
        try {
          const run=await runs.get(scope,target.runId)
          if (ownsTask(run)) {
            await runs.expire(target,'blocked_version')
            await sweepTasks(runs,scope)
          }
        } catch (error) {
          if (!(error instanceof Error && ['conflict','not_found','permission'].includes(error.message))) throw error
        }
      }
    }
  }
  return {
    command,ownsTask,sweep,abort:worker.abort,
    replay:(ctx:CommandContext)=>access(ctx,async r=>{
      const c=parse(ctx), old=await previous(r,c,ctx)
      if (!old && c.kind==='decision_run') preflight(env,ctx.scope,r,c)
      return old
    }),
    snapshot:(ctx:Context)=>access(ctx,async r=>({decision:await snapshot(env,ctx,r)})),
    claimChecker:env.FEATURE_CLAIM_CHECK==='true'?claimChecker:undefined,
  }
}
