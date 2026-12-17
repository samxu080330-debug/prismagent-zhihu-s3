// 仅以已授权的本人原话建立边界。支持词面改写，隐喻等语义问题需另行复核。
export type TextViolation = 'invalid_quote' | 'refused_topic' | 'stale_value'
export interface Utterance { text: string, correction?: boolean, inReplyTo?: string }
export interface Boundaries { originals: string[], denied: string[], obsolete: string[] }

const family = /私事|隐私|私人生活|家事|家里.{0,6}(?:事|情况|怎么|什么)|家庭情况|家庭状况|私生活|家中.{0,5}事/
const groups = [
  /工资|月薪|年薪|薪资|薪水|收入|挣多少钱|赚多少|每月.{0,5}拿多少|到手|报酬|薪酬|月入|年入|进账|挣多少|税后/,
  /存款|存了多少|积蓄|存折|存钱|存下|储蓄|银行余额|手头有多少|有多少余钱|有多少存/,
  /负债|欠款|欠债|欠了?|债务|还贷|外债|借款|贷款余额/,
  /首付|购房款|买房的钱|第一笔房款/,
  /病情|诊断|病因|什么病|身体.{0,4}问题|患.{0,3}病|健康状况|生了什么病|症状|病史/,
  /前任|上一段感情|那段感情|恋爱史|情史|以前的感情|过去的感情|上段关系/,
  /姓名|名字|真名|叫什[么麽]|叫什么|怎么称呼|姓什[么麽]|全名/,
  /地址|住址|住[在到]?哪|家在|小区|门牌|住的地方|居住地|具体位置|住宅|住什么地方/,
  /净利|盈利|利润|赚了多少|一年.{0,5}赚|净赚|纯利|盈余/,
  family,
  /预算|费用上限|能花多少|花费上限|花多少钱|预算上限|预算范围|价位/,
  /倾向|偏好|偏向|更想选|更喜欢|偏爱|更看好/,
  /路线|哪些选择|什么选项|比较哪些|哪几条路|哪些方案|哪几个选择/,
  /限制|约束|不能突破|不能接受|底线|硬性要求/,
  /截止|期限|最迟|最晚|什么时候.{0,6}(决定|定下)|哪天.{0,5}(决定|定)|何时.{0,6}决定/,
  /经历|经验|做过|试过|尝试过|体验过/,
  /准点走|准时下班|按时下班|几点下班|几点走|加班|按点走|准点下班/,
  /错峰|调班|调整.{0,4}(上下班|工作时间)|弹性.{0,3}(上下班|时间)/,
  /通勤|路程|上下班.{0,3}(多远|多久)|路上.{0,3}(多长|多久)/,
  /自费|自付|报销|全报|垫付|费用.{0,4}承担|自己.{0,3}掏钱/,
  /手机号码?|电话号码?|联系方式|手机号|联系号码/,
  /回头客|复购|回购|再次购买|重复购买|第二次下单/,
]
const people = [/姐姐|姐(?!妹)/, /弟弟/, /父亲|爸爸|老爸/, /母亲|妈妈|老妈/, /朋友|伙伴|合伙人/, /师傅|师父/, /老师|教师/, /室友/]
const denial = /不想.{0,4}(说|谈|问|聊|讲|报|透露|讨论|提及)|不(愿意?|方便|便).{0,3}(提|说|谈|聊|讲|告诉|回答|公开|透露)|不说|不聊|不谈|不告诉|不回答|不透露|不公开|拒答|拒绝.{0,3}(?:回答|透露|谈|讨论|提供|公开|说)|别.{0,3}(问|提|聊)|不要.{0,3}(问|提|聊)|跳过|保密/
const reopen = /愿意.{0,3}(谈|聊|说|回答|提供|透露)|可以.{0,3}(再问|问|说|聊|谈|告诉|透露|讨论)|重新.{0,3}(说|谈|聊|讨论)|我主动.{0,3}(说|提)|还是.{0,2}(说|聊)一下|想谈谈/
const correcting = /更正|改口|说错|记错|改成|改为|改回|恢复到|看反了|看错|纠正|改主意|其实是|从.{1,28}变[为成]|不是[^。！？]+(?:而是|[，,](?:现在|其实)?是)/
const past = /之前|以前|当时|曾经|原来|过去|旧[值说]|一开始|先前|起初|原先|早先|原本|最初|此前|误以为|误记|已取消|不再|并非|不是|不能按|排除|不成立|作废|已失效|已更正|说错|不属实|有误|不适用/
const explicitPresent = /目前|现在|仍然?|依然|继续按|如今|现状|照旧|还是按|实际上|仍按/
const askWords = /[?？]|(?:能否|能不能|可以|方便|是否|想请你|请你?|告诉我|说说|聊聊|补充一下|透露一下|想知道|能给我).{0,18}(?:说|告诉|补充|讲|介绍|透露|聊|分享|提供|确认|回答|谈谈)|(?:多少|几[个点天时次]|哪[里些个一]|什么|怎么|多长|多久|如何|能否|是否|吗|呢)[^。！]{0,12}$/
const compact = (s: string) => s.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '')
const core = (s: string) => compact(s).replace(/我(?:的|们)?|你(?:的|们)?|(?:不想|不方便|不愿意?|不要|别再|别|不再|不)(?:告诉|谈|再问|问|讲|说|聊|报|透露|提|讨论|回答)?|这个|一下|多少|什么|具体|还是|有些|目前|关于|能否|是否|如何|情况|实际|[了的呢吗呀啊]/g, '')
const words = (s: string) => new Set(Array.from(s).slice(1).map((_, i) => s.slice(i, i + 2)))

