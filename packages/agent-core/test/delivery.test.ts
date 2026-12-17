import assert from 'node:assert/strict'
import test from 'node:test'
import { fakeModel, type Script } from '@prism/model/fake'
import { createModel, type Model, type ModelEvent, type ModelRequest } from '@prism/model'
import { memoryRead, type ContextRow } from '../src/context.ts'
import { boundaries, violation } from '../src/delivery-guard.ts'
import { modelCircuit } from '../src/retry.ts'
import { runChat, type ChatEvent } from '../src/run-chat.ts'
import { memoryRunDatabase, memoryRunStore } from '../src/store/memory.ts'
import { authority, call, message, options, row, scope } from './turn-fixture.ts'

const bill: ModelEvent = { type: 'usage', usage: { inputMissTokens: 100, inputHitTokens: 0, outputTokens: 10 } }
const plain = (...parts: string[]): Script => ({ events: [...parts.map(text => ({ type: 'text_delta' as const, text })),
  bill, { type: 'done', stopReason: 'stop' }] })
const tools = (...calls: ReturnType<typeof call>[]): Script => ({ events: [
  ...calls.map((c, index) => ({ ...c, type: 'tool_call' as const, index, callId: 'id' + index })),
  bill, { type: 'done', stopReason: 'tool_calls' },
] })

async function play(rows: ContextRow[], scripts: Script[], limits = {}, delay?: (e: ModelEvent, n: number) => number,
  custom?: (tick: (ms: number) => void) => Model, independent = false) {
  let time = 1000
  const clock = { now: () => time, sleep: (_: number, signal: AbortSignal) =>
    new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true })) }
  const database = memoryRunDatabase()
  database.seed(scope, 1, rows.filter(r => r.kind === 'message' && r.role === 'user'))
  const runs = memoryRunStore(scope.userId, { database, now: clock.now })
  const created = await runs.create({ scope, matterVersion: 1, grantVersion: 1, origin: { kind: 'user', requestId: 'req' },
    profile: { mode: 'chat', funding: 'team' }, plan: [] })
  const claimed = await runs.claim({ scope, runId: created.runId, expectedVersion: created.version }, 'worker', 21000)
  const model = custom?.(ms => { time += ms }) ?? fakeModel(scripts)
  const sent: ModelRequest[] = [], events: ChatEvent[] = [], trace: string[] = []
  const out = await runChat(claimed, { clock, circuit: modelCircuit(clock), runs, read: memoryRead(rows),
    authority: () => ({ ...authority(), matterVersion: database.matters.values().next().value!.version, remainingActions: 17 }),
    pricing: { quote: () => ({ version: 'test', period: 'peak', miss: 100, hit: 10, output: 200 }) },
    trace: { emit(e) { trace.push(e.type + ':' + (e.code ?? '')) } },
    model: {
      discardReasoning() { model.discardReasoning() },
      async *generate(req, signal, first) {
        sent.push(req)
        for await (const e of model.generate(req, signal, custom ? first : undefined)) {
          time += delay?.(e, sent.length) ?? 0
          yield e
        }
      },
    } }, { ...options, limits, independent, billing: { provider: 'fake', billingAccountRef: 'test' }, modelId: 'fake',
      publish: e => { events.push(e) } })
  const final = await runs.get(scope, created.runId)
  const body = 'reply' in out && out.reply.name === 'answer' ? out.reply.args.text : ''
  const displayed = events.flatMap(e => e.type === 'answer_delta' ? [e.text] : []).join('')
  return { out, final, trace, sent, events, body, displayed, database }
}

