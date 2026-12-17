import { useEffect, useState, type RefObject } from 'react'

interface Edge { parent: string; children: string[]; path: string }

/** Measure actual cards. Lines use free gutters, including root reports wrapping to later rows. */
export function TeamTreeConnections({ stage, revision }: { stage: RefObject<HTMLDivElement | null>; revision: unknown }) {
  const [drawing, setDrawing] = useState<{ width: number; height: number; edges: Edge[] }>({ width: 0, height: 0, edges: [] })
  useEffect(() => {
    const element = stage.current
    if (!element) return
    let frame = 0, disposed = false
    const draw = () => {
      if (disposed) return
      const rect = element.getBoundingClientRect()
      if (!rect.width) { setDrawing({ width: 0, height: 0, edges: [] }); return }
      const cards = new Map([...element.querySelectorAll<HTMLElement>('.person-card')].map(card => [card.dataset.personId!, card]))
      const groups = new Map<string, string[]>()
      for (const [id, card] of cards) {
        const parent = card.dataset.parentId
        if (parent && cards.has(parent)) groups.set(parent, [...(groups.get(parent) ?? []), id])
      }
      const edges: Edge[] = []
      for (const [parent, ids] of groups) {
        const card = cards.get(parent)!, box = card.getBoundingClientRect()
        const x = box.left + box.width / 2 - rect.left, y = box.bottom - rect.top
        const ends = ids.map(id => { const child = cards.get(id)!.getBoundingClientRect(); return { x: child.left + child.width / 2 - rect.left, y: child.top - rect.top } })
        let path = ''
        if (card.classList.contains('root-person')) {
          // Each fixed manager row has its own bus. Later rows connect along the outside of all branches.
          const rows = new Map<number, typeof ends>()
          for (const end of ends) rows.set(end.y, [...(rows.get(end.y) ?? []), end])
          const allBoxes = [...card.closest('.root-group')!.querySelectorAll<HTMLElement>('.person-card')].map(node => node.getBoundingClientRect())
          const lane = Math.min(...allBoxes.map(item => item.left)) - rect.left - 9
          const ordered = [...rows].sort(([a], [b]) => a - b)
          ordered.forEach(([top, points], index) => {
            const bus = index === 0 ? (y + top) / 2 : top - 24
            if (index === 0) path += `M${x},${y}V${bus}M${Math.min(x, ...points.map(point => point.x))},${bus}H${Math.max(x, ...points.map(point => point.x))}`
            else path += `M${x},${y}V${y + 12}H${lane}V${bus}H${Math.max(...points.map(point => point.x))}`
            for (const end of points) path += `M${end.x},${bus}V${end.y}`
          })
        } else {
          const depth = Number(card.closest<HTMLElement>('[data-depth]')?.dataset.depth ?? 1)
          const lane = box.left - rect.left - (4 + Math.min(Math.max(depth - 1, 0), 4) * 1.5)
          path = `M${x},${y}V${y + 12}H${lane}V${Math.max(...ends.map(end => end.y - 12))}`
          for (const end of ends) path += `M${lane},${end.y - 12}H${end.x}V${end.y}`
        }
        edges.push({ parent, children: ids, path })
      }
      setDrawing({ width: element.offsetWidth, height: element.offsetHeight, edges })
    }
    const schedule = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(draw) }
    const observer = new ResizeObserver(schedule)
    observer.observe(element)
    // A longer title can change a manager row without changing the total stage height.
    element.querySelectorAll('.person-card').forEach(card => observer.observe(card))
    window.addEventListener('resize', schedule)
    void document.fonts.ready.then(schedule)
    draw()
    return () => { disposed = true; observer.disconnect(); cancelAnimationFrame(frame); window.removeEventListener('resize', schedule) }
  }, [stage, revision])
  return <svg className="tree-connections" aria-hidden="true" width={drawing.width} height={drawing.height}>
    {drawing.edges.map(edge => <path className="tree-edge" key={edge.parent} data-parent-id={edge.parent} data-children={edge.children.join(',')} d={edge.path} />)}
  </svg>
}