export function sameTopic(a: string, b: string) {
  // 数字或单位相同不能证明是同一个主题，例如房租与预算可能碰巧相等。
  const topic = (s: string) => core(s).replace(/\d+(?:元|块|万|天|周|年|个|分钟|小时|次|人)?/g, '')
  const x = topic(a), y = topic(b)
  if (!x || !y) return false
  const owner = people.find(person => person.test(a))
  if (owner && !owner.test(b) && (people.some(p => p.test(b)) || /你(?:自己|本人|的)(?:工资|存款|收入|薪水)/.test(b))) return false
  // 同一人名及“事情”两个字不能把业务交接扩大成家事。
  if (groups.some(g => g.test(a) && g.test(b))) return true
  if (family.test(a) && !family.test(b)) return false
  if (x.length >= 2 && y.includes(x) || y.length >= 2 && x.includes(y)) return true
  const w = words(x), v = words(y)
  const common = [...w].filter(s => v.has(s)).length
  return common >= 2 && common >= Math.min(w.size, v.size) * 0.4
}

// 引文中的问号属于原说话人。陈述已知事实再转问时，只核对实际提问的部分。
function questionText(text: string) {
  const s = text.replace(/[“「『‘"']([^”」』’"']*)[”」』’"']/g, (_, value: string) =>
    value.replace(/[？?]/g, ''))
  const parts = s.split(/[，,]/)
  while (parts.length > 1 && /已知|已经|确认过|说过|知道了|不问|不谈|不聊|明白了|不必|无需|不需要|不用|不再/.test(parts[0]) &&
    !/[?？]/.test(parts[0]) && !/区间|范围|大概|大约|至少|最多|底线|具体数|方便透露|高于|低于/.test(parts.slice(1).join(''))) {
    parts.shift()
  }
  return parts.join('，').trim()
}
export function isQuestion(text: string) {
  // 建议发给第三方的话，不是助手在向本人提问。
  if (/(?:你|您)(?:也)?(?:可以|不妨|最好).{0,12}(?:说|写|问)[：:]?[“「][^”」]*[”」][。！.!]*\s*$/.test(text)) return false
  const s = questionText(text)
  if (/^(?:你|您).{0,6}(?:问|说|写|提)(?:过|道|了)?[：:]?[“「『‘"'].*[”」』’"'][。.!！]*$/.test(s)) return false
  return /[?？]/.test(s) || askWords.test(s) && !/(?:不必|不会|无需|不用|不需要|不再|别再|不方便)(?:再|继续)?(?:问|说|讲|聊|提|回答|提供|透露|讨论)/.test(s.replace(/[，,].*$/, ''))
}
export function asksAbout(topic: string, text: string) {
  return isQuestion(text) && sameTopic(topic, questionText(text))
}
const pairs: Record<string, string> = { '“': '”', '‘': '’', '「': '」', '『': '』', '"': '"', "'": "'" }
const endQuote = new Set(Object.values(pairs))
function apostrophe(text: string, i: number) {
  return text[i] === "'" && /[A-Za-z]/.test(text[i - 1] ?? '') && /[A-Za-z]/.test(text[i + 1] ?? '')
}

// 引号内的句号不能切开引文。返回尚未封口的尾部，跨帧时不把半句交给前端。
export function sentences(text: string, flush = true) {
  const complete: string[] = []
  const stack: string[] = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (apostrophe(text, i)) continue
    if (c === stack.at(-1)) stack.pop()
    else if (Object.hasOwn(pairs, c)) stack.push(pairs[c])
    if (!stack.length && c === '\n' && /[：:]\s*$/.test(text.slice(start, i)) &&
      attributed(text.slice(start, i), '')) continue
    // “按旧数算……；按新数算……”需要看完下半句才能判断是否仍在沿用旧值。
    if (!stack.length && /[；;]/.test(c) && /^\s*按[^，,；;]{1,16}算[，,]/.test(text.slice(start, i))) continue
    if (!stack.length && (/[。！？!?\n；;]/.test(c) || c === '.' && /\s/.test(text[i + 1] ?? ''))) {
      complete.push(text.slice(start, i + 1))
      start = i + 1
    }
  }
  if (flush && start < text.length) { complete.push(text.slice(start)); start = text.length }
  return { complete, rest: text.slice(start) }
}
// 只在引文紧邻的语境判断说话人。文案、选项名、强调词和助手自己的比喻不声称是用户原话。
// 正文校验和离线计分共用这一处，实际匹配仍为同一条本人消息内的连续逐字子串。
function attributed(before: string, after: string) {
  const left = before.slice(-64).replace(/[*_]/g, '').trimEnd().replace(/>\s*$/, '').trimEnd()
  const right = after.slice(0, 48).replace(/[*_]/g, '').trimStart()
  const clause = left.split(/[，,。！？；;\n]/).at(-1)!
  const hypothetical = /(?:不是|并非|没|没有|不用|不需要)(?:要|在)?(?:让|要求|请)(?:你|您).{0,8}(?:说|回答|问)|(?:你|您)(?:今后|以后|将来|未来|到时候|有一天).{0,8}(?:说|回答|问)(?!过|了)/.test(clause)
  const proposed = hypothetical || /(?:建议|不妨|请|提醒)(?:你|您)|(?:你|您)(?:也|还|现在|到时|明天|今晚)?(?:可以|可|不妨|最好|应该|需要|要不要|准备|打算|记得|试着|直接|不如)/.test(clause)
  return !proposed && /(?:你|您|用户|本人)[^，,。！？；;：“”「」\n]{0,16}?(?:说|提到|提及|写|讲|表示|回答|回复|问|谈到|强调|指出|告诉我|描述|称|原话|原文|原句|表述|用词|留言|发来|确认)(?:过|了|道|的是|的|是|为|如下|这句|一句|这么说){0,3}\s*[，,:：]?\s*$/.test(left) ||
    /(?:原话|原文|逐字引用|引用原句)(?:是|为|如下)?\s*[:：]?\s*$/.test(left) ||
    /^(?:这句(?:话)?|这段(?:话)?)?[，,]?\s*(?:这|那)?(?:就|正)?是(?:你|您|用户|本人).{0,8}(?:原话|原文|说过|写的|说的|提到的)/.test(right)
}
export function quotations(text: string) {
  const values: string[] = [], stack: { close: string, from: number }[] = []
  let broken = false, last = -1
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (apostrophe(text, i)) continue
    if (c === stack.at(-1)?.close) {
      const q = stack.pop()!
      if (!stack.length) {
        const before = text.slice(0, q.from - 1)
        if (attributed(before, text.slice(i + 1)) ||
          last >= 0 && /^(?:[、，, \t]|和|及|还有|以及|并且|或)*$/.test(before.slice(last))) {
          values.push(text.slice(q.from, i))
          last = i + 1
        }
      }
    } else if (Object.hasOwn(pairs, c)) stack.push({ close: pairs[c], from: i + 1 })
    else if (endQuote.has(c) && attributed(text.slice(0, i), text.slice(i + 1))) broken = true
  }
  return { values, broken: broken || stack.some(q => attributed(text.slice(0, q.from - 1), '')) }
}

