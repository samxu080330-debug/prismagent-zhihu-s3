import { runInDurableObject } from 'cloudflare:test'
import { expect, it } from 'vitest'
import { uuidv7 } from '../../../src/lib/ids'
import { saveAnswerSlot, saveNote } from '../../../src/modules/b2/checklist'
import { questionSpec } from '../../../src/modules/b2/first-question'
import { boardSpec } from '../../../src/modules/b3/board-nodes'
import { reviewSpec } from '../../../src/modules/b3/blind-review'
import { materialSpec, registerMaterialBatch } from '../../../src/modules/b4/material-check'
import { registerPasted } from '../../../src/modules/b4/materials'
import { putCondition } from '../../../src/modules/b5/condition-ledger'
import { putRoute, syncRouteNodes } from '../../../src/modules/b5/route-ledger'
import type { SqlExecutor } from '../../../src/store/schema'
import { accepted, openMatter, scenes } from '../dialogue/context-fixture'

function seed(sql: SqlExecutor, id: string, prefix: string) {
  const now = Date.now()
  const message = (text: string) => {
    const key = uuidv7()
    sql.exec(`INSERT INTO message(message_id,matter_id,role,kind,text,created_at,updated_at)
      VALUES(?,?,'user','answer',?,?,?)`, key, id, text, now, now)
    return key
  }
  const quote = prefix + '只看发展机会'
  const source = message(quote)
  const route = putRoute(sql, id, now, { label: prefix + '方向', origin: 'user', status: 'accepted' })
  syncRouteNodes(sql, id, now)
  const node = String(sql.exec('SELECT node_id FROM strata_node WHERE route_id=?', route).one().node_id)
  const condition = putCondition(sql, id, now, {
    label: prefix + '录取资格', values: ['有', '无'], origin: 'user', status: 'accepted', effects: [],
  })
  const text = prefix + '材料单走核查通道'
  const card = registerPasted(sql, id, { text, messageId: message(text) }, now)
  return { source, quote, route, node, condition, card: card.evidenceId }
}

const background = { limit: '每周两天', deadline: '四月前', experience: '做过访谈' }

async function switched() {
  const f = await openMatter(scenes[0])
  const old = await runInDurableObject(f.stub, (_, { storage: { sql } }) => {
    const row = seed(sql, f.id, '旧题甲')
    for (const [slot, text] of Object.entries(background)) saveAnswerSlot(sql, f.id, slot, text, row.source, Date.now())
    saveNote(sql, f.id, { slot: 'reason', value: row.quote, status: 'answered', source_message_id: row.source }, Date.now())
    return row
  })
  await accepted(await f.post({ type: 'editClaim', text: '新题乙选修什么课程', changeType: 'decision' }, undefined, 1))
  await accepted(await f.post({ type: 'reframeTopic' }, undefined, 2))
  return { f, old }
}

it('换题后两批 A3 只收新题原话、路线、条件和清单，保留已带回的背景和同题改写', async () => {
  const { f, old } = await switched()
  const cur = await runInDurableObject(f.stub, (_, { storage: { sql } }) => seed(sql, f.id, '新题乙'))
  await accepted(await f.post({ type: 'editClaim', text: '新题乙该选哪门课', changeType: 'wording' }, undefined, 2))
  await runInDurableObject(f.stub, (_, { storage: { sql } }) => {
    for (const batch of [1, 2] as const) {
      const spec = boardSpec(sql, f.id, uuidv7(), uuidv7(), batch)
      expect.soft(spec.manifest.messages).toContain(cur.source)
      expect.soft(spec.manifest.messages).not.toContain(old.source)
      expect.soft(spec.blocks.map(b => b.text)).toContain(cur.quote)
      expect.soft(spec.blocks.map(b => b.text)).not.toContain('新题乙材料单走核查通道')
      expect.soft(spec.ids?.routes).toEqual([cur.route])
      expect.soft(spec.ids?.conditions).toEqual([cur.condition])
      expect.soft(spec.state).toMatchObject({
        topic: '新题乙该选哪门课', routes: [{ label: '新题乙方向' }], conditions: [{ label: '新题乙录取资格' }],
        checklist: expect.arrayContaining(Object.entries(background).map(([slot, value_text]) => ({ slot, value_text }))),
      })
      expect.soft(JSON.stringify(spec)).not.toContain('旧题甲')
    }
    // A1 的历史按产品约定保留旧题标识，只允许用新题的 ID 写入。
    const a1 = questionSpec(sql, f.id, uuidv7(), 'ask_next', uuidv7())
    expect(a1.transcript).toContainEqual(expect.objectContaining({ id: old.source, basedOnOldTopic: true }))
    expect(a1.manifest.messages).not.toContain(old.source)
    expect(a1.manifest.messages).toContain(cur.source)
    expect(a1.ids?.conditions).toEqual([cur.condition])
    expect(JSON.stringify(a1.state)).not.toContain('旧题甲')
  })
}, 15_000)

