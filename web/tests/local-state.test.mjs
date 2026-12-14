import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { createServer } from 'vite'

const vite = await createServer({ root: fileURLToPath(new URL('../', import.meta.url)),
  configFile: false, server: { middlewareMode: true, hmr: false, ws: false, watch: null } })
after(() => vite.close())
const { localClient: api, STORE, PENDING } = await vite.ssrLoadModule('/src/api/local.ts')
const { V2ProfileBackupData: backup, V2ProfileBackupImport: decode } = await vite.ssrLoadModule('/src/v2/profileState.ts')
beforeEach(() => {
  const store = new Map()
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: k => store.get(k) ?? null, setItem: (k,v) => store.set(k,v), removeItem: k => store.delete(k),
  } })
})

const start = async topic => (await api.execute({type:'start', topic, scenario:'research'}, null)).created

test('回到前面的题目改答：原位更新，后续回答保留，rethink 重排当前提问', async () => {
  const id = await start('线下改答验收')
  // 首问完成，随后连续三答
  const answers = ['第一轮：课程不错', '第二轮：更想保研', '第三轮：家里支持']
  // 本地演示的逐字输出由活跃订阅驱动：挂一条后台订阅，轮询只读状态。
  const stop = new AbortController()
  let frames = 0
  const driven = (async () => {
    for await (const frame of api.watch(id, undefined, stop.signal)) { frames++; if (frame.type === 'gone') break }
  })().catch(error => { if (!stop.signal.aborted) throw error })
  try {
  const waitPrompt = async () => {
    for (let tick = 0; tick < 200; tick++) {
      const matter = (await api.read()).state.matters.find(row => row.id === id)
      const latest = matter.messages.at(-1)
      if (latest.role === 'ai' && latest.done && ['question', 'limit', 'complete'].includes(latest.kind)) return latest
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    throw Error('本地演示没有等到下一个提示')
  }
  let question = await waitPrompt()
  for (const text of answers) {
    if (question.kind !== 'question') break
    await api.execute({ type: 'answer', slot: question.slot, question: question.text, text, skip: false }, id)
    question = await waitPrompt()
  }
  // 三答之后清单可能已齐（提示变为 complete），至少拿到三条已提交的回答即可改答。
  const read = () => api.read().then(({ state }) => state.matters.find(row => row.id === id))
  // 第 2 题改答
  let matter = await read()
  const second = matter.messages.find(x => x.role === 'user' && x.text === answers[1])
  const third = matter.messages.find(x => x.role === 'user' && x.text === answers[2])
  await assert.rejects(api.execute({ type: 'reviseAnswer', target: matter.messages[0].id, text: '改主张' }, id), /改写原始主张/)
  await api.execute({ type: 'reviseAnswer', target: second.id, text: '第二轮改：推免资格够', skip: false }, id)
  matter = await read()
  assert.equal(matter.messages.find(x => x.id === second.id).text, '第二轮改：推免资格够')
  assert.equal(matter.messages.find(x => x.id === third.id).text, answers[2], '后续回答保留')
  assert.equal(matter.dialogue[1].answer, '第二轮改：推免资格够')
  assert.equal(matter.dialogue[2].answer, answers[2])
  assert.ok(matter.messages.some(x => x.kind === 'note' && x.text.includes('回答已更新')), '改答后给出说明，提示保持有效')
  // rethink：离线演示按当前清单重新整理一次提示
  await api.execute({ type: 'rethink' }, id)
  assert.ok((await read()).messages.some(x => x.role === 'ai' && x.done && ['question', 'limit', 'complete'].includes(x.kind)))
  } finally {
    stop.abort()
    await driven
  }
})

test('the React demo saves evidence comparisons alongside the existing review', async () => {
  const topic = '先做小范围验证'
  const id = await start(topic)
  const claim = { topic, fields: {} }
  await api.execute({ type: 'geoAnnotate', key: 'decision-review', review: { claim } }, id)
  const comparison = { personal: '', status: '尚未确认', relation: '支持', target: 'claim',
    difference: '', basis: JSON.stringify([topic, claim, null]) }
  const comparisons = { m1: comparison }
  await api.execute({ type: 'geoAnnotate', key: 'decision-review', review: { comparisons } }, id)
  const { state } = await api.read()
  assert.deepEqual(state.matters.find(row => row.id === id).geoV2.annotations['decision-review'].review,
    { claim, comparisons })
})

test('a custom offline topic receives an open question tied to the current decision', async () => {
  const topic = '养猫还是养狗'
  const id = await start(topic)
  let question
  for await (const frame of api.watch(id, undefined, AbortSignal.timeout(8000))) {
    if (frame.type === 'message' && frame.message.kind === 'question' && frame.message.done) {
      question = frame.message
      break
    }
  }
  assert.equal(question?.text, '关于「养猫还是养狗」，你正在比较哪些选项？')
  assert.equal(question?.slot, 'routes')
  assert.equal(question?.options, undefined)
  for (const [slot, text] of [['routes', '养猫／养狗'], ['reason', '想要陪伴'], ['limit', '不确定']]) {
    const { state } = await api.execute({ type: 'answer', slot, question: question.text, text, skip: false }, id)
    question = state.matters.find(matter => matter.id === id).messages.at(-1)
  }
  assert.equal(question.kind, 'question')
  assert.equal(question.slot, 'reason')
  assert.equal(question.options, undefined)
})

const judgment = {stance:'先核实条件', reasons:[{id:'r', text:'理由'}], conditions:[], confidence:'一般', next:''}
const save = async id => (await api.execute({type:'save', judgment}, id)).state.versions[0]
const age = (id, draft) => {
  const state = JSON.parse(localStorage.getItem(STORE))
  Object.assign(state.matters.find(m => m.id === id), {updated:Date.now() - 8 * 86400000, draft})
  localStorage.setItem(STORE, JSON.stringify(state))
}

test('saved matters survive edits, decline, legacy draft flags and expiry until their last version is deleted', async () => {
  const id = await start('判断')
  const v1 = await save(id)
  const v2 = await save(id)
  for (const command of [{type: 'editClaim', changeType: 'wording', text:'修订后的题目'}, {type:'decline'}]) {
    const {state} = await api.execute(command, id)
    assert.equal(state.matters[0].draft, false)
  }
  age(id, true)
  assert.equal((await api.read()).state.matters[0].draft, false)
  await assert.rejects(api.execute({type:'deleteDraft', id}, null))
  await api.execute({type:'deleteVersion', id:v2.id}, null)
  assert.equal((await api.read()).state.matters[0].draft, false)
  const now = Date.now()
  await api.execute({type:'deleteVersion', id:v1.id}, null)
  const [draft] = (await api.read()).state.matters
  assert.ok(draft.draft && draft.updated >= now)
  await api.execute({type:'deleteDraft', id}, null)
  assert.equal((await api.read()).state.matters.length, 0)
})

test('reflections require a saved version of the specified matter and follow its deletion', async () => {
  const a = await start('甲')
  const b = await start('乙')
  const a1 = await save(a)
  const a2 = await save(a)
  const b1 = await save(b)
  const reflect = (matter, version) => api.execute({type:'profileReflect', matter, version, text:'反思'}, null)
  await assert.rejects(reflect(a, null))
  await assert.rejects(reflect(a, b1.id))
  for (const v of [a1, a2, b1]) await reflect(v.matter, v.id)
  await api.execute({type:'deleteVersion', id:a1.id}, null)
  assert.deepEqual((await api.read()).state.reflections.map(r => r.version).sort(), [a2.id,b1.id].sort())
  await api.execute({type:'deleteSeries', id:a}, null)
  assert.deepEqual((await api.read()).state.reflections.map(r => r.version), [b1.id])
})

test('deleting, expiring and clearing matters remove pending explanation text from storage and backups', async () => {
  const draft = async topic => {
    const id = await start(topic)
    await api.execute({type:'assist', mode:'ask', place:'board', text:'解释一下'}, id)
    return id
  }
  const keep = await draft('保留的正文')
  const remove = await draft('主动删除的正文')
  assert.match(localStorage.getItem(PENDING), /主动删除的正文/)
  await api.execute({type:'deleteDraft', id:remove}, null)
  await assert.rejects(start('到期的正文'), /免费体验已用完/)
  const { saveDemoModel } = await vite.ssrLoadModule('/src/api/modelSettings.ts')
  await saveDemoModel({ requestId: crypto.randomUUID(), revision: 0,
    config: { protocol: 'chat', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', key: 'offline-fixture-key' } }, 2)
  await draft('到期的正文').then(id => age(id, true))
  const {state} = await api.read()
  assert.ok(state.matters.some(m => m.id === keep))
  assert.doesNotMatch(localStorage.getItem(PENDING), /主动删除的正文|到期的正文/)
  assert.match(localStorage.getItem(PENDING), /保留的正文/)
  assert.doesNotMatch(JSON.stringify(await backup()), /主动删除的正文|到期的正文/)
  await api.execute({type:'profileClear'}, null)
  assert.equal(localStorage.getItem(PENDING), null)
})

test('repeating an already verified fact preserves its correction and undo history', async () => {
  const id = await start('核实条件')
  const correct = {type:'correct', condition:'access', value:0}
  await api.execute(correct, id, 1)
  await assert.rejects(api.execute(correct, id, 2), /相同取值/)
  const [first] = (await api.read()).state.matters[0].corrections
  await api.execute({type:'undo', id:first.id}, id, 2)
  assert.equal((await api.read()).state.matters[0].corrections.length, 1)
})

test('revoking a reference unlinks reasons and correction history while retaining the frozen scenario', async () => {
  const id = await start('撤销历史引用')
  const run = (command, revision) => api.execute(command, id, revision)
  const view = await api.read()
  const sample = view.scenarios.research
  const version = view.state.versions[0]
  await run({type:'configure', routes:sample.routes, conditions:sample.conditions})
  const reference = (await run({type:'reference', version:version.id})).state.matters[0].references[0]
  const condition = reference.id + '/' + reference.conditions[0].id
  const matter = (await run({type:'useReference', id:reference.id, condition:reference.conditions[0].id})).state.matters[0]
  await run({type:'reason', id:matter.reasons[0].id, op:'link', condition, value:0})
  await run({type:'correct', condition, value:1}, 1)
  await run({type:'pin'})
  const next = (await run({type:'revoke', id:reference.id})).state.matters[0]
  assert.ok(next.pins[0].refs.includes(reference.id))
  assert.ok(!next.conditions.some(c => c.id === condition))
  assert.ok(!next.reasons.some(r => r.links.some(l => l.condition === condition)))
  assert.ok(!next.corrections.some(c => c.condition === condition))
})

test('board and continueChat enforce readiness at the command boundary', async () => {
  const id = await start('按进度生成')
  await assert.rejects(api.execute({type:'board'}, id))
  await assert.rejects(api.execute({type:'continueChat'}, id))
  const state = JSON.parse(localStorage.getItem(STORE))
  state.matters[0].allowance = state.matters[0].dialogue.length
  localStorage.setItem(STORE, JSON.stringify(state))
  await assert.rejects(api.execute({type:'board'}, id))
  assert.equal((await api.execute({type:'continueChat'}, id)).state.matters[0].allowance, 20)
  const updated = JSON.parse(localStorage.getItem(STORE))
  Object.assign(updated.matters[0], { understanding: 60, understandingEnough: false })
  updated.matters[0].known.routes = '当前方案 / 备选方案'
  localStorage.setItem(STORE, JSON.stringify(updated))
  assert.ok((await api.execute({type:'board'}, id)).state.matters[0].generating)
})

for (const legacy of [false, true]) {
  test('deleting a source version removes its undo notice from other matters and backup; legacy=' + legacy, async () => {
    const source = await start('源事项')
    const recipient = await start('引用方')
    const run = (cmd, revision) => api.execute(cmd, recipient, revision)
    const label = '复审独有条件'
    const saved = await api.execute({type:'save', judgment:{...judgment,conditions:[{id:'c',text:label}]}}, source)
    const version = saved.state.versions.find(v => v.matter === source)
    const {state} = await run({type:'reference', version:version.id})
    const ref = state.matters.find(m => m.id === recipient).references[0]
    await run({type:'useReference', id:ref.id, condition:'c'})
    for (const condition of [ref.id + '/c', 'access']) {
      const next = await run({type:'correct', condition, value:0}, 1)
      const correction = next.state.matters.find(m => m.id === recipient).corrections.at(-1)
      await run({type:'undo', id:correction.id}, 2)
    }
    const old = JSON.parse(localStorage.getItem(STORE))
    const notices = old.matters.find(m => m.id === recipient).audit
    assert.match(notices[0].text, /复审独有条件/)
    const keep = notices[1].text
    if (legacy) {
      for (const row of notices) row.id = crypto.randomUUID()
      notices.push({id:crypto.randomUUID(), text:'已撤销更正 · 旧版孤立正文'})
      localStorage.setItem(STORE, JSON.stringify(old))
    }
    const reply = await api.execute({type:'deleteVersion', id:version.id}, null)
    assert.deepEqual(reply.state.matters.find(m => m.id === recipient).audit.map(a => a.text), [keep])
    assert.doesNotMatch(localStorage.getItem(STORE), /复审独有条件|旧版孤立正文/)
    assert.doesNotMatch(JSON.stringify(await backup()), /复审独有条件|旧版孤立正文/)
  })
}

test('backup filters orphaned text before any store cleanup and preserves live explanations', async () => {
  const id = await start('有效解释')
  await api.execute({type:'assist',mode:'ask',place:'lab',text:'继续解释'}, id)
  const active = JSON.parse(localStorage.getItem(PENDING))
  assert.ok(Object.keys(active).length > 0)
  localStorage.setItem(PENDING, JSON.stringify({...active, orphan:'孤立解释正文'}))
  assert.deepEqual({...(await backup()).pending}, active)
})

for (const entry of ['watch', 'export', 'import']) {
  test(entry + ' cleans expired drafts and pending text inside the storage lock before returning', async t => {
    let locked = false
    const descriptor = Object.getOwnPropertyDescriptor(navigator, 'locks')
    Object.defineProperty(navigator, 'locks', {configurable:true,value:{async request(key, work) {
      assert.equal(key, STORE)
      assert.ok(!locked)
      locked = true
      try { return await work() } finally { locked = false }
    }}})
    t.after(() => {
      if (descriptor) Object.defineProperty(navigator, 'locks', descriptor)
      else delete navigator.locks
    })
    const keep = await start('保留的解释')
    await api.execute({type:'assist',mode:'ask',place:'lab',text:'有效'}, keep)
    const id = await start('过期正文')
    await api.execute({type:'assist',mode:'ask',place:'lab',text:'待清理'}, id)
    age(id, true)
    const old = localStorage.getItem(STORE)
    const stock = localStorage
    for (const op of ['getItem','setItem','removeItem']) {
      const fn = stock[op]
      t.mock.method(stock, op, (...args) => {
        assert.ok(locked, op + ' should take the store lock')
        return fn(...args)
      })
    }
    if (entry === 'watch') {
      const iter = api.watch(id, 0, new AbortController().signal)
      assert.equal((await iter.next()).value.type, 'gone')
      await iter.return()
    } else if (entry === 'export') {
      const {data:state} = await backup()
      assert.ok(state.matters.every(m => m.id !== id))
    } else {
      const {state} = decode(old)
      const imported = await api.execute({type:'profileImport',state}, null)
      assert.doesNotMatch(JSON.stringify(imported.state), /过期正文/)
    }
    t.mock.restoreAll()
    assert.doesNotMatch(stock.getItem(STORE), /过期正文/)
    assert.doesNotMatch(stock.getItem(PENDING) ?? '', /过期正文/)
    assert.ok(JSON.parse(stock.getItem(STORE)).matters.some(m => m.id === keep))
    if (entry !== 'import') assert.match(stock.getItem(PENDING), /保留的解释/)
  })
}

test('removing a reference keeps a separate undo notice with the same condition label', async () => {
  const id = await start('同名条件')
  const run = (cmd, revision) => api.execute(cmd, id, revision)
  const {state, scenarios} = await api.read()
  const version = state.versions[0]
  const label = version.conditions[0].text
  const own = {id:'independent',label,values:['成立','不成立'],verified:null}
  await run({type:'configure',routes:scenarios.research.routes,conditions:[own]})
  const ref = (await run({type:'reference',version:version.id})).state.matters[0].references[0]
  await run({type:'useReference',id:ref.id,condition:version.conditions[0].id})
  for (const condition of [own.id, ref.id + '/' + version.conditions[0].id]) {
    const m = (await run({type:'correct',condition,value:0}, 1)).state.matters[0]
    await run({type:'undo',id:m.corrections.at(-1).id}, 2)
  }
  const before = JSON.parse(localStorage.getItem(STORE)).matters[0].audit
  assert.equal(before[0].text,before[1].text)
  const reply = await api.execute({type:'deleteVersion',id:version.id},null)
  assert.deepEqual(reply.state.matters[0].audit,[before[0]])
})

test('topicRevision starts at one, survives reads and only advances on successful claim edits', async () => {
  const id = await start('原主张')
  const current = async () => (await api.read()).state.matters[0].topicRevision
  assert.equal(await current(),1)
  await api.execute({type:'decline'},id)
  await assert.rejects(api.execute({type: 'editClaim', changeType: 'wording', text:' '},id,1))
  assert.equal(await current(),1)
  const edit = {type: 'editClaim', changeType: 'wording', text:'新主张'}
  assert.equal((await api.execute(edit,id,1)).state.matters[0].topicRevision,2)
  await assert.rejects(api.execute({...edit,text:'其他标签页的编辑'},id,1), {status:409,code:'REVISION_CONFLICT'})
  assert.equal(await current(),2)
  await api.execute(edit,id,2)
  assert.equal(await current(),3)
  const previous = JSON.parse(localStorage.getItem(STORE))
  delete previous.localRevisionHighs // Simulate an installation predating both fields.
  delete previous.matters[0].topicRevision
  localStorage.setItem(STORE, JSON.stringify(previous))
  assert.equal(await current(),1)
  assert.equal(JSON.parse(localStorage.getItem(STORE)).matters[0].topicRevision,1)
  const imported = decode(JSON.stringify(previous))
  assert.equal(imported.state.matters[0].topicRevision,1)
  assert.equal((await api.execute({type:'profileImport',state:previous},null)).state.matters[0].topicRevision,2)
  previous.matters[0].topicRevision = 9
  assert.equal(decode(JSON.stringify(previous)).state.matters[0].topicRevision,9)
  previous.matters[0].topicRevision = null
  assert.throws(() => decode(JSON.stringify(previous)))
  await assert.rejects(api.execute({type:'profileImport',state:previous},null))
  assert.equal(await current(),2)
})

test('local node, edit, correct and undo project the current label and ordered options', async () => {
  const id = await start('样本访谈')
  const run = async (command, revision) => (await api.execute(command,id,revision)).state.matters[0]
  const raw = JSON.parse(localStorage.getItem(STORE))
  // Resume board generation just before the first linked node is emitted.
  Object.assign(raw.matters[0],{messages:[],generating:true,cursor:4})
  localStorage.setItem(STORE, JSON.stringify(raw))
  const stream = api.watch(id,raw.matters[0].seq,new AbortController().signal)
  const {value:event} = await stream.next()
  await stream.return()
  assert.equal(event.type,'node')
  const node = event.node
  const options = ['已有招募渠道','尚无招募渠道']
  const check = (n,label,revision) => {
    assert.equal(n.conditionLabel,label)
    assert.deepEqual(n.conditionOptions,options)
    assert.equal(n.conditionRevision,revision)
  }
  check(node,'样本渠道',1)
  const edit = text => run({type:'clue',id:node.id,op:'edit',text})
  let m = await edit('先核实样本')
  check(m.clues[0],'先核实样本',1)
  assert.equal(m.conditions.length,0)
  m = await run({type:'correct',condition:node.condition,value:1}, 1)
  check(m.clues[0],'先核实样本',2)
  assert.equal(m.facts[node.condition].label,'先核实样本')
  const scene = (await api.read()).scenarios.research
  await run({type:'configure',routes:scene.routes,conditions:[{...scene.conditions[0],label:'先核实样本'}]})
  m = await edit('最新样本条件')
  assert.equal(m.facts[node.condition].label,'最新样本条件')
  assert.equal(m.conditions[0].label,'最新样本条件')
  m = await run({type:'undo',id:m.corrections[0].id}, 2)
  check(m.clues[0],'最新样本条件',3)
  assert.equal(m.conditions[0].revision,m.clues[0].conditionRevision)
  assert.equal(m.facts[node.condition],undefined)

  // An older backup may only hold the source data on its lab condition.
  const old = JSON.parse(localStorage.getItem(STORE))
  const oldNode = old.matters[0].clues[0]
  for (const k of ['conditionLabel','conditionOptions','conditionRevision']) delete oldNode[k]
  old.matters[0].conditions[0].values = ['线上访问','到场访谈']
  const restored = await run({type:'profileImport',state:decode(JSON.stringify(old)).state})
  assert.equal(restored.clues[0].conditionLabel,'最新样本条件')
  assert.deepEqual(restored.clues[0].conditionOptions,['线上访问','到场访谈'])
  assert.equal(restored.clues[0].conditionRevision,4)
  assert.equal(restored.conditions[0].revision,4)
})

test('correct and undo compare the condition revision inside the transaction', async () => {
  const id = await start('并发事实')
  const {research} = (await api.read()).scenarios
  const config = {type:'configure', routes:research.routes, conditions:research.conditions}
  const first = (await api.execute(config,id)).state.matters[0].conditions[0]
  assert.equal(first.revision,1)
  const correct = (value, revision) => api.execute({type:'correct',condition:first.id,value},id,revision)
  await assert.rejects(correct(0), {status:400})
  await correct(0,1)
  const {state} = await correct(1,2)
  const undo = revision => api.execute({type:'undo',id:state.matters[0].corrections.at(-1).id},id,revision)
  const conflict = currentRevision => ({status:409,code:'REVISION_CONFLICT',details:{currentRevision}})
  const before = localStorage.getItem(STORE)
  await assert.rejects(correct(0,2), conflict(3))
  await assert.rejects(correct(1,2), conflict(3))
  await assert.rejects(undo(2), conflict(3))
  await assert.rejects(undo(), {status:400})
  assert.equal(localStorage.getItem(STORE),before)
  const restored = (await undo(3)).state.matters[0]
  assert.equal(restored.conditions[0].revision,4)
  assert.equal(restored.facts[first.id].verified,0)
  await assert.rejects(undo(3), conflict(4))
  const reconfigured = (await api.execute(config,id)).state.matters[0]
  assert.equal(reconfigured.conditions[0].revision,4)
})

test('restoring an existing claim allocates a revision above both histories', async () => {
  const id = await start('A')
  const backup = (await api.read()).state
  const edit = (text, revision) => api.execute({type: 'editClaim', changeType: 'wording', text},id,revision)
  const opened = (await edit('B',1)).state.matters[0].topicRevision
  await edit('C',opened)
  for (const incoming of [1,12]) {
    backup.matters[0].topicRevision = incoming
    const previous = (await api.read()).state.matters[0].topicRevision
    const restored = (await api.execute({type:'profileImport',state:backup},null)).state.matters[0]
    const next = Math.max(previous,incoming) + 1
    assert.equal(restored.topicRevision,next)
    await edit('D',next)
    await assert.rejects(edit('旧编辑器里的 B',opened), {status:409,details:{currentRevision:next+1}})
    assert.equal((await api.read()).state.matters[0].topic,'D')
  }
})

test('origin/main last-version backup keeps its original seven-day deadline', async t => {
  // Exported by 6a0e236 after start → save → deleteVersion.
  const json = readFileSync(new URL('./fixtures/legacy-deleted-last-version.json',import.meta.url),'utf8')
  const old = JSON.parse(json).data
  const original = old.matters[0]
  assert.equal(original.draft,false)
  assert.equal(old.versions.length,0)
  let now = original.updated
  t.mock.method(Date,'now',()=>now)
  for (const days of [6,7,9]) {
    now = original.updated + days * 86400000
    const {state} = await api.execute({type:'profileImport',state:decode(json).state},null)
    if (days < 7) {
      assert.equal(state.matters[0].draft,true)
      assert.equal(state.matters[0].updated,original.updated)
    } else {
      assert.equal(state.matters.length,0)
      assert.doesNotMatch(localStorage.getItem(STORE),/旧版草稿正文/)
    }
  }
})

test('export preserves the last character when the next transaction finishes an explanation', async t => {
  const id = await start('解释快照')
  const {state} = await api.execute({type:'assist',mode:'ask',place:'board',text:'上次判断'},id)
  const m = state.matters[0]
  const msg = m.messages.find(item => item.kind === 'explain')
  const full = JSON.parse(localStorage.getItem(PENDING))[msg.id]
  for (const item of m.messages) item.done = item !== msg
  msg.text = full.slice(0,-1)
  localStorage.setItem(STORE,JSON.stringify(state))

  let finishAfterUnlock = true
  const descriptor = Object.getOwnPropertyDescriptor(navigator,'locks')
  Object.defineProperty(navigator,'locks',{configurable:true,value:{async request(key,work) {
    assert.equal(key,STORE)
    const result = await work()
    if (finishAfterUnlock) {
      finishAfterUnlock = false
      const stream = api.watch(id,m.seq,new AbortController().signal)
      await stream.next()
      await stream.return()
      assert.equal(localStorage.getItem(PENDING),null)
    }
    return result
  }}})
  t.after(() => descriptor ? Object.defineProperty(navigator,'locks',descriptor) : delete navigator.locks)
  const captured = await backup()
  assert.equal(captured.data.matters[0].messages.find(item => item.id === msg.id).text,msg.text)
  assert.equal(captured.pending[msg.id],full)
  const restored = decode(JSON.stringify(captured)).state.matters[0].messages.find(item => item.id === msg.id)
  assert.equal(restored.done,true)
  assert.equal(restored.text,full)
})

test('restoring a condition cannot reuse the revision held by a board or lab editor', async () => {
  const id = await start('恢复后核实')
  const {research} = (await api.read()).scenarios
  const backup = (await api.execute({type:'configure',routes:research.routes,conditions:research.conditions},id)).state
  const condition = backup.matters[0].conditions[0].id
  const correct = (value,revision) => api.execute({type:'correct',condition,value},id,revision)
  const opened = (await correct(0,1)).state.matters[0].conditions[0].revision
  await correct(1,opened)
  const restored = (await api.execute({type:'profileImport',state:backup},null)).state.matters[0]
  assert.equal(restored.conditions[0].revision,4)
  await correct(1,restored.conditions[0].revision)
  await assert.rejects(correct(0,opened), {status:409,details:{currentRevision:5}})
  assert.equal((await api.read()).state.matters[0].facts[condition].verified,1)
})

test('deleted and omitted matters keep their revision high across imports and reloads', async t => {
  const id = await start('同一事项')
  const empty = (await api.read()).state
  empty.matters = []
  const edit = (text,rev) => api.execute({type: 'editClaim', changeType: 'wording', text},id,rev)
  await edit('旧编辑器',1)
  const oldBackup = JSON.stringify(await backup())
  await edit('删除前的修订',2)
  await api.execute({type:'deleteDraft',id},null)
  const fresh = await createServer({root:fileURLToPath(new URL('../',import.meta.url)),configFile:false,
    server:{middlewareMode:true,hmr:false,ws:false,watch:null}})
  t.after(() => fresh.close())
  const {localClient:other} = await fresh.ssrLoadModule('/src/api/local.ts')
  const restore = () => other.execute({type:'profileImport',state:decode(oldBackup).state},null)
  assert.equal((await restore()).state.matters[0].topicRevision,4)
  await assert.rejects(edit('过期写入',2),{status:409,details:{currentRevision:4}})
  await other.execute({type:'profileImport',state:empty},null)
  assert.equal((await restore()).state.matters[0].topicRevision,5)
  assert.equal((await api.read()).state.matters[0].topic,'旧编辑器')
  assert.equal(Object.hasOwn((await backup()).data,'localRevisionHighs'),false)
})

test('retired conditions survive either side of restore being absent, including a later configure', async () => {
  const id = await start('条件重新出现')
  const {research} = (await api.read()).scenarios
  const config = (conditions=research.conditions) => api.execute({type:'configure',routes:research.routes,conditions},id)
  const key = research.conditions[0].id
  const correct = (value,rev) => api.execute({type:'correct',condition:key,value},id,rev)
  const empty = JSON.stringify(await backup())
  await config()
  const [edit] = (await correct(0,1)).state.matters[0].corrections
  const withFact = JSON.stringify(await backup())
  await api.execute({type:'undo',id:edit.id},id,2)
  await config(research.conditions.slice(1))
  const restore = json => api.execute({type:'profileImport',state:decode(json).state},null)
  const restored = (await restore(withFact)).state.matters[0]
  assert.equal(restored.conditions[0].revision,4)
  await assert.rejects(correct(1,2),{status:409,details:{currentRevision:4}})
  assert.equal((await api.read()).state.matters[0].facts[key].verified,0)
  await restore(empty)
  await restore(empty) // no row or correction history on either side
  await assert.rejects(correct(1,4),{status:409})
  const next = (await config()).state.matters[0]
  assert.equal(next.conditions[0].revision,5)
  assert.deepEqual(next.facts,{})
  await assert.rejects(correct(1,2),{status:409,details:{currentRevision:5}})
  assert.equal((await correct(1,5)).state.matters[0].facts[key].revision,6)
})

test('only confirmed changes to the label or ordered options invalidate board and lab editors', async () => {
  const id = await start('样本访谈')
  const {research} = (await api.read()).scenarios
  const raw = JSON.parse(localStorage.getItem(STORE))
  Object.assign(raw.matters[0],{messages:[],generating:true,cursor:4})
  localStorage.setItem(STORE,JSON.stringify(raw))
  const stream = api.watch(id,raw.matters[0].seq,new AbortController().signal)
  const {value:{node}} = await stream.next()
  await stream.return()
  const key = node.condition
  const row = research.conditions.find(c => c.id === key)
  const configure = async (type, condition) => (await api.execute({type,routes:research.routes,conditions:[condition]},id)).state.matters[0]
  const correct = (value,rev) => api.execute({type:'correct',condition:key,value},id,rev)
  const swapped = {...row,values:[row.values[1],row.values[0]]}
  const check = (m,expected,rev) => {
    assert.equal(m.clues[0].conditionRevision,rev)
    assert.equal(m.clues[0].conditionLabel,expected.label)
    assert.deepEqual(m.clues[0].conditionOptions,expected.values)
    for (const c of [m.conditions[0],m.facts[key]].filter(Boolean)) {
      assert.equal(c.revision,rev)
      assert.equal(c.label,expected.label)
      assert.deepEqual(c.values,expected.values)
    }
  }
  check(await configure('setup',swapped),row,1) // Draft must leave the live node alone.
  check(await configure('configure',swapped),swapped,2) // No lab row existed before.
  await assert.rejects(correct(0,1), {status:409,details:{currentRevision:2}})
  assert.deepEqual((await api.read()).state.matters[0].facts,{})
  check(await configure('configure',swapped),swapped,2)
  await correct(0,2)
  const renamed = {...swapped,label:'核实渠道'}
  check(await configure('configure',renamed),renamed,4)
  const replaced = {...renamed,values:[renamed.values[0],'电话联系']}
  check(await configure('setup',replaced),renamed,4)
  check(await configure('configure',replaced),replaced,5)
  await assert.rejects(correct(1,4), {status:409,details:{currentRevision:5}})
})

for (const entry of ['correct','undo']) {
  test('queued '+entry+' requests with the same revision allow exactly one write', async t => {
    const id = await start('两处编辑器')
    const {research} = (await api.read()).scenarios
    await api.execute({type:'configure',routes:research.routes,conditions:research.conditions},id)
    const condition = research.conditions[0].id
    const correct = value => ({type:'correct',condition,value})
    const state = entry === 'undo' ? (await api.execute(correct(0),id,1)).state : (await api.read()).state
    const before = state.matters[0]
    const revision = before.conditions[0].revision
    const commands = entry === 'correct' ? [correct(0),correct(1)]
      : Array(2).fill({type:'undo',id:before.corrections[0].id})

    // Start with the STORE lock held. Both callers arrive before either callback can observe state.
    const gate = Promise.withResolvers()
    let queue = gate.promise
    let requests = 0
    const descriptor = Object.getOwnPropertyDescriptor(navigator,'locks')
    Object.defineProperty(navigator,'locks',{configurable:true,value:{request(key,work) {
      assert.equal(key,STORE)
      requests++
      const next = queue.then(work)
      queue = next.catch(()=>{})
      return next
    }}})
    t.after(() => descriptor ? Object.defineProperty(navigator,'locks',descriptor) : delete navigator.locks)
    const result = Promise.allSettled(commands.map(cmd => api.execute(cmd,id,revision)))
    assert.equal(requests,2)
    gate.resolve()
    const [winner,loser] = await result
    assert.equal(winner.status,'fulfilled')
    assert.equal(loser.status,'rejected')
    assert.equal(loser.reason.status,409)
    assert.equal(loser.reason.code,'REVISION_CONFLICT')
    assert.deepEqual(loser.reason.details,{currentRevision:revision+1})
    const after = (await api.read()).state
    const m = after.matters[0]
    assert.equal(after.revision,state.revision+1)
    assert.equal(m.seq,before.seq+1)
    assert.equal(m.conditions[0].revision,revision+1)
    assert.equal(m.corrections.length,1)
    assert.equal(m.corrections[0].value,0)
    assert.equal(m.corrections[0].undone,entry === 'undo')
    assert.equal(m.conditions[0].verified,entry === 'undo' ? null : 0)
    assert.equal(m.facts[condition]?.verified,entry === 'undo' ? undefined : 0)
    assert.equal(m.audit.length,before.audit.length + (entry === 'undo' ? 1 : 0))
  })
}

test('undo of the last fact keeps even a higher incoming condition revision after the fact disappears', async () => {
  const id = await start('尚未进入岔路的事实')
  const empty = await backup()
  const {research} = (await api.read()).scenarios
  const key = research.conditions[0].id
  await api.execute({type:'correct',condition:key,value:0},id,1)
  const incoming = await backup()
  // Simulate a backup from another installation with a longer edit history.
  incoming.data.matters[0].facts[key].revision = 12
  const restore = data => api.execute({type:'profileImport',state:decode(JSON.stringify(data)).state},null)
  const restored = (await restore(incoming)).state.matters[0]
  assert.equal(restored.facts[key].revision,13)
  const undone = (await api.execute({type:'undo',id:restored.corrections[0].id},id,13)).state.matters[0]
  assert.equal(undone.facts[key],undefined)
  assert.equal(undone.clues.length,0)
  assert.equal(undone.conditions.length,0)
  await restore(empty)
  const m = (await api.execute({type:'configure',routes:research.routes,conditions:research.conditions},id)).state.matters[0]
  assert.equal(m.conditions[0].revision,15)
  await assert.rejects(api.execute({type:'correct',condition:key,value:1},id,13),{status:409})
})

test('configuring a verified condition without a clue updates its fact and preserves unchanged revisions', async () => {
  const id = await start('直接配置的事实')
  const {research} = (await api.read()).scenarios
  const row = research.conditions[0]
  const configure = async c => (await api.execute({type:'configure',routes:research.routes,conditions:[c]},id)).state.matters[0]
  await configure(row)
  await api.execute({type:'correct',condition:row.id,value:0},id,1)
  const renamed = {...row,label:'当前渠道',values:[row.values[0],'暂无渠道']}
  for (let i=0; i<2; i++) {
    const m = await configure(renamed)
    assert.equal(m.clues.length,0)
    assert.equal(m.facts[row.id].label,renamed.label)
    assert.deepEqual(m.facts[row.id].values,renamed.values)
    assert.equal(m.facts[row.id].revision,3)
    assert.equal(m.conditions[0].revision,3)
  }
})

test('configure remaps verified, current and baseline by label and publishes the projections together', async t => {
  const id = await start('核实访谈时段')
  const {research} = (await api.read()).scenarios
  const [row, other] = research.conditions
  const configure = (condition, type = 'configure') =>
    api.execute({type, routes:research.routes, conditions:[condition, other]}, id)
  const original = JSON.parse(localStorage.getItem(STORE))
  const nodes = [row, other].map(c => ({id:'node-' + c.id, condition:c.id, text:c.label, quote:'原话',
    picked:true, kind:'可能原因', depth:'中层', status:'已认可', links:[], materials:[]}))
  Object.assign(original.matters[0], {clues:nodes, messages:[]})
  localStorage.setItem(STORE, JSON.stringify(original))
  const configured = (await configure(row)).state.matters[0]
  assert.equal(configured.labV2.baseline[row.id], 0)
  for (const c of [row, other]) await api.execute({type:'correct', condition:c.id, value:1}, id, 1)
  const abort = new AbortController()
  t.after(() => abort.abort())
  const stream = api.watch(id, undefined, abort.signal)
  const snapshot = (await stream.next()).value.matter
  const untouchedClue = snapshot.clues[1]
  const untouchedFact = snapshot.facts[other.id]
  const patchFor = async (c, type) => {
    const next = stream.next()
    await new Promise(resolve => setImmediate(resolve))
    await configure(c, type)
    const {value} = await next
    assert.equal(value.type, 'patch')
    return value.set
  }
  const swapped = {...row, values:[row.values[1], row.values[0]]}
  for (const set of [await patchFor(swapped, 'setup'), await patchFor(row)]) {
    assert.ok(!('facts' in set) && !('clues' in set))
  }
  const checkProjections = (set, c, revision, verified) => {
    assert.equal(set.clues.length, 2)
    assert.deepEqual(set.clues[1], untouchedClue)
    const node = set.clues[0]
    assert.deepEqual([node.conditionRevision, node.conditionLabel, node.conditionOptions], [revision, c.label, c.values])
    assert.deepEqual(set.facts[other.id], untouchedFact)
    assert.equal(set.conditions[0].verified, verified)
    assert.equal(set.conditions[0].revision, revision)
    if (verified === null) assert.ok(!Object.hasOwn(set.facts, c.id))
    else assert.deepEqual(set.facts[c.id], {...set.conditions[0], verified})
  }
  const swap = await patchFor(swapped)
  checkProjections(swap, swapped, 3, 0)
  assert.equal(swap.values[row.id], 0)
  assert.equal(swap.labV2.baseline[row.id], 1)

  const renamed = {...swapped, label:'重命名的条件'}
  checkProjections(await patchFor(renamed), renamed, 4, 0)
  const replaced = {...renamed, values:['新选项', swapped.values[1]]}
  const removal = await patchFor(replaced)
  checkProjections(removal, replaced, 5, null)
  assert.equal(removal.values[row.id], null)
  await api.execute({type:'labReset'}, id)
  assert.equal((await api.read()).state.matters[0].values[row.id], 1)
})

test('configure clears the last fact and drops an unmatched baseline without fabricating a current value', async t => {
  const id = await start('条件重配')
  const {research} = (await api.read()).scenarios
  const row = research.conditions[0]
  const configure = c => api.execute({type:'configure', routes:research.routes, conditions:[c]}, id)
  await configure(row)
  await api.execute({type:'correct', condition:row.id, value:1}, id, 1)
  const abort = new AbortController()
  t.after(() => abort.abort())
  const stream = api.watch(id, undefined, abort.signal)
  await stream.next()
  const next = stream.next()
  await new Promise(resolve => setImmediate(resolve))
  await configure({...row, values:['全新选项一','全新选项二']})
  const {value:{set}} = await next
  assert.deepEqual(set.facts, {})
  assert.equal(set.conditions[0].verified, null)
  assert.equal(set.values[row.id], null)
  assert.equal(set.labV2.baseline[row.id], null)
  await api.execute({type:'labValue', id:row.id, value:1}, id)
  assert.equal((await api.execute({type:'labReset'}, id)).state.matters[0].values[row.id], null)
})

test('configure remaps an unverified current selection independently of its initial value', async () => {
  const id = await start('访谈假设')
  const {research} = (await api.read()).scenarios
  const row = research.conditions[0]
  const configure = async c => (await api.execute({type:'configure', routes:research.routes, conditions:[c]}, id)).state.matters[0]
  const initial = await configure(row)
  assert.equal(initial.labV2.baseline[row.id], 0)
  await api.execute({type:'labValue', id:row.id, value:1}, id)
  const swapped = await configure({...row, values:[row.values[1],row.values[0]]})
  assert.deepEqual([swapped.values[row.id], swapped.labV2.baseline[row.id]], [0,1])
  assert.deepEqual(swapped.facts, {})
  await api.execute({type:'labValue', id:row.id, value:null}, id)
  const restored = await configure(row)
  assert.deepEqual([restored.values[row.id], restored.labV2.baseline[row.id]], [null,0])
})

test('configure initializes a legacy missing baseline from the prior selection in its original order', async () => {
  const id = await start('旧版情景')
  const {research} = (await api.read()).scenarios
  const row = research.conditions[0]
  const configure = async c => (await api.execute({type:'configure', routes:research.routes, conditions:[c]}, id)).state.matters[0]
  await configure(row)
  const old = JSON.parse(localStorage.getItem(STORE))
  delete old.matters[0].labV2
  old.matters[0].values[row.id] = 1
  localStorage.setItem(STORE, JSON.stringify(old))
  const moved = await configure({...row, values:[row.values[1],row.values[0]]})
  assert.deepEqual([moved.values[row.id], moved.labV2.baseline[row.id]], [0,0])
})

async function correctionHistory() {
  const id = await start('重配有历史更正的选项')
  const {research} = (await api.read()).scenarios
  const [first, other] = research.conditions
  const row = {...first, values:['上午','下午']}
  const run = async (cmd, revision) => (await api.execute(cmd, id, revision)).state.matters[0]
  const configure = (values, label = row.label) =>
    run({type:'configure', routes:research.routes, conditions:[{...row, label, values}, other]})
  await configure(row.values)
  return {id, row, other, run, configure,
    correct:(value, revision) => run({type:'correct', condition:row.id, value}, revision),
    undo:(edit, revision) => run({type:'undo', id:edit.id}, revision)}
}

test('correction history moves every ordinal in the configure patch and undo restores the original text', async t => {
  const {id, row, other, run, correct, undo, configure} = await correctionHistory()
  const first = (await correct(1, 1)).corrections[0]
  await undo(first, 2)
  await correct(1, 3)
  await correct(0, 4)
  await run({type:'correct', condition:other.id, value:0}, 1)
  const abort = new AbortController()
  t.after(() => abort.abort())
  const stream = api.watch(id, undefined, abort.signal)
  const {value:{matter}} = await stream.next()
  const [undone, second, third, untouched] = matter.corrections
  const next = stream.next()
  await new Promise(resolve => setImmediate(resolve))
  const swapped = await configure(['下午','上午'])
  const {value:event} = await next
  assert.equal(event.type, 'patch')
  assert.deepEqual(event.set.conditions, swapped.conditions)
  assert.deepEqual(event.set.facts, swapped.facts)
  assert.deepEqual(event.set.corrections, [
    {...undone, value:0, previous:null, previousValue:1, undone:true},
    {...second, value:0, previous:null, previousValue:1},
    {...third, value:1, previous:0, previousValue:0}, untouched,
  ])
  const restored = await undo(third, 6)
  assert.equal(restored.conditions[0].values[restored.facts[row.id].verified], '下午')
  assert.equal(restored.conditions[0].values[restored.values[row.id]], '下午')
  const initial = await undo(second, 7)
  assert.ok(!Object.hasOwn(initial.facts, row.id))
  assert.equal(initial.conditions[0].values[initial.values[row.id]], '上午')
})

test('correction history with identical options survives repeated configure and label-only changes', async () => {
  const {row, correct, undo, configure, run} = await correctionHistory()
  await run({type:'labValue', id:row.id, value:null})
  await correct(0, 1)
  const {corrections} = (await api.read()).state.matters[0]
  assert.equal(corrections[0].previousValue, null)
  assert.deepEqual((await configure(row.values)).corrections, corrections)
  const renamed = await configure(row.values, '新的时段名称')
  assert.deepEqual(renamed.corrections, corrections)
  const restored = await undo(corrections[0], 3)
  assert.equal(restored.values[row.id], null)
  assert.equal(restored.conditions[0].verified, null)
  assert.ok(restored.corrections[0].undone)
})

for (const lost of ['value', 'previous', 'previousValue']) {
  test('correction history refuses undo when only ' + lost + ' loses its text', async () => {
    const {row, run, correct, configure, undo} = await correctionHistory()
    if (lost === 'previousValue') await run({type:'labValue', id:row.id, value:1})
    const {corrections:[edit]} = await correct(lost === 'value' ? 1 : 0, 1)
    // Exercise an independently recorded previous_verified from an imported workspace.
    const state = JSON.parse(localStorage.getItem(STORE))
    const recorded = state.matters[0].corrections[0]
    if (lost === 'previous') {
      recorded.previous = 1
      localStorage.setItem(STORE, JSON.stringify(state))
    }
    const changed = await configure(['周末','上午'])
    const expected = {...recorded, value:lost === 'value' ? -1 : 1,
      previous:lost === 'previous' ? -1 : null, previousValue:lost === 'previousValue' ? -1 : 1}
    assert.deepEqual(changed.corrections, [expected])
    assert.equal(changed.conditions[0].verified, lost === 'value' ? null : 1)
    assert.equal(changed.facts[row.id]?.verified, lost === 'value' ? undefined : 1)
    const unavailable = {status:422, code:'RULE_VIOLATION', details:{reason:'undo_unavailable'}}
    const before = localStorage.getItem(STORE)
    await assert.rejects(undo(edit, 2), {status:409})
    await assert.rejects(undo(edit, 3), unavailable)
    assert.equal(localStorage.getItem(STORE), before)
    const back = await configure(row.values)
    assert.equal(back.corrections[0][lost], -1)
    await assert.rejects(undo(edit, 4), unavailable)
  })
}

test('correction input rejects a missing-option marker without creating history', async () => {
  const {correct} = await correctionHistory()
  const before = localStorage.getItem(STORE)
  await assert.rejects(correct(-1, 1), {status:400, code:'INVALID_ARGUMENT', details:{field:'value'}})
  assert.equal(localStorage.getItem(STORE), before)
})

test('correction history on the board captures the current fact before the first lab configuration', async () => {
  const id = await start('先在剖面核实')
  const {research} = (await api.read()).scenarios
  const row = research.conditions[0]
  const run = async (cmd, rev) => (await api.execute(cmd, id, rev)).state.matters[0]
  await run({type:'correct', condition:row.id, value:1}, 1)
  const {corrections} = await run({type:'correct', condition:row.id, value:0}, 2)
  assert.equal(corrections[0].previousValue, null)
  assert.equal(corrections[1].previousValue, 1)
  const m = await run({type:'configure', routes:research.routes, conditions:[{...row, values:[...row.values].reverse()}]})
  assert.deepEqual(m.corrections.map(c => c.previousValue), [null, 0])
})

test('correction history restores independently saved current and verified ordinals after a swap', async () => {
  const {row, correct, configure, undo} = await correctionHistory()
  await correct(0, 1)
  const state = JSON.parse(localStorage.getItem(STORE))
  const edit = state.matters[0].corrections[0]
  edit.previous = 1
  edit.previousValue = 0
  localStorage.setItem(STORE, JSON.stringify(state))
  const swapped = await configure(['下午','上午'])
  assert.deepEqual([swapped.corrections[0].previous, swapped.corrections[0].previousValue], [0,1])
  const restored = await undo(edit, 3)
  assert.equal(restored.facts[row.id].verified, 0)
  assert.equal(restored.values[row.id], 1)
})

async function optionWorkspace(scenario = 'research') {
  const id = (await api.execute({type:'start', topic:'新事项', scenario}, null)).created
  const guide = (await api.read()).scenarios[scenario]
  const [a,b] = guide.conditions
  const run = async (cmd, revision) => (await api.execute(cmd, id, revision)).state.matters[0]
  const config = (conditions, routes = guide.routes) => run({type:'configure', routes, conditions})
  const correct = (row, value, revision) => run({type:'correct', condition:row.id, value}, revision)
  const restore = async modify => {
    const exported = await backup()
    modify?.(exported.data.matters[0])
    return run({type:'profileImport', state:decode(JSON.stringify(exported)).state})
  }
  return {a,b,guide,run,config,correct,restore}
}
const reversed = c => ({...c, values:[...c.values].reverse()})

test('option reorder preserves independent imported values, including an unset current value', async () => {
  const {a,b,config,correct,restore} = await optionWorkspace()
  await config([a,b])
  await correct(a,0,1)
  for (const current of [1,null]) {
    await restore(m => { m.values[a.id] = current })
    const m = await config([reversed(a),b])
    assert.deepEqual([m.facts[a.id].verified,m.values[a.id],m.labV2.baseline[a.id]], [1,current === null ? null : 0,1])
    const other = await correct(b, m.facts[b.id]?.verified === 0 ? 1 : 0, m.conditions[1].revision)
    assert.equal(other.values[a.id], m.values[a.id])
    await config([a,b])
  }
})

test('option reorder preserves saved and newly seeded reason targets, sample effects and extra weeks', async () => {
  const {a,b,config,run,correct,guide} = await optionWorkspace()
  await config([a,b])
  await correct(a,0,1)
  const pin = async () => (await run({type:'labSaveScenario', name:'检验'})).pins.at(-1)
  const before = await pin()
  assert.equal(before.review[0].reasons.find(r => r.id === 'r1').state, 'yes')
  await config([reversed(a),b])
  const after = await pin()
  assert.equal(after.review[0].reasons.find(r => r.id === 'r1').state, 'yes')
  assert.deepEqual(after.review[0].effects, before.review[0].effects)
  assert.deepEqual(after.results, before.results)
  const opposite = await correct(a,0,3)
  const {weeks} = await vite.ssrLoadModule('/src/domain/rules.ts')
  const basis = weeks(opposite,guide,'n0',opposite.values,{collect:3,analyze:3,write:2})
  assert.match(basis.facts.join(' '), /尚无招募渠道.*多 2 周/)
  assert.equal((await pin()).review[0].reasons.find(r => r.id === 'r1').state,'no')
  // Drop and restore the route so r1 is seeded from its template in the new order.
  await config([reversed(a),b],[guide.routes[1], {id:'new-road', text:'另一方案'}])
  const restored = await config([reversed(a),b])
  assert.equal(restored.reasons.find(r => r.id === 'r1').links[0].value,1)
})

test('option history follows a retired custom condition through export, restore and re-entry', async () => {
  const {a,b,config,run,correct,restore} = await optionWorkspace()
  const custom = {...a, id:'custom-condition', values:['上午','下午']}
  await config([custom,b])
  const [edit] = (await correct(custom,1,1)).corrections
  await run({type:'undo', id:edit.id},2)
  await config([b])
  await restore()
  const swap = await config([reversed(custom),b])
  assert.deepEqual(swap.corrections.map(e => [e.value,e.previous,e.previousValue,e.undone]), [[0,null,1,true]])
  await config([b])
  const gone = await config([{...custom,values:['早班','晚班']},b])
  assert.deepEqual(gone.corrections.map(e => [e.value,e.previous,e.previousValue,e.undone]), [[-1,null,-1,true]])
})

test('option text decides stale snapshot eligibility and remaps the other frozen assumptions on recompute', async () => {
  const {a,b,config,run,correct} = await optionWorkspace()
  const {pinStatus} = await vite.ssrLoadModule('/src/domain/rules.ts')
  await config([a,b])
  await correct(a,0,1)
  await run({type:'labValue',id:b.id,value:1})
  const [source] = (await run({type:'labSaveScenario', name:'原方案'})).pins
  const same = await config([reversed(a),reversed(b)])
  assert.equal(pinStatus(same,source),'')
  await assert.rejects(run({type:'pin',base:source.id}), /不能重算/)
  const different = await correct(a,0,3)
  assert.equal(pinStatus(different,source),'基于旧条件')
  await run({type:'labValue',id:b.id,value:1})
  const {pins} = await run({type:'pin',base:source.id})
  assert.deepEqual(pins[0],source)
  const derived = pins.at(-1)
  assert.deepEqual([derived.values[a.id],derived.values[b.id]],[0,0])
  assert.equal(derived.conditions[1].values[derived.values[b.id]],b.values[1])
})

test('option text resolves assistant facts against live research and career options', async () => {
  for (const [scenario,positive,negative] of [['research','我确认已有样本渠道','尚无招募渠道'],['career','已安排带教','尚无带教安排']]) {
    const {a,b,config,run} = await optionWorkspace(scenario)
    await config([reversed(a),b])
    const m = await run({type:'assist',mode:'fact',place:'lab',text:positive})
    assert.equal(m.facts[a.id].values[m.facts[a.id].verified],a.values[0])
    const n = await run({type:'factText',text:negative})
    assert.equal(n.facts[a.id].values[n.facts[a.id].verified],a.values[1])
    await config([{...a,values:['替换甲','替换乙']},b])
    const unknown = await run({type:'factText',text:positive})
    assert.ok(!unknown.facts[a.id])
    assert.equal(unknown.corrections.length,2)
  }
})

test('option reorder moves visited map cells by text and discards cells whose text disappeared', async () => {
  const {a,b,config,run} = await optionWorkspace()
  const {key} = await vite.ssrLoadModule('/src/domain/rules.ts')
  await config([a,b])
  await run({type:'switch',values:{[a.id]:1,[b.id]:1}})
  const m = await config([reversed(a),b])
  assert.deepEqual(new Set(m.seen),new Set([key({[a.id]:1,[b.id]:0}),key({[a.id]:0,[b.id]:1})]))
  const changed = await config([{...a,values:[a.values[1],'新选项']},b])
  assert.deepEqual(changed.seen,[key({[a.id]:0,[b.id]:1})])
})

test('configure clears a single lost reason target and displays the existing unknown verdict until relinked', async () => {
  const {a,b,config,run} = await optionWorkspace()
  await config([a,b])
  const replacement = {...a,values:['只招募校友',a.values[1]]}
  await config([replacement,b])
  // Explicitly select the new text at the ordinal that formerly made r1 true.
  await run({type:'labValue',id:a.id,value:0})
  const {pins:[pin],reasons} = await run({type:'pin'})
  const verdict = pin.plans[0].reasons.find(r => r.id === 'r1')
  assert.equal(verdict.state,'unknown')
  assert.deepEqual(reasons.find(r => r.id === 'r1').links,[])
  const {PinCard} = await vite.ssrLoadModule('/src/features/Lab.tsx')
  const {SessionContext} = await vite.ssrLoadModule('/src/ui/context.ts')
  const {createElement} = await import('react')
  const {renderToStaticMarkup} = await import('react-dom/server')
  const card = renderToStaticMarkup(createElement(SessionContext.Provider,{value:{run}},
    createElement(PinCard,{p:pin,index:0})))
  assert.match(card, /class="mk unk">\?<\/span><span class="res-text">能联系到足够的受访者（还没有对应的条件）<\/span>/)
  const repeated = await config([a,b])
  assert.deepEqual(repeated.reasons.find(r => r.id === 'r1').links,[])
  await run({type:'reason',op:'link',id:'r1',condition:a.id,value:0})
  await run({type:'labValue',id:a.id,value:0})
  const relinked = await run({type:'pin'})
  assert.equal(relinked.pins.at(-1).plans[0].reasons.find(r => r.id === 'r1').state,'yes')
})

test('configure clears all links of the affected multi-condition reason in the same patch', async t => {
  const {a,b,config,restore} = await optionWorkspace()
  await config([a,b])
  const live = await restore(m => {
    m.reasons.find(r => r.id === 'r1').links.push({condition:b.id,value:1})
  })
  const original = live.reasons.find(r => r.id === 'r1')
  const abort = new AbortController()
  t.after(() => abort.abort())
  const stream = api.watch(live.id, undefined, abort.signal)
  await stream.next()
  const changed = stream.next()
  await new Promise(resolve => setImmediate(resolve))
  await config([reversed(a),{...b,values:[b.values[0],'全新情况']}])
  const {value:event} = await changed
  assert.equal(event.type,'patch')
  assert.deepEqual(event.set.conditions[0].values,reversed(a).values)
  assert.deepEqual(event.set.reasons,live.reasons.map(r => r.id === original.id ? {...r,links:[]} : r))
})

test('configure retains all reason links on reorder or when only an unused option is replaced', async () => {
  const {a,b,config,restore} = await optionWorkspace()
  await config([a,b])
  await restore(m => { m.reasons.find(r => r.id === 'r1').links.push({condition:b.id,value:1}) })
  const moved = await config([reversed(a),reversed(b)])
  const expected = [{condition:a.id,value:1},{condition:b.id,value:0}]
  assert.deepEqual(moved.reasons.find(r => r.id === 'r1').links,expected)
  const kept = await config([{...a,values:['新的未选项',a.values[0]]},reversed(b)])
  assert.deepEqual(kept.reasons.find(r => r.id === 'r1').links,expected)
})

test('configure leaves a new sample reason unlinked when its original target text is absent', async () => {
  const {a,b,config,run} = await optionWorkspace()
  const m = await config([{...a,values:['其他渠道',a.values[1]]},b])
  assert.deepEqual(m.reasons.find(r => r.id === 'r1').links,[])
  assert.deepEqual(m.reasons.find(r => r.id === 'r4').links,[{condition:b.id,value:0}])
  const {pins:[pin]} = await run({type:'labSaveScenario',name:'样例'})
  assert.equal(pin.review[0].reasons.find(r => r.id === 'r1').state,'unknown')
})

test('legacy main backup uses the displayed scenario control and plain pins use the frozen row', async () => {
  // Actual labSaveScenario export from 1f2f67e, where current=1 was independent of verified=0.
  const exported = JSON.parse(readFileSync(new URL('./fixtures/main-1f2f67e-scenario.json', import.meta.url)))
  const old = exported.data.matters[0]
  old.updated = Date.now()
  const [saved] = old.pins
  const [a,b] = old.conditions
  assert.equal(saved.values[a.id], 1)
  assert.equal(saved.controlValues[a.id], 0)
  const plain = {...saved, id:'old-plain'}
  delete plain.variables
  delete plain.controlValues
  old.pins.push(plain)
  // A saved control also keeps its own frozen option order.
  const controls = structuredClone(saved)
  controls.id = 'reordered-controls'
  const variable = controls.variables.find(v => v.id === a.id)
  variable.options.reverse()
  controls.controlValues[a.id] = 1
  old.pins.push(controls)
  const state = decode(JSON.stringify(exported)).state
  await api.execute({type:'profileImport', state}, null)
  const run = async (cmd, rev) => (await api.execute(cmd, old.id, rev)).state.matters[0]
  const swapped = await run({type:'configure',routes:old.routes,conditions:[reversed(a),b]})
  const derive = base => run({type:'pin',base})
  const current = {status:422,details:{reason:'snapshot_current'}}
  await assert.rejects(derive(saved.id), current)
  await assert.rejects(derive(controls.id), current)
  assert.equal((await derive(plain.id)).pins.at(-1).values[a.id],1)
  await run({type:'correct',condition:a.id,value:0},swapped.conditions[0].revision)
  await assert.rejects(derive(plain.id), current)
  assert.equal((await derive(saved.id)).pins.at(-1).values[a.id],0)
})

test('labCarry restores the options of a picked custom clue by its stable ID', async () => {
  const {a,b,config,correct,restore,run} = await optionWorkspace()
  await config([a,b])
  const clue = (await run({type:'addClue',kind:'可能原因',text:'导师时间'})).clues.at(-1)
  await run({type:'clue',id:clue.id,op:'pick'})
  const carry = () => run({type:'labCarry'})
  const row = (await carry()).conditions.find(c => c.id === clue.id)
  const swapped = reversed(row)
  await config([a,b,swapped])
  // Before there is a fact, the retired pair is the only copy of these options.
  await config([a,b])
  let back = (await carry()).conditions.find(c => c.id === clue.id)
  assert.deepEqual(back.values,swapped.values)
  const verified = await correct(back,0,back.revision)
  const edit = verified.corrections.at(-1)
  await config([a,b])
  // A pre-retiredOptions backup still has the corrected option pair on its fact.
  await restore(m => { delete m.labV2.retiredOptions; m.labV2.retiredValues[clue.id] = null })
  const again = await carry()
  assert.equal(again.values[clue.id],null)
  back = again.conditions.find(c => c.id === clue.id)
  assert.equal(back.values[back.verified],'不成立')
  const after = await config(again.conditions)
  const fact = after.facts[clue.id]
  assert.equal(fact.values[fact.verified],'不成立')
  assert.equal(fact.values[after.corrections.find(e => e.id === edit.id).value],'不成立')
})

for (const current of [1,null]) {
  test('retired current survives restore and configure, including ' + current, async () => {
    const {a,b,config,correct,restore} = await optionWorkspace()
    await config([a,b])
    await correct(a,0,1)
    await restore(m => {m.values[a.id] = current})
    await config([b])
    await restore()
    const back = await config([reversed(a),b])
    assert.deepEqual([back.facts[a.id].verified,back.values[a.id],back.labV2.baseline[a.id]],
      [1,current === null ? null : 0,1])
  })
  test('undo outside the lab restores the independent previous value ' + current, async () => {
    const {a,b,config,correct,run} = await optionWorkspace()
    await config([a,b])
    await run({type:'labValue',id:a.id,value:current})
    const [edit] = (await correct(a,0,1)).corrections
    const retired = await config([b])
    await run({type:'undo',id:edit.id},retired.facts[a.id].revision)
    const back = await config([a,b])
    assert.equal(back.conditions[0].verified,null)
    assert.equal(back.values[a.id],current)
  })
}

for (const type of ['pin','labSaveScenario']) {
  test(type + ' derives metrics, assumptions and custom constraints from the source', async () => {
    const {a,b,config,run,correct} = await optionWorkspace()
    await config([a,b])
    const dial = (id,value) => run({type:'labValue',id,value})
    for (const [id,weeks] of Object.entries({collect:3,analyze:3,write:2})) await dial('metric/'+id,weeks)
    await dial(b.id,1)
    const spec = {label:'原限制',kind:'constraint',initial:'原期限',hint:''}
    const custom = (await run({type:'labAdd',spec})).labV2.custom[0]
    const [source] = (await run({type:'labSaveScenario',name:'源情景'})).pins
    const derive = base => run(type === 'pin' ? {type,base} : {type,name:'重算',base})
    await assert.rejects(derive('not-in-this-matter'),{status:404})
    await config([reversed(a),reversed(b)])
    await assert.rejects(derive(source.id),{status:422,details:{reason:'snapshot_current'}})
    await correct(a,0,2)
    await dial('metric/collect',7)
    await dial(b.id,1)
    await run({type:'labRemove',id:custom.id})
    const added = (await run({type:'labAdd',spec:{...spec,label:'后来增加的限制'}})).labV2.custom[0]
    const result = await derive(source.id)
    const derived = result.pins.at(-1)
    assert.deepEqual(result.pins[0],source)
    assert.equal(derived.base,source.id)
    assert.deepEqual(derived.metrics,source.metrics)
    assert.equal(result.metrics.collect,7)
    assert.match(derived.plans[0].reasons.find(r => r.id === 'r2').text,/合计 10 周/)
    assert.match(derived.review[0].reasons.find(r => r.id === 'r2').text,/合计 10 周/)
    assert.equal(derived.controlValues['metric/collect'],3)
    assert.equal(derived.controlValues[custom.id],'原期限')
    assert.ok(!Object.hasOwn(derived.controlValues,added.id))
    assert.deepEqual([derived.values[a.id],derived.values[b.id]], [0,0])
    assert.equal(derived.conditions[1].values[derived.controlValues[b.id]],b.values[1])
  })
}

test('configure rejects non-binary option pairs before any ordinal can be stored', async () => {
  const {a,b,config} = await optionWorkspace()
  await config([a,b])
  const before = localStorage.getItem(STORE)
  for (const values of [[a.values[1]],['新选项',a.values[1],a.values[0]],null,[0,1]]) {
    await assert.rejects(config([{...a,values},b]),{status:400,code:'INVALID_ARGUMENT',details:{field:'conditions'}})
    assert.equal(localStorage.getItem(STORE),before)
  }
  assert.doesNotThrow(() => decode(before))
})

test('reason rejects invalid link ordinals without altering the export', async () => {
  const {a,b,config,run} = await optionWorkspace()
  await config([a,b])
  const link = value => run({type:'reason',op:'link',id:'r1',condition:a.id,value})
  for (const value of [0,1]) assert.equal((await link(value)).reasons.find(r => r.id === 'r1').links[0].value,value)
  const before = localStorage.getItem(STORE)
  for (const value of [-1,2,null,'0',0.5]) {
    await assert.rejects(link(value),{status:400,code:'INVALID_ARGUMENT',details:{field:'value'}})
    assert.equal(localStorage.getItem(STORE),before)
  }
  const exported = await backup()
  assert.doesNotThrow(() => decode(JSON.stringify(exported)))
})

test('configure changing an unverified condition revision still sends both projections in one frame', async t => {
  const {a, b, config} = await optionWorkspace()
  const {id} = await config([a,b])
  const stream = api.watch(id, undefined, AbortSignal.timeout(2000))
  t.after(() => stream.return())
  await stream.next()
  const changed = stream.next()
  await new Promise(resolve => setImmediate(resolve))
  await config([reversed(a), b])
  const {value:event} = await changed
  assert.equal(event.type, 'patch')
  assert.deepEqual(event.set.facts, {})
  assert.ok(Array.isArray(event.set.clues))
  assert.deepEqual(event.set.conditions[0].values, reversed(a).values)
})

test('退出的自定义条件换序重入时，同帧完整发送节点及事实', async t => {
  const {a,b,config} = await optionWorkspace()
  const row = {...a,id:'custom-retired',values:['上午','下午']}
  const original = await config([row,b])
  const gone = await config([b])
  const stream = api.watch(gone.id, undefined, AbortSignal.timeout(2000))
  t.after(() => stream.return())
  await stream.next()
  const patch = stream.next()
  await new Promise(resolve => setImmediate(resolve))
  const after = await config([reversed(row),b])
  assert.ok(after.conditions[0].revision > original.conditions[0].revision)
  const {value} = await patch
  assert.equal(value.type,'patch')
  assert.deepEqual(value.set.clues, [])
  assert.deepEqual(value.set.facts, {})
  assert.deepEqual(value.set.conditions[0].values, ['下午','上午'])
})

test('引用条件重入时沿用核实行并消费缓存', async () => {
  const {a,b,config,run,correct} = await optionWorkspace()
  await config([a,b])
  const v = (await api.read()).state.versions[0]
  const ref = (await run({type:'reference',version:v.id})).references[0]
  const key = ref.conditions[0].id
  const add = () => run({type:'useReference',id:ref.id,condition:key})
  const row = (await add()).conditions.at(-1)
  const renamed = {...row,values:['上午','下午']}
  const changed = await config([a,b,renamed])
  const verified = await correct(renamed,1,changed.conditions.at(-1).revision)
  await config([a,b])
  const restored = await add()
  assert.deepEqual(restored.conditions.at(-1), verified.facts[row.id])
  assert.equal(restored.values[row.id],1)
  assert.equal(Object.hasOwn(restored.labV2.retiredValues,row.id),false)
  assert.equal(Object.hasOwn(restored.labV2.retiredOptions,row.id),false)
})

for (const entrance of ['revoke','clue','deleteVersion']) {
  test(entrance + ' 撤回引用时清空受影响理由的全部前提', async () => {
    const {a,b,config,run,restore} = await optionWorkspace()
    await config([a,b])
    const v = (await api.read()).state.versions[0]
    const ref = (await run({type:'reference',version:v.id})).references[0]
    await run({type:'useReference',id:ref.id,condition:ref.conditions[0].id})
    const m = await restore(m => {
      m.reasons.find(r=>r.id==='r1').links.push({condition:m.conditions.at(-1).id,value:0})
    })
    const cmd = entrance === 'clue' ? {type:'clue',op:'remove',id:m.clues.find(c=>c.ref===ref.id).id} :
      entrance === 'revoke' ? {type:'revoke',id:ref.id} : {type:'deleteVersion',id:v.id}
    const revoked = await run(cmd)
    assert.deepEqual(revoked.reasons.find(r=>r.id==='r1').links,[])
    assert.deepEqual(revoked.reasons.find(r=>r.id==='r4').links,[{condition:b.id,value:0}])
  })
}

test('配置拒绝重复来源 ID，数值变量拒绝无效上下界且不写入', async () => {
  const {a,b,config,run,guide} = await optionWorkspace()
  await config([a,b])
  const before = localStorage.getItem(STORE)
  await assert.rejects(config([a,{...b,id:a.id}]),{status:400,details:{field:'conditions'}})
  await assert.rejects(config([a],[guide.routes[0],{...guide.routes[1],id:guide.routes[0].id}]),{status:400,details:{field:'routes'}})
  for (const bounds of [{},{min:4,max:2},{min:0,max:NaN}]) {
    await assert.rejects(run({type:'labAdd', spec:{kind:'number',label:'周数',hint:'',initial:null,...bounds}}))
  }
  assert.equal(localStorage.getItem(STORE),before)
  await run({type:'labAdd',spec:{kind:'number',label:'周数',hint:'',initial:2,min:1,max:3}})
  const current = (await api.read()).state.matters[0]
  const id = current.labV2.custom.at(-1).id
  const after = await run({type:'labValue',id,value:99})
  assert.equal(after.labV2.values[id],3)
  await assert.rejects(run({type:'labValue',id,value:NaN}))
})

test('职业实验持久化按职业场景构建周数规则', async () => {
  const {a,b,config,run} = await optionWorkspace('career')
  await config([a,b])
  await run({type:'labValue',id:'metric/mentor',value:9})
  const {pins:[pin]} = await run({type:'labSaveScenario',name:'带教覆盖'})
  assert.equal(pin.metrics.mentor,9)
  assert.match(pin.review[0].reasons.find(r=>r.id==='r2').text,/覆盖/)
})

test('旧备份与合法退岔路缓存可解码，非法选项与序号拒绝且保留现态', async () => {
  const {a,b,config} = await optionWorkspace()
  await config([a,b])
  await config([b])
  const packet = await backup()
  const original = localStorage.getItem(STORE)
  const lab = packet.data.matters[0].labV2
  for (const value of [null,0,1]) {
    const valid = structuredClone(packet)
    valid.data.matters[0].labV2.retiredValues[a.id] = value
    assert.equal(decode(JSON.stringify(valid)).state.matters[0].labV2.retiredValues[a.id],value)
  }
  const legacy = structuredClone(packet)
  for (const field of ['retiredOptions','retiredValues','retiredRevisions']) delete legacy.data.matters[0].labV2[field]
  assert.equal(decode(JSON.stringify(legacy)).state.matters[0].labV2.retiredOptions,undefined)
  assert.deepEqual(decode(JSON.stringify(packet)).state.matters[0].labV2.retiredOptions[a.id],lab.retiredOptions[a.id])
  for (const [field, value] of [
    ['retiredOptions',['甲','乙','丙']], ['retiredOptions',['甲',1]],
    ['retiredValues',2], ['retiredRevisions',0],
  ]) {
    const invalid = structuredClone(packet)
    invalid.data.matters[0].labV2[field][a.id] = value
    assert.throws(()=>decode(JSON.stringify(invalid)),/备份中的档案/)
  }
  assert.equal(localStorage.getItem(STORE),original)
})
