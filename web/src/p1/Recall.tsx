import { useState } from 'react'
import type { Controls } from './App'
import type { Memory, Message, Rights } from './types'

type Props = Controls & { excerpt?: Message; selected: string[]; choose: (ids: string[]) => void }
const choices = [
  ['excerpt', '本轮允许摘录我选中的原话'], ['retain', '允许保留我确认的记忆'],
  ['recommend', '允许后续对话主动使用并标出处'], ['cite', '允许本轮引用我选中的条目'],
] as const

function Grants({ snapshot, run, pending }: Props) {
  const [rights, set] = useState<Rights>(snapshot.rights)
  const changed = choices.some(([k]) => rights[k] !== snapshot.rights[k])
  const revoke = choices.some(([k]) => snapshot.rights[k] && !rights[k])
  return <fieldset className="p1-box"><legend>使用范围</legend>
    {choices.map(([key, label]) => <label key={key} className="p1-check">
      <input type="checkbox" checked={rights[key]} onChange={e => set({ ...rights, [key]: e.target.checked })} />{label}</label>)}
    <small>摘录和指定引用只在本轮生效。保存摘录需同时允许保留。</small>
    {revoke && <p role="status">撤回后，已有记忆将不再用于后续对话。重新授权不会自动恢复。</p>}
    <button className="p1-primary" disabled={!changed || pending.some(p => p.kind === 'memory_grant')}
      onClick={() => run('memory_grant', { expectedConsentVersion: snapshot.consentVersion, rights: { ...rights, crossDomain: false } })}>
      {revoke ? '确认撤回并更新' : '保存权限'}</button>
  </fieldset>
}

function Excerpt({ source, old, controls, close }: { source: Message; old?: Memory; controls: Props; close: () => void }) {
  const [quote, setQuote] = useState(source.text)
  const [shared, share] = useState(false)
  const [result, notify] = useState('')
  const { snapshot, command, pending } = controls
  const unique = !!quote.trim() && source.text.includes(quote) && source.text.indexOf(quote) === source.text.lastIndexOf(quote)
  async function save() {
    const body = { messageId: source.id, sourceVersion: source.version, quote, shared,
      expectedConsentVersion: snapshot.consentVersion, ...(old && { oldIds: [old.id] }) }
    const change = await command<{ action: string; reason?: string }>(old ? 'memory_correct' : 'memory_save', body).catch(() => null)
    if (!change) return
    if (change.action === 'NOOP') notify(change.reason === 'duplicate' ? '这条记忆已经存在。' : '未保存，请重新选择一段含义明确的原话。')
    else close()
  }
  return <div className="p1-box">
    {old && <p>将更正「{old.exactSpan.quote}」</p>}
    <label>要摘录的原话<textarea rows={3} value={quote} onChange={e => setQuote(e.target.value)} /></label>
    {!unique && <small>请保留原话中连续、只出现一次的片段。</small>}
    <label className="p1-check"><input type="checkbox" checked={shared} onChange={e => share(e.target.checked)} />
      允许在本人其他个人决策中使用这一条</label>
    {result && <p role="status">{result}</p>}
    <button disabled={!unique || !!pending.length} onClick={save}>{old ? '确认更正' : '确认保存摘录'}</button>
    {old && <button onClick={close}>取消</button>}
  </div>
}

