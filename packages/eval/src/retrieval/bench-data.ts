import { createHash } from 'node:crypto'
import { readFileSync, openSync, readSync, closeSync } from 'node:fs'
import { join } from 'node:path'
import { cpus, availableParallelism, totalmem, release, platform } from 'node:os'
import { Dense, randomSource } from '../../../retrieval/src/ann/index.ts'
import { encoderRevision } from '../../../retrieval/manual/local.ts'

export const sizes = [4000, 10000, 30000, 100000]
export const fractions = (n: number) => n === 4000 ? [1, 0.5, 0.1, 0.01] : [0.5, 0.1, 0.01, 0.001]
export const calibrationSize = 24
export const dimensions = 512
export function machine() {
  return { processor: cpus()[0].model, platform: platform() + ' ' + release(), totalBytes: totalmem(),
    logical: cpus().length, available: availableParallelism(), node: process.version, args: process.execArgv }
}

function loadFloat(file: string, count: number, hash?: string) {
  const values = new Float32Array(count * dimensions)
  const fd = openSync(file, 'r')
  try {
    let offset = 0
    while (offset < values.byteLength) {
      const n = readSync(fd, values, offset, values.byteLength - offset, offset)
      if (!n) throw Error('truncated_matrix')
      offset += n
    }
  } finally { closeSync(fd) }
  if (hash && createHash('sha256').update(values).digest('hex') !== hash) throw Error('invalid_matrix_digest')
  return new Dense(values, dimensions)
}

export function loadCorpus(dir: string, count: number) {
  const meta = JSON.parse(readFileSync(join(dir, 'metadata.json'), 'utf8'))
  if (meta.model[1] !== encoderRevision || meta.dims !== dimensions || meta.count !== 100000 ||
    meta.queries.length !== 120 || !sizes.includes(count)) throw Error('wrong_corpus')
  return {
    meta,
    data: loadFloat(join(dir, 'vectors.f32'), count, count === meta.count ? meta.vectorHash : undefined),
    queries: loadFloat(join(dir, 'queries.f32'), meta.queries.length, meta.queryHash),
  }
}

export function permutation(n: number, seed: number) {
  const random = randomSource(seed)
  const order = Uint32Array.from({ length: n }, (_, i) => i)
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    const tmp = order[i]
    order[i] = order[j]
    order[j] = tmp
  }
  return order
}

// Same cardinality for all queries at a given retention. Rotate 12 deterministic, topic-independent masks.
export function masks(n: number, fraction: number) {
  return Array.from({ length: 12 }, (_, i) =>
    permutation(n, 2197301 + 17011 * i).slice(0, Math.round(n * fraction)).sort())
}

export function deadIds(n: number) {
  return permutation(n, 9218263).slice(0, Math.floor(n / 10))
}
