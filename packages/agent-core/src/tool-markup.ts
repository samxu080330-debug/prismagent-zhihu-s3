// 偶发的文本形式工具调用只可用于诊断，绝不能执行或展示。跨帧保留未闭合的
// 起始标记或整个调用块，避免参数里的换行、句号被误作面向用户的答复。
const tag = /<\s*(\/?)\s*(?:[|｜]+DSML[|｜]+\s*)?(calls|invoke|parameter|tool_calls?|function_calls?|tool_use)\b[^>]*>/giu
const partial = /^<\s*\/?\s*(?:[|｜]+(?:D(?:S(?:M(?:L)?)?)?)?|(?:tool|function)_(?:c(?:a(?:l(?:ls?)?)?)?|use)?|calls|invoke|parameter)/i

export function splitToolMarkup(input: string, flush: boolean) {
  let text = '', start = 0, block = '', depth = 0
  const removed: string[] = []
  for (const match of input.matchAll(tag)) {
    const name = match[2].toLowerCase()
    const end = match.index + match[0].length
    if (!depth) {
      text += input.slice(start, match.index)
      start = match.index
      block = name
    }
    if (name !== block) continue
    if (match[1]) depth = Math.max(0, depth - 1)
    else if (!match[0].endsWith('/>')) depth++
    if (!depth) {
      removed.push(input.slice(start, end))
      start = end
    }
  }
  const tail = input.slice(start)
  const open = tail.lastIndexOf('<')
  const incomplete = open >= 0 && open > tail.lastIndexOf('>')
  let pending = ''
  if (depth) pending = tail
  else if (incomplete && (!flush || partial.test(tail.slice(open)))) {
    text += tail.slice(0, open)
    pending = tail.slice(open)
  } else text += tail
  if (flush && pending) { removed.push(pending); pending = '' }
  return { text, pending, removed }
}
