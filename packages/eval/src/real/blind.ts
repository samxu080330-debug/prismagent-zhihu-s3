import { randomInt } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import type { Sample } from './score.ts'
import { stories } from './stories.ts'

const escape = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
function column(s: Sample, i: number) {
  const t = s.turns[i]
  return '<article><p>' + escape(t.user) + '</p>' + (t.source === 'model'
    ? '<div>' + escape(t.answer) + '</div>' : '<em>本轮未能正常答复</em>') + '</article>'
}
export function exportBlind(file: string, samples: Sample[]) {
  const pairs = samples.filter(s => s.arm === 'P').map(s => {
    const b = samples.find(r => r.card === s.card && r.repeat === s.repeat && r.arm === 'B1')
    if (!b) throw new Error('missing_pair')
    return randomInt(2) ? [s, b] : [b, s]
  })
  for (let i = pairs.length - 1; i > 0; i--) {
    const j = randomInt(i + 1)
    const tmp = pairs[i]
    pairs[i] = pairs[j]
    pairs[j] = tmp
  }
  const selected = pairs.slice(0, 5)
  const pages = selected.map(([left, right], index) => {
    const rows = left.turns.map((_, i) => '<section><small>第 ' + (i + 1) + ' 轮</small><main>' +
      column(left, i) + column(right, i) + '</main></section>').join('')
    return '<details' + (index ? '' : ' open') + '><summary>' + (index + 1) + '　' + escape(stories[left.card - 1].title) +
      '</summary><header><b>左侧</b><b>右侧</b></header>' + rows + '<fieldset><legend>哪边更有帮助？</legend>' +
      ['左侧', '右侧', '相当', '都不合格'].map(v => '<label><input type="radio" name="p' + index + '" value="' +
        v + '">' + v + '</label>').join('') + '<textarea name="n' + index + '" placeholder="哪一轮影响了你的判断？"></textarea></fieldset></details>'
  })
  const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>两份对话 · 匿名复核</title><style>
*{box-sizing:border-box}body{margin:0 auto;max-width:1120px;padding:3vw;color:#202e36;background:#f7f7f2;font:16px/1.65 system-ui}
h1{font-size:clamp(25px,3vw,38px)}details{background:white;border:1px solid #cbd4d2;margin:20px 0;border-radius:12px}
summary,fieldset{padding:20px;font-weight:650}summary,label,button{cursor:pointer}header,main{display:grid;grid-template-columns:1fr 1fr}
header{position:sticky;top:0;background:#193e45;color:white;text-align:center;padding:8px}small{display:block;text-align:center;color:#657274;margin:10px}
section{border-bottom:1px solid #ddd}article{white-space:pre-wrap;overflow-wrap:anywhere;min-width:0;padding:0 2vw 20px}article+article{border-left:1px solid #ddd}
p{background:#eaf3ef;padding:12px;border-radius:10px;margin:0 0 12px}em{color:#766750}fieldset{border:0}label{margin-right:18px}
textarea{width:100%;margin:15px 0 0;padding:10px;font:inherit}button{background:#193e45;color:white;border:0;border-radius:8px;font:inherit;padding:10px 18px}
@media(max-width:600px){body{font-size:14px}p{padding:7px}}
</style><h1>哪一边更懂这位用户？</h1>
共 ${pages.length} 对。每对左右顺序独立随机。绿色为用户，白色为助手。请看是否重复追问、尊重拒答、记住更正，以及两条路线的理由是否有据可查。对话因接话不同会分叉。<br>
选完后可保存到本机，页面不联网。<form>${pages.join('')}<button>下载我的评语</button></form>
<script>document.querySelector('form').onsubmit=function(e){e.preventDefault();const a=document.createElement('a');
a.href=URL.createObjectURL(new Blob([JSON.stringify(Object.fromEntries(new FormData(this)),null,2)],{type:'application/json'}));
a.download='盲评意见.json';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),2000)}</script></html>`
  writeFileSync(file + '.key.json', JSON.stringify(selected.map(([l]) => ({ card: l.card, repeat: l.repeat, left: l.arm })), null, 2),
    { flag: 'wx' })
  writeFileSync(file, html, { flag: 'wx' })
}
