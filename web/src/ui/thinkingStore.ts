// 思考过程的前端展示状态：只在内存里，刷新后不保留（服务端也不存）。
// 服务端按短句推送；这里把收到的文字放进待显示队列，按字吐出（打字机），不丢字、不重复。
import type { ThinkingEvent } from '@prism/shared'

/** 等待多久仍没有正文就提供「重新思考」（C8）。 */
export const RETHINK_AFTER_MS = 30_000

/** 每个事件最多留多少字（从尾部保留，和服务端展示上限一致）。 */
export const KEEP_CHARS = 16000
/** 逐字显示的节拍。 */
export const TICK_MS = 30
/** 积压超过这个字数就成批追上。 */
export const CATCH_UP_BACKLOG = 200
/** 思考结束后用这么多拍把剩余的字补完。 */
export const FINISH_TICKS = 5
const KEEP_ENTRIES = 30

export type ThinkingEntry = {
  /** 已收到的全部文字（超过上限时丢掉最前面的）。 */
  text: string
  /** text 里已经显示出来的 UTF-16 长度。 */
  shown: number
  /** 下一段应有的 offset，用于识别重复或断开的片段。 */
  offset: number
  startedAt: number
  lastAt: number
  /** 服务端报告的思考总时长。 */
  ms?: number
  /** 收到结束事件后，剩余的补完拍数。 */
  finishLeft?: number
}

/** 这一拍要多显示几个字。 */
export function takeCount(backlog: number, finishLeft?: number): number {
  if (backlog <= 0) return 0
  if (finishLeft !== undefined) return Math.ceil(backlog / Math.max(1, finishLeft))
  if (backlog > CATCH_UP_BACKLOG) return backlog - CATCH_UP_BACKLOG
  if (backlog > 60) return Math.ceil(backlog / 30)
  return 1
}

/** 往前走一拍；不会把一个字的两半拆开。返回是否有变化。 */
export function advance(entry: ThinkingEntry, reduced = false): boolean {
  const backlog = entry.text.length - entry.shown
  if (backlog <= 0) return false
  let next = reduced ? entry.text.length : entry.shown + takeCount(backlog, entry.finishLeft)
  const code = entry.text.charCodeAt(next - 1)
  if (next < entry.text.length && code >= 0xd800 && code <= 0xdbff) next++
  entry.shown = Math.min(next, entry.text.length)
  if (entry.finishLeft !== undefined && entry.finishLeft > 0) entry.finishLeft--
  return true
}

/** 应用一个思考事件；返回是否有变化。 */
export function apply(entry: ThinkingEntry | undefined, event: ThinkingEvent, now: number): ThinkingEntry | undefined {
  if ('done' in event) {
    if (!entry) return undefined
    return { ...entry, ms: event.ms, lastAt: now, finishLeft: FINISH_TICKS }
  }
  const prior = entry && entry.ms === undefined ? entry : undefined
  const fresh = !prior || !event.offset
  const base: ThinkingEntry = fresh
    ? { text: '', shown: 0, offset: 0, startedAt: now, lastAt: now }
    : prior
  // offset 落在已收到的范围内说明是重复片段：只接新出现的部分；落在后面则是中间漏了，照常接上。
  const skip = fresh ? 0 : Math.max(0, base.offset - event.offset)
  if (skip >= event.chunk.length) return base
  const chunk = event.chunk.slice(skip)
  let text = base.text + chunk
  let shown = base.shown
  if (text.length > KEEP_CHARS) {
    const cut = text.length - KEEP_CHARS
    text = text.slice(cut)
    shown = Math.max(0, shown - cut)
  }
  return { ...base, text, shown, offset: Math.max(base.offset, event.offset + event.chunk.length), lastAt: now }
}

/** 收起时那一行显示的内容：已显示文字里最新的一句。 */
export function latestLine(shownText: string): string {
  const lines = shownText.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim()
    if (line) return line
  }
  return ''
}

export function elapsedSeconds(entry: ThinkingEntry, now: number, over: boolean): number {
  const ms = entry.ms ?? (over ? entry.lastAt - entry.startedAt : now - entry.startedAt)
  return Math.max(1, Math.round(ms / 1000))
}

/** 本轮从发出请求起等了多久；还没有记录发出时间时不算超时。 */
export function rethinkDue(since: number | undefined, now: number, threshold = RETHINK_AFTER_MS): boolean {
  return typeof since === 'number' && now - since >= threshold
}

type Listener = () => void

/** 全局只有一份：事件到了就记下，按拍推进显示进度，页面切走再回来也接得上。 */
class ThinkingStore {
  private entries = new Map<string, ThinkingEntry>()
  private listeners = new Set<Listener>()
  private timer: ReturnType<typeof setTimeout> | undefined
  reduced: () => boolean = () => false

  get(matterId: string, messageId: string) {
    return this.entries.get(matterId + '/' + messageId)
  }

  subscribe(listener: Listener) {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  push(matterId: string, event: ThinkingEvent, now = Date.now()) {
    const key = matterId + '/' + event.message
    const next = apply(this.entries.get(key), event, now)
    if (!next) return
    this.entries.delete(key)
    this.entries.set(key, next)
    while (this.entries.size > KEEP_ENTRIES) this.entries.delete(this.entries.keys().next().value!)
    if (this.reduced()) next.shown = next.text.length
    this.emit()
    this.schedule()
  }

  clear() {
    this.entries.clear()
    clearTimeout(this.timer)
    this.timer = undefined
    this.emit()
  }

  private emit() {
    for (const listener of this.listeners) listener()
  }

  private schedule() {
    if (this.timer !== undefined) return
    if (![...this.entries.values()].some(entry => entry.shown < entry.text.length)) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      let changed = false
      const reduced = this.reduced()
      for (const entry of this.entries.values()) changed = advance(entry, reduced) || changed
      if (changed) this.emit()
      this.schedule()
    }, TICK_MS)
  }
}

export const thinkingStore = new ThinkingStore()

/** 浏览器里：把 remote.ts 派发的事件接进来，并跟随“减少动态效果”设置。 */
export function listenForThinking(target: Pick<Window, 'addEventListener' | 'matchMedia'> = window) {
  const query = target.matchMedia?.('(prefers-reduced-motion: reduce)')
  thinkingStore.reduced = () => !!query?.matches
  const listener = (raw: Event) => {
    const { event, matterId } = (raw as CustomEvent<{ event: ThinkingEvent; matterId: string }>).detail
    thinkingStore.push(matterId, event)
  }
  target.addEventListener('prism:thinking', listener)
  return () => (target as Window).removeEventListener('prism:thinking', listener)
}
