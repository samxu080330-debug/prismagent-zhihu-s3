import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { startDev } from '../dev.ts'

test('一条开发命令启动两端，窄屏和桌面均能读到健康状态，异常时可重试', async (t) => {
  const dev = await startDev(0, 0)
  t.after(dev.close)
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE, channel: process.env.CHROMIUM_EXECUTABLE ? undefined : 'chrome' })
  t.after(() => browser.close())
  for (const width of [375, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 812 } })
    await page.goto(dev.origin)
    await page.getByRole('status').filter({ hasText: '数据库已连接' }).waitFor()
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
    await page.route('**/api/health', (route) => route.fulfill({ status: 503 }))
    await page.reload()
    const retry = page.getByRole('button', { name: '重新检查' })
    await retry.waitFor()
    await page.unroute('**/api/health')
    await retry.click()
    await page.getByRole('status').filter({ hasText: '数据库已连接' }).waitFor()
    await page.close()
  }
})
