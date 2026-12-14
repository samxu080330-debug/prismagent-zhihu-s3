import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { experimental_readRawConfig as readRawConfig } from 'wrangler'

const { rawConfig: workerConfig } = readRawConfig({ config: 'worker/wrangler.jsonc' })
export const preview = workerConfig.env.preview
const { rawConfig: pagesConfig } = readRawConfig({ config: 'pages/wrangler.jsonc' })
const pages = pagesConfig.env.preview
const routes = JSON.parse(readFileSync('pages/dist/_routes.json', 'utf8'))
assert.deepEqual(routes, { version: 1, include: ['/api/*'], exclude: [] })
assert.deepEqual(preview.vars, { PREVIEW_PITR: '1', PREVIEW_TEST_INVITES: '1', MODEL_MODE: 'live', ZHIHU_MODE: 'live', DAILY_BUDGET_CNY: '30' })

export function startLocalPreview(modelMode, rejectOutbound, { workerDir = resolve('worker/dist'), modeProbe = false, competition = false, https = false, extraBindings = {} } = {}) {
  const modules = [{ type: 'ESModule', path: resolve(workerDir, 'index.js') },
    ...readdirSync(workerDir).filter(name => name.endsWith('.sql')).map(name => ({ type: 'Text', path: resolve(workerDir, name) }))]
  const probePath = '/.well-known/prism-e2e'
  if (modeProbe) {
    // Only this local entry can answer the challenge. Read the bindings of the API instance handling the requests.
    modules.unshift({ type: 'ESModule', path: resolve(workerDir, 'local-probe.mjs'), contents: `
      import api from './index.js'
      export * from './index.js'
      export default { fetch(request, env, ctx) {
        const url = new URL(request.url)
        if (url.pathname === '${probePath}') return Response.json({
          nonce: url.searchParams.get('nonce'), MODEL_MODE: env.MODEL_MODE, ZHIHU_MODE: env.ZHIHU_MODE
        })
        return api.fetch(request, env, ctx)
      } }` })
  }
  return new Miniflare(convertV4MiniflareOptions({ cf: false, host: '127.0.0.1', port: 0, https, workers: [
    { name: 'pages', compatibilityDate: workerConfig.compatibility_date, modules: true,
      scriptPath: resolve('pages/dist/_worker.js'), serviceBindings: { API_WORKER: pages.services[0].service },
      assets: { directory: resolve('pages/dist'), binding: 'ASSETS', run_worker_first: routes.include, routerConfig: { has_user_worker: true } },
      outboundService: rejectOutbound },
    { name: preview.name, compatibilityDate: workerConfig.compatibility_date, compatibilityFlags: workerConfig.compatibility_flags,
      modulesRoot: workerDir, modules, routes: modeProbe ? ['127.0.0.1' + probePath + '*'] : [],
      bindings: { ...preview.vars, ...(competition ? {MODEL_CREDENTIAL_KEY:randomBytes(32).toString('base64')} : {}), MODEL_MODE: modelMode, ZHIHU_MODE: modelMode,
        ZHIHU_ACCESS_SECRET: 'unused-local-placeholder', DEEPSEEK_API_KEY: 'unused-local-placeholder',
        SESSION_HMAC_KEY: 'local-test-session', ADMIN_TOKEN: 'local-test-admin', ...extraBindings },
      durableObjects: Object.fromEntries(preview.durable_objects.bindings.map(b => [b.name, { className: b.class_name, useSQLite: true }])),
      outboundService: rejectOutbound },
  ] }))
}
