import { runInDurableObject } from 'cloudflare:test'
import { beforeEach, expect, it, vi } from 'vitest'
import { validateA1Chat, type A1Chat } from '@prism/shared'
import { scenarioGuides, V2LabPlans, V2LabValues, V2LabVariables } from '@prism/shared/domain'
import { completionFrames, fakeCompletion, sampleOutput } from '../../../src/ai/fake'
import { A1_CHAT_INSTRUCTIONS, A1_CHAT_VERSION } from '../../../src/ai/prompts/a1-chat'
import { uuidv7 } from '../../../src/lib/ids'
import { clientFrame, matterEvents } from '../helpers/matter-events'
import { accepted, openMatter } from './context-fixture'

vi.mock('../../../src/ai/fake', { spy: true })
beforeEach(() => {
  vi.mocked(fakeCompletion).mockImplementation(spec => completionFrames(spec, sampleOutput(spec)))
})

type Fixture = Awaited<ReturnType<typeof openMatter>>
type Snapshot = Awaited<ReturnType<Fixture['snapshot']>>
type RunSpec = Parameters<typeof sampleOutput>[0]
type L3Operation = Omit<A1Chat['ledger_ops'][number], 'op'> & {
  op: A1Chat['ledger_ops'][number]['op'] | 'add_reason' | 'mark_none' | 'mark_unsure'
  slot: string
  route_quote: string
}

function operation(op: L3Operation['op'], fields: Partial<Omit<L3Operation, 'op'>> = {}): L3Operation {
  return { op, route_id: '', label: '', detail: '', quote: '', source_message_id: '',
    slot: '', route_quote: '', condition: { label: '', values: [], effects: [] }, ...fields }
}

function userMessageId(spec: RunSpec) {
  const id = (spec.state as { utteranceId?: string }).utteranceId
  if (!id) throw Error('验收的 A1 回合必须含有用户原话')
  return id
}

function v4Output(spec: RunSpec, ledger_ops: L3Operation[], slot = 'limit', title = '还有什么现实约束？') {
  const output = sampleOutput(spec) as A1Chat
  return { ...output, notes: [], ledger_ops, next_question: { title, slot, why: '', options: [], multi: false } }
}

async function answer(f: Fixture, text: string) {
  const q = (await f.snapshot()).messages!.filter(m => m.role === 'ai' && m.kind === 'question').at(-1)!
  expect(q).toMatchObject({ done: true })
  const response = await accepted(await f.post({ type: 'answer', question: q.text, slot: q.slot, text, skip: false }))
  await f.wait(response.data.taskId)
  return f.snapshot()
}

async function ensureRoutes(f: Fixture, labels: readonly string[]) {
  for (const label of labels) {
    const current = (await f.snapshot()).routeLedger.find(r => r.label === label)
    if (!current) await accepted(await f.post({ type: 'route', op: 'add', label }, undefined, 0))
    else if (current.status === 'candidate') {
      await accepted(await f.post({ type: 'route', op: 'accept', id: current.id }, undefined, current.revision))
    }
  }
  return (await f.snapshot()).routeLedger.filter(r => labels.includes(r.label))
}

async function generationCounts(f: Fixture) {
  return runInDurableObject(f.stub, (_, { storage: { sql } }) => sql.exec(`
    SELECT (SELECT COUNT(*) FROM gen_task) AS tasks,
           (SELECT COUNT(*) FROM gen_run) AS runs`).one())
}

async function petMatter() {
  const f = await openMatter({ scenario: 'research', topic: '养狗还是养猫' })
  const routes = await ensureRoutes(f, ['养狗', '养猫'])
  await runInDurableObject(f.stub, (_, { storage: { sql } }) => {
    sql.exec("UPDATE matter_state SET understanding=65,understanding_reason='路线已明确',is_understanding_enough=1")
  })
  await accepted(await f.post({ type: 'board' }))
  await expect.poll(async () => (await f.snapshot()).generating, { timeout: 8_000 }).toBe(false)
  await runInDurableObject(f.stub, (_, { storage: { sql } }) => {
    sql.exec(`INSERT INTO lab_condition
      (condition_id,matter_id,label,value_a,value_b,origin,sort_order,created_at,updated_at)
      VALUES('pet-time',?,'照料时间','充足','不足','direct',0,1,1)`, f.id)
  })
  const revision = (await f.snapshot()).seq
  await accepted(await f.post({ type: 'configure', routeIds: routes.map(r => r.id), conditionIds: ['pet-time'] }, undefined, revision))
  return { f, routes, before: await f.snapshot() }
}