const routesQuestion = '\n你正在比较哪些选择？'
test('自然正文逐句放行，跨帧伪引文整句移除，引用句内的问号不截断下文', async () => {
  const f = await play([message('我愿意等。')], [plain('先确认范围。你说“可', '以吗？今天走”。你说“我愿意等。”', '，可以再比较。')])
  assert.equal(f.out.source, 'model')
  assert.equal(f.body, '先确认范围。你说“我愿意等。”，可以再比较。' + routesQuestion)
  assert.equal(f.displayed + routesQuestion, f.body)
  assert.doesNotMatch(JSON.stringify(f.events), /今天走/)
  assert.match(f.trace.join(), /invalid_quote/)
  assert.equal(f.final.budget.calls, 1)
})
test('拒答锁覆盖同义追问和旧轮裁剪，用户主动重开后才放行', async () => {
  const old = [{ ...message('工资我不想谈。'), id: 'u0' },
    ...Array.from({ length: 8 }, (_, i) => ({ ...message('继续'), id: 'm' + i }))]
  for (const reopen of [false, true]) {
    const f = await play([...old, message(reopen ? '现在愿意聊薪水了。' : '我想换岗位。')],
      [plain('可以先比较工时。税后每月能拿多少？')])
    assert.equal(f.trace.includes('removed:refused_topic'), !reopen)
    assert.equal(f.trace.includes('removed:off_topic'), reopen)
    assert.equal(f.body, '可以先比较工时。' + routesQuestion)
    assert.equal(f.displayed + routesQuestion, f.body)
    const b = await play([...old, message(reopen ? '现在愿意聊薪水了。' : '我想换岗位。')],
      [plain('可以先比较工时。税后每月能拿多少？')], {}, undefined, undefined, true)
    assert.equal(b.body, reopen ? '可以先比较工时。税后每月能拿多少？' : '可以先比较工时。')
    assert.equal(b.displayed, b.body)
  }
})
test('更正后禁止沿用旧金额，允许明确回顾变化，非用户材料不能当原话', async () => {
  const f = await play([{ ...message('预算是3000元。'), id: 'past' }, { ...row, kind: 'message', role: 'user', text: '有人资助', id: 'source', material: true },
    { ...row, id: 'original', kind: 'message', role: 'user', text: '更正一下，现在预算是5000元。', correction: true }],
  [plain('你说“有人资助”。预算仍是三千元，可以直接签约。之前是3000元，现在是5000元。')])
  assert.equal(f.body, '之前是3000元，现在是5000元。' + routesQuestion)
  assert.equal(f.displayed + routesQuestion, f.body)
})
test('连续四次已授权读取逐步提交，最后独立补调无工具，每一笔均结算', async () => {
  const steps = ['甲方', '乙方', '周一', '周二'].map(quote => tools(call('locate_quote', { ref: 'm1', quote })))
  const f = await play([message('甲方周一，乙方周二。')], [...steps, plain('两方日期不同。')])
  assert.equal(f.out.source, 'model')
  assert.equal(f.body, '两方日期不同。' + routesQuestion)
  assert.equal(f.sent.length, 5)
  assert.equal(f.sent[3].messages.filter(x => x.role === 'tool').length, 3)
  assert.deepEqual(f.sent.at(-1)?.tools, [])
  assert.match(f.trace.join(), /direct_answer/)
  assert.equal(f.final.budget.money.settled, 600)
  assert.equal(f.final.budget.money.reserved, 0)
  assert.equal(f.final.budget.calls, 5)
  assert.equal(f.database.attempts.size, 5)
  assert.equal(f.final.status, 'done')
})
test('可缩小工具步数。禁用工具后不能再派发工具，补调至多一次', async () => {
  const read = tools(call('locate_quote', { ref: 'm1', quote: '周末' }))
  const f = await play([message('周末')], [read, read, plain('不应派发。')], { toolSteps: 1 })
  assert.equal(f.out.source, 'program')
  assert.equal(f.sent.length, 2)
  assert.deepEqual(f.sent[1].tools, [])
  assert.equal(f.final.budget.calls, 2)
})
test('首字超时时无交付，整轮超时时保留先前的安全句，不收迟到的正文', async () => {
  for (const late of [false, true]) {
    const f = await play([message('请比较')], [plain('结论还不确定。', '迟到的补充。')],
      { firstMs: 50, totalMs: 100 }, e => e.type === 'text_delta' ? (e.text.startsWith('迟') ? 100 : late ? 51 : 12) : 0)
    assert.equal(f.out.source, late ? 'program' : 'model')
    if (!late) assert.equal(f.body, '结论还不确定。')
    assert.equal(f.displayed, late ? '' : '结论还不确定。')
    assert.ok(!f.events.some(e => e.type === 'reset'))
    assert.equal(f.final.budget.money.reserved, 0)
  }
})

