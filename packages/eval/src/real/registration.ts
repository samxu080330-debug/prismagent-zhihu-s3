import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Arm } from './chat.ts'
import type { Sample } from './score.ts'
import { stories } from './stories.ts'
import { externalDir } from './raw.ts'

export const schedule = [1, 2, 3].flatMap(repeat => stories.flatMap((_, index) =>
  ((index + repeat) % 2 ? ['P', 'B1'] : ['B1', 'P']).map(arm => ({ card: index + 1, repeat, arm: arm as Arm }))))
export const name = (s: Omit<Sample, 'turns'>) => [s.card, s.repeat, s.arm].join('-')
export const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'))
export const evidenceDir = () => externalDir(process.env.R10_DIR)
export function save(file: string, value: unknown) {
  const tmp = file + '.' + randomUUID()
  writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600, flag: 'wx' })
  renameSync(tmp, file)
}

const root = join(import.meta.dirname, '../../../..')
const sources = ['packages/agent-core/src', 'packages/model/src', 'packages/eval/src/real',
  'packages/contracts/src/actions', 'packages/tools/src/registry']
const individual = ['eval/baselines/SKILL.md', 'packages/eval/src/reference.ts', 'worker/src/ops/deepseek-price.ts']
// 复试与预登记之间仅可追溯计分、重评校验和新增额度这几处变更。
// 其他文件，包括对话循环、卡片、评审和损失表，始终按当前源码重算旧摘要。
const amended = new Set(['extract.ts', 'registration.ts', 'run.ts', 'budget.ts', 'results.ts']
  .map(file => 'packages/eval/src/real/' + file))
export function protocolDigest(includeRegistration = true, beforeRescore?: string) {
  const hash = createHash('sha256')
  const files = sources.flatMap(dir => readdirSync(join(root, dir), { recursive: true, encoding: 'utf8' })
    .filter(s => s.endsWith('.ts') || includeRegistration && s === 'protocol.md').map(s => dir + '/' + s.replaceAll('\\', '/')))
  for (const file of [...files, ...individual].sort()) {
    const path = beforeRescore && !includeRegistration && amended.has(file)
      ? join(beforeRescore, file.split('/').at(-1)!) : join(root, file)
    hash.update(file).update('\0').update(readFileSync(path, 'utf8').replaceAll('\r\n', '\n')).update('\0')
  }
  return hash.digest('hex')
}

// 真实全量必须对应已提交的预登记版本。这里只读 Git，绝不自动提交。
export function frozenRevision() {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true }).trim()
  if (git('status', '--porcelain', '--', ...sources, ...individual)) throw new Error('freeze_required')
  return git('rev-parse', 'HEAD')
}

export function register(dir: string, create = false, revision = 'fake') {
  const protocol = readFileSync(join(import.meta.dirname, 'protocol.md'), 'utf8')
  const digest = protocolDigest()
  const file = join(dir, '登记.json'), report = join(dir, '报告.md')
  if (create && !existsSync(file)) {
    writeFileSync(report, protocol, { flag: 'wx', mode: 0o600 })
    save(file, { digest, revision, time: new Date().toISOString(), schedule })
  }
  if (!existsSync(file)) throw new Error('freeze_required')
  const registered = read(file)
  if (registered.digest !== digest || registered.revision !== revision ||
    JSON.stringify(schedule) !== JSON.stringify(registered.schedule) ||
    !readFileSync(report, 'utf8').startsWith(protocol)) throw new Error('protocol_changed')
  return registered
}