it('从岔路添加已认可的新路线后，仍须先重新梳理并达到 60 分', async () => {
  const f = await openMatter({ scenario: 'research', topic: '养狗还是养猫' }, undefined, 'lab')
  await ensureRoutes(f, ['养狗', '养猫'])
  const before = await f.snapshot()
  await runInDurableObject(f.stub, (_, { storage: { sql } }) => {
    sql.exec('UPDATE matter_state SET understanding=65,is_understanding_enough=1')
  })
  await accepted(await f.post({ type: 'editClaim', text: '养兔子还是仓鼠', changeType: 'decision' }, undefined, before.topicRevision))
  await ensureRoutes(f, ['养兔子'])
  const edited = await f.snapshot()
  expect(edited).toMatchObject({ understanding: 65, understandingEnough: false, topicBasis: { needsReframe: true } })
  expect((await f.post({ type: 'board' })).status).toBe(422)

  await accepted(await f.post({ type: 'reframeTopic' }, undefined, edited.topicRevision))
  const carried = await accepted(await f.post({ type: 'carryToExplore' }))
  await f.wait(carried.data.taskId)
  const reframed = await f.snapshot()
  expect(reframed.understanding).toBeLessThan(60)
  expect(reframed.understandingEnough).toBe(false)
  expect(reframed.generation).toBeUndefined()
  expect((await f.post({ type: 'board' })).status).toBe(422)
}, 20_000)

it('改了要决定的事：三处同帧标旧，改题、重新梳理和一键撤回不创建生成任务', async () => {
  const { f, routes, before } = await petMatter()
  const counts = await generationCounts(f)
  const newTopic = '养兔子还是仓鼠'
  const command = { type: 'editClaim', text: newTopic, changeType: 'decision' }
  const requestId = uuidv7()
  const receipt = await accepted(await f.post(command, requestId, before.topicRevision))
  const edited = await f.snapshot()
  const scope = {
    revision: before.topicRevision + 1, needsReframe: true,
    boardBasedOnOldTopic: true, labBasedOnOldTopic: true,
  }
  expect(edited).toMatchObject({ topic: newTopic, topicRevision: scope.revision, topicBasis: scope,
    labEntry: { mode: 'needMore', routeIds: [] } })
  expect(edited.known.routes).toBeUndefined()
  for (const route of routes) {
    const previousClue = before.clues.find(clue => clue.routeId === route.id)
    expect(previousClue).toBeDefined()
    expect(edited.clues).toContainEqual(expect.objectContaining({ id: previousClue!.id, basedOnOldTopic: true }))
  }
  expect(edited.conditions).toContainEqual(expect.objectContaining({ id: 'pet-time', basedOnOldTopic: true }))
  expect(edited.routes).toEqual(before.routes)
  expect(edited.routeLedger).toEqual(expect.arrayContaining(routes.map(r =>
    expect.objectContaining({ id: r.id, label: r.label, status: 'accepted', basedOnOldTopic: true }))))
  expect(await clientFrame(f, before.seq)).toMatchObject({ type: 'patch', set: { topic: newTopic, topicBasis: scope } })
  expect((await accepted(await f.post(command, requestId, before.topicRevision))).data).toEqual(receipt.data)
  expect(await f.post(command, uuidv7(), before.topicRevision)).toHaveProperty('status', 409)
  expect(await generationCounts(f)).toEqual(counts)

  expect(await f.snapshot()).toMatchObject({ topicBasis: scope })
  await accepted(await f.post({ type: 'reframeTopic' }, undefined, edited.topicRevision))
  expect(await f.snapshot()).toMatchObject({ topicBasis: { ...scope, needsReframe: false }, understanding: 0 })
  expect(await generationCounts(f)).toEqual(counts)

  // 改题相关命令结束后，新的普通问答才运行 A1。这里用已注册的假上游提交逐字路线。
  vi.mocked(fakeCompletion).mockImplementation(spec => {
    if (!spec.chat) return completionFrames(spec, sampleOutput(spec))
    expect((spec.state as { topic: string }).topic).toBe(newTopic)
    return completionFrames(spec, v4Output(spec, ['养兔子', '仓鼠'].map(label =>
      operation('add_route', { label, quote: label, source_message_id: userMessageId(spec) }))))
  })
  const latest = await answer(f, '我想比较养兔子还是仓鼠')
  expect(latest.known.routes).toBe('养兔子 / 仓鼠')
  expect(latest.labEntry.mode).toBe('auto')
  const targets = routes.map(({ id, revision }) => ({ id, revision }))
  const afterAnswer = await generationCounts(f)
  const staleTargets = targets.map((t, index) => index ? { ...t, revision: t.revision + 1 } : t)
  expect(await f.post({ type: 'route', op: 'withdraw', targets: staleTargets }, undefined, latest.topicRevision))
    .toHaveProperty('status', 409)
  expect((await f.snapshot()).routeLedger.filter(r => targets.some(t => t.id === r.id)).map(r => r.status))
    .toEqual(['accepted', 'accepted'])
  await accepted(await f.post({ type: 'route', op: 'withdraw', targets }, undefined, latest.topicRevision))
  const finished = await f.snapshot()
  expect(finished.routeLedger).toEqual(expect.arrayContaining(
    targets.map(t => expect.objectContaining({ id: t.id, status: 'withdrawn', basedOnOldTopic: true }))))
  expect(finished.known.routes).toBe('养兔子 / 仓鼠')
  expect(await generationCounts(f)).toEqual(afterAnswer)
}, 35_000)