it('旧消息的时间戳即使靠后，也不能挤占当前题目的 20 条原话窗口', async () => {
  const { f, old } = await switched()
  await runInDurableObject(f.stub, (_, { storage: { sql } }) => {
    const now = Date.now(), ids: string[] = []
    for (let n = 1; n <= 21; n++) {
      const id = uuidv7()
      ids.push(id)
      sql.exec(`INSERT INTO message(message_id,matter_id,role,kind,text,created_at,updated_at)
        VALUES(?,?,'user','answer',?,?,?)`, id, f.id, '当前回答' + n, now + n, now + n)
    }
    sql.exec('UPDATE message SET created_at=? WHERE message_id=?', now + 22, old.source)
    for (const batch of [1, 2] as const) {
      const spec = boardSpec(sql, f.id, uuidv7(), uuidv7(), batch)
      expect(spec.manifest.messages).toEqual(ids.slice(1))
    }
  })
}, 15_000)

it('旧题的理由不能压掉新理由，未核查的旧粘贴和旧主张不能借新链进入 A2、A3、A4', async () => {
  const { f, old } = await switched()
  await runInDurableObject(f.stub, (_, { storage: { sql } }) => {
    const cur = seed(sql, f.id, '新题乙'), now = Date.now()
    saveNote(sql, f.id, { slot: 'reason', value: cur.quote, status: 'answered', source_message_id: cur.source }, now)
    const chain = uuidv7(), check = uuidv7(), build = uuidv7(), blind = uuidv7()
    for (const [task, kind, purpose, step] of [[check, 'A2', 'material_check', 'A2'], [build, 'A3', 'board_nodes', 'A3_2']]) {
      sql.exec(`INSERT INTO gen_task(task_id,matter_id,user_id,call_kind,purpose,chain_id,chain_step,status,max_attempts,deadline_at,created_at,updated_at)
        SELECT ?,matter_id,user_id,?,?,?,?,'completed',2,?,?,? FROM matter_state WHERE matter_id=?`,
        task, kind, purpose, chain, step, now + 30000, now, now, f.id)
    }
    registerMaterialBatch(sql, f.id, check, now)
    const a2 = materialSpec(sql, f.id, check, uuidv7())
    expect.soft(a2.manifest.nodes).toContain(cur.node)
    expect.soft(a2.manifest.nodes).not.toContain(old.node)
    expect.soft(a2.manifest.materials).toEqual([cur.card])
    expect.soft(JSON.stringify(a2.state)).toContain(cur.quote)
    expect.soft(JSON.stringify(a2)).not.toContain('旧题甲')
    const a3 = boardSpec(sql, f.id, build, uuidv7(), 2)
    expect.soft(a3.manifest.materials).toEqual([cur.card])
    sql.exec(`INSERT INTO strata_node(node_id,matter_id,layer,kind,depth,origin,text,status,visibility,origin_task_id,created_at,updated_at)
      VALUES(?,?,'blindspot','blind','deep','ai','检查依据','candidate','pending_review',?,?,?)`, blind, f.id, build, now, now)
    for (const node of [old.node, cur.node]) sql.exec("INSERT INTO node_basis VALUES(?,?,'basis')", blind, node)
    const a4 = reviewSpec(sql, f.id, chain, uuidv7())
    expect.soft(a4.manifest.nodes).toEqual([cur.node])
    expect.soft(JSON.stringify(a4)).not.toContain('旧题甲')
    expect(sql.exec('SELECT text FROM message WHERE message_id=?', old.source).one().text).toBe(old.quote)
  })
}, 15_000)
