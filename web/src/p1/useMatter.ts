import { useEffect, useRef, useState } from 'react'
import { ApiError, advance, blank, commandBody, identifier, matterUrl, request, terminal } from './client'
import type { DecisionProps, Mode, Progress } from './ports'
import type { Snapshot } from './types'

type Sent = { kind: string; requestId: string; text?: string }
const channel = 'prism-p1-view'
const describe = (error: unknown) => error instanceof ApiError ? error.message : '读取失败，请刷新页面。'

/** 一个组件实例只绑定一个事项。断线只读快照，写操作只随用户动作发送。 */
export function useMatter(id: string, mode: Mode, reset: DecisionProps['deleted'], recheckAccess: () => void) {
  const url = matterUrl(id)
  const current = useRef(blank(id))
  const [snapshot, publish] = useState(current.current)
  const [ready, setReady] = useState(false)
  const [problem, setProblem] = useState('')
  const [pending, setPending] = useState<Sent[]>([])
  const [progress, setProgress] = useState<Record<string, Progress>>({})
  const active = useRef(new Map<string, Sent>()).current
  const retries = useRef(new Map<string, string>()).current
  const serial = useRef(0)
  const lifecycle = useRef(new AbortController()).current
  const bus = useRef<BroadcastChannel | null>(null)
  const stop = () => { lifecycle.abort(); retries.clear(); active.clear() }
  const deleted: DecisionProps['deleted'] = status => {
    bus.current?.postMessage({ id, deleted: true, status })
    stop()
    reset(status)
  }
  function handle(error: unknown) {
    if (lifecycle.signal.aborted) return
    if (error instanceof ApiError && error.code === 'read_only') recheckAccess()
    setProblem(describe(error))
  }
  async function refresh(): Promise<Snapshot> {
    const ticket = ++serial.current
    try {
      const next = await request<Snapshot>(url, lifecycle.signal)
      if (next.matterId !== id || !Array.isArray(next.messages)) throw new ApiError(0, 'snapshot')
      if (!lifecycle.signal.aborted && ticket === serial.current && next.version >= current.current.version) {
        current.current = next
        publish(next)
        setReady(true)
      }
    } catch (error) {
      if (lifecycle.signal.aborted || ticket !== serial.current) return current.current
      if (!(error instanceof ApiError) || error.status !== 404) throw error
      if (current.current.version) { stop(); reset() }
      else setReady(true)
    }
    return current.current
  }
  const reload = () => { void refresh().catch(handle) }
  useEffect(() => {
    reload()
    const sse = new EventSource(url + '/events')
    const decisions = new Set<string>()
    let connected = false
    sse.onopen = () => { if (connected) reload(); connected = true }
    sse.onmessage = ({ data }) => {
      let event: Progress
      try { event = JSON.parse(data) } catch { return }
      if (!event || event.matterId && event.matterId !== id || lifecycle.signal.aborted) return
      const { type, requestId } = event
      if (type === 'refresh' || terminal.test(type)) reload()
      if (!identifier.test(requestId) || !active.has(requestId)) return
      if (type === 'decision_progress' && !decisions.has(requestId)) { decisions.add(requestId); reload() }
      if (type === 'decision_result') decisions.delete(requestId)
      setProgress(all => ({ ...all, [requestId]: advance(all[requestId], event) }))
    }
    if (typeof BroadcastChannel === 'function') {
      bus.current = new BroadcastChannel(channel)
      bus.current.onmessage = ({ data }) => {
        if (data?.id === id && data.deleted) { stop(); reset(data.status) }
        else reload()
      }
    }
    const visible = () => { if (!document.hidden) reload() }
    document.addEventListener('visibilitychange', visible)
    window.addEventListener('online', reload)
    return () => {
      stop()
      sse.close()
      bus.current?.close()
      document.removeEventListener('visibilitychange', visible)
      window.removeEventListener('online', reload)
    }
  }, [id])
  const command: DecisionProps['command'] = async <T,>(kind: string, fields: Record<string, unknown> = {}, options?: { requestId?: string }) => {
    const requestId = options?.requestId ?? crypto.randomUUID()
    if (!ready || active.has(requestId) || lifecycle.signal.aborted) throw new ApiError(409, 'pending')
    if (mode === 'readonly' && !kind.endsWith('_cancel')) throw new ApiError(503, 'read_only')
    const body = commandBody(current.current, kind, requestId, fields, retries.get(requestId))
    active.set(requestId, { kind, requestId, text: kind === 'chat' ? String(fields.text) : undefined })
    setProblem('')
    setPending([...active.values()])
    try {
      const result = await request<T>(url + '/commands', lifecycle.signal, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
      })
      retries.delete(requestId)
      if (lifecycle.signal.aborted) throw new ApiError(404, 'gone')
      bus.current?.postMessage({ id })
      await refresh().catch(handle)
      return result
    } catch (error) {
      if (error instanceof ApiError && error.status === 0 && options?.requestId && !lifecycle.signal.aborted) retries.set(requestId, body)
      else retries.delete(requestId)
      if (error instanceof ApiError && [0, 404, 409].includes(error.status)) await refresh().catch(handle)
      handle(error)
      throw error
    } finally {
      active.delete(requestId)
      setPending([...active.values()])
      setProgress(all => { const next = { ...all }; delete next[requestId]; return next })
    }
  }
  return { snapshot, ready, pending, progress, command, refresh, deleted, problem, setProblem }
}
