import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import painting from '../../artwork/river-voyage.html?raw'
import type { Version } from '../domain/types'
import { savedJudgmentTitle } from '@prism/shared/domain/rules'

// The same offline painting runs in the standalone design, the app and the combined demo.
// Its iframe owns the canvases and their animation lifecycle. History owns every version and action.
const hostedDocument = painting.replace('<html lang="zh-CN">', '<html lang="zh-CN" data-river-host>')
const dateFormat = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' })

export type RiverPosition = { id: string; slot: number; fraction: number }
type Stop = { id: string; short: string; stance: string; date: string; version: number }
type Scene = {
  update(rows: Stop[], position: RiverPosition | null, open: (id: string) => void): void
  position(): RiverPosition | null
  active(value: boolean): void
  focus(): void
}

export function RiverVoyage({ versions, bookmark, onOpen, active = true, restoreFocus }: {
  versions: Pick<Version, 'id' | 'time' | 'number' | 'topic' | 'stance' | 'known' | 'reasons'>[]
  bookmark: RefObject<RiverPosition | null>
  onOpen: (id: string) => void
  active?: boolean
  restoreFocus?: RefObject<boolean>
}) {
  const [scene, setScene] = useState<Scene | null>(null)
  const frame = useRef<HTMLIFrameElement>(null)
  const open = useRef(onOpen)
  useLayoutEffect(() => { open.current = onOpen }, [onOpen])
  const rows = useMemo(() => [...versions]
    .sort((a, b) => Number(new Date(b.time)) - Number(new Date(a.time)) || b.number - a.number || a.id.localeCompare(b.id))
    .map(v => {
      const title = savedJudgmentTitle(v)
      return { id: v.id, version: v.number, date: dateFormat.format(new Date(v.time)).replaceAll('/', '.'),
        short: title, stance: title }
    }), [versions])

  useLayoutEffect(() => {
    if (!scene) return
    scene.update(rows, bookmark.current, id => {
      bookmark.current = scene.position()
      open.current(id)
    })
  }, [scene, rows, bookmark])
  useEffect(() => {
    if (!scene || !active || !restoreFocus?.current) return
    const handle = requestAnimationFrame(() => {
      restoreFocus.current = false
      scene.focus()
    })
    return () => cancelAnimationFrame(handle)
  }, [scene, active, restoreFocus])
  useLayoutEffect(() => {
    if (!scene) return
    return () => {
      bookmark.current = scene.position() ?? bookmark.current
      scene.active(false)
    }
  }, [scene, bookmark])
  useEffect(() => {
    if (!scene) return
    const node = frame.current
    if (!node) return
    const observer = new IntersectionObserver(([entry]) => scene.active(active && entry.isIntersecting))
    scene.active(active)
    observer.observe(node)
    return () => observer.disconnect()
  }, [scene, active])

  return <iframe
    ref={frame}
    title="顺流漫游：沿河查看已保存的判断"
    className="river-voyage-frame"
    style={{ display: 'block', width: '100%', height: 'clamp(360px, 74dvh, 920px)', border: 0 }}
    allowFullScreen
    srcDoc={hostedDocument}
    onLoad={() => {
      const doc = frame.current?.contentWindow as (Window & { prismVoyage?: Scene }) | null
      setScene(doc?.prismVoyage ?? null)
    }}
  />
}
