import type { ComponentType, ReactNode, Ref } from 'react'
import type { OfflineReason, PlanReview, RuleMatter } from '../domain/types'
import type { Command } from '../api/client'
import { LabResultExplanation } from '../ui/explanations'
import '../ui/labActions.css'
import '../ui/labSummary.css'

type ReadingContext = {
  changedVariable?: string | null
  reasons: OfflineReason[]
}

type LabReadingProps = ReadingContext & {
  topic: string
  plans: PlanReview[]
  active: PlanReview
  graphic: ReactNode
  icon: ComponentType<{ name: string; size: number }>
  compareRef?: Ref<HTMLButtonElement>
  select: (id: string) => void
  adjust: () => void
  suggestionCount: number
  savingValues: boolean
  compare: () => void
  inspect: () => void
  explore: () => void
  assistant: () => void
  judge: () => void
  notice?: string
  matter: Pick<RuleMatter, 'id' | 'seq' | 'messages' | 'clues' | 'conditions' | 'facts'>
  run: (command: Command, expectedRevision?: number) => Promise<unknown>
}

function labReadingReason(plan: PlanReview, changedVariable: string | null | undefined, sources: OfflineReason[]) {
  const affected = changedVariable && plan.reasons.find(reason => {
    if (reason.id === changedVariable) return true
    const source = sources.find(item => item.id === reason.id)
    return (source?.check === 'weeks' && changedVariable.startsWith('metric/')) ||
      source?.links.some(link => link.condition === changedVariable)
  })
  const reason = affected || plan.unmet[0] || plan.uncertain[0] || plan.satisfied[0]
  if (!reason) return '这条路径还缺少可核实的理由。'
  if (reason.basis === '按输入计算') return reason.text
  const state = { yes: '成立', no: '未满足', unknown: '待核实' }[reason.state]
  const basis = reason.basis === state ? '' : reason.basis
  const context = [basis, reason.context].filter(Boolean).join('，')
  return state + ' · ' + reason.text + (context ? '（' + context + '）' : '')
}

function enterLab(heading: HTMLHeadingElement | null) {
  if (!heading?.getClientRects().length) return
  heading.focus({ preventScroll: true })
  window.scrollTo({ top: 0, behavior: 'instant' })
}

export function LabReading({
  topic, plans, active, graphic, icon: Icon, compareRef, select, adjust, suggestionCount, savingValues,
  compare, inspect, explore, assistant, judge, notice, changedVariable, reasons, matter, run,
}: LabReadingProps) {
  const letter = (index: number) => String.fromCharCode(65 + index)
  const current = letter(plans.indexOf(active))
  return <div className="lab-reading">
    <header className="lab-reading-head">
      <div><h1 id="v2-lab-title" ref={enterLab} tabIndex={-1}>认知岔路实验室</h1>
        <p>在可控条件下，检查每条路的理由是否成立</p></div>
      <button type="button" className="lab-text-action" onClick={explore}><span aria-hidden="true">←</span> 返回认知勘探补充线索</button>
    </header>
    <div className="lab-reading-spread">
      <section className="lab-reading-choices" aria-labelledby="lab-reading-topic">
        <p className="lab-reading-label">当前事项</p>
        <h2 id="lab-reading-topic">{topic}</h2>
        <div className="lab-route-index" role="group" aria-label="选择实验路径">
          {plans.map(({ route }, index) => <button type="button" key={route.id} data-route={route.id}
            aria-pressed={active.route.id === route.id} onClick={() => select(route.id)}>
            <span className="lab-route-letter" aria-label={'路线 ' + letter(index)}>{letter(index)}</span>
            <span>{route.text}</span>
          </button>)}
        </div>
        <div className="lab-reading-tools">
          <button type="button" className="lab-text-action" ref={compareRef} onClick={compare}>查看情景对比</button>
        </div>
        {suggestionCount > 0 && <button type="button" className="lab-text-action lab-suggestion-hint" onClick={adjust}>
          对话里提到的 {suggestionCount} 个条件可以一键加入 <span aria-hidden="true">→</span></button>}
      </section>
      <section className="lab-reading-plate" aria-label="当前决策路径与推演">
        <div className="lab-reading-map">{graphic}</div>
        <div className="lab-reading-result">
          <span className="lab-result-letter" aria-hidden="true">{current}</span>
          <div className="lab-result-copy" role="status" aria-atomic="true">
            <strong><span className="sr-only">路线 {current}，</span>{active.feasibility}</strong>
            <p>{notice || labReadingReason(active, changedVariable, reasons)}</p>
          </div>
          <div className="lab-result-actions">
            <button type="button" className="lab-text-action" aria-haspopup="dialog" onClick={inspect}>查看依据 <span aria-hidden="true">↗</span></button>
            <LabResultExplanation matter={matter} plan={active} run={run} disabled={savingValues} />
          </div>
        </div>
      </section>
    </div>
    <footer className="lab-reading-foot">
      <p>结果按本次设定的条件推演，实际情况仍需核实。</p>
      <div><button type="button" className="lab-text-action" onClick={assistant}>打开勘探助手</button>
        <button type="button" className="lab-text-action" onClick={judge}><Icon name="pen" size={15}/>形成我的判断</button></div>
    </footer>
  </div>
}

export function LabLiveResults({ plans, reasons, changedVariable }: ReadingContext & { plans: PlanReview[] }) {
  return <section className="lab-live-results" aria-label="各路径的实时推演" aria-live="polite" aria-atomic="true">
    <h3>当前条件下</h3>
    {plans.map((plan, index) => <div key={plan.route.id}>
      <span aria-label={'路线 ' + String.fromCharCode(65 + index)}>{String.fromCharCode(65 + index)}</span>
      <p><strong>{plan.route.text}</strong>{plan.feasibility}
        <small>{labReadingReason(plan, changedVariable, reasons)}</small></p>
    </div>)}
  </section>
}
