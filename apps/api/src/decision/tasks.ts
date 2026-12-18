import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import {
  costMicroCny, delegateReadOnly, modelCircuit, sameScope, taskGuard,
  type Expert, type RunProfile, type RunRecord, type Scope, type TaskVersionPin,
} from '@prism/agent-core'
import { digest } from '@prism/agent-core/run-store'
import type { DecisionCommand, DecisionReceipt, Job, Plan, Research, Source } from '@prism/contracts/decision'
import { mysqlRunStore, withDecision, type DecisionRecord, type DecisionRepository } from '@prism/db'
import {
  changes, experiment, expertProtocol, gate, profile, requireState, research, review, version,
  type Output, type Role,
} from '@prism/decision'
import { readMaterial } from '../adapters/materials.ts'
import { offlineModel } from './model.ts'
import { withResearch } from './research.ts'
import type { CommandContext, Options } from './types.ts'

const clock = {now:Date.now,sleep:(ms:number,signal:AbortSignal)=>delay(ms,undefined,{signal})}
const price = {version:'local-1',period:'fake',miss:100,hit:2,output:400}
const worst = costMicroCny(price,{inputMissTokens:8000,inputHitTokens:0,outputTokens:2000})
const modelId = 'local-decision'
const billing = {provider:'fake',billingAccountRef:'local'}
const labels:Record<Role,string> = {
  profile:'生成五层剖面',review:'独立反方审查',research:'核对已授权原文',
  experiment:'解释冻结试算',changes:'解释两版差异',
}
const lease=20_000
const target = ({scope,runId,version}:RunRecord)=>({scope,runId,expectedVersion:version})
const pinOf = (run:RunRecord):TaskVersionPin|undefined=>{
  const raw = run.notes.find(n=>n.callId==='task-pin')
  if (raw) return JSON.parse(raw.text)
}
export function ownsTask(run:RunRecord) {
  return run.extension===true || pinOf(run)?.capabilityVersion===version
}
function pin(roles:Role[],tier:Plan['tier'],approvedCostLimit:number):TaskVersionPin {
  const base:Omit<TaskVersionPin,'protocolHash'> = {v:2,extension:true,archiveFormat:1,promptVersion:'task-2',capabilityVersion:version,tier,approvedCostLimit,
    toolsDigest:expertProtocol,toolsVersion:1,modelId,effort:'high',pricingVersion:price.version,
    readTools:roles.includes('research')?['search','read_source']:[]} as const
  return {...base,protocolHash:digest([base,roles,roles.map(r=>labels[r])])}
}
function rolesFor(purpose:Job['purpose'],withSearch:boolean):Role[] {
  if (purpose==='profile') return withSearch?['research','profile','review']:['profile','review']
  return [purpose]
}
export function enabled(env:NodeJS.ProcessEnv) {
  return env.FEATURE_DECISIONS==='true' && (env.MODEL_MODE ?? 'fake')==='fake' && (env.ZHIHU_MODE ?? 'fake')==='fake'
}
function requireFeature(env:NodeJS.ProcessEnv,read:boolean) {
  if (!enabled(env) || env.FEATURE_TASK_MODE!=='true' || read && env.FEATURE_RETRIEVAL_CHAT!=='true')
    throw Object.assign(new Error('disabled'),{statusCode:503})
}
export function jobView(run:RunRecord,job:NonNullable<DecisionRecord['job']>):Job {
  const {runId,version:runVersion,budget,step}=run
  const status = run.status==='failed' || run.status==='done' && job.missing.length ? 'partial':run.status
  const missing = new Set(job.missing)
  if (status==='partial' && !missing.size) missing.add('本次任务未完成，可核对已有结果后重新发起')
  if (status==='cancelled') missing.add('已停止后续调用，未完成部分须重新批准')
  if (budget.money.pending>0) missing.add('有调用费用待核')
  return {runId,runVersion,steps:step-1,status,purpose:job.purpose,budget:budget.money,missing:[...missing]}
}

type Start = Extract<DecisionCommand,{kind:'decision_run'|'decision_resume'}>
export interface Work {
  run:RunRecord, roles:Role[], approval?:Research, pause?:boolean
}
// 尝试限流前先挡掉未满足的前置条件；新任务落库时在本人锁内重验。
export function preflight(env:NodeJS.ProcessEnv,scope:Scope,repo:DecisionRepository,c:Extract<Start,{kind:'decision_run'}>) {
  const s=requireState(repo.state)
  const status=gate(scope,requireState(s.config),repo.latest)
  requireState(repo.version===c.expectedVersion && !status.stale)
  const approval='research' in c ? c.research:undefined
  requireFeature(env,!!approval)
  if (c.purpose==='profile') requireState(status.ready)
  if (c.purpose==='experiment') requireState(s.scenarios.some(x=>x.id===c.scenarioId && !x.readOnly && x.result.some(r=>r.lines.length)))
  if (c.purpose==='changes') requireState(s.comparison?.id===c.comparisonId && s.comparison.diffs.length)
  return approval
}

