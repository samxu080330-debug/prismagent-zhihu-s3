// 思考过程逐字显示：队列最终输出等于收到的全部文本（无丢字、无重复）。
import assert from 'node:assert/strict'
import test from 'node:test'
import { advance, apply, CATCH_UP_BACKLOG, elapsedSeconds, FINISH_TICKS, latestLine, RETHINK_AFTER_MS, rethinkDue, takeCount } from '../src/ui/thinkingStore.ts'

const chunk = (message, offset, text) => ({ type: 'thinking', message, offset, chunk: text })
const done = (message, ms) => ({ type: 'thinking', message, done: true, ms })
const drain = (entry, limit = 10_000) => {
  let ticks = 0
  while (advance(entry)) if (++ticks > limit) throw Error('typewriter did not finish')
  return ticks
}

test('逐字输出等于收到的全部文本，中间不丢字不重复', () => {
  const parts = ['先看看用户想决定什么。\n', '这件事涉及两个方向，需要比较 🙂 代价。\n', '再确认一下时间范围。\n']
  let entry
  let offset = 0
  let typed = ''
  for (const part of parts) {
    entry = apply(entry, chunk('m1', offset, part), 1000)
    offset += part.length
    // 每收到一段，先打一部分，再收下一段。
    for (let i = 0; i < 7; i++) {
      const before = entry.shown
      advance(entry)
      assert.ok(entry.shown >= before)
    }
    assert.equal(entry.text.slice(0, entry.shown), parts.join('').slice(0, entry.shown))
  }
  entry = apply(entry, done('m1', 4200), 5000)
  assert.equal(entry.finishLeft, FINISH_TICKS)
  const ticks = drain(entry)
  assert.ok(ticks <= FINISH_TICKS + 1, '结束后应很快补完，实际 ' + ticks)
  typed = entry.text.slice(0, entry.shown)
  assert.equal(typed, parts.join(''))
  assert.equal(entry.ms, 4200)
})

test('每拍之间显示的字拼起来就是原文（含代理对不被拆开）', () => {
  const text = '甲乙😀丙丁'.repeat(20)
  const entry = apply(undefined, chunk('m', 0, text), 0)
  let output = ''
  let at = 0
  while (advance(entry)) {
    const piece = entry.text.slice(at, entry.shown)
    assert.ok(!/[\ud800-\udbff]$/.test(piece), '不能停在代理对中间')
    output += piece
    at = entry.shown
  }
  assert.equal(output, text)
})

test('积压很多时成批追上，不落后太多', () => {
  assert.equal(takeCount(10), 1)
  assert.equal(takeCount(120), 4)
  assert.equal(takeCount(CATCH_UP_BACKLOG + 500), 500)
  const entry = apply(undefined, chunk('m', 0, '字'.repeat(900)), 0)
  advance(entry)
  assert.ok(entry.text.length - entry.shown <= CATCH_UP_BACKLOG)
  drain(entry)
  assert.equal(entry.shown, 900)
})

test('重复或重叠的片段不会让文字重复；中间漏掉的片段照常接上', () => {
  let entry = apply(undefined, chunk('m', 0, '第一句。\n'), 0)
  entry = apply(entry, chunk('m', 0, '第一句。\n'), 1)
  assert.equal(entry.text, '第一句。\n')
  entry = apply(entry, chunk('m', 3, '。\n第二句。\n'), 2)
  assert.equal(entry.text, '第一句。\n第二句。\n')
  entry = apply(entry, chunk('m', 100, '第三句。\n'), 3)
  assert.equal(entry.text, '第一句。\n第二句。\n第三句。\n')
})

test('超过上限只保留尾部，已显示进度同步前移', () => {
  let entry = apply(undefined, chunk('m', 0, 'a'.repeat(15990)), 0)
  entry.shown = 15990
  entry = apply(entry, chunk('m', 15990, 'b'.repeat(30)), 1)
  assert.equal(entry.text.length, 16000)
  assert.equal(entry.shown, 15970)
  assert.ok(entry.text.endsWith('b'.repeat(30)))
})

test('没有收到过文字就结束：什么都不留；收起行取最新一句；用时按秒取整', () => {
  assert.equal(apply(undefined, done('m', 900), 0), undefined)
  assert.equal(latestLine('第一句。\n第二句正在\n\n'), '第二句正在')
  assert.equal(latestLine(''), '')
  const entry = apply(undefined, chunk('m', 0, '想'), 1000)
  assert.equal(elapsedSeconds(entry, 4600, false), 4)
  assert.equal(elapsedSeconds(entry, 9000, true), 1)
  assert.equal(elapsedSeconds({ ...entry, ms: 12400 }, 99999, false), 12)
})

test('减少动态效果时一拍整段显示', () => {
  const entry = apply(undefined, chunk('m', 0, '一整段思考内容。\n'.repeat(5)), 0)
  assert.equal(advance(entry, true), true)
  assert.equal(entry.shown, entry.text.length)
})

test('等待超过门槛才提供「重新思考」，没有发出时间不算', () => {
  assert.equal(RETHINK_AFTER_MS, 30_000)
  assert.equal(rethinkDue(undefined, 50_000), false)
  assert.equal(rethinkDue(1_000, 1_000 + RETHINK_AFTER_MS), true)
  assert.equal(rethinkDue(1_000, 1_000 + RETHINK_AFTER_MS - 1), false)
  assert.equal(rethinkDue(1_000, 1_000 + RETHINK_AFTER_MS, 10_000), true)
})