it('只是换个说法：更新主张和修订号，原题范围、评估及岔路保持', async () => {
  const { f, before } = await petMatter()
  const counts = await generationCounts(f)
  const text = '到底养狗还是养猫好'
  await accepted(await f.post({ type: 'editClaim', text, changeType: 'wording' }, undefined, before.topicRevision))
  const edited = await f.snapshot()
  expect(edited).toMatchObject({
    topic: text, topicRevision: before.topicRevision + 1, known: { ...before.known, topic: text },
    topicBasis: { revision: 1, needsReframe: false, boardBasedOnOldTopic: false, labBasedOnOldTopic: false },
    understanding: before.understanding, understandingReason: before.understandingReason,
    understandingEnough: before.understandingEnough, routes: before.routes, clues: before.clues,
    conditions: before.conditions, routeLedger: before.routeLedger,
  })
  expect(await generationCounts(f)).toEqual(counts)
}, 25_000)

it('决定类改题并重新梳理后，剖面兜底主张引用新题原话', async () => {
  const f = await openMatter({ scenario: 'research', topic: '养狗还是养猫' })
  const newTopic = '养兔子还是仓鼠'
  await accepted(await f.post({ type: 'editClaim', text: newTopic, changeType: 'decision' }, undefined, (await f.snapshot()).topicRevision))
  await accepted(await f.post({ type: 'reframeTopic' }, undefined, (await f.snapshot()).topicRevision))
  await ensureRoutes(f, ['养兔子', '仓鼠'])
  await runInDurableObject(f.stub, (_, { storage: { sql } }) => {
    sql.exec('UPDATE matter_state SET understanding=65')
    sql.exec("UPDATE matter_route SET origin='ai'")
  })
  await accepted(await f.post({ type: 'board' }))
  const claims = await runInDurableObject(f.stub, (_, { storage: { sql } }) => sql.exec(`
    SELECT n.text,n.quote,m.text AS source,m.topic_revision FROM strata_node n JOIN message m ON m.message_id=n.source_message_id
    WHERE n.layer='claim' AND n.origin='user' AND n.said IS NULL AND n.route_id IS NULL
  `).toArray())
  expect(claims).toEqual([{ text: newTopic, quote: newTopic, source: newTopic, topic_revision: 2 }])
})

