// Use a dedicated local apps/compose.yaml MySQL 8.4 instance with its init SQL.
// node scripts/build-pages.mjs && node --test web/tests/p2-pages.mjs
// P2_BROWSER=webkit runs the same twenty paths. P2_CAPTURE=1 keeps private screenshots.
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { chromium, webkit } from 'playwright-core'
import { actions, isolated } from './p2-actions.mjs'
import { matrix, scenarios, startPreview } from './p2-preview.mjs'
import { paths } from './p2-paths.mjs'

let browser, preview, observer
const engine = process.env.P2_BROWSER || 'chromium'
before(async () => {
  assert(['chromium', 'webkit'].includes(engine))
  const downloadsPath = join(homedir(), '.prismagent', 'p2web', 'downloads')
  await mkdir(downloadsPath, { recursive: true, mode: 0o700 })
  browser = await (engine === 'webkit' ? webkit : chromium).launch({
    downloadsPath, executablePath: engine === 'chromium' ? process.env.CHROMIUM_EXECUTABLE : undefined,
  })
  preview = await startPreview(browser)
  observer = await preview.guest(matrix.cases, matrix.viewports[0])
  await observer.page.goto(preview.origin + '/api/p1/access')
})

after(async () => {
  await observer?.finish()
  await browser?.close()
  await preview?.close()
})

let index = 0
for (const path of matrix.paths) for (const scene of scenarios) for (const viewport of matrix.viewports) {
  const guestIndex = index++
  const caseId = [engine, path.id, scene.id, viewport.width].join('-')
  test(caseId + ' · ' + path.scenario, { timeout: 120_000 }, async t => {
    const guest = await preview.guest(guestIndex, viewport)
    const context = actions({ page: guest.page, preview, viewport, scene, caseId })
    try {
      await paths[path.id](context)
      assert(context.writes() > 0)
      for (const id of context.resources) await isolated(observer.page, id, scene)
      const leaked = await guest.page.evaluate(texts => {
        const saved = JSON.stringify([localStorage, sessionStorage]) + location.href
        return texts.some(text => saved.includes(text))
      }, [scene.text, scene.refusal, scene.revision, scene.material, scene.draft.stance, ...scene.web])
      assert(!leaked)
      assert.deepEqual(guest.errors, [])
      t.diagnostic('已核对页面写入与服务端重读 ' + context.writes() + ' 笔')
    } catch (error) {
      if (process.env.P2_CAPTURE === '1') {
        await guest.page.screenshot({ path: join(preview.run, caseId + '-failed.png') }).catch(() => {})
      }
      throw error
    } finally {
      preview.faults.reset()
      await guest.finish()
    }
  })
}
assert.equal(index, matrix.cases)
