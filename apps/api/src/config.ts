export function assertFakeOnly(env: NodeJS.ProcessEnv = process.env) {
  for (const key of ['MODEL_MODE', 'ZHIHU_MODE', 'PRISM_UPSTREAM_MODE']) {
    if (env[key] !== undefined && env[key] !== 'fake') throw new Error(`P1 仅支持 ${key}=fake`)
  }
  for (const key of ['DEEPSEEK_API_KEY', 'ZHIHU_ACCESS_SECRET']) {
    if (env[key]) throw new Error(`P1 不使用真实供应商，请移除 ${key}`)
  }
}

export const dbHelp = 'MySQL 8.4 未就绪，请检查连接设置并依次运行 npm run db:p1 和 npm run migrate:p1'

if (import.meta.main) assertFakeOnly()