it('路线名带空格时可按原话确认归属，理由节点在生成剖面时出现', async () => {
  const f = await openMatter({ scenario: 'career', topic: '选哪份工作' })
  const [route] = await ensureRoutes(f, ['AI 产品岗'])
  const reason = '我喜欢梳理需求'
  const said = `我选 AI 产品岗的理由是${reason}`
  vi.mocked(fakeCompletion).mockImplementation(spec => !spec.chat ? completionFrames(spec, sampleOutput(spec))
    : completionFrames(spec, v4Output(spec, [operation('add_reason', {
      detail: reason, quote: reason, route_id: route.id, route_quote: said, source_message_id: userMessageId(spec),
    })])))
  const before = await answer(f, said)
  expect(before.reasons).toContainEqual(expect.objectContaining({ route: route.id, text: reason }))
  expect(before.clues).not.toContainEqual(expect.objectContaining({ text: reason }))
  expect(before.generation).toBeUndefined()
  expect(await runInDurableObject(f.stub, (_, { storage: { sql } }) =>
    sql.exec('SELECT board_topic_revision FROM matter_state').one().board_topic_revision)).toBeNull()
  await runInDurableObject(f.stub, (_, { storage: { sql } }) => sql.exec('UPDATE matter_state SET understanding=65'))
  await accepted(await f.post({ type: 'board' }))
  const after = await f.snapshot()
  expect(after.clues.filter(clue => clue.text === reason)).toEqual([
    expect.objectContaining({ layer: 'claim', said: '理由' }),
  ])
})

it.each([
  { name: '简称唯一时直接归属', otherLabel: '大厂后端', reason: '不用加班', explicit: true },
  { name: '简称对应多条路线时保留建议', otherLabel: '国企管理岗', reason: '稳定', explicit: false },
])('$name', async ({ otherLabel, reason, explicit }) => {
  const label = '国企技术岗'
  const f = await openMatter({ scenario: 'career', topic: `比较${label}与${otherLabel}` })
  const routes = await ensureRoutes(f, [label, otherLabel])
  const route = routes.find(r => r.label === label)!
  const said = `选国企是因为${reason}`
  vi.mocked(fakeCompletion).mockImplementation(spec => !spec.chat ? completionFrames(spec, sampleOutput(spec))
    : completionFrames(spec, v4Output(spec, [operation('add_reason', {
      detail: reason, quote: reason, route_id: route.id, route_quote: said, source_message_id: userMessageId(spec),
    })])))

  const snapshot = await answer(f, said)
  const saved = snapshot.reasons.find(r => r.text === reason)
  if (explicit) {
    expect(saved).toMatchObject({ route: route.id })
    expect(saved).not.toHaveProperty('suggestedRouteId')
  } else {
    expect(saved).toMatchObject({ route: '', suggestedRouteId: route.id })
  }
})

const scenes = [
  { scenario: 'career', topic: '比较大厂后端与国企技术岗', routes: ['大厂后端', '国企技术岗'],
    reason: '我更看重稳定，家里希望我离家近', explicit: false },
  { scenario: 'career', topic: '比较转产品与留在运营', routes: ['转产品', '留在运营'],
    reason: '喜欢做需求梳理', explicit: true },
  { scenario: 'research', topic: '比较问卷和公开数据', routes: ['问卷', '公开数据'],
    reason: '我能联系到研究对象', explicit: true },
  { scenario: 'research', topic: '比较读研和就业', routes: ['读研', '就业'],
    reason: '我想深入现有课题', explicit: true },
] as const

function hasPlanReason(snapshot: Snapshot, scenario: 'research' | 'career', routeId: string, reasonId: string) {
  const guide = scenarioGuides[scenario]
  const variables = V2LabVariables(snapshot, guide)
  const plan = V2LabPlans(snapshot, guide, variables, V2LabValues(snapshot, variables)).find(p => p.route.id === routeId)
  expect(plan).toBeDefined()
  return plan!.reasons.some(reason => reason.id === reasonId)
}

