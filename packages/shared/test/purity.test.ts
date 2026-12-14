/// <reference types="node" />
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, test } from 'vitest'
import * as shared from '../src/index'

/**
 * AT02：共享包必须能被纯 Node 导入，不加载 React / DOM / Worker / 演示数据。
 * 运行时检查 + 一次真实 Node 子进程 import + 静态依赖扫描。
 */
describe('T02 共享包纯度', () => {
  test('Node 环境无 DOM，模块顶层无副作用', () => {
    const g = globalThis as unknown as { document?: unknown; window?: unknown }
    expect(g.document).toBeUndefined()
    expect(g.window).toBeUndefined()
    expect(typeof shared.CONTRACT_VERSION).toBe('string')
    // 根入口不加载规则/场景演示数据；需要时从 @prism/shared/domain 子路径显式导入。
    expect('scripts' in shared).toBe(false)
    expect('V2ProfileChecklist' in shared).toBe(false)
  })

  test('导出的是契约/规则，而不是 React 组件或 Worker 实例', () => {
    const keys = Object.keys(shared)
    expect(keys.length).toBeGreaterThan(40)
    expect(keys.some((k) => k.startsWith('use') && /^[A-Z]/.test(k.slice(3)))).toBe(false)
    expect(keys.some((k) => k === 'createElement' || k === 'jsx' || k === 'Fragment')).toBe(false)
    expect(keys.some((k) => k === 'DurableObject' || k === 'WorkerGlobalScope')).toBe(false)
  })

  test('Node 24 可直接 import 包入口（AT02 第 2 项）', () => {
    const root = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '../../..')
    const code = [
      "import('./packages/shared/src/index.ts').then((m) => {",
      "  if (!m.CONTRACT_VERSION || m.COMMANDS_IMPLEMENTED.length !== 54) process.exit(2)",
      "  if (typeof m.A1_SCHEMA !== 'object') process.exit(3)",
      "  if ('scripts' in m || 'V2ProfileChecklist' in m) process.exit(4)",
      "  console.log('node-import-ok')",
      "}).catch((e) => { console.error(e); process.exit(1) })",
    ].join('\n')
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', code], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    expect(out.trim()).toBe('node-import-ok')
  })

  test('Node 直接导入实验室规则和公共域入口时不加载演示线索或材料', () => {
    const root = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '../../..')
    const code = [
      "import { registerHooks } from 'node:module'",
      "const sources = []",
      "registerHooks({ load(url, context, next) {",
      "  const result = next(url, context)",
      "  if (url.includes('/src/domain/') || url.includes('/web/')) sources.push(String(result.source))",
      "  return result",
      "} })",
      "const lab = await import('./packages/shared/src/domain/lab.ts')",
      "const domain = await import('./packages/shared/src/domain/index.ts')",
      "if (typeof lab.V2LabCarry !== 'function' || !domain.scenarioGuides.research) process.exit(2)",
      "if (sources.some(source => /香港中文大学Phd|许可条款可能限制重新发布/.test(source))) process.exit(3)",
      "console.log('lab-import-ok')",
    ].join('\n')
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', code], { cwd: root, encoding: 'utf8' })
    expect(out.trim()).toBe('lab-import-ok')
  })

  test('shared 源码不 import React / Workers / web 代码（静态扫描）', () => {
    const root = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '../src')
    const files: string[] = []
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = path.join(dir, name)
        if (statSync(p).isDirectory()) walk(p)
        else if (p.endsWith('.ts')) files.push(p)
      }
    }
    walk(root)
    expect(files.length).toBeGreaterThan(8)
    const banned = [/from ['"]react['"]/, /from ['"]react-dom/, /from ['"]cloudflare:workers['"]/, /from ['"].*\/web\//]
    for (const file of files) {
      const source = readFileSync(file, 'utf8')
      for (const pattern of banned) expect(source, file).not.toMatch(pattern)
    }
  })

  test('六份工具定义可 JSON 序列化，参数与 schema 同一对象', () => {
    for (const kind of shared.TOOL_KINDS) {
      const def = shared.MODEL_TOOL_DEFINITIONS[kind]
      expect(def.strict).toBe(true)
      expect(def.name).toMatch(/^a\d_/)
      const schema = (shared as unknown as Record<string, unknown>)[`${kind}_SCHEMA`]
      expect(def.parameters).toBe(schema)
      expect(() => JSON.stringify(def.parameters)).not.toThrow()
    }
  })
})

