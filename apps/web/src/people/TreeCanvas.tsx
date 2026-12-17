import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { constrainTreeCamera, fitTreeCamera, MAX_TREE_SCALE, MIN_TREE_SCALE, treeConnectionPath, validTreeCamera, zoomTreeCamera, type TreeBox, type TreeCamera, type TreeSize } from './treeCanvasModel'
import './treeCanvas.css'

interface Geometry { world: TreeSize; viewport: TreeSize; cards: TreeBox[] }
const EMPTY: Geometry = { world: { width: 1, height: 1 }, viewport: { width: 1, height: 1 }, cards: [] }
const round = (n: number) => Math.round(n * 32) / 32

/** Desktop-only canvas. The real card DOM and existing employee/task callbacks are retained. */
export function TreeCanvas({ children, revision, camera: saved, onCameraChange }: {
  children: ReactNode
  revision: string
  camera?: TreeCamera
  onCameraChange: (camera: TreeCamera) => void
}) {
  const shell = useRef<HTMLDivElement>(null), viewport = useRef<HTMLDivElement>(null), stage = useRef<HTMLDivElement>(null)
  const [geometry, setGeometry] = useState(EMPTY)
  const [expanded, setExpanded] = useState(false), [dragging, setDragging] = useState(false)
  const clipId = useId()
  const drag = useRef<{ id: number; clientX: number; clientY: number; camera: TreeCamera; moved: boolean } | null>(null)
  const suppressClickUntil = useRef(0)
  const camera = !validTreeCamera(saved) || saved.fit ? fitTreeCamera(geometry.world, geometry.viewport)
    : constrainTreeCamera(saved, geometry.world, geometry.viewport)
  const latest = useRef({ camera, geometry, onCameraChange })
  latest.current = { camera, geometry, onCameraChange }

  useLayoutEffect(() => {
    const content = stage.current, frame = viewport.current
    if (!content || !frame) return
    let request = 0, disposed = false
    const measure = () => {
      if (disposed) return
      // MainScreen retains the overview under a hidden employee page. Keep its last valid geometry.
      if (!content.offsetWidth || !content.offsetHeight || !frame.clientWidth || !frame.clientHeight) return
      const base = content.getBoundingClientRect()
      const ratio = base.width / content.offsetWidth || 1
      const cards = [...content.querySelectorAll<HTMLElement>('.person-card')].map(card => {
        const rect = card.getBoundingClientRect()
        // Connections and the minimap use the layout box beneath the centered hover effect.
        const cardScale = Number.parseFloat(getComputedStyle(card).scale) || 1
        const width = rect.width / (ratio * cardScale)
        const height = rect.height / (ratio * cardScale)
        return {
          id: card.dataset.personId!, parentId: card.dataset.parentId ?? '',
          x: round((rect.left + rect.width / 2 - base.left) / ratio - width / 2),
          y: round((rect.top + rect.height / 2 - base.top) / ratio - height / 2),
          width: round(width), height: round(height),
        }
      })
      const next = { world: { width: content.offsetWidth, height: content.offsetHeight },
        viewport: { width: frame.clientWidth, height: frame.clientHeight }, cards }
      setGeometry(previous => JSON.stringify(previous) === JSON.stringify(next) ? previous : next)
    }
    const schedule = () => { cancelAnimationFrame(request); request = requestAnimationFrame(measure) }
    const observer = new ResizeObserver(schedule)
    observer.observe(content); observer.observe(frame)
    content.querySelectorAll('.person-card').forEach(card => observer.observe(card))
    void document.fonts.ready.then(schedule)
    measure()
    return () => { disposed = true; observer.disconnect(); cancelAnimationFrame(request) }
  }, [revision])

  const change = (next: TreeCamera) => {
    const current = latest.current
    const constrained = constrainTreeCamera(next, current.geometry.world, current.geometry.viewport)
    // Keep rapid native wheel/pointer events coherent before the next React render.
    latest.current = { ...current, camera: constrained }
    current.onCameraChange(constrained)
  }
  const fit = () => { const { geometry } = latest.current; change(fitTreeCamera(geometry.world, geometry.viewport)) }
  const zoom = (scale: number, point?: { x: number; y: number }) => {
    const { camera, geometry } = latest.current
    change(zoomTreeCamera(camera, scale, point ?? { x: geometry.viewport.width / 2, y: geometry.viewport.height / 2 }))
  }

  useEffect(() => {
    const element = viewport.current
    if (!element) return
    const wheel = (event: WheelEvent) => {
      if ((event.target as Element).closest('.tree-map-controls,.tree-minimap')) return
      event.preventDefault()
      const rect = element.getBoundingClientRect()
      const units = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientHeight : 1
      zoom(latest.current.camera.scale * Math.exp(-event.deltaY * units * .0015), { x: event.clientX - rect.left, y: event.clientY - rect.top })
    }
    element.addEventListener('wheel', wheel, { passive: false })
    return () => element.removeEventListener('wheel', wheel)
  }, []) // The listener reads the latest camera and callback through refs.

  useEffect(() => {
    if (!expanded) return
    const previous = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !document.fullscreenElement && !document.querySelector('dialog[open]')) setExpanded(false)
    }
    document.addEventListener('keydown', key)
    return () => { document.body.style.overflow = previous; document.removeEventListener('keydown', key) }
  }, [expanded])
  useEffect(() => {
    const fullscreen = () => {
      if (document.fullscreenElement === shell.current) setExpanded(true)
      else setExpanded(false)
    }
    document.addEventListener('fullscreenchange', fullscreen)
    return () => { document.removeEventListener('fullscreenchange', fullscreen) }
  }, [])

  async function toggleFullscreen() {
    if (expanded) {
      if (document.fullscreenElement === shell.current) await document.exitFullscreen().catch(() => {})
      setExpanded(false)
    } else {
      setExpanded(true)
      change({ ...latest.current.camera, fit: true })
      // Keep the window-filling fallback when an embedded browser denies fullscreen.
      try { await shell.current?.requestFullscreen() } catch {}
    }
  }
  const stopDrag = (pointerId: number) => {
    if (drag.current?.id !== pointerId) return
    if (drag.current.moved) suppressClickUntil.current = performance.now() + 200
    if (viewport.current?.hasPointerCapture(pointerId)) viewport.current.releasePointerCapture(pointerId)
    drag.current = null; setDragging(false)
  }
  const miniScale = Math.min(164 / geometry.world.width, 90 / geometry.world.height)
  const groups = new Map<string, TreeBox[]>()
  for (const card of geometry.cards) if (card.parentId) groups.set(card.parentId, [...(groups.get(card.parentId) ?? []), card])

  return <div className={`tree-canvas${expanded ? ' is-expanded' : ''}`} ref={shell}>
    <div className="tree-canvas-top"><div><strong>Карта компании</strong><span>Единое полотно · связи по личным руководителям</span></div>
      <button type="button" className="chip" data-tree-fullscreen aria-label={expanded ? 'Выйти из полного экрана' : 'Открыть дерево на весь экран'} onClick={() => void toggleFullscreen()}>⛶ <span>{expanded ? 'Выйти из полного экрана' : 'На весь экран'}</span></button>
    </div>
    <div ref={viewport} className={`tree-map-viewport${dragging ? ' is-dragging' : ''}`} tabIndex={0} role="region"
      aria-label="Карта компании. Колесо — масштаб, перетаскивание — перемещение. Клавиши плюс, минус, стрелки и ноль."
      onPointerDown={event => {
        if (event.button !== 0 || !(event.target instanceof Element) || event.target.closest('.tree-map-controls,.tree-minimap')) return
        drag.current = { id: event.pointerId, clientX: event.clientX, clientY: event.clientY, camera: latest.current.camera, moved: false }
      }}
      onPointerMove={event => {
        const origin = drag.current
        if (!origin || origin.id !== event.pointerId) return
        const dx = event.clientX - origin.clientX, dy = event.clientY - origin.clientY
        if (!origin.moved && Math.hypot(dx, dy) < 5) return
        origin.moved = true; setDragging(true); event.currentTarget.setPointerCapture(event.pointerId)
        change({ ...origin.camera, fit: false, x: origin.camera.x + dx, y: origin.camera.y + dy })
      }}
      onPointerUp={event => stopDrag(event.pointerId)} onPointerCancel={event => stopDrag(event.pointerId)}
      onLostPointerCapture={event => stopDrag(event.pointerId)}
      onPointerLeave={event => { if (!drag.current?.moved) stopDrag(event.pointerId) }}
      onClickCapture={event => { if (performance.now() < suppressClickUntil.current) { event.preventDefault(); event.stopPropagation() } }}
      onFocusCapture={event => {
        const card = (event.target as Element).closest<HTMLElement>('.person-card')
        if (!card || drag.current) return
        const target = geometry.cards.find(box => box.id === card.dataset.personId)
        if (!target) return
        const left = camera.x + target.x * camera.scale, top = camera.y + target.y * camera.scale
        if (left < 0 || left + target.width * camera.scale > geometry.viewport.width || top < 0 || top + target.height * camera.scale > geometry.viewport.height - 65) {
          change({ ...camera, fit: false, x: geometry.viewport.width / 2 - (target.x + target.width / 2) * camera.scale,
            y: (geometry.viewport.height - 70) / 2 - (target.y + target.height / 2) * camera.scale })
        }
      }}
      onKeyDown={event => {
        if (event.target !== event.currentTarget) return
        if (!['+', '=', '-', '0', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return
        event.preventDefault()
        if (event.key === '+' || event.key === '=') zoom(camera.scale * 1.2)
        else if (event.key === '-') zoom(camera.scale / 1.2)
        else if (event.key === '0') fit()
        else change({ ...camera, fit: false, x: camera.x + (event.key === 'ArrowLeft' ? 70 : event.key === 'ArrowRight' ? -70 : 0),
          y: camera.y + (event.key === 'ArrowUp' ? 70 : event.key === 'ArrowDown' ? -70 : 0) })
      }}>
      <div className="tree-pan-layer" style={{ left: camera.x, top: camera.y }}>
        {/* CSS zoom re-lays out real text at the target size. No scaled compositor bitmap or will-change. */}
        <div className="tree-stage" ref={stage} style={{ zoom: camera.scale } as CSSProperties} data-tree-scale={camera.scale}>
          <svg className="tree-connections" aria-hidden="true" width={geometry.world.width} height={geometry.world.height}>
            {geometry.cards.filter(card => groups.has(card.id)).map(card => <path className="tree-edge" key={card.id}
              data-parent-id={card.id} data-children={groups.get(card.id)!.map(child => child.id).join(',')} d={treeConnectionPath(card, groups.get(card.id)!)} />)}
          </svg>
          <div className="tree-map-roots">{children}</div>
        </div>
      </div>
      <div className="tree-map-hint">Перетащите полотно · колесо для масштаба</div>
      <div className="tree-map-controls" aria-label="Масштаб дерева">
        <button type="button" data-tree-zoom-out aria-label="Отдалить" title="Отдалить (−)" disabled={camera.scale <= MIN_TREE_SCALE} onClick={() => zoom(camera.scale / 1.2)}>−</button>
        <output data-tree-zoom-value aria-live="polite">{Math.round(camera.scale * 100)}%</output>
        <button type="button" data-tree-zoom-in aria-label="Приблизить" title="Приблизить (+)" disabled={camera.scale >= MAX_TREE_SCALE} onClick={() => zoom(camera.scale * 1.2)}>+</button>
        <span className="tree-control-divider" />
        <button type="button" data-tree-actual title="Обычный размер карточек" onClick={() => zoom(1)}>1:1</button>
        <button type="button" data-tree-fit title="Уместить всю схему (0)" onClick={fit}>Вся схема</button>
      </div>
      <div className="tree-minimap"><span>ВСЯ КОМПАНИЯ</span><svg viewBox="0 0 180 106" role="img" aria-label="Миникарта компании. Нажмите, чтобы переместиться."
        onPointerDown={event => {
          event.preventDefault()
          const rect = event.currentTarget.getBoundingClientRect()
          const wx = ((event.clientX - rect.left) * 180 / rect.width - 8) / miniScale, wy = ((event.clientY - rect.top) * 106 / rect.height - 8) / miniScale
          change({ ...camera, fit: false, x: geometry.viewport.width / 2 - wx * camera.scale, y: geometry.viewport.height / 2 - wy * camera.scale })
        }}>
        <defs><clipPath id={clipId}><rect width="180" height="106" /></clipPath></defs>
        <g clipPath={`url(#${clipId})`}>
          {geometry.cards.map(card => <rect className="tree-mini-node" key={card.id} x={8 + card.x * miniScale} y={8 + card.y * miniScale} width={card.width * miniScale} height={card.height * miniScale} rx="1.5" />)}
          <rect className="tree-mini-view" x={8 - camera.x / camera.scale * miniScale} y={8 - camera.y / camera.scale * miniScale}
            width={geometry.viewport.width / camera.scale * miniScale} height={geometry.viewport.height / camera.scale * miniScale} />
        </g>
      </svg></div>
    </div>
    <div className="tree-canvas-bottom"><span>1:1 = карточки в обычном размере, 100%</span><span>Масштаб 15–200%</span></div>
  </div>
}
