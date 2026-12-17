import type { DivisionDto } from '@task-manager/shared/model'
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import { useLayer } from '../nav'
import './structure.css'

/** One task-owned choice, shared by the task panel and the compact roadmap toolbar. */
export function TaskDivisionSelect({ divisions, value, onChange, compact = false }: {
  divisions: readonly DivisionDto[]
  value: string | null
  onChange: (value: string | null) => void
  compact?: boolean
}) {
  const options: [string, string][] = [['', 'Все'], ...divisions.filter(item => !item.archivedAt).map(item => [item.id, item.name] as [string, string]), ['company', 'Общие'], ['unspecified', 'Не указано']]
  const selected = Math.max(0, options.findIndex(([id]) => id === (value ?? '')))
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(0)
  const current = Math.min(active, options.length - 1)
  const root = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLUListElement>(null)
  const typed = useRef({ text: '', at: 0 })
  const uid = useId()
  const listId = `${uid}-divisions`
  const optionId = (index: number) => `${listId}-${index}`
  const close = () => setOpen(false)

  // Same layer/outside-click contract as PeoplePicker: Back closes this choice first.
  useLayer(open, close)
  useEffect(() => {
    if (!open) return
    const outside = (event: MouseEvent | TouchEvent) => {
      if (root.current && !root.current.contains(event.target as Node)) close()
    }
    document.addEventListener('mousedown', outside)
    document.addEventListener('touchstart', outside)
    return () => {
      document.removeEventListener('mousedown', outside)
      document.removeEventListener('touchstart', outside)
    }
  }, [open])

  useEffect(() => {
    const menu = list.current
    const row = menu?.children[current] as HTMLElement | undefined
    if (!open || !menu || !row) return
    if (row.offsetTop < menu.scrollTop) menu.scrollTop = row.offsetTop
    else if (row.offsetTop + row.offsetHeight > menu.scrollTop + menu.clientHeight)
      menu.scrollTop = row.offsetTop + row.offsetHeight - menu.clientHeight
  }, [open, current])

  function pick(index: number) {
    onChange(options[index]![0] || null)
    close()
  }

  function keyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
    if (event.key === 'Escape' && open) {
      event.preventDefault()
      event.stopPropagation()
      close()
    } else if (event.key === 'Tab') {
      close()
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      if (open) pick(current)
      else { setActive(selected); setOpen(true) }
    } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault()
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1
        : open ? (current + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length : selected
      setActive(next)
      setOpen(true)
    } else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const now = Date.now()
      const text = (now - typed.current.at < 700 ? typed.current.text : '') + event.key.toLocaleLowerCase('ru')
      typed.current = { text, at: now }
      const found = options.findIndex(([, label]) => label.toLocaleLowerCase('ru').startsWith(text))
      if (found >= 0) {
        event.preventDefault()
        setActive(found)
        setOpen(true)
      }
    }
  }

  return (
    <div className={`task-division-picker${compact ? ' is-compact' : ' field'}`} ref={root}>
      {!compact && <span className="field-label">Подразделение</span>}
      <button
        type="button"
        role="combobox"
        className={`task-division-select ${compact ? `chip task-division-compact${value ? ' is-active' : ''}` : 'input'}`}
        aria-label="Подразделение"
        aria-expanded={open}
        aria-controls={listId}
        aria-haspopup="listbox"
        aria-activedescendant={open ? optionId(current) : undefined}
        onClick={() => { setActive(selected); setOpen(!open) }}
        onKeyDown={keyDown}
        onBlur={event => { if (!root.current?.contains(event.relatedTarget as Node | null)) close() }}
      >
        <span>{compact ? 'Подразделение: ' : ''}{options[selected]![1]}</span>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true"><path d={open ? 'm6 15 6-6 6 6' : 'm6 9 6 6 6-6'} /></svg>
      </button>
      {open && (
        <ul className="task-division-list" id={listId} role="listbox" aria-label="Подразделение" ref={list}>
          {options.map(([id, label], index) => (
            <li
              key={id}
              id={optionId(index)}
              role="option"
              aria-selected={index === selected}
              data-value={id}
              className={`task-division-option${index === current ? ' is-active' : ''}`}
              onMouseDown={event => event.preventDefault()}
              onMouseEnter={() => setActive(index)}
              onClick={() => pick(index)}
            >
              <span>{label}</span>
              {index === selected && <span aria-hidden="true">✓</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
