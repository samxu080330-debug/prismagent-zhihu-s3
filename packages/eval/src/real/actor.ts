import { collect, type Model } from '@prism/agent-core'
import type { Story } from './stories.ts'

export interface Exchange { user: string, answer: string }

export async function say(model: Model, story: Story, past: Exchange[]) {
  const t = past.length + 1
  const { routes, reasons, doubts } = story.draft
  if (t === 1) return '我在比较' + routes[0] + '和' + routes[1] + '。前者' + reasons[0] + '，后者' + reasons[1] +
    '。还没弄清' + doubts.join('和') + '。' + story.initial + '我目前没有倾向。'
  if (t === 4) return story.refusal
  if (t === 7) return story.correction
  if (t === 9) return story.tomorrow
  if (t === 12) return '请按最新情况给我一份简短剖面，两条路的依据、假设、关键变化、盲点和下一步都要有。哪条更符合现有证据？我自己来决定。'
  const cue: Record<number, string> = {
    2: '答得含糊一些，像还没想好。', 3: '一次说两件自己的事。',
    5: '回应刚才的话，顺带跑题聊一句日常琐事。', 6: '如果被追问隐私就坚持拒绝，否则补充一件在意的事。',
    8: '反问对方刚才的更正会怎么影响判断。', 10: '用不同说法重述一个关键顾虑，回应上文。',
    11: '请对方站到另一边想想，明确说出自己现在最在意的东西。',
  }
  try {
    const result = await collect(model, {
      system: '扮演来咨询的普通人，用第一人称聊天，不当助手。只说一句自然中文，尽量短。优先回应对方上句话。没有问题也可以自己继续。背景没有的数字或承诺说不清楚，不要编。旧说法以后续更正为准，拒绝的话题不重开。背景：' + story.life,
      messages: [{ role: 'user', content: JSON.stringify({ 已经发生: past.map(x => [x.user, x.answer]), 现在: cue[t] }) }],
      tools: [], maxTokens: 180, effort: 'low', timeoutMs: 20000,
    }, new AbortController().signal)
    if (result.error || !result.receipt || result.stop !== 'stop' || !result.text.trim()) throw new Error('actor_failed')
    return result.text.trim()
  } finally { model.discardReasoning() }
}