it.each(scenes)('$scenario · $topic · 逐字理由与归属进入同一台账', async scene => {
  const f = await openMatter(scene)
  const routes = await ensureRoutes(f, scene.routes)
  const first = routes.find(r => r.label === scene.routes[0])!
  const other = routes.find(r => r.label === scene.routes[1])!
  const said = scene.explicit ? scene.reason + '，这是我选' + first.label + '的理由' : scene.reason
  vi.mocked(fakeCompletion).mockImplementation(spec => {
    if (!spec.chat) return completionFrames(spec, sampleOutput(spec))
    const source_message_id = userMessageId(spec)
    return completionFrames(spec, v4Output(spec, [
      operation('add_reason', { detail: scene.reason, quote: scene.reason, route_id: first.id,
        route_quote: scene.explicit && scene.scenario === 'research' ? said : '', source_message_id }),
      operation('add_reason', { detail: '每月能省两千元', quote: '每月能省两千元', route_id: first.id, source_message_id }),
    ]))
  })
  let snapshot = await answer(f, said)
  const reason = snapshot.reasons.find(r => r.text === scene.reason)
  expect(reason, '可信原话应登记成理由实体').toBeDefined()
  expect(snapshot.known.reason).toContain(scene.reason)
  expect(snapshot.reasons.some(r => r.text === '每月能省两千元')).toBe(false)

  if (scene.explicit) {
    expect(reason).toMatchObject({ route: first.id })
    expect(reason).not.toHaveProperty('suggestedRouteId')
  } else {
    expect(reason).toMatchObject({ route: '', suggestedRouteId: first.id })
  }
  // 先在笔记查看归属，进岔路后验证使用同一理由编号。
  await accepted(await f.post({ type: 'configure', routeIds: [first.id, other.id], conditionIds: [] }, undefined, snapshot.seq))
  snapshot = await f.snapshot()
  expect(hasPlanReason(snapshot, scene.scenario, first.id, reason!.id)).toBe(scene.explicit)
  expect(hasPlanReason(snapshot, scene.scenario, other.id, reason!.id)).toBe(false)
  if (scene.explicit) return

  await accepted(await f.post({ type: 'linkReason', reasonId: reason!.id, routeId: first.id }, undefined, reason!.revision))
  snapshot = await f.snapshot()
  const confirmed = snapshot.reasons.find(r => r.id === reason!.id)!
  expect(confirmed).toMatchObject({ route: first.id })
  expect(confirmed).not.toHaveProperty('suggestedRouteId')
  expect(hasPlanReason(snapshot, scene.scenario, first.id, reason!.id)).toBe(true)

  await accepted(await f.post({ type: 'linkReason', reasonId: reason!.id, routeId: other.id }, undefined, confirmed.revision))
  snapshot = await f.snapshot()
  expect(snapshot.reasons.find(r => r.id === reason!.id)).toMatchObject({ route: other.id })
  expect(hasPlanReason(snapshot, scene.scenario, first.id, reason!.id)).toBe(false)
  expect(hasPlanReason(snapshot, scene.scenario, other.id, reason!.id)).toBe(true)

  const moved = snapshot.reasons.find(r => r.id === reason!.id)!
  await accepted(await f.post({ type: 'reason', op: 'edit', id: moved.id, text: '希望通勤时间更短' }, undefined, moved.revision))
  const rewritten = await f.snapshot()
  expect(rewritten.reasons.find(r => r.id === moved.id)).toMatchObject({ route: '', associationStatus: '待关联' })
  expect(hasPlanReason(rewritten, scene.scenario, other.id, moved.id)).toBe(false)
}, 25_000)