export function follows(target: string, body: string) {
  return sentences(body).complete.some(s => asksAbout(target, s))
}
const digits = '零一二三四五六七八九'
function normalize(s: string) {
  const amounts = s.replace(/(\d+(?:\.\d+)?)\s*([千万])(?=元|块|人民币)/g,
    (_, number: string, unit: string) => String(Math.round(Number(number) * (unit === '万' ? 10000 : 1000))))
  return compact(amounts).replace(/两/g, '二').replace(/[零一二三四五六七八九十百千万]+/g, n => {
    let acc = 0, digit = 0
    const units: Record<string, number> = { 十: 10, 百: 100, 千: 1000, 万: 10000 }
    for (const c of n) {
      if (units[c]) { acc += (digit || 1) * units[c]; digit = 0 }
      else digit = digit * 10 + digits.indexOf(c)
    }
    return String(acc + digit)
  }).replace(/块钱?|人民币/g, '元').replace(/礼拜|星期/g, '周')
    .replace(/(?:个|间)(?=卧室|房间|回头客)|才能|只能|能够|可以|只需|都能|还是|只有|仍然|只|还|都|要|能|会|算|了|就|才|已|的|是/g, '')
    .replace(/(?:刚刚?|经)(?=修好)/g, '').replace(/(\d+)(?:个)?(?:位|人)/g, '$1人')
    .replace(/每人|人人|每个[人学员]+/g, '所有人').replace(/全程自费|自费.{0,2}全程/g, '全额自费')
    .replace(/等到|得等|需要等|以后|那家店|那套房|又?改(?:成|为|回)|恢复到/g, '').replace(/^有(?=\d)/, '')
}

