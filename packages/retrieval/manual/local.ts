import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import type { Encoder, Reranker } from '../src/types.ts'
import { fromBlob, uint } from '../src/types.ts'

export const encoderRevision = '75c43b069aac4d136ba6bc1122f995fedcfd2781'
export const rerankerRevision = '280bcc27a84e0b898c251e06fddb25171bd9b101'

interface Response {
  ready?: string
  versions?: string[]
  peak: number
  id: number
  value: string | number[]
}

function deferred<T>() {
  let resolve!: (v: T) => void, reject!: (err: Error) => void
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail })
  return { promise, resolve, reject }
}

async function open(role: 'encoder' | 'reranker', threads: number) {
  const script = fileURLToPath(new URL('./onnx_cpu.py', import.meta.url))
  const child = spawn(process.env.PYTHON ?? 'python', ['-B', '-u', script, role, '--threads',
    String(uint(threads, 1, 32))], { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] })
  const ready = deferred<void>()
  const done = deferred<void>()
  let next = 0, peak = 0, versions: string[] = []
  const pending = new Map<number, ReturnType<typeof deferred<Response['value']>>>()
  const lines = createInterface({ input: child.stdout })
  function stop(error: Error) {
    ready.reject(error)
    for (const task of pending.values()) task.reject(error)
    pending.clear()
    child.kill()
  }
  child.on('error', stop)
  child.stdin.on('error', stop)
  child.on('close', () => {
    ready.reject(new Error('model_start_failed'))
    for (const task of pending.values()) task.reject(new Error('model_closed'))
    pending.clear()
    done.resolve()
  })
  lines.on('line', line => {
    try {
      const r: Response = JSON.parse(line)
      peak = Math.max(peak, r.peak)
      if (r.ready) {
        if (r.ready !== (role === 'encoder' ? encoderRevision : rerankerRevision)) throw Error('revision_mismatch')
        versions = r.versions ?? []
        ready.resolve()
      } else {
        pending.get(r.id)?.resolve(r.value)
        pending.delete(r.id)
      }
    } catch { stop(new Error('invalid_model_response')) }
  })
  await ready.promise
  return {
    async run(kind: string, texts: string[], query?: string, signal?: AbortSignal) {
      if (child.exitCode !== null || !child.stdin.writable) throw Error('model_closed')
      signal?.throwIfAborted()
      const id = ++next
      const task = deferred<Response['value']>()
      pending.set(id, task)
      const abort = () => { pending.delete(id); task.reject(new Error('aborted')) }
      signal?.addEventListener('abort', abort, { once: true })
      try {
        child.stdin.write(JSON.stringify({ id, kind, texts, query }) + '\n')
        return await task.promise
      } finally { signal?.removeEventListener('abort', abort) }
    },
    stats: () => ({ peak, versions, threads }),
    async close() { child.stdin.end(); await done.promise },
  }
}

export async function localEncoder(threads = 2) {
  const worker = await open('encoder', threads)
  async function batch(kind: 'documents' | 'query', texts: string[]) {
    const encoded = await worker.run(kind, texts)
    if (typeof encoded !== 'string') throw new Error('invalid_encoding')
    const raw = Buffer.from(encoded, 'base64')
    if (raw.length !== texts.length * 2048) throw new Error('incomplete_batch')
    return texts.map((_, i) => fromBlob(raw.subarray(i * 2048, i * 2048 + 2048), 512))
  }
  const encoder: Encoder = {
    version: 'Xenova/bge-small-zh-v1.5@' + encoderRevision + '/quant-cls-prefix-v1',
    dimensions: 512,
    async query(text) { return (await batch('query', [text]))[0] },
    async documents(texts) {
      const results: Float32Array[] = []
      for (let i = 0; i < texts.length; i += 8) results.push(...await batch('documents', texts.slice(i, i + 8)))
      return results
    },
  }
  return { encoder, close: worker.close, stats: worker.stats }
}

export async function localReranker(threads = 2) {
  const worker = await open('reranker', threads)
  const rerank: Reranker = async (q, texts, signal) => {
    const logits = await worker.run('rerank', texts, q, signal)
    if (!Array.isArray(logits)) throw new Error('invalid_logits')
    return logits
  }
  return { rerank, close: worker.close, stats: worker.stats }
}