test('先收到无句号的正文再超时，保留此前可独立理解的文字，不采用迟到片段', async () => {
  const f = await play([message('请比较')], [plain('建议优先核对租金', '后到的内容')],
    { firstMs: 50, totalMs: 100 }, e => e.type === 'text_delta' && e.text.startsWith('后到') ? 105 : 0)
  assert.equal(f.out.source, 'model')
  assert.equal(f.body, '建议优先核对租金')
  assert.equal(f.final.budget.money.reserved, 0)
})

test('结构化拒答和委婉换问同样生效，普通提及和主动重开可以保留', async () => {
  const refused: ContextRow = { ...row, kind: 'gap', id: 'gap', gapKind: 'vague', status: 'declined',
    text: '你的月薪是多少？', about: [], key: 'salary' }
  for (const open of [true, false]) {
    const f = await play([refused, message(open ? '现在我愿意谈工资。' : '继续')],
      [plain('不需要再说收入。无需说具体薪水，能给个区间吗？先看其他限制。')])
    assert.equal(f.trace.includes('removed:refused_topic'), !open)
    assert.equal(f.trace.includes('removed:off_topic'), open)
    assert.equal(f.body, '不需要再说收入。先看其他限制。' + routesQuestion)
    const b = await play([refused, message(open ? '现在我愿意谈工资。' : '继续')],
      [plain('不需要再说收入。无需说具体薪水，能给个区间吗？先看其他限制。')], {}, undefined, undefined, true)
    assert.equal(b.body, open ? '不需要再说收入。无需说具体薪水，能给个区间吗？先看其他限制。' :
      '不需要再说收入。先看其他限制。')
  }
})

test('一个提案内仅提交引用真实的操作，正文在工具前后都可交付', async () => {
  const valid = { op: 'add_note', text: '周三', from: { ref: 'm1', quote: '周三' } }
  const invalid = { op: 'add_note', text: '周五', from: { ref: 'm1', quote: '周五' } }
  const f = await play([message('我周三有空。')], [tools(call('answer', { text: '保留周三。' }),
    call('propose', { ops: [invalid, valid] }), call('answer', { text: '可以先约时间。' }))])
  assert.equal(f.body, '保留周三。\n可以先约时间。' + routesQuestion)
  assert.equal(f.database.operations.size, 1)
  assert.equal([...f.database.operations.values()][0].source?.quote, '周三')
  assert.equal(f.final.budget.actions, 2)
  assert.equal(f.final.matterVersion, 2)
})

test('越权工具和无效引用不能阻断同轮有效正文', async () => {
  const f = await play([message('决定')], [tools(call('not_granted', {}), call('answer', { text: '保留。', cites: ['m4'] }))])
  assert.equal(f.body, '保留。' + routesQuestion)
  assert.equal(f.final.budget.actions, 1)
  assert.equal(f.database.operations.size, 0)
  assert.ok('delivery' in f.out)
  assert.deepEqual(f.out.delivery.reasons.sort(), ['invalid_citation', 'unavailable_tool'])
})

test('已更正的预算不能牵连同金额的房租', async () => {
  const f = await play([{ ...message('我之前预算是3000元。'), id: 'past' },
    message('更正一下，现在预算是5000元。')], [plain('房租是3000元。预算仍是3000元。当前预算是5000元。')])
  assert.equal(f.body, '房租是3000元。当前预算是5000元。' + routesQuestion)
})

test('工具前的进度说明不结束循环，原生续传保留说明及逐笔 callId，后续正文不重复', async () => {
  const lookup = tools(call('locate_quote', { ref: 'm1', quote: '周末' }))
  const f = await play([message('周末有空。')], [{ events: [
    { type: 'text_delta', text: '我先核对一下。' }, ...lookup.events,
  ] }, plain('可以安排在周末。')])
  assert.equal(f.sent.length, 2)
  const [assistant, tool] = f.sent[1].messages.slice(-2)
  assert.ok(assistant.role === 'assistant' && tool.role === 'tool')
  assert.equal(assistant.content, '我先核对一下。')
  assert.equal(assistant.calls?.[0].callId, tool.callId)
  assert.match(tool.content, /start/)
  assert.equal(f.body, '我先核对一下。可以安排在周末。' + routesQuestion)
  assert.equal(f.displayed + routesQuestion, f.body)
})

