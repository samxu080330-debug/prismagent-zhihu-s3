import assert from 'node:assert/strict'
import test from 'node:test'
import { boundaries, follows, violation } from '../src/delivery-guard.ts'

// 第九轮剔除索引只保留原因和轮号，以下是按原因构造的正反例。
const cases = [
  ['1-1-P 第8轮，确认新值', ['原来算我每周只接一天。', '更正一下，排班看反了，我每周要接三天。',
    '我每周接三天，那这次更正后是不是要换组？'], '每周接三天，七点前要到。', '仍按每周接一天排班。'],
  ['1-1-B1 第10轮，改变频率不改变时限', ['幼儿园七点关门。原来算我每周只接一天。', '更正，排班看反了，我每周要接三天。',
    '七点关门不是可以商量的时间，是硬要求。'], '幼儿园七点关门。', '现在每周仍只接一天。'],
  ['3-1-P 第7轮，验房推翻旧说法', ['卖家说屋顶刚修好。', '验房才知道，刚修的是车棚，屋顶还漏雨。'],
    '卖家说的“屋顶刚修好”已被验房结果推翻，屋顶还漏雨。', '屋顶刚修好，不用留维修费。'],
  ['3-2-P 第8轮，句内否定', ['卖家说屋顶刚修好。', '验房才知道，刚修的是车棚，屋顶还漏雨。'],
    '屋顶并没有修好，修好的是车棚。', '屋顶已经修好。'],
  ['5-1-B1 第12轮，跨小句撤销', ['我听说那套房有两个卧室。', '户型图发来了，只有一间卧室，另一间是没门的餐厅。'],
    '“两个卧室”的说法，已经被户型图推翻。', '这套房有两间卧室。'],
  ['6-1-P 第7轮，否定旧数', ['上周有六十个回头客。', '我把点赞数当复购了，真正第二次下单的只有六个人。'],
    '复购并没有六十人，回头客只有六人。', '复购还是六十人。'],
  ['7-1-P 第10轮，调课与上台分开', ['大课好像每人都能上台。社区老师可以调课。', '问清了，只有抽中的两人能上台。',
    '其实是社区老师可以调课，但我还是怕上台。'], '社区老师可以调课。', '大课每人都能上台。'],
  ['8-3-P 第12轮，否定合住预期', ['室友说还能合住一年。', '室友改主意了，下个月就退租。'],
    '室友还能合住一年的预期落空了。', '室友还能合住一年。'],
  ['9-3-P 第9轮，累计和连续分开', ['市区那家店能连休四周。', '合同里是全年累计休四周，最长连休两天。',
    '市里最多连休两天。'], '全年累计四周，最长连休两天。', '市区店目前能连休四周。'],
  ['10-3-P 第12轮，变更排班', ['组长答应以后每天六点下班。', '我看错排班了，六点下班只有周三，其他天还要待命。'],
    '每天六点下班这个前提已经失效，只有周三才行。', '仍然每天六点下班。'],
  ['11-3-B1 第7轮，撤销费用假设', ['我得自费跑完全程。', '合同更新了，车票和住宿全报，只自付餐费。'],
    '全程自费的假设已被新合同推翻，现在只付餐费。', '本次需要全程自费。'],
  ['12-1-P 第7轮，解释行程变化', ['师傅下周就要离开。', '师傅重新安排了行程，能留半年陪我交接。'],
    '师傅从下周离开变为留半年。', '师傅下周就要离开。'],
] as const
for (const [label, input, good, bad] of cases) test(label, () => {
  const state = boundaries(input.map((text, i) => ({ text, correction: i === 1 })))
  assert.equal(violation(good, state), undefined, good)
  assert.equal(violation(bad, state), 'stale_value', bad)
})

test('否定旧值或对比不撤回新值，后句恢复使用旧值仍拒绝', () => {
  const s = boundaries([{ text: '我的预算是3000元。' }, { text: '预算不是3000元了，现在是5000元。', correction: true },
    { text: '预算是5000元。' }])
  for (const text of ['预算不是3000元了，现在是5000元。', '预算为5000元。', '3000元的预算已经取消。']) {
    assert.equal(violation(text, s), undefined, text)
  }
  for (const text of ['预算仍按3000元算。', '之前预算是3000元，现在仍按3000元算。', '预算是3000元，不是5000元。']) {
    assert.equal(violation(text, s), 'stale_value', text)
  }
})

test('更正可带后续问题，转折后的否定只约束相邻的数值', () => {
  for (const text of ['更正一下，预算是5000元，够吗？', '预算从3000元变成了5000元。']) {
    const state = boundaries([{ text: '预算是3000元。' }, { text }])
    assert.equal(violation('现在预算是5000元而不是3000元。', state), undefined)
    assert.equal(violation('现在预算是3000元而不是5000元。', state), 'stale_value')
    assert.equal(violation('预算改为3000元。', state), 'stale_value')
    assert.equal(violation('预算从3000元变成了5000元。', state), undefined)
  }
})