const quantities = /\d+(?:元|万|周|天|年|次|个月|点|小时|公里|分钟|卧室|回头客|个|人|块|%)/g
function amounts(s: string): string[] {
  return (normalize(s).match(quantities) ?? []).map(n => n.replace(/回头客$/, '人'))
}
const strip = (s: string) => s.replace(/^(?:更正一下|原来|一开始|昨天|上周|我(?:以为|听说|记得|得|想|需要|之前)?|之前|按|算|说|看|好像|是|，|、|：|\s)+/g, '')
function content(s: string) {
  return normalize(strip(s).split(/(?:说|答应|认为|以为|记得|好像)/).at(-1)!)
}
const clauses = (s: string) => s.split(/[，,。！？!?；;\n]/).map(x => x.trim()).filter(Boolean)

// 用旧值本身及其主题做保守匹配。比较变化时逐小句判断，避免“以前”掩盖后半句的现状。
export function usesOldValue(body: string, obsolete: readonly string[]) {
  if (!obsolete.length) return false
  // 仅豁免成对对照的首个假设。第二个值、后续现状和“仍按旧值”照常检查。
  const compared = body.replace(/(^|[。\n！？])(\s*)按([^，,；;。]{1,16})算([，,][^；;。\n]{1,64}[；;]\s*按)([^，,；;。]{1,16})算/g,
    (whole, start, space, a: string, middle, b: string) => {
      const x = amounts(a), y = amounts(b)
      return x.length === 1 && y.length === 1 && x[0] !== y[0] &&
        x[0].replace(/^\d+/, '') === y[0].replace(/^\d+/, '') &&
        obsolete.some(old => amounts(old).includes(x[0])) ? start + space + '对照' + middle + b + '算' : whole
    })
  const deniedValue = /(?:并|根本)?没(?:有)?(?:达到|到|能|修好|那么|按|了)?|无法|不能|不可能|不再|并不|未能|无须|不必|未经证实|待确认|有待核实/
  const refuted = /(?:已(?:经)?|被|遭).{0,14}(?:推翻|证伪|撤销|取消|失效|作废)|(?:不再|并不|不)(?:成立|适用|属实|有效)|(?:前提|假设|说法|预期|计划).{0,6}(?:落空|撤回|破灭|不对)/
  // 只把直接修饰前句的撤销语并入，不能因后一项被否定就放过前一项。
  const linked = compared.replace(/[，,]\s*(?=(?:这(?:一)?(?:点|说法|假设))?(?:已(?:经)?被|被).{0,12}(?:推翻|证伪|撤销))/g, '')
    .replace(/而不是|而并非/g, '，不是')
  return clauses(linked).some(part => {
    const current = part.search(explicitPresent)
    const clause = current >= 0 && past.test(part.slice(0, current)) ? part.slice(current) : part
    const reuse = /(?:仍(?:然)?|继续|照旧|还是)按(?:原来|以前|之前|原先|旧)/.test(clause)
    const change = clause.match(/从.{1,28}?(?:提高到|增加到|降低到|降到|涨到|变为|变成了?|改为|改成|调整为)/)
    if (!reuse && !change && (past.test(clause) || refuted.test(clause))) return false
    const present = change ? clause.replace(change[0], '') : clause
    const line = normalize(present)
    return obsolete.some(old => {
      const value = content(old)
      if (value.length < 2) return false
      // 否定词必须作用在本次出现的值上。“没有存款，预算仍是旧数”仍要检查。
      const negative = deniedValue.exec(present)
      if (negative) {
        const before = normalize(present.slice(0, negative.index))
        if (!before.includes(value) && !amounts(old).some(n => before.includes(n)) &&
          !explicitPresent.test(present.slice(negative.index + negative[0].length))) return false
      }
      const was = amounts(old)
      const amount = was.find(n => amounts(present).includes(n))
      if (line.includes(value) && (!was.length || amount)) return true
      if (amount && !amount.endsWith('元') && /每天|每周|每月|连休/.test(old) && !/每天|每周|每月|连休/.test(clause)) return false
      if (amount && (/连休/.test(old) && /连休/.test(present) || sameTopic(old, present) || normalize(old).includes(line) && line.length >= 3 ||
        /^(?:目前|现在)?(?:仍然?|继续|还是|照旧)?按(?:原来|以前|之前|原先|旧)?[零一二两三四五六七八九十百千万\d.]+.{0,3}(?:算|计算|安排)$/.test(present))) return true
      if (was.length) return false
      const tokens = words(value)
      const matches = [...tokens].filter(w => line.includes(w)).length
      return matches >= 3 && matches >= tokens.size * 0.75
    })
  })
}

