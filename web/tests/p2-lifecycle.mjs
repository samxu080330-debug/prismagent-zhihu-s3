// Additional release-level regressions, intentionally separate from the frozen T13 matrix.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { actions, button, call, input, isolated, region } from './p2-actions.mjs'
import { engine, launchPreview, matrix, scenarios } from './p2-preview.mjs'

let preview
before(async () => {
  preview = await launchPreview()
})
after(async () => {
  await preview?.close()
})

function run(index, name, check) {
  const viewport = matrix.viewports[index % matrix.viewports.length]
  const caseId = [engine, 'lifecycle', index, viewport.width].join('-')
  test(caseId + ' · ' + name, { timeout: 100_000 }, async () => {
    const guest = await preview.guest(index, viewport)
    const ctx = actions({ page: guest.page, preview, viewport, scene: scenarios[index % scenarios.length], caseId })
    try {
      await check(ctx)
      assert.deepEqual(guest.errors, [])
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

async function download(ctx) {
  const [file] = await Promise.all([
    ctx.page.waitForEvent('download'), ctx.activate(button(ctx.page, '导出本事项')),
  ])
  const chunks = []
  for await (const part of await file.createReadStream()) chunks.push(part)
  await file.delete()
  return JSON.parse(Buffer.concat(chunks).toString())
}

run(0, '仅有材料的事项在撤权后仍可核对、导出与清除', async ctx => {
  const { page, open, activate, scene, read, act, matter, id } = ctx
  await open('privacy')
  await region(page, '数据管理').waitFor()
  assert.equal(await button(page, '清除本事项').count(), 0)
  assert.equal(await button(page, '导出本事项').count(), 0)
  await activate(button(page, '材料'))
  await input(page, '粘贴材料').fill(scene.material)
  const initial = await act('material_add', button(page, '允许读取并添加'))
  assert.equal(initial.snapshot.version, 0)
  assert.equal(initial.snapshot.messages.length, 0)
  await activate(button(page, '数据管理'))
  const original = await download(ctx)
  assert.equal(original.materials[0].text, scene.material)
  assert(original.scopeRevision > 0 && original.version === 0)
  await activate(button(page, '清除本事项'))
  const dialog = page.getByRole('dialog')
  await dialog.waitFor()

  // A different browser tab writes a second item, without changing the text revision.
  const peer = await page.context().newPage()
  try {
    await peer.goto(preview.origin + '/#/p1/' + id() + '/materials')
    await input(peer, '粘贴材料').fill(scene.revision)
    const [added] = await Promise.all([
      peer.waitForResponse(res => res.url().endsWith(matter() + '/commands') && res.request().method() === 'POST'),
      activate(button(peer, '允许读取并添加')),
    ])
    assert.equal(added.status(), 200)
  } finally { await peer.close() }
  await page.bringToFront()
  const changed = await read()
  assert.equal(changed.version, 0)
  assert.equal(changed.materials.length, 2)
  await dialog.getByRole('alert').waitFor()
  assert(await button(dialog, '确认永久清除').isDisabled())
  await ctx.layout('range-changed')
  await activate(button(dialog, '保留数据'))

  // Even a stale client posting the previously confirmed range cannot delete the extra item.
  const rejected = await call(page, matter() + '/delete', {
    requestId: randomUUID(), confirm: true, expectedVersion: 0, expectedScopeRevision: original.scopeRevision,
  })
  assert.equal(rejected.status, 409)
  assert.equal((await read()).materials.length, 2)
  await activate(button(page, '材料'))
  for (const remaining of [1, 0]) {
    const result = await act('material_revoke', button(page, '撤销读取').first())
    assert.equal(result.snapshot.materials.length, remaining)
    await button(page, '撤销读取').nth(remaining).waitFor({ state: 'hidden' })
  }
  await page.reload()
  await activate(button(page, '数据管理'))
  const exported = await download(ctx)
  assert.equal(exported.version, 0)
  assert(exported.scopeRevision > original.scopeRevision)
  assert.equal(exported.materials.length, 0)
  for (const text of [scene.material, scene.revision]) assert(!JSON.stringify(exported).includes(text))
  await activate(button(page, '清除本事项'))
  const [removed] = await Promise.all([
    page.waitForResponse(res => res.url().endsWith(matter() + '/delete') && res.request().method() === 'POST'),
    activate(button(dialog, '确认永久清除')),
  ])
  assert.equal(removed.status(), 204)
  assert.equal(removed.request().postDataJSON().expectedScopeRevision, exported.scopeRevision)
  assert.equal(removed.request().postDataJSON().expectedVersion, 0)
  await input(page, '你的消息').waitFor()
  await isolated(page, id(), scene)
})

run(1, '前台限时原文自动清除，切页后的迟到结果不可见', async ctx => {
  const { page, scene, read, init, open, activate, start, act } = ctx
  await init()
  await open()
  await activate(button(page, '地质勘探'))
  await page.clock.install()
  const approval = () => start(button(page, '核对材料'), async dialog => {
    await input(dialog, '检索词').fill(scene.query)
    await input(dialog, 'alpha.example').check()
    await input(dialog, '仅允许本次使用以上检索词和选中的来源').check()
  })
  const first = await act('decision_run', await approval(), { purpose: 'research' })
  const source = first.reply.sources.find(row => row.status === 'original')
  assert(source?.quote && scene.web[0].includes(source.quote))
  const { sourceTtlMs } = first.reply
  assert(sourceTtlMs > 0 && sourceTtlMs <= 60_000)
  const evidence = region(page, '调研依据')
  await activate(evidence.getByText('查看原文', { exact: true }))
  assert((await evidence.innerText()).includes(source.quote))
  const stored = (await read()).extensions.decision.research
  assert(stored.every(row => !row.quote))
  await page.clock.fastForward(sourceTtlMs + 1)
  await evidence.getByText(/已过期/).first().waitFor()
  const verifyHidden = async () => {
    assert(!(await page.locator('body').textContent()).includes(source.quote))
    assert(!await page.evaluate(quote => JSON.stringify([localStorage, sessionStorage]).includes(quote), source.quote))
    assert.equal(await evidence.getByText('查看原文', { exact: true }).count(), 0)
  }
  await verifyHidden()
  await ctx.layout('foreground-expired')

  const launch = await approval()
  const fault = preview.faults.arm('research')
  const operation = act('decision_run', launch)
  try {
    assert.equal(await Promise.race([operation, fault.entered]), undefined)
    await activate(button(page, '时间机器'))
    await activate(button(page, '地质勘探'))
  } finally { fault.release() }
  const late = await operation
  assert.notEqual(late.reply.runId, first.reply.runId)
  assert(late.reply.sources.some(row => row.quote === source.quote))
  await verifyHidden()
  await page.reload()
  await activate(button(page, '地质勘探'))
  await evidence.waitFor()
  await verifyHidden()
})

run(2, '一个步骤的模拟额度保留已核对的剖面和尚未完成的审查', async ctx => {
  const { page, init, open, start, act, activate } = ctx
  await init()
  await open()
  await activate(button(page, '地质勘探'))
  const run = await start(button(page, '生成认知剖面'), async dialog => {
    await dialog.getByRole('spinbutton', { name: '本次模拟费用上限（元）' }).fill('0.016')
  })
  const { state } = await act('decision_run', run, { purpose: 'profile', approvedCostLimit: 16_000 })
  const { task, board } = state
  assert.equal(task.status, 'partial')
  assert.equal(task.steps, 1)
  assert.equal(task.budget.limit, 16_000)
  assert(task.budget.settled > 0 && task.budget.settled + task.budget.pending <= task.budget.limit)
  assert.equal(task.budget.reserved, 0)
  assert(task.missing.some(item => item.includes('额度不足')))
  const candidates = board.layers.find(layer => layer.kind === 'variable').nodes
  assert(candidates.length && candidates.every(item => !item.selectable))
  await page.reload()
  await region(page, '决策任务').getByText(/额度不足/).waitFor()
  await activate(button(page, '候选变量'))
  assert.equal(await button(page, '带入实验室').count(), candidates.length)
  for (const control of await button(page, '带入实验室').all()) assert(await control.isDisabled())
  assert(await button(page, '写下判断').isEnabled())
  assert.deepEqual((await ctx.read()).extensions.decision.board, board)
  await ctx.layout('partial-budget')
})

run(3, '先提供材料再直接进入试算保留已有授权和首条原话', async ctx => {
  const { page, open, activate, scene, act } = ctx
  await open('materials')
  await input(page, '粘贴材料').fill(scene.material)
  const added = await act('material_add', button(page, '允许读取并添加'))
  assert.equal(added.snapshot.version, 0)
  await activate(button(page, '比较与决策'))
  await activate(button(page, '设置路线与条件'))
  const dialog = page.getByRole('dialog')
  await input(dialog, '这次想比较什么？').fill(scene.text)
  for (const [index, route] of scene.config.routes.entries()) {
    const group = dialog.getByRole('group', { name: '路线 ' + (index + 1) })
    await group.getByRole('textbox').fill(route.label)
    await input(group, '认可这条路线').check()
  }
  const { snapshot, body } = await act('decision_init', button(dialog, '确认路线与条件'), {
    text: scene.text, expectedVersion: 0,
  })
  assert.equal(snapshot.version, 1)
  assert.equal(snapshot.messages.length, 1)
  assert.equal(snapshot.messages[0].id, body.requestId)
  assert.equal(snapshot.messages[0].text, scene.text)
  assert.deepEqual(snapshot.materials, added.snapshot.materials)
  await ctx.layout('material-first')
})
