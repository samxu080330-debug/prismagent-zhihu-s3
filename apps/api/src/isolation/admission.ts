import { createHmac, randomBytes } from 'node:crypto'
import { isIP, SocketAddress } from 'node:net'
import type { IncomingMessage } from 'node:http'
import type { Scope, RunProfile } from '@prism/agent-core/ports'

export function deny(statusCode: number, code: string, retryAfter?: number): never {
  throw Object.assign(new Error(code), { statusCode, code, retryAfter })
}

export function header(req: IncomingMessage, name: string) {
  const values = req.headersDistinct[name]
  if (values && values.length !== 1) deny(400, 'invalid_header')
  return values?.[0]
}

// A trusted reverse proxy overwrites forwarding headers. Do not walk a chain
// supplied by a client. Collapse v4-mapped addresses into the same IP bucket.
export function canonicalIp(value?: string): string {
  if (!value || !isIP(value) || value.includes('%')) deny(403, 'invalid_peer')
  if (isIP(value) === 4) return value
  const address = new SocketAddress({ family: 'ipv6', address: value }).address
  return address.startsWith('::ffff:') ? address.slice(7) : address
}

export function clientIp(req: IncomingMessage, trustedProxy?: string) {
  const peer = canonicalIp(req.socket.remoteAddress)
  return trustedProxy && peer === canonicalIp(trustedProxy)
    ? canonicalIp(header(req, 'x-forwarded-for')) : peer
}

const minute = 60_000
const hour = 60 * minute
type Window = { stamps: number[], interval: number }
type Rule = [string, number, number]
type Release = () => void
export type Reservation = {
  scope: Scope, profile: RunProfile, runId: string, step: number, attempt: number, signal: AbortSignal
}
type Waiter = {
  request: Reservation, queued: number, deadline: number,
  resolve: (release: Release) => void, reject: (error: unknown) => void,
  dispose: () => void
}
export type SlotSample = { waitMs: number, active: number, tasks: number, waiting: number, mode: RunProfile['mode'] }

export type AdmissionOptions = {
  check?: (request: Reservation) => void
  sample?: (sample: SlotSample) => void
  now?: () => number
}

// One Node process per beta database. A rate window counts arrivals, whereas
// a slot only covers one attempt. A cancelled waiter never takes an attempt.
export class Admission {
  #now: () => number
  #check?: AdmissionOptions['check']
  #sample?: AdmissionOptions['sample']
  #key = randomBytes(32)
  #windows = new Map<string, Window>()
  #visitors = new Set<string>()
  #active = 0
  #tasks = 0
  #queue: Waiter[] = []
  #closed = false

  constructor(options: AdmissionOptions = {}) {
    this.#now = options.now ?? Date.now
    this.#check = options.check
    this.#sample = options.sample
  }

  #ip(address: string) {
    return createHmac('sha256', this.#key).update(canonicalIp(address)).digest('hex')
  }

  sweep() {
    const now = this.#now()
    for (const [key, window] of this.#windows) {
      while (window.stamps.length && window.stamps[0] <= now - window.interval) window.stamps.shift()
      if (!window.stamps.length) this.#windows.delete(key)
    }
    this.#drain()
  }

  #admit(...rules: Rule[]) {
    const now = this.#now()
    let retryMs = 0
    for (const [key, count, interval] of rules) {
      const stamps = this.#windows.get(key)?.stamps
      if (!stamps) continue
      while (stamps.length && stamps[0] <= now - interval) stamps.shift()
      if (stamps.length >= count) retryMs = Math.max(retryMs, stamps[0] + interval - now)
    }
    if (retryMs) deny(429, 'rate_limited', Math.ceil(retryMs / 1000))
    for (const [key, , interval] of rules) {
      const window = this.#windows.get(key) ?? { stamps: [], interval }
      window.stamps.push(now)
      this.#windows.set(key, window)
    }
  }

  session(ip: string) {
    this.#admit(['session:' + this.#ip(ip), 5, minute])
  }

  // Called only for a verified visitor and a previously unseen request.
  command(owner: string, ip: string, kind: string): Release | undefined {
    if (kind === 'task_start' || kind === 'task_migrate' || kind === 'decision_run') {
      this.#admit(['task:' + owner, 2, hour])
    }
    if (kind !== 'chat') return
    if (this.#visitors.has(owner)) deny(429, 'rate_limited', 1)
    this.#admit(['visitor:' + owner, 6, minute], ['chat:' + this.#ip(ip), 30, minute])
    this.#visitors.add(owner)
    return once(() => this.#visitors.delete(owner))
  }

  get occupancy() { return { active: this.#active, tasks: this.#tasks, waiting: this.#queue.length } }

  reserve(request: Reservation): Promise<Release> {
    return new Promise((resolve, reject) => {
      const { signal } = request
      signal.throwIfAborted()
      if (this.#closed) deny(503, 'read_only')
      this.#check?.(request)
      if (this.#queue.length >= 8 && !this.#available(request)) deny(429, 'rate_limited', 1)
      const queued = this.#now()
      // The run's own deadline is authoritative, including time spent here.
      const timeout = request.profile.mode === 'chat' ? 8_000 : 120_000
      const waiter: Waiter = {
        request, queued, deadline: queued + timeout, resolve, reject,
        dispose() {
          clearTimeout(timer)
          signal.removeEventListener('abort', abort)
        },
      }
      const abort = () => this.#drain()
      const timer = setTimeout(() => { waiter.deadline = -Infinity; abort() }, timeout)
      signal.addEventListener('abort', abort, { once: true })
      this.#queue.push(waiter)
      this.#drain()
    })
  }

  #available(request: Reservation) {
    return this.#active < 4 && (request.profile.mode === 'chat' || this.#tasks < 2)
  }

  #drain() {
    const now = this.#now()
    for (const waiter of [...this.#queue]) {
      try {
        waiter.request.signal.throwIfAborted()
        if (this.#closed) deny(503, 'read_only')
        this.#check?.(waiter.request)
        if (now >= waiter.deadline) deny(429, 'rate_limited', 1)
      } catch (error) {
        this.#queue.splice(this.#queue.indexOf(waiter), 1)
        waiter.dispose()
        waiter.reject(error)
      }
    }
    while (this.#active < 4) {
      // Lend idle task slots to chats. Return the borrowed slot to the
      // oldest waiting task as soon as a chat finishes, without preemption.
      const task = (w: Waiter) => w.request.profile.mode === 'task'
      let index = this.#tasks < 2 && this.#active - this.#tasks >= 2 ? this.#queue.findIndex(task) : -1
      if (index < 0) index = this.#queue.findIndex(w => this.#available(w.request))
      if (index < 0) break
      const [waiter] = this.#queue.splice(index, 1)
      waiter.dispose()
      try { this.#admit(['model', 60, minute]) }
      catch (error) { waiter.reject(error); continue }
      this.#active++
      if (task(waiter)) this.#tasks++
      try { this.#sample?.({ mode: waiter.request.profile.mode, waitMs: now - waiter.queued, ...this.occupancy }) }
      catch { /* A metrics consumer cannot own or leak a slot. */ }
      waiter.resolve(once(() => {
        this.#active--
        if (task(waiter)) this.#tasks--
        this.#drain()
      }))
    }
  }

  close() {
    this.#closed = true
    this.#drain()
    this.#windows.clear()
    this.#key.fill(0)
  }
}

function once(fn: () => void): Release {
  let released = false
  return () => {
    if (released) return
    released = true
    fn()
  }
}
