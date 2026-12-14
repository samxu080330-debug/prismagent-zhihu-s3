import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

// commands.mjs 在同一进程加载所有文件。只跑纯函数用例时，即使 Chrome 不可用也应通过。
test('跳过 L3 时，同进程的文本归并测试不依赖浏览器启动', () => {
  const cwd = fileURLToPath(new URL('.', import.meta.url))
  const run = spawnSync(process.execPath, [
    '--test', '--test-isolation=none', '--test-skip-pattern=^L3\\b', '--test-reporter=tap',
    'l3-claim-modes.test.mjs', 'text-reduce.test.mjs',
  ], {
    cwd, encoding: 'utf8', timeout: 8000,
    env: { ...process.env, CHROMIUM_EXECUTABLE: fileURLToPath(new URL('./missing-browser', import.meta.url)) },
  })
  assert.ifError(run.error)
  assert.equal(run.status, 0, run.stdout + run.stderr)
  assert.match(run.stdout, /^# pass 1$/m)
})