export async function start(env:NodeJS.ProcessEnv,scope:Scope,repo:DecisionRepository,s:DecisionRecord,c:Start):Promise<Work> {
  if (c.kind==='decision_resume') {
    const status = gate(scope,requireState(s.config),repo.latest)
    const job=requireState(s.job)
    const run=await repo.runs.get(scope,c.runId)
    const roles=rolesFor(job.purpose,run.plan.length===3)
    requireFeature(env,roles.includes('research'))
    const profile=run.budget.profile
    if (profile.mode!=='task' || job.purpose!=='profile' || job.runId!==c.runId || !s.board || !status.ready ||
      run.status!=='paused' || run.step!==roles.length || run.version!==c.runVersion ||
      digest(pinOf(run) ?? null)!==digest(pin(roles,profile.tier,run.budget.money.limit)) ||
      digest(run.plan)!==digest(roles.map(r=>labels[r]))) throw new Error('conflict')
    job.requestId=c.requestId
    return {run:await repo.runs.resume(target(run),c.requestId,randomUUID(),lease),roles}
  }
  const approval=preflight(env,scope,repo,c)
  if (approval) for (const {id,version} of approval.materials) {
    if (!await repo.read(tx=>readMaterial(tx,scope,id,version))) throw new Error('permission')
  }
  const roles = rolesFor(c.purpose,!!approval)
  const profile={mode:'task',tier:c.tier,funding:c.funding} as RunProfile
  const created=await repo.runs.create({scope,profile,matterVersion:repo.version,grantVersion:repo.grantVersion,
    origin:{kind:'user',requestId:c.requestId},plan:roles.map(r=>labels[r]),taskPin:pin(roles,c.tier,c.approvedCostLimit)})
  const run = await repo.runs.claim(target(created),randomUUID(),lease)
  const targetId=c.purpose==='changes'?c.comparisonId:c.purpose==='experiment'?c.scenarioId:undefined
  s.job={runId:run.runId,purpose:c.purpose,requestId:c.requestId,targetId,missing:[]}
  if (c.purpose==='changes') {
    const comp=requireState(s.comparison)
    comp.authorized=true
    comp.runId=run.runId
    for (const d of comp.diffs) {delete d.suggestion;delete d.reason}
  }
  return {run,roles,approval,pause:c.purpose==='profile' && c.pauseBeforeReview}
}

async function accepted(repo:DecisionRepository,run:RunRecord) {
  await repo.writable()
  const s = requireState(repo.state)
  const current = await repo.runs.get(run.scope,run.runId)
  if (s.job?.runId!==run.runId || current.status!=='running' || run.version!==current.version ||
      run.matterVersion!==repo.version || run.grantVersion!==repo.grantVersion || !ownsTask(current))
    throw new Error('stale_authority')
  return s
}
function apply(s:DecisionRecord,run:RunRecord,value:Output) {
  const job = requireState(s.job)
  switch (value.kind) {
    case 'research':
      // 新调研只替换用过上一组材料的剖面。纯本人问答的剖面与本次授权无关。
      if (s.boardGrant!==undefined && s.board?.runId!==run.runId) {
        delete s.board
        delete s.boardGrant
      }
      s.researchGrant=run.grantVersion
      s.research=value.sources.map(({quote,...src})=>{
        if (src.status!=='original') job.missing.push(src.reason ?? '缺少原文')
        if (src.status==='original' && src.provider!=='personal') return {...src,relation:undefined,status:'expired',reason:'临时网页原文已过期'}
        return src
      })
      break
    case 'profile':
    case 'review':
      s.board=value.board
      if (value.kind==='profile') {
        if (s.research?.some(x=>x.runId===run.runId && (x.status==='original' || x.status==='expired'))) s.boardGrant=run.grantVersion
        else delete s.boardGrant
      }
      if (value.kind==='review') job.missing.push(...value.board.missing)
      break
    case 'experiment': {
      const scenario=requireState(s.scenarios.find(f=>f.id===job.targetId && !f.readOnly))
      scenario.runId=run.runId
      scenario.explanation=value.items
      break
    }
    case 'changes': {
      const comp=requireState(s.comparison)
      requireState(comp.authorized && comp.runId===run.runId && comp.id===job.targetId)
      for (const d of value.items) Object.assign(requireState(comp.diffs.find(x=>x.id===d.id)),d)
      break
    }
  }
}
function describe(code:string) {
  if (['team','user','run','calls','actions'].includes(code)) return '可用额度不足'
  if (['timeout','time','unknown','missing_receipt'].includes(code)) return '调用超时或费用未确认'
  if (code==='input') return '输入过长，请缩短后重试'
  if (code==='invalid_result') return '返回结果未通过依据或格式检查'
  if (code==='rate_limited') return '当前请求过多，请稍后重试'
  return '本次调用未完成'
}