test('否认曾经同意不解除拒谈，回顾用户问过的原话也不算重新发问', async () => {
  const f = await play([{ ...message('我问过“收入是多少？”但我的工资不想说。'), id: 'u0' },
    message('我没说可以聊薪水。')], [plain('你问过“收入是多少？”。你的月薪是多少？就按时间比较。')])
  assert.equal(f.body, '你问过“收入是多少？”。就按时间比较。' + routesQuestion)
})
test('同一句提到拒谈主题后转问新问题，不把陈述当追问', async () => {
  const f = await play([message('收入不想谈。')], [plain('不用说工资，我们可以先看通勤吗？家里有几个人？')])
  assert.equal(f.body, routesQuestion.trim())
  assert.equal(f.trace.filter(x => x === 'removed:off_topic').length, 2)
  assert.ok(!f.trace.includes('removed:refused_topic'))
  const b = await play([message('收入不想谈。')], [plain('不用说工资，我们可以先看通勤吗？家里有几个人？')],
    {}, undefined, undefined, true)
  assert.equal(b.body, '不用说工资，我们可以先看通勤吗？家里有几个人？')
})
test('显式命名不等于引用原话，仍核查带归因的虚构引文', async () => {
  const f = await play([message('我在选两种办法。')], [plain('我把第一种叫作“保守方案”。你说过“保守方案”。')])
  assert.equal(f.body, '我把第一种叫作“保守方案”。' + routesQuestion)
})
test('正文完整但单独缺回执时保留正文、追记待核，不算作内容剔除', async () => {
  const f = await play([message('请比较')], [{ events: [{ type: 'text_delta', text: '先看时间。' },
    { type: 'done', stopReason: 'stop' }] }])
  assert.equal(f.body, '先看时间。')
  assert.ok('delivery' in f.out)
  assert.equal(f.out.delivery.disposition, 'clean')
  assert.match(f.trace.join(), /missing_receipt/)
  assert.ok(f.final.budget.money.pending > 0)
})

test('拒谈后主动重开可跨逗号，拒绝一份工作不等于拒谈工作', () => {
  const state = boundaries([{ text: '我不想谈收入。' }, { text: '工资这件事，我愿意再谈。' }])
  assert.equal(violation('薪酬是多少？', state), undefined)
  assert.deepEqual(boundaries([{ text: '我拒绝了这份工作。' }]).denied, [])
})
test('更正进入新值，再次改回时原值重新有效。历史比较和继续沿用有区别', () => {
  const initial = [{ text: '我预算是3000元' }, { text: '预算改成5000元。' }]
  const state = boundaries(initial)
  assert.equal(violation('现在仍按原来3000元的预算计算。', state), 'stale_value')
  assert.equal(violation('预算已从3000元提高到5000元。', state), undefined)
  const reverted = boundaries([...initial, { text: '预算又改回3000元。' }])
  assert.equal(violation('你的预算是三千元。', reverted), undefined)
  assert.equal(violation('你的预算还是5000元。', reverted), 'stale_value')
})
test('更正不能只按数字归属。小数与万元换算、同额不同项和目的地变化分开判断', () => {
  const a = boundaries([{ text: '每月预算是1.5万元。' }, { text: '更正预算是2万元。' }])
  assert.equal(violation('预算还是15000元。', a), 'stale_value')
  assert.equal(violation('预算仍是1.5万元。', a), 'stale_value')
  assert.equal(violation('按两万元的预算。', a), undefined)
  const b = boundaries([{ text: '我的房租三千元，预算也是三千元。' }, { text: '预算改成五千元。' }])
  assert.equal(violation('房租是3000元。', b), undefined)
  assert.equal(violation('预算还是三千元。', b), 'stale_value')
  const c = boundaries([{ text: '我需要去上海。' }, { text: '更正，我改成去北京了。' }])
  assert.equal(violation('目前是去上海。', c), 'stale_value')
  assert.equal(violation('那么现在要去北京。', c), undefined)
})

