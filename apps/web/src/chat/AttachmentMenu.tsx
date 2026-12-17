import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { useLayer } from '../nav'
import { attachmentMenuPosition } from './attachmentMenuGeometry'

interface Props {
  open: boolean
  keyboard: boolean
  anchor: RefObject<HTMLButtonElement | null>
  onClose: () => void
  onPick: (source: 'camera' | 'photos' | 'file') => void
}

/** The Android source menu belongs to the dialog's top layer, outside the chat's clipping container. */
export function AttachmentMenu({ open, keyboard, anchor, onClose, onPick }: Props) {
  const menu = useRef<HTMLUListElement>(null)
  const focusedOnOpen = useRef(false)
  const [position, setPosition] = useState<ReturnType<typeof attachmentMenuPosition> | null>(null)
  const close = () => {
    onClose()
    if (keyboard) anchor.current?.focus({ preventScroll: true })
  }
  useLayer(open, close)

  useLayoutEffect(() => {
    if (!open) { setPosition(null); return }
    const update = () => {
      if (!anchor.current || !menu.current) return
      const visual = window.visualViewport
      const next = attachmentMenuPosition(anchor.current.getBoundingClientRect(),
        { width: 200, height: menu.current.scrollHeight + 2 },
        { left: visual?.offsetLeft ?? 0, top: visual?.offsetTop ?? 0,
          width: visual?.width ?? window.innerWidth, height: visual?.height ?? window.innerHeight })
      setPosition((previous) => previous && Object.keys(next).every((key) => previous[key as keyof typeof next] === next[key as keyof typeof next]) ? previous : next)
    }
    update()
    window.addEventListener('resize', update)
    document.addEventListener('scroll', update, true)
    window.visualViewport?.addEventListener('resize', update)
    window.visualViewport?.addEventListener('scroll', update)
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update)
    if (anchor.current) observer?.observe(anchor.current)
    const composer = anchor.current?.closest('.chat-composer')
    if (composer) observer?.observe(composer)
    if (menu.current) observer?.observe(menu.current)
    return () => {
      window.removeEventListener('resize', update)
      document.removeEventListener('scroll', update, true)
      window.visualViewport?.removeEventListener('resize', update)
      window.visualViewport?.removeEventListener('scroll', update)
      observer?.disconnect()
    }
  }, [open, keyboard, anchor])

  useLayoutEffect(() => {
    if (!open) { focusedOnOpen.current = false; return }
    // The measuring render is hidden; focus only after its fixed coordinates are visible in the DOM.
    if (keyboard && position && !focusedOnOpen.current) {
      menu.current?.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true })
      focusedOnOpen.current = true
    }
  }, [open, keyboard, position])

  useEffect(() => {
    if (!open) return
    const pointer = (event: PointerEvent) => {
      const target = event.target as Node
      if (!anchor.current?.contains(target) && !menu.current?.contains(target)) onClose()
    }
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        close()
        return
      }
      if (!menu.current?.contains(document.activeElement)) return
      const buttons = Array.from(menu.current.querySelectorAll<HTMLButtonElement>('button'))
      const current = buttons.indexOf(document.activeElement as HTMLButtonElement)
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
        : event.key === 'ArrowDown' ? (current + 1) % buttons.length
          : event.key === 'ArrowUp' ? (current - 1 + buttons.length) % buttons.length : null
      if (next !== null) {
        event.preventDefault()
        buttons[next]?.focus({ preventScroll: true })
        buttons[next]?.scrollIntoView({ block: 'nearest' })
      }
    }
    document.addEventListener('pointerdown', pointer)
    document.addEventListener('keydown', key, true)
    return () => {
      document.removeEventListener('pointerdown', pointer)
      document.removeEventListener('keydown', key, true)
    }
  }, [open, keyboard, anchor, onClose])

  if (!open || !anchor.current) return null
  const root = anchor.current.closest('dialog[open]') ?? document.body
  return createPortal(
    <ul ref={menu} className="chat-attach-menu" role="menu" aria-label="Источник файла"
      style={position ? position : { visibility: 'hidden' }}>
      {([['camera', 'Сделать фото'], ['photos', 'Фото из галереи'], ['file', 'Файл']] as const).map(([source, label]) =>
        <li key={source} role="none"><button type="button" role="menuitem"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => { onPick(source); close() }}>{label}</button></li>)}
    </ul>, root)
}