export function tasks(env:NodeJS.ProcessEnv,options:Options) {
  const active=new Map<string,{scope:Scope,controller:AbortController}>()
  const circuit=modelCircuit(clock)
  function abort(scope?:Scope) {
    for (const r of active.values()) if (!scope || sameScope(scope,r.scope)) r.controller.abort()
  }
  const stop=(id:string)=>active.get(id)?.controller.abort()
  async function execute(ctx:CommandContext,work:Work,out:DecisionReceipt) {
    const {scope,db,session}=ctx, {approval,roles}=work, {requestId}=out
    const controller=new AbortController(), signal=AbortSignal.any([ctx.signal,controller.signal])
    let run=work.run, sources:Source[]|undefined, blocked:unknown
    const reserve:CommandContext['reserve']=async input=>{
      try { return await ctx.reserve(input) }
      catch (error) {
        const status=(error as {statusCode?:number})?.statusCode
        if (status===429 || status===503) blocked=error
        throw error
      }
    }
    const expiry=new Map<string,number>()
    function available() {
      return sources?.map((x):Source=>{
        if (x.provider==='personal' || x.status!=='original' || (expiry.get(x.id) ?? 0)>Date.now()) return x
        return {id:x.id,provider:x.provider,version:x.version,runId:x.runId,status:'expired',reason:'网页授权已过期'}
      })
    }
    const {runId}=run
    const runs=mysqlRunStore(db,session)
    function check() {
      signal.throwIfAborted()
      requireFeature(env,roles.includes('research'))
    }
    async function current() {
      check()
      await withDecision(db,session,scope,options,r=>accepted(r,run))
      check()
    }
    async function delegate(expert:Expert<Output>,verify?:()=>void) {
      const role=roles[run.step-1]
      requireState(role===expert.role)
      check()
      const release=await reserve({scope,runId,profile:run.budget.profile,signal,step:run.step,attempt:1})
      try {
        const result=await delegateReadOnly({
          run,expert,model:offlineModel(role,options),signal,billing,modelId,pauseBeforeNext:role==='profile' && work.pause,
          ports:{runs,pricing:{quote:()=>price},clock,circuit,trace:{emit(){}}},
          async current(){await current();verify?.()},
          commit:(proof,value)=>withDecision(db,session,scope,options,async repo=>{
            const s=await accepted(repo,run)
            check()
            verify?.()
            const done=await repo.runs.finishAttempt(proof)
            if (done.advanced && done.run) {
              apply(s,run,value)
              await repo.save(s)
              if (done.run.status!=='running') await repo.resolve({...out,status:jobView(done.run,requireState(s.job)).status})
            }
            return done
          }),
        })
        if (!result.ok) throw new Error(result.code)
        run=result.run
        if (result.value.kind==='research') sources=result.value.sources
      } finally { release() }
    }
    let failure=''
    active.set(runId,{controller,scope})
    try {
      while (run.status==='running') {
        const role=roles[run.step-1]
        const {s,claim}=await withDecision(db,session,scope,options,async repo=>({s:await accepted(repo,run),claim:repo.latest?.text}))
        check()
        ctx.publish({type:'decision_progress',runId,requestId,step:run.step,stage:labels[role]})
        switch (role) {
          case 'research': {
            const approved=requireState(approval)
            await withResearch({ctx:{...ctx,reserve},signal,run,runs,current,providers:options.providers,approval:approved,keep:worst*roles.length},
              (read,verify)=>{
                if (blocked && !read.some(x=>x.original)) throw blocked
                for (const x of read) if (x.expiresAt) expiry.set(x.source.id,x.expiresAt)
                return delegate(research(approved.query,read),verify)
              })
            break
          }
          case 'profile': await delegate(profile(requireState(s.config),runId,requireState(claim),available() ?? [])); break
          case 'review': await delegate(review(requireState(s.config),requireState(s.board))); break
          case 'experiment': await delegate(experiment(requireState(s.scenarios.find(x=>x.id===s.job?.targetId)))); break
          case 'changes': await delegate(changes(requireState(s.comparison).diffs)); break
          default: throw new Error('invalid_step')
        }
      }
    } catch (e) { failure=e instanceof Error?e.message:'failed' }
    finally { active.delete(runId) }
    const {receipt,empty}=await withDecision(db,session,scope,options,async repo=>{
      const current=await repo.runs.get(scope,runId)
      const s=repo.state
      const attached=s?.job?.runId===runId && current.matterVersion===repo.version && current.grantVersion===repo.grantVersion
      let final=current
      if (current.status==='running' && current.version===run.version) {
        if (!attached || signal.aborted) final=await repo.runs.cancel(target(current))
        else {
          final=await repo.runs.finish(taskGuard(run),'failed',{callId:'partial',text:describe(failure)})
          s.job!.missing.push(...current.plan.slice(current.step-1).map(label=>label+'未完成'),describe(failure))
          await repo.save(s)
        }
      }
      const status=final.status==='cancelled'?'cancelled':attached?jobView(final,s.job!).status:'stale'
      const receipt:DecisionReceipt={...out,status}
      await repo.resolve(receipt)
      if (attached && !signal.aborted && sources && enabled(env) && env.FEATURE_RETRIEVAL_CHAT==='true') receipt.sources=available()
      return {receipt,empty:!final.budget.calls && !final.budget.actions}
    })
    ctx.publish({type:'decision_result',runId,requestId,status:receipt.status})
    if (empty && blocked) throw blocked
    return receipt
  }
  return {execute,stop,abort}
}
