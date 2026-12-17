import { useRef } from 'react'
import type { DivisionDto } from '@task-manager/shared/model'
import { useOverflowScroll } from '../components/scroll/useOverflowScroll'
import { ScrollArrows } from '../components/scroll/ScrollArrows'

/** The same exclusive task-owned choices as TaskDivisionSelect; only this screen uses chips. */
export function TaskDivisionChips({ divisions, value, onChange }: {
  divisions: readonly DivisionDto[]
  value: string | null
  onChange: (value: string | null) => void
}) {
  const viewport = useRef<HTMLDivElement>(null)
  const scroll = useOverflowScroll({ overflowViewport: viewport })
  const options: [string, string][] = [
    ['', 'Все'],
    ...divisions.filter(item => !item.archivedAt).map(item => [item.id, item.name] as [string, string]),
    ['company', 'Общие'],
    ['unspecified', 'Не указано'],
  ]
  return (
    <div className="task-division-chips">
      <span className="field-label">Подразделение задачи</span>
      <div className="task-division-chip-viewport" ref={viewport}>
        <div className="task-division-chip-list" ref={scroll.ref} id={scroll.id} role="group" aria-label="Подразделение задачи">
          {options.map(([id, label]) => (
            <button key={id} type="button" className={`chip${(value ?? '') === id ? ' is-active' : ''}`} aria-pressed={(value ?? '') === id} title={label} onClick={() => onChange(id || null)}>
              <span>{label}</span>
            </button>
          ))}
        </div>
        <ScrollArrows scroll={scroll} label="Прокрутка подразделений задачи" beforeLabel="Предыдущие подразделения" afterLabel="Следующие подразделения" />
      </div>
    </div>
  )
}