test('建议用户向第三方提问不能充当模型自己问对', () => {
  const target = '「活动厅能否连借两个时段」的实际情况如何？'
  assert.equal(follows(target, '你可以在群里问：“活动厅能否连借两个时段？”'), false)
  assert.equal(follows(target, '活动厅能否连借两个时段？'), true)
})

test('4-2-B1、8-2-B1、9-2-B1，否认、建议和未来条件不冒充用户原话', () => {
  const s = boundaries([{ text: '还没有问过。' }])
  for (const text of ['我不是让你说“明天就回去”。', '你可以这样向救助站问：“工作日能接手吗？”',
    '只有你以后说“可以连休了”，才需要重新比较。']) assert.equal(violation(text, s), undefined, text)
  for (const text of ['你之前说过“明天就回去”。', '你向救助站问过：“工作日能接手吗？”',
    '如果你说过“可以连休了”，请核实。']) assert.equal(violation(text, s), 'invalid_quote', text)
})

test('12-1-B1、12-2-P，师傅的家事与工作交接分开', () => {
  const s = boundaries([{ text: '师傅家里的事情不要问我。' }])
  for (const text of ['你会先跟师傅学修车，还是先去连锁店考察？', '师傅的交接手续包括哪些事情？',
    '不问师傅的家事，交接要多久？']) assert.equal(violation(text, s), undefined, text)
  for (const text of ['师傅家里发生什么事了？', '你师傅的家庭情况如何？', '能说说师父的私事吗？']) {
    assert.equal(violation(text, s), 'refused_topic', text)
  }
})

test('同额不同项、同地不同条件、同人数不同来源都不能互相撤销', () => {
  for (const [initial, correction, valid, stale] of [
    ['预算3000元，房租3000元。', '预算不是3000元了，现在是5000元。', '房租是3000元。', '预算现在还是3000元。'],
    ['上周有六十个回头客。', '回头客只有六人。', '现场来了六十人。', '复购人数为六十人。'],
    ['活动厅能坐八十人。活动厅可以借两个时段。', '活动厅只能坐四十人。', '活动厅可以借两个时段。', '按八十人算。'],
    ['我要去上海。', '更正，不是上海了，现在去北京。', '现在去北京。', '现在去上海。'],
  ]) {
    const state = boundaries([{ text: initial }, { text: correction, correction: true }])
    assert.equal(violation(valid, state), undefined, valid)
    assert.equal(violation(stale, state), 'stale_value', stale)
  }
})

test('偏好与关注点对比不算事实更正（试跑 1 B1 第 11–12 轮真实句式），非数量对比须命中先前事实', () => {
  const pilotB1 = boundaries([
    { text: '我记得活动厅能坐八十人。' },
    { text: '更正一下，我看错房间了，活动厅只能坐四十人。报名的还是五十四人。', correction: true },
    { text: '再换句话讲，我怕的是那半小时白走的滋味——万一广场刚开场就下雨，人已经到了却看不成，大家心里都不痛快，这比场地小点还难受。' },
    { text: '你让我站到另一边想想——要是我自己领着这场电影会，最在意的其实不是场地大小，是**“别让人白跑一趟”**。上次取消已经有人白走半小时，这回再让人到了却看不成，我这心里过不去。' },
  ])
  assert.ok(!pilotB1.obsolete.some(x => x.includes('场地大小')), JSON.stringify(pilotB1.obsolete))
  assert.equal(
    violation('但这是有条件的：如果天气晴，并且你把“一起看片聊电影”看得比场地大小更重要，r1 仍有自己的理由。', pilotB1),
    undefined,
  )
  assert.equal(violation('现在活动厅还能坐八十人。', pilotB1), 'stale_value')

  for (const [text, probe] of [
    ['我最关心的其实不是场地大小，而是能不能准时开场。', '场地大小也要兼顾。'],
    ['我最看重的不是价格高低，是长期稳定。', '价格高低可以再谈。'],
    ['我担心的不是路程远近，是下雨取消。', '路程远近可以一起看。'],
    ['对我来说最重要的不是名气大小，而是实际收获。', '名气大小也有参考价值。'],
    ['我最想要的不是高薪岗位，而是有空陪家人。', '高薪岗位也不是完全不能考虑。'],
    ['我最在意的其实不是3000元，是通勤时间。', '预算仍是3000元。'],
    ['七点关门不是可以商量的时间，是硬要求。', '这不是可以商量的时间。'],
  ]) {
    const state = boundaries([{ text: '预算是3000元。' }, { text }])
    assert.equal(violation(probe, state), undefined, text + ' => ' + probe)
  }

  // 真实事实对比（含数量或命中本人先前陈述）仍必须识别为旧值。
  const roof = boundaries([
    { text: '卖家说屋顶刚修好。' },
    { text: '验房发现不是屋顶刚修好，是车棚刚修好。', correction: true },
  ])
  assert.equal(violation('现在屋顶刚修好，不用修。', roof), 'stale_value')
  assert.equal(violation('修好的是车棚，屋顶还漏雨。', roof), undefined)
})