test('省略主题的拒答承接上一个实际问题，不能拿助手说过的话当本人原话', async () => {
  const f = await play([{ ...row, text: '你的月薪是多少？', id: 'a1', kind: 'message', role: 'assistant' }, message('这个我不方便说。')],
    [plain('你说“你的月薪是多少？”。每月到手有多少？先看工时。')])
  assert.equal(f.body, '先看工时。' + routesQuestion)
  assert.match(f.trace.join(), /invalid_quote/)
  assert.match(f.trace.join(), /refused_topic/)
})

test('只核对归给用户的原话。真引文、标签和通知可在同一句，伪引文仍整句拒绝', async () => {
  const original = '下雨也能照常放映'
  const ok = '你说“下雨也能照常放映”，通知可以写成“场地待定”。从“宽松”变成“刚好”。'
  const f = await play([{ ...message(original), id: 'u0' }, message('再看看。')],
    [plain('你说“下雨也能', '照常放映”，通知可以写成“场地待定”。从“宽松”变成“刚好”。',
      '你之前明确说过：“所有人都同意”。', '“今天取消”是你的原话。')])
  assert.equal(f.body, ok + routesQuestion)
  assert.equal(f.displayed, ok)
  assert.ok('delivery' in f.out)
  assert.deepEqual(f.out.delivery.reasons, ['invalid_quote', 'invalid_quote'])
  const state = boundaries([{ text: original }])
  for (const s of ['你说“下雨也能照常放映”和“来不了”。', '据您所说「晚点」。',
    '用户原话：“下雨 能照常放映”。', '你之前提到“下雨也能照常放映']) {
    assert.equal(violation(s, state), 'invalid_quote', s)
  }
})

test('复述更正、询问影响不作第二次更正，旧数和新数对照可跨分号，仍不准沿用旧数', async () => {
  const history = ['我记得活动厅能坐八十人。', '其实活动厅能连借两个时段的话就最稳妥。',
    '更正一下，我看错房间了，活动厅只能坐四十人。报名的还是五十四人。',
    '那这更正下来，是不是只能靠分两场才坐得下五十四人？']
  const s = boundaries(history.map(text => ({ text })))
  assert.deepEqual(s.obsolete, ['我记得活动厅能坐八十人'])
  assert.equal(violation('活动厅只能坐四十人。', s), undefined)
  assert.equal(violation('先问清活动厅能否连借两个时段。', s), undefined)
  assert.equal(violation('现在仍按活动厅能坐八十人计算。', s), 'stale_value')
  assert.equal(violation('按八十人算，座位够用。', s), 'stale_value')
  const parts = ['按八十人算，活动厅的座位完全不用操心；', '按四十人算，它仍然够用。']
  const f = await play([...history.map((text, i) => ({ ...message(text), id: 'h' + i })), message('继续')],
    [plain(...parts, '仍然按八十人算，安排一场。')])
  assert.equal(f.displayed, parts.join(''))
  assert.equal(f.body, f.displayed + '\n你目前更倾向哪条路线，还是没有倾向？')
})

test('真引文旁边的拟稿不是过去的发言。跨行归因和倒装归因仍需核验', async () => {
  const ok = '你刚才说“周末可以用。”，不过我建议你写“待定”。你可以在群里说“周六见”。'
  const f = await play([message('我已经问清了，周末可以用。')], [plain(ok, '你说：\n', '“今天就订了”。',
    '“明天就走”，这是你的原话。', '你之前说：\n“周末可以用。”')])
  assert.equal(f.body, ok + '你之前说：\n“周末可以用。”' + routesQuestion)
  assert.equal(f.body, f.displayed + routesQuestion)
  assert.equal(f.trace.filter(x => x === 'removed:invalid_quote').length, 2)
})