it('A1 使用 mark_none、mark_unsure 登记有来源的状态，并跳过已标记的槽位', async () => {
  const f = await openMatter(scenes[2])
  const markers = [
    { op: 'mark_none', slot: 'experience', text: '没有参考经验', status: 'none', next: 'deadline' },
    { op: 'mark_unsure', slot: 'deadline', text: '还不确定什么时候截止', status: 'unsure', next: 'limit' },
  ] as const
  let index = 0
  vi.mocked(fakeCompletion).mockImplementation(spec => {
    if (!spec.chat) return completionFrames(spec, sampleOutput(spec))
    const marker = markers[index]
    const state = spec.state as { notes: { slot: string; status: string }[] }
    if (index === 1) expect(state.notes).toContainEqual(expect.objectContaining({ slot: 'experience', status: 'none' }))
    return completionFrames(spec, v4Output(spec, [operation(marker.op, {
      slot: marker.slot, quote: marker.text, source_message_id: userMessageId(spec),
    })], marker.next, index === 0 ? '什么时候需要定下来？' : '有哪些现实约束？'))
  })
  for (const marker of markers) {
    const snapshot = await answer(f, marker.text)
    expect(snapshot.known[marker.slot]).toBe(marker.text)
    expect(snapshot.knownNotes?.[marker.slot]).toMatchObject({ status: marker.status, source: expect.any(String), turn: index + 1 })
    expect(snapshot.messages!.at(-1)).toMatchObject({ kind: 'question', text: index === 0 ? '什么时候需要定下来？' : '有哪些现实约束？' })
    index += 1
  }
}, 25_000)

it('A1.chat strict 契约接受三种新操作，并拒绝缺少必传字段', () => {
  const draft = {
    understanding: 20, understanding_reason: '要比较的是两条路线', reflection: '',
    next_question: { title: '还有时间约束吗？', slot: 'limit', why: '', options: [], multi: false },
    notes: [], ledger_ops: [
      operation('add_reason', { route_id: 'route-a', detail: '比较稳定', quote: '比较稳定', source_message_id: 'message' }),
      operation('mark_none', { slot: 'experience', quote: '没有', source_message_id: 'message' }),
      operation('mark_unsure', { slot: 'deadline', quote: '不确定', source_message_id: 'message' }),
    ],
    utterance_kind: 'answer', correction: { condition_id: '', value: -1, quote: '' },
    pending_change: { from_reason_id: '', to_text: '', quote: '' }, search_queries: [],
  }
  expect(validateA1Chat(draft)).toMatchObject({ ok: true })
  const { route_quote: _routeQuote, ...incomplete } = draft.ledger_ops[0]
  expect(validateA1Chat({ ...draft, ledger_ops: [incomplete] })).toMatchObject({ ok: false })
})

it('A1.chat.v8 把选项留在提交的问题里', () => {
  expect(A1_CHAT_VERSION).toBe('A1.chat.v8')
  expect(A1_CHAT_INSTRUCTIONS.split('【输入与思考】')[1].split('【下一问】')[0])
    .toContain('思考时只分析用户的处境，选项直接写在提交的问题里，不用在思考里先列出来')
})

