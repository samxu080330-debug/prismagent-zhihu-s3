import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { isHealth } from '@prism/contracts/health'
import './style.css'

function Readiness() {
  const [state, setState] = useState<'loading' | 'ok' | 'failed'>('loading')
  const [attempt, retry] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    setState('loading')
    fetch('/api/health', { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]) })
      .then(async response => response.ok && isHealth(await response.json()))
      .then(ready => setState(ready ? 'ok' : 'failed'))
      .catch(() => { if (!controller.signal.aborted) setState('failed') })
    return () => controller.abort()
  }, [attempt])
  return <main>
    <header><strong>PrismAgent</strong> 本地开发</header>
    <h1>服务状态</h1>
    <p role="status">{state === 'ok' ? 'API 正常，数据库已连接'
      : state === 'loading' ? '正在检查连接…' : '暂时无法连接，请检查 API 和 MySQL。'}</p>
    {state === 'failed' && <button onClick={() => retry(n => n + 1)}>重新检查</button>}
    <footer>模型和搜索均使用模拟数据</footer>
  </main>
}

createRoot(document.getElementById('root')!).render(<Readiness />)