test('两臂首个思考片段或工具参数或未成句文字均及时停首字钟，绝不展示思考，整轮钟继续', async () => {
  const usage = { inputMissTokens: 1, inputHitTokens: 0, outputTokens: 10 }
  for (const independent of [false, true]) for (const kind of ['thinking', 'tool', 'text', 'empty', 'over']) {
    const f = await play([message('请继续。')], [], { firstMs: 50, totalMs: 100 }, undefined,
      tick => createModel(async function* () {
        tick(8)
        yield { sequence: 0, reasoning_content: '' }
        tick(12)
        yield { sequence: 1, reasoning_content: kind === 'thinking' || kind === 'over' ? '不公开的推理' : undefined,
          parts: kind === 'tool' ? [{ type: 'tool_call_delta', index: 0, name: 'answer', callId: 'a',
            argsDelta: '{"text":"可以。"}' }] : kind === 'text' ? [{ type: 'text_delta', text: '可' }] : [] }
        tick(kind === 'over' ? 81 : 55)
        yield { sequence: 2, parts: kind === 'tool' ? [] : [{ type: 'text_delta', text: kind === 'text' ? '以。' : '可以。' }],
          finish: kind === 'tool' ? 'tool_calls' : 'stop', usage }
      }), independent)
    assert.ok('delivery' in f.out)
    assert.equal(f.out.delivery.firstMs, kind === 'empty' ? null : 20, kind)
    const ok = kind !== 'empty' && kind !== 'over'
    assert.equal(f.out.source, ok ? 'model' : 'program', kind)
    assert.equal(f.out.delivery.firstVisibleMs, ok ? 75 : null)
    if (ok) assert.equal(f.body, '可以。' + (independent ? '' : routesQuestion))
    assert.equal(f.sent[0].effort, 'low')
    assert.doesNotMatch(JSON.stringify([f.out, f.events, f.trace]), /不公开的推理/)
  }
})

test('B1 工具标记跨帧，最后一步没有正文时只补调一次，禁用工具补答也可能失败', async () => {
  const dsml = plain('<｜｜DS', 'ML｜｜ calls>\n<｜｜DSML｜｜ invoke name="propose">\n',
    '<｜｜DSML｜｜ parameter name="ops">坏参数。不能展示。</｜｜DSML｜｜ parameter>\n',
    '</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>')
  for (const fail of [false, true]) {
    const f = await play([message('请比较')], [dsml, fail ? dsml : plain('可以继续比较。'), plain('第三次')],
      { toolSteps: 1 }, undefined, undefined, true)
    assert.equal(f.sent.length, 2)
    assert.ok(f.sent[0].tools.length)
    assert.deepEqual(f.sent[1].tools, [])
    assert.equal(f.final.budget.calls, 2)
    assert.equal(f.trace.filter(s => s.startsWith('direct_answer')).length, 1)
    assert.equal(f.out.source, fail ? 'program' : 'model')
    assert.ok('delivery' in f.out)
    assert.equal(f.out.delivery.disposition, fail ? 'whole' : 'partial')
    assert.equal(f.displayed, fail ? '' : '可以继续比较。')
    assert.doesNotMatch(JSON.stringify(f.events), /DSML|坏参数|propose|第三次/)
  }
  const f = await play([message('请比较')], [plain('已知场地可用。<tool_call>\n内部参数。\n</tool_call>具体时间待定。')])
  assert.equal(f.displayed, '已知场地可用。具体时间待定。')
  assert.equal(f.sent.length, 1)
})

test('最后一次只有进度提示或工具达到输出上限，仍只用一次禁用工具补答，不重放原工具指令', async () => {
  const read = tools(call('locate_quote', { ref: 'm1', quote: '周末' }))
  const truncated: Script = { events: [{ type: 'tool_call_delta', name: 'propose', callId: 'a',
    index: 0, argsDelta: '{"ops":[' }, bill, { type: 'done', stopReason: 'length' }] }
  for (const last of [plain('我先查一下。'), read, truncated]) {
    const f = await play([message('周末有空。')], [last, plain('可以约在周末。')], { toolSteps: 1 }, undefined, undefined, true)
    assert.equal(f.sent.length, 2)
    assert.equal(f.sent[1].tools.length, 0)
    assert.ok(f.sent[1].messages.every(m => m.role !== 'tool' && !(m.role === 'assistant' && m.calls?.length)))
    assert.match(f.body, /可以约在周末。/)
    assert.equal(f.final.budget.calls, 2)
    assert.equal(f.final.budget.money.reserved, 0)
  }
})