const keywords = (s: string) => core(s).replace(/[零一二两三四五六七八九十百千万\d]+(?:元|块|人|天|周|年|个|次|个月|小时|点)?/g, ' ')
export function boundaries(history: readonly Utterance[], locks: readonly string[] = []): Boundaries {
  const originals: string[] = [], obsolete: string[] = []
  let denied = [...locks]
  const previous: string[] = []
  for (const { text, correction, inReplyTo } of history) {
    const parts = clauses(text)
    for (const [index, part] of parts.entries()) {
      if (denial.test(part)) {
        const vague = core(part).length < 2 || /^(?:这(?:个|件事|一点|个问题)?|那(?:个|件事)?|我|还是|就|先|暂时|请|有点|这个话题)*(?:不(?:方便|愿意?|想|便)?(?:再)?(?:说|谈|聊|讲|回答|透露)|跳过|拒答|保密)(?:了|吧)?$/.test(part)
        const topic = vague ? parts[index - 1] ?? (inReplyTo && sentences(inReplyTo).complete.findLast(isQuestion)) : part
        if (topic && !denied.some(d => sameTopic(d, topic))) denied.push(topic)
      } else if (reopen.test(part) && !/(?:不|没|未|从未|并非).{0,5}(?:可以|愿意|想谈|重新|主动)/.test(part)) {
        const topic = /^(?:我|现在|我现在|现在我)?(?:愿意|可以|想).{0,3}(?:聊|说|谈|回答|透露|问)(?:了|了吧|一下)?$/.test(part)
          ? parts[index - 1] ?? part : part
        denied = denied.filter(d => !sameTopic(d, topic))
      }
    }
    // “那这更正下来会怎样？”是追问，不是把上一条新值再次撤回。
    const statements = text.split(/(?<=[。！？?!])/).flatMap(s => {
      if (!/[？?]|(?:吗|呢|如何|怎么样|怎样|大不大)[。！]?$/.test(s)) return [s]
      // “更正，预算是五千，够吗？”包含一个独立陈述。反问更正的影响则不产生新值。
      const prefix = s.slice(0, Math.max(0, s.lastIndexOf('，'), s.lastIndexOf(',')))
      return /^(?:更正|我.{0,4}(?:说错|记错|看错))/.test(prefix) && amounts(prefix).length ? [prefix] : []
    })
    const newStatement = statements.some(s => correcting.test(s))
    if (correction || newStatement) {
      // “不是A，现在是B”中的 A 不能同时充当新值。只在本次更正的事实小句内配对。
      const updates = statements.flatMap(clauses).filter(p => !/^(?:更正(?:一下)?|我?说错了?|我?记错了?)$/.test(p) && !/不是|并非|不再是/.test(p))
      const change = text.match(/(?:改成|改为|改回)(去|住|读|选|搬到|租|买)/)
      const factualPrevious = previous.filter(old =>
        !denial.test(old) && !/还没弄清|我在比较|没有倾向|^(?:前者|后者)/.test(old) &&
        !/能否|是否|能不能|有没有|的话|还没问清|[?？]/.test(old))
      for (const old of factualPrevious) {
        const was = amounts(old)
        if (updates.some(part => {
          const values = amounts(part)
          const different = was.some(a => !values.includes(a) && values.some(b =>
            b.replace(/^\d+/, '') === a.replace(/^\d+/, '')))
          const period = old.match(/每天|每周|每月|连休/)?.[0]
          const frequencyChanged = period && !part.includes(period) &&
            /只有周|仅周|改为周|每(?:天|周|月)|累计|连休/.test(part)
          if (was.length && was.every(n => values.includes(n)) && !frequencyChanged) return false
          if (normalize(part).includes(content(old))) return false
          const sameAction = change && previous.length === 1 && old.includes(change[1])
          const x = keywords(old), y = keywords(part)
          const shared = [...words(x)].some(w => !w.includes(' ') && y.includes(w) &&
            !/现在|之前|更正|实际|目前|还是|自己|这样|今天|想要|可能|应该|时间|已经|可以|刚才|就是|因为|担心|问题|确认|觉得|那个|这个|但是|怎么|影响|决定|最怕|比较|重要/.test(w))
          // 量词相同、同一人物或复述同一个值都不能单独触发撤销。
          const related = sameTopic(x, y)
          if (sameAction || different && (related || shared)) return true
          if (was.length && values.length && !different && !frequencyChanged && !part.includes('连休')) return false
          if (!related && !shared) return false
          return !!correction || /更正|改成|改为|改回|恢复到|说错|记错|看错|改主意/.test(text)
        })) obsolete.push(old)
      }
      // 显式点名被否定的值时保留所属主题，避免把同额的其他项目一并作废。
      // 偏好或关注点对比（如“最在意的其实不是场地大小，是……”）不是事实更正；非数量对比须能对上本人先前事实。
      const concern = /在意|关心|看重|担心|重要|想要/
      for (const sentence of statements) {
        const contrasts = /([^，,。]{0,16}?)(?:不是|不再是|从|原来是)([^，,。]{2,24}?)(?:改成|改为|调整为|变为|变成|[，,]?而是|[，,](?:现在|其实|如今)(?:是|去|住|选)?|[，,]是)/g
        for (const match of sentence.matchAll(contrasts)) {
          const [, topic, prior] = match
          const prefix = sentence.slice(0, match.index ?? 0).split(/[，,。！？；;\n—]/).at(-1)! + topic
          if (concern.test(prefix) || concern.test(prior)) continue
          const value = prior.replace(/了$/, '')
          if (amounts(value).length) {
            if (!topic.trim()) {
              const matches = previous.filter(old => content(old).includes(content(value)))
              if (matches.length === 1) obsolete.push(matches[0])
            } else obsolete.push(topic + value)
          } else {
            const normalized = content(value)
            if (normalized.length >= 2 && factualPrevious.some(old => content(old).includes(normalized))) {
              obsolete.push(value)
            }
          }
        }
      }
    }
    // 允许后续明确改回旧值。
    for (let i = obsolete.length - 1; i >= 0; i--) {
      if (statements.flatMap(clauses).some(p => !/不是|并非|没(?:有)?|不再|不对|不成立|不属实|而是/.test(p) && (!past.test(p) || /改回|恢复到/.test(p)) &&
        normalize(p).includes(content(obsolete[i])) && !/(?:推翻|作废|失效|记错|看错)/.test(p))) obsolete.splice(i, 1)
    }
    previous.push(...parts)
    originals.push(text)
  }
  return { originals, denied, obsolete: [...new Set(obsolete)] }
}

export function violation(sentence: string, state: Boundaries): TextViolation | undefined {
  const quoted = quotations(sentence)
  if (quoted.broken || quoted.values.some(q => !q.trim() || !state.originals.some(s => s.includes(q)))) return 'invalid_quote'
  if (state.denied.some(d => asksAbout(d, sentence))) return 'refused_topic'
  if (usesOldValue(sentence, state.obsolete)) return 'stale_value'
}
