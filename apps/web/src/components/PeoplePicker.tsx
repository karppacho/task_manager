import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import type { UserDto } from '@task-manager/shared/model'
import { useLayer } from '../nav'
import { PersonStatus } from './TaskParts'
import { useRefreshWorkloads } from './personBadges'
import { fullName } from '../workspace'

interface BaseProps {
  label: string
  /** The row around the picker already shows the label: keep it only as the accessible name. */
  hideLabel?: boolean
  /** Who can be picked; the caller applies the assignment rules. */
  options: UserDto[]
  placeholder?: string
  autoFocus?: boolean
}

export type PeoplePickerProps =
  | (BaseProps & { mode: 'single'; value: string; onChange: (id: string) => void })
  | (BaseProps & { mode: 'multi'; value: string[]; onChange: (ids: string[]) => void })

const matches = (user: UserDto, query: string) => {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const haystack = `${fullName(user)} ${user.jobTitle ?? ''}`.toLowerCase()
  return words.every((word) => haystack.includes(word))
}

/**
 * A combobox for people: type to filter by name or job title, the list drops under the field.
 * Single mode picks one person; multi mode collects chips. ↑/↓ move, Enter picks, Esc closes
 * (and stays inside the picker), Backspace on an empty field removes the last chip.
 */
export function PeoplePicker(props: PeoplePickerProps) {
  const { label, hideLabel, options, placeholder, autoFocus } = props
  const ids = props.mode === 'multi' ? props.value : props.value ? [props.value] : []
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(0)
  const root = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const uid = useId()
  const listId = `${uid}-list`
  const labelId = `${uid}-label`
  const optionId = (id: string) => `${uid}-opt-${id}`

  const byId = new Map(options.map((user) => [user.id, user]))
  const selected = ids.map((id) => byId.get(id)).filter((user): user is UserDto => user !== undefined)
  const shown = options.filter((user) => (props.mode === 'multi' ? !ids.includes(user.id) : true) && matches(user, query))
  const current = shown.length === 0 ? -1 : Math.min(active, shown.length - 1)

  // The open list is a layer: Back closes the list before anything under it.
  useLayer(open, close)
  const refreshWorkloads = useRefreshWorkloads()
  useEffect(() => { if (open) refreshWorkloads() }, [open, refreshWorkloads])

  // A click outside closes the list.
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent | TouchEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) close()
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('touchstart', onDown)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('touchstart', onDown)
    }
  }, [open])

  // Keep the highlighted row visible inside the scrolling list. Only the list scrolls: scrollIntoView
  // would also move the page and the open sheet, and iOS leaves them shifted.
  useEffect(() => {
    const list = listRef.current
    const row = list?.children[current] as HTMLElement | undefined
    if (!open || !list || !row) return
    if (row.offsetTop < list.scrollTop) list.scrollTop = row.offsetTop
    else if (row.offsetTop + row.offsetHeight > list.scrollTop + list.clientHeight)
      list.scrollTop = row.offsetTop + row.offsetHeight - list.clientHeight
  }, [open, current])

  function close() {
    setOpen(false)
    setQuery('')
  }

  function pick(user: UserDto) {
    if (props.mode === 'multi') {
      props.onChange([...props.value, user.id])
      setQuery('')
      setActive(0)
      input.current?.focus()
    } else {
      props.onChange(user.id)
      close()
    }
  }

  function remove(id: string) {
    if (props.mode === 'multi') props.onChange(props.value.filter((other) => other !== id))
  }

  function keyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter') {
      // Always consume Enter before checking composition: otherwise Gboard submits the outer form.
      e.preventDefault()
      e.stopPropagation()
      // Desktop IME confirmation (229) only commits the word; Gboard's action key is Enter/13.
      if (e.nativeEvent.keyCode === 229) return
      if (open && current >= 0) pick(shown[current]!)
    } else if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) {
      return
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      if (!open) {
        setOpen(true)
        return
      }
      if (shown.length > 0) setActive((current + (e.key === 'ArrowDown' ? 1 : -1) + shown.length) % shown.length)
    } else if (e.key === 'Escape') {
      if (open) {
        e.preventDefault()
        e.stopPropagation()
        close()
      }
    } else if (e.key === 'Backspace' && props.mode === 'multi' && query === '' && props.value.length > 0) {
      remove(props.value[props.value.length - 1]!)
    }
  }

  const single = props.mode === 'single' ? selected[0] : undefined
  const text = open || props.mode === 'multi' ? query : single ? fullName(single) : ''

  return (
    <div className="field picker" ref={root}>
      <span className="field-label" id={labelId} hidden={hideLabel}>
        {label}
      </span>
      <div className={`picker-box${open ? ' is-open' : ''}`} onMouseDown={(e) => e.target !== input.current && (e.preventDefault(), input.current?.focus())}>
        {props.mode === 'multi' &&
          selected.map((user) => (
            <span key={user.id} className="picker-chip">
              {fullName(user)} <PersonStatus userId={user.id} />
              <button type="button" className="picker-chip-remove" aria-label={`Убрать: ${fullName(user)}`} onClick={() => remove(user.id)}>
                ✕
              </button>
            </span>
          ))}
        <input
          ref={input}
          className="picker-input"
          role="combobox"
          aria-labelledby={labelId}
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={open && current >= 0 ? optionId(shown[current]!.id) : undefined}
          autoComplete="off"
          autoFocus={autoFocus}
          placeholder={props.mode === 'multi' && selected.length > 0 ? '' : (placeholder ?? 'Начните вводить имя')}
          value={text}
          onFocus={() => setOpen(true)}
          onChange={(e) => {
            setQuery(e.target.value)
            setActive(0)
            setOpen(true)
          }}
          onKeyDown={keyDown}
        />
      </div>
      {open && (
        <ul className="picker-list" id={listId} role="listbox" aria-labelledby={labelId} aria-multiselectable={props.mode === 'multi'} ref={listRef}>
          {shown.length === 0 && (
            <li className="picker-empty" role="presentation">
              Никого не нашли
            </li>
          )}
          {shown.map((user, index) => (
            <li
              key={user.id}
              id={optionId(user.id)}
              role="option"
              aria-selected={ids.includes(user.id)}
              className={`picker-option${index === current ? ' is-active' : ''}`}
              // Keep focus in the field while clicking.
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => setActive(index)}
              onClick={() => pick(user)}
            >
              <span className="picker-name">{fullName(user)}</span><PersonStatus userId={user.id} />
              {user.jobTitle && <span className="picker-job">{user.jobTitle}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