it('重新梳理沿用已答背景及没有、不确定，前三轮跳过旧题事实，并可撤回', async () => {
  const f = await openMatter(scenes[2])
  const background = [
    { slot: 'limit', text: '每周只能投入两天', status: 'answered' },
    { slot: 'deadline', text: '还不确定截止时间', status: 'unsure' },
    { slot: 'experience', text: '没有相关经验', status: 'none' },
  ] as const
  await runInDurableObject(f.stub, (_, { storage: { sql } }) => {
    for (const item of background) {
      const id = uuidv7()
      sql.exec("INSERT INTO message(message_id,matter_id,role,kind,text,created_at,updated_at) VALUES(?,?,'user','answer',?,2,2)", id, f.id, item.text)
      sql.exec("INSERT INTO checklist_item(matter_id,slot,value_text,status,origin,note_status,source_message_id,updated_at) VALUES(?,?,?,'confirmed','note',?,?,2)",
        f.id, item.slot, item.text, item.status, id)
    }
  })
  const before = await f.snapshot(), counts = await generationCounts(f)
  await accepted(await f.post({ type: 'editClaim', text: '读研还是就业', changeType: 'decision' }, undefined, before.topicRevision))
  await accepted(await f.post({ type: 'reframeTopic' }, undefined, before.topicRevision + 1))
  expect(await generationCounts(f)).toEqual(counts)
  const reframe = await f.snapshot()
  for (const item of background) {
    expect(reframe.known[item.slot]).toBe(item.text)
    expect(reframe.knownNotes?.[item.slot]).toMatchObject({
      status: item.status, source: before.knownNotes?.[item.slot]?.source, carriedFromTopicRevision: 1,
    })
  }
  const specs: RunSpec[] = []
  const repeats = ['limit', 'deadline', 'experience']
  vi.mocked(fakeCompletion).mockImplementation(spec => {
    specs.push(spec)
    const slot = repeats[specs.length - 1] ?? 'reason'
    return completionFrames(spec, v4Output(spec, [], slot, '请重新说一下' + slot + '？'))
  })
  for (const reply of ['我想比较读研还是就业', '我还在考虑两条路的差异', '我想先了解各自的成长空间']) {
    const state = await answer(f, reply)
    expect(repeats).not.toContain(state.messages!.at(-1)?.slot)
    expect(state.messages!.at(-1)?.text).not.toContain('请重新说一下')
  }
  expect(specs).toHaveLength(3)
  for (const spec of specs) {
    const state = spec.state as { notes: unknown[] }
    expect(state.notes).toEqual(expect.arrayContaining(background.map(item =>
      expect.objectContaining({ slot: item.slot, status: item.status, carriedFromTopicRevision: 1 }))))
    expect(spec.transcript).toContainEqual(expect.objectContaining({ text: background[0].text, basedOnOldTopic: true }))
  }
  const receipt = await accepted(await f.post({ type: 'retractAnswer', slot: 'limit' }))
  await f.wait(receipt.data.taskId)
  expect((await f.snapshot()).known.limit).toBeUndefined()
  expect(await runInDurableObject(f.stub, (_, { storage: { sql } }) =>
    sql.exec("SELECT value_text FROM checklist_item WHERE slot='limit' AND topic_revision=1").one().value_text)).toBe(background[0].text)
}, 25_000)

it('重新梳理前撤回带入的背景信息不会创建生成任务', async () => {
  const f = await openMatter(scenes[0])
  await runInDurableObject(f.stub, (_, { storage: { sql } }) => {
    sql.exec(`INSERT INTO checklist_item(matter_id,slot,value_text,status,origin,updated_at)
      VALUES(?,'limit','只接受本地工作','confirmed','answer',?)`, f.id, Date.now())
  })
  const before = await f.snapshot()
  const counts = await generationCounts(f)
  await accepted(await f.post({ type: 'editClaim', changeType: 'decision', text: '是否回学校继续读书' },
    undefined, before.topicRevision))
  expect((await f.snapshot()).known.limit).toBe('只接受本地工作')
  await accepted(await f.post({ type: 'retractAnswer', slot: 'limit' }))
  const current = await f.snapshot()
  expect(current.known.limit).toBeUndefined()
  expect(current.topicBasis?.needsReframe).toBe(true)
  expect(await generationCounts(f)).toEqual(counts)
})

it('重新梳理后，A1 累积三项背景，保留旧题来源并去重', async () => {
  const f = await openMatter({ scenario: 'research', topic: '在上海读哪所学校' })
  const old = { limit: '必须留在上海', deadline: '三月前完成申请', experience: '去年申请过奖学金' }
  const latest = { limit: '学费家里最多出一半', deadline: '五月底前确认录取', experience: '去过目标学校的开放日' }
  let additions: Partial<typeof old> = old
  vi.mocked(fakeCompletion).mockImplementation(spec => completionFrames(spec, {
    ...v4Output(spec, [], 'none', '还有什么情况会影响你的选择？'),
    notes: Object.entries(additions).map(([slot, value]) => ({
      slot, value, status: 'answered', source_message_id: userMessageId(spec),
    })),
  }))
  const before = await answer(f, Object.values(old).join('；'))
  await accepted(await f.post({ type: 'editClaim', changeType: 'decision', text: '先工作还是读研' },
    undefined, before.topicRevision))
  await accepted(await f.post({ type: 'reframeTopic' }, undefined, before.topicRevision + 1))
  expect((await f.snapshot()).known).toMatchObject(old)

  additions = latest
  const merged = await answer(f, Object.values(latest).join('；'))
  for (const slot of ['limit', 'deadline', 'experience'] as const) {
    expect(merged.known[slot]).toBe(old[slot] + '；' + latest[slot])
    expect(merged.knownNotes?.[slot]).toMatchObject({ carriedFromTopicRevision: 1, source: merged.messages.at(-2)?.id })
  }
  additions = { limit: latest.limit }
  expect((await answer(f, latest.limit)).known.limit).toBe(merged.known.limit)

  const longLimit = '𠮷'.repeat(295)
  additions = { limit: longLimit }
  const truncated = await answer(f, longLimit)
  expect(truncated.known.limit).toBe('多出一半' + '；' + longLimit)
  expect(truncated.knownNotes?.limit?.carriedFromTopicRevision).toBeUndefined()
}, 25_000)

