import type { KeyboardEvent } from 'react'
import { MAX_CHECKLIST_ITEMS } from '@task-manager/shared/model'

/** The text typed into «Новый пункт» but not added yet is not lost when the form is sent. */
export function withPending(items: string[], pending: string): string[] {
  const text = pending.trim()
  return text && items.length < MAX_CHECKLIST_ITEMS ? [...items, text] : items
}

interface Props {
  items: string[]
  /** What stands in «Новый пункт» now, not added yet. */
  pending: string
  /** Always both: a row of subtasks keeps the list and the field in one value, and two calls would overwrite each other. */
  onChange: (items: string[], pending: string) => void
  /** Whose list it is, when a form has several («подзадачи 2»): for screen readers only. */
  owner?: string
}

/**
 * The checklist of a new task or subtask: the items so far and a field for the next one. Enter in the field
 * adds the item and never sends the form; whatever is left in it is added by `withPending` on sending.
 */
export function ChecklistEditor({ items, pending, onChange, owner }: Props) {
  const of = owner ? ` ${owner}` : ''

  function add() {
    const text = pending.trim()
    if (!text || items.length >= MAX_CHECKLIST_ITEMS) return
    onChange([...items, text], '')
  }

  function keyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key !== 'Enter') return
    e.preventDefault()
    e.stopPropagation()
    // IME confirmation must not submit the outer form or add an unfinished word.
    // Gboard's action key is Enter/13 even while composing; it still adds the item.
    if (e.nativeEvent.keyCode === 229) return
    add()
  }

  return (
    <div className="field">
      <span className="field-label">Чек-лист</span>
      {items.length > 0 && (
        <ul className="checklist">
          {items.map((text, i) => (
            <li key={i}>
              <span>{text}</span>
              <span className="checklist-actions">
                <button
                  type="button"
                  className="icon-button"
                  aria-label={`Удалить пункт «${text}»${of}`}
                  onClick={() => onChange(items.filter((_, other) => other !== i), pending)}
                >
                  ✕
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}
      <div className="inline-form">
        <input
          className="input"
          placeholder="Новый пункт"
          aria-label={`Новый пункт чек-листа${of}`}
          maxLength={500}
          value={pending}
          onChange={(e) => onChange(items, e.target.value)}
          onKeyDown={keyDown}
        />
        <button type="button" className="btn btn-secondary" disabled={!pending.trim() || items.length >= MAX_CHECKLIST_ITEMS} onClick={add}>
          Добавить
        </button>
      </div>
    </div>
  )
}