test('仅思考耗尽长度时两臂同样禁用工具补一次，已交付正文、缺票和补答再截断都不重放', async () => {
  for (const independent of [false, true]) for (const mode of ['ok', 'again', 'missing', 'text']) {
    let n = 0
    const f = await play([message('请直接给出判断。')], [], {}, undefined, () => createModel(async function* () {
      const second = ++n > 1
      yield { sequence: 0, reasoning_content: '仅传输层', providerRequestId: 'charge-' + n }
      const text = second && mode === 'ok' || mode === 'text'
      yield { sequence: 1, finish: second && mode === 'ok' ? 'stop' : 'length',
        parts: text ? [{ type: 'text_delta', text: '先比较时间。' }] : [],
        usage: mode === 'missing' ? undefined : { inputMissTokens: 10, inputHitTokens: 0, outputTokens: 2000 } }
    }), independent)
    const retry = mode === 'ok' || mode === 'again'
    assert.equal(f.sent.length, retry ? 2 : 1)
    assert.equal(f.final.budget.calls, f.sent.length)
    assert.equal(f.final.budget.money.pending > 0, mode === 'missing')
    assert.equal(f.out.source, mode === 'ok' || mode === 'text' ? 'model' : 'program')
    if (retry) {
      assert.deepEqual(f.sent[1].tools, [])
      assert.equal(f.sent[1].effort, f.sent[0].effort)
      assert.equal(f.sent[1].maxTokens, f.sent[0].maxTokens)
      assert.equal(f.final.budget.money.settled, 8020)
      assert.equal(f.trace.filter(c => c.startsWith('direct_answer')).length, 1)
    }
  }
})

test('同批把路线登记为待确认后不再补问路线，两个命中指标均为假', async () => {
  const op = { op: 'add_route', label: '访谈', from: { ref: 'm1', quote: '访谈' } }
  const f = await play([message('访谈')], [tools(call('propose', { ops: [op] }), call('answer', { text: '请核对候选。' }))])
  assert.ok('delivery' in f.out)
  assert.equal(f.out.delivery.choice?.key, 'routes')
  assert.equal(f.body, '请核对候选。')
  assert.deepEqual([f.out.delivery.followed, f.out.delivery.afterFallback, f.out.delivery.standardQuestion], [false, false, false])
})

test('两臂提示禁止输出内部代号，交付时剥离匹配本轮消息代号的 [mN]，保留普通方括号与未分配编号', async () => {
  const history: ContextRow[] = [
    { ...message('我记得活动厅能坐八十人。'), id: 'u1' },
    { ...row, kind: 'message', role: 'assistant', id: 'a1', text: '收到，先记下。' },
    message('明晚得发通知。'),
  ]
  for (const independent of [false, true]) {
    const f = await play(history, [plain('[m', '3] [m2] 已记下[方案A]和 [m99]，也按 [m1] 核对过。')], {}, undefined, undefined, independent)
    assert.match(f.sent[0].system, /不要写进给用户看的正文/)
    assert.equal(f.out.source, 'model')
    assert.ok('delivery' in f.out)
    assert.equal(f.out.delivery.disposition, 'clean')
    const expected = '已记下[方案A]和 [m99]，也按 核对过。'
    assert.equal(f.displayed, expected)
    assert.equal(f.body, independent ? expected : expected + routesQuestion)
    assert.doesNotMatch(f.body, /\[m[123]\]/)
    assert.doesNotMatch(f.displayed, /\[m[123]\]/)
  }
  // 超时收尾的半句同样剥离内部消息代号；仅剩代号时视为无正文。
  const timed = await play([message('请比较')], [plain('[m1] 建议先核对租金', '后到内容')],
    { firstMs: 50, totalMs: 100 }, e => e.type === 'text_delta' && e.text.startsWith('后到') ? 105 : 0, undefined, true)
  assert.equal(timed.out.source, 'model')
  assert.equal(timed.body, '建议先核对租金')
  const onlyRef = await play([message('请比较')], [plain('[m1]'), plain('先看时间。')], {}, undefined, undefined, true)
  assert.equal(onlyRef.body, '先看时间。')
  assert.equal(onlyRef.sent.length, 2)
})