it('先明说倾向、后登记路线时补记倾向，并且不推送重复问题', async () => {
  const f = await openMatter({ scenario: 'career', topic: '毕业后的去向' })
  const preference = '我倾向先工作'
  const repeat = '你目前倾向哪个选项？'
  let turn = 0
  let preferenceId = ''
  vi.mocked(fakeCompletion).mockImplementation(spec => {
    turn++
    const id = userMessageId(spec)
    if (turn === 1) {
      preferenceId = id
      return completionFrames(spec, v4Output(spec, [], 'routes', '另外有什么选择？'))
    }
    const ops = turn === 2 ? [
      operation('add_route', { label: '工作', quote: '先工作', source_message_id: preferenceId }),
      operation('add_route', { label: '读研', quote: '读研', source_message_id: id }),
    ] : []
    return completionFrames(spec, v4Output(spec, ops, 'lean', repeat))
  })

  const first = await answer(f, preference)
  expect(first.known.lean).toBeUndefined()
  expect(first.routeLedger).toEqual([])

  const checkFollowup = async (text: string, since: number) => {
    const next = await answer(f, text)
    expect(next.known.lean).toBe('工作')
    expect(next.routeLedger).toContainEqual(expect.objectContaining({ label: '工作', lean: true, status: 'accepted' }))
    const message = next.messages.at(-1)!
    expect(message).toMatchObject({ kind: 'question', done: true })
    expect(message.text).not.toBe(repeat)
    const published: string[] = []
    for await (const event of matterEvents(f.cookie, f.id, since)) {
      if (event.type === 'text' && event.message === message.id) published.push(event.chunk)
      if (event.type === 'message' && event.message.id === message.id && event.message.text) published.push(event.message.text)
      if (event.seq >= next.seq) break
    }
    expect(published).toEqual([message.text])
    return next
  }
  const second = await checkFollowup('还有读研这个选项', first.seq)
  await checkFollowup('我需要考虑成长空间', second.seq)
}, 25_000)

it('本轮记下无截止日期后换题，只发布最终问题', async () => {
  const f = await openMatter({ scenario: 'research', topic: '选择论文方向' })
  const before = await f.snapshot()
  const text = '没有截止日期'
  const draft = '你需要在什么时候做决定？'
  vi.mocked(fakeCompletion).mockImplementation(spec => completionFrames(spec, v4Output(spec, [
    operation('mark_none', { slot: 'deadline', quote: text, source_message_id: userMessageId(spec) }),
  ], 'deadline', draft)))

  const after = await answer(f, text)
  expect(after.knownNotes?.deadline?.status).toBe('none')
  const question = after.messages.at(-1)!
  expect(question).toMatchObject({ kind: 'question', done: true })
  expect(question.text).not.toBe(draft)
  const published: string[] = []
  for await (const event of matterEvents(f.cookie, f.id, before.seq)) {
    if (event.type === 'text' && event.message === question.id) published.push(event.chunk)
    if (event.type === 'message' && event.message.id === question.id && event.message.text) published.push(event.message.text)
    if (event.seq >= after.seq) break
  }
  expect(published).toEqual([question.text])
})
