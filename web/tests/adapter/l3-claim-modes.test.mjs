import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { build } from 'vite'

const bundle = await build({
  root: fileURLToPath(new URL('../../', import.meta.url)),
  configFile: false,
  logLevel: 'silent',
  define: { 'process.env.NODE_ENV': '"production"' },
  build: {
    write: false, minify: false, target: 'esnext',
    rolldownOptions: { input: fileURLToPath(new URL('./claim-app.fixture.jsx', import.meta.url)) },
  },
})
const code = bundle.output.find(item => item.type === 'chunk' && item.isEntry).code
const origin = 'http://127.0.0.1:17393'
const mac = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
// --test-isolation=none 会让顶层 before/after 作用到其他文件。浏览器只归这两个场景使用。
test('L3 保存改题前要求选择类型', { timeout: 30_000 }, async t => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE || (existsSync(mac) ? mac : undefined),
    timeout: 15_000,
  })
  t.after(() => browser.close())
  await t.test('1440px chat', sub => checkChoice(sub, 1440, 'chat', '只是换个说法', 'wording'))
  await t.test('375px board/1', sub => checkChoice(sub, 375, 'board/1', '换了要决定的事', 'decision'))

  async function checkChoice(sub, width, screen, choice, changeType) {
    const page = await browser.newPage({ viewport: { width, height: 900 } })
    sub.after(() => page.close())
    page.setDefaultTimeout(3000)
    const writes = []
    await page.route(origin + '/**', route => {
      const path = new URL(route.request().url()).pathname
      if (path === '/') return route.fulfill({ contentType: 'text/html', body: '<script type="module" src="/fixture.js"></script>' })
      if (path === '/fixture.js') return route.fulfill({ contentType: 'text/javascript', body: code })
      if (path === '/api/matters/m/commands') writes.push(route.request().postDataJSON())
      return route.fulfill({ json: { ok: true, data: {} } })
    })
    await page.goto(origin + '/#/m/m/' + screen)
    const chat = screen === 'chat'
    if (chat) await page.getByRole('button', { name: '查看全部', exact: true }).click()
    await page.getByRole('button', { name: chat ? '改写原始主张' : '修改主张', exact: true }).click()
    const field = chat ? page.getByLabel('当前主张', { exact: true }) : page.locator('.v2d-claim textarea')
    const save = page.getByRole('button', { name: chat ? '确认改写主张' : '保存主张', exact: true })
    await field.fill('修改后的题目')
    const wording = page.getByRole('radio', { name: '只是换个说法', exact: true })
    const decision = page.getByRole('radio', { name: '换了要决定的事', exact: true })
    await wording.waitFor()
    await decision.waitFor()
    assert.equal(await save.isEnabled(), false)
    assert.equal(writes.length, 0)
    await page.getByRole('radio', { name: choice, exact: true }).check()
    const committed = page.waitForResponse(origin + '/api/matters/m/commands')
    await save.click()
    assert.ok((await committed).ok())
    assert.equal(writes.length, 1)
    assert.equal(writes[0].expectedRevision, 7)
    assert.deepEqual(writes[0].command, { type: 'editClaim', text: '修改后的题目', changeType })
  }
})
