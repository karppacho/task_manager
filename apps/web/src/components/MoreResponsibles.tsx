import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { UserDto } from '@task-manager/shared/model'
import { plural } from '../dates'
import { useLayer } from '../nav'
import { PersonLink } from '../people/PersonLink'
import { Avatar } from './TaskParts'
import './more-responsibles.css'

/** The list group clips overflowing rows. Keep tab order local and use the browser's top layer. */
function positionPanel(trigger: HTMLElement, panel: HTMLElement) {
  const edge = 12
  const gap = 8
  const rect = trigger.getBoundingClientRect()
  const above = rect.top - edge - gap
  const below = window.innerHeight - rect.bottom - edge - gap
  const space = Math.max(above, below)
  panel.style.maxHeight = `min(390px, 60dvh, ${space}px)`
  const centered = rect.left + (rect.width - panel.offsetWidth) / 2
  panel.style.left = `${Math.max(edge, Math.min(centered, window.innerWidth - panel.offsetWidth - edge))}px`
  panel.style.top = `${panel.offsetHeight <= below ? rect.bottom + gap : rect.top - panel.offsetHeight - gap}px`
}

export function MoreResponsibles({ users }: { users: UserDto[] }) {
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLSpanElement>(null)
  const timeout = useRef<number | undefined>(undefined)
  const [mode, setMode] = useState<'hover' | 'keyboard' | 'pinned' | null>(null)
  const open = mode !== null
  const count = users.length
  const caption = `${count} ${plural(count, ['ответственный', 'ответственных', 'ответственных'])}`

  // Crossing the gap between the button and panel must not close it mid-gesture.
  const cancelHide = () => window.clearTimeout(timeout.current)
  useEffect(() => cancelHide, [])
  function hover() {
    cancelHide()
    setMode(current => current ?? 'hover')
  }
  function leave() {
    cancelHide()
    timeout.current = window.setTimeout(() => {
      setMode(current => current === 'hover' ? null : current)
    }, 200)
  }

  useLayoutEffect(() => {
    const button = trigger.current
    const box = panel.current
    if (!open || !button || !box) return
    box.showPopover?.()
    const position = () => positionPanel(button, box)
    position()
    const closeOutside = (event: Event) => {
      const target = event.target as Node
      if (!button.contains(target) && !box.contains(target)) setMode(null)
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      if (box.contains(document.activeElement)) button.focus({ preventScroll: true })
      setMode(null)
    }
    const toggle = (event: Event) => {
      if ((event as ToggleEvent).newState === 'closed') setMode(null)
    }
    box.addEventListener('toggle', toggle)
    document.addEventListener('keydown', escape, true)
    document.addEventListener('pointerdown', closeOutside, true)
    document.addEventListener('focusin', closeOutside)
    document.addEventListener('scroll', closeOutside, true)
    window.addEventListener('resize', position)
    return () => {
      box.removeEventListener('toggle', toggle)
      document.removeEventListener('keydown', escape, true)
      document.removeEventListener('pointerdown', closeOutside, true)
      document.removeEventListener('focusin', closeOutside)
      document.removeEventListener('scroll', closeOutside, true)
      window.removeEventListener('resize', position)
    }
  }, [open, count])

  return (
    <span className="team-summary"
      onPointerEnter={event => { if (event.pointerType === 'mouse') hover() }}
      onPointerLeave={event => { if (event.pointerType === 'mouse') leave() }}>
      <button className="team-summary-trigger person-link" ref={trigger} type="button"
        aria-label={`+ ещё ${count - 1}. Показать всех ответственных`}
        aria-expanded={open} aria-controls={open ? id : undefined} popoverTarget={open ? id : undefined}
        onFocus={event => { if (event.currentTarget.matches(':focus-visible') && mode !== 'pinned') setMode('keyboard') }}
        onClick={event => {
          // Associate the button for light dismissal, but let React handle the toggle once.
          event.preventDefault()
          cancelHide()
          setMode(current => current === 'pinned' ? null : 'pinned')
        }}>
        + ещё {count - 1}
      </button>
      {open && (
        <span className="team-summary-panel" popover="auto" ref={panel} id={id} role="group" aria-label="Ответственные"
          onPointerEnter={cancelHide}
          onClick={event => { if ((event.target as Element).closest('button')) setMode(null) }}>
          <PinnedLayer pinned={mode === 'pinned'} close={() => setMode(null)} />
          <span className="mono-label">{caption}</span>
          {users.map(user => (
            <span className="team-summary-person" key={user.id}>
              <Avatar user={user} />
              <PersonLink user={user} />
            </span>
          ))}
        </span>
      )}
    </span>
  )
}

// Hovering a row must not create any browser history entries.
function PinnedLayer({ pinned, close }: { pinned: boolean; close: () => void }) {
  useLayer(pinned, close)
  return null
}
