export interface Env {
  VISITORS: DurableObjectNamespace
  MATTERS: DurableObjectNamespace
  PI_RUNS: DurableObjectNamespace
  METRICS: DurableObjectNamespace
  PREVIEW_TEST_INVITES?: string
  PREVIEW_PITR?: string
  LOCAL_RECOVERY?: string
  MODEL_MODE: string
  ZHIHU_MODE: string
  DAILY_BUDGET_CNY: string
  SESSION_HMAC_KEY?: string
  DEEPSEEK_API_KEY?: string
  DEEPSEEK_JSON_KINDS?: string
  ZHIHU_ACCESS_SECRET?: string
  MODEL_CREDENTIAL_KEY?: string
  ADMIN_TOKEN?: string
  // 只在 MODEL_MODE=fake 的本地预览用：让已答过至少一轮的 ask_next 挂起这么久，验收「重新思考」。
  FAKE_DELAY_MS?: string
}