export function Recall(p: Props) {
  const { snapshot, mode, run, selected, choose, openChat, excerpt } = p
  const { memories, messages, features, boundaries, consentVersion, rights } = snapshot
  const [sourceId, pick] = useState(excerpt?.id)
  const [correction, correct] = useState<string>()
  const [remove, deleting] = useState<string>()
  const [range, scope] = useState('original')
  const old = memories.find(m => m.id === correction)
  const source = messages.find(m => m.id === sourceId)
  const write = mode === 'normal'
  const canSave = features.memory && rights.excerpt && rights.retain
  return <div className="p1-panel">
    <h1>我记住了什么</h1>
    {!!boundaries.length && <section><h2>对话边界</h2>{boundaries.map(b =>
      <div className="p1-line" key={b.targetObjectKey}><q>{b.quote}</q>
        {write && <button onClick={() => run('revoke_ledger', { targetObjectKey: b.targetObjectKey,
          targetRevision: b.targetRevision, action: b.action })}>{b.action === 'relock' ? '恢复拒谈' : '撤销这条记录'}</button>}
      </div>)}</section>}
    {!features.memory && <p>{snapshot.version ? '记忆功能暂未开启。' : '发出第一条消息后，可以查看这个事项的可用权限。'}</p>}
    {write && features.memory && <Grants key={consentVersion} {...p} />}
    <section><h2>已确认的记忆</h2>
      {!memories.length && <p>目前没有可查看的记忆。</p>}
      {memories.map(item => <div key={item.id} className="p1-box">
        <p><q>{item.exactSpan.quote}</q></p>
        <small>{item.shared ? '本人事项间共享' : '仅此事项'}{item.endUncertain && ' · 有效期待确认'}
          {!!item.conflicts?.length && ' · 存在不同说法，请复核'}</small>
        {write && features.memory && <div className="p1-tools">
          {rights.cite && <label className="p1-check"><input type="checkbox" checked={selected.includes(item.id)}
            disabled={selected.length >= 3 && !selected.includes(item.id)}
            onChange={e => choose(e.target.checked ? [...selected, item.id] : selected.filter(id => id !== item.id))} />本轮引用</label>}
          {item.scope.matterId === snapshot.matterId && <>
            <button onClick={() => { correct(item.id); pick(messages.at(-1)?.id) }}>从原话更正</button>
            <button onClick={() => { deleting(item.id); scope('original') }}>删除</button>
          </>}
        </div>}
        {remove === item.id && write && <div>
          <label>删除范围<select value={range} onChange={e => scope(e.target.value)}>
            <option value="original">原件</option><option value="copies">副本</option><option value="all">原件和所有副本</option>
          </select></label>
          <button onClick={() => run('memory_delete', { id: item.id, range, expectedConsentVersion: consentVersion },
            () => { deleting(undefined); choose([]) })}>确认删除</button>
          <button onClick={() => deleting(undefined)}>取消</button>
        </div>}
      </div>)}
      {!!selected.length && <button onClick={() => openChat()}>回到对话，使用所选记忆</button>}
    </section>
    {write && features.memory && !!messages.length && <section>
      <h2>{old ? '用新的原话更正' : '从对话摘录'}</h2>
      {!canSave && <p>请先允许本轮摘录和保留。</p>}
      <label>选择原话<select value={source?.id ?? ''} onChange={e => pick(e.target.value)}>
        <option value="">请选择</option>
        {messages.map((m, i) => <option key={m.id} value={m.id}>{i + 1}. {m.text.slice(0, 48)}</option>)}
      </select></label>
      {canSave && source && (!correction || old) && <Excerpt key={[source.id, source.version, correction, consentVersion].join('.')}
        source={source} old={old} controls={p} close={() => { pick(undefined); correct(undefined) }} />}
    </section>}
  </div>
}

export function Materials({ snapshot, mode, run, pending }: Controls) {
  const [text, set] = useState('')
  const [remove, deleting] = useState<string>()
  const enabled = snapshot.features.retrieval && mode === 'normal'
  return <div className="p1-panel"><h1>本人材料</h1>
    {enabled && <div className="p1-box">
      <label>粘贴材料<textarea rows={5} value={text} onChange={e => set(e.target.value)} /></label>
      <small>提交即允许在这个事项内检索材料。请只提供有权使用的内容。</small>
      <button className="p1-primary" disabled={!text.trim() || !!pending.length}
        onClick={() => run('material_add', { text }, () => set(''))}>允许读取并添加</button>
    </div>}
    {snapshot.materials.map(({ id, version }, i) => <div key={id} className="p1-line">
      <span>材料 {i + 1} · 版本 {version}</span>
      {mode === 'normal' && <div>
        <button onClick={() => run('material_revoke', { id })}>撤销读取</button>
        {remove === id ? <>
          <button onClick={() => run('material_delete', { id }, () => deleting(undefined))}>确认删除</button>
          <button onClick={() => deleting(undefined)}>取消</button>
        </> : <button onClick={() => deleting(id)}>删除材料</button>}
      </div>}
    </div>)}
  </div>
}
