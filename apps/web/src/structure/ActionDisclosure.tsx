import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { useLayer } from '../nav'
import './action-disclosure.css'

/** A short list of record actions opened from a compact button. */
export function ActionDisclosure({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const entries = useRef<HTMLDivElement>(null)
  const id = useId()
  const close = useCallback(() => {
    setOpen(false)
    trigger.current?.focus({ preventScroll: true })
  }, [])
  useLayer(open, close)

  useEffect(() => {
    if (!open) return
    entries.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true })
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false)
    }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [open])

  return <div className="record-actions" ref={root} onBlur={(event) => {
    if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false)
  }}>
    <button ref={trigger} type="button" className="record-actions-trigger" title={label} aria-label={label}
      aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => open ? close() : setOpen(true)}>
      <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <circle cx="5" cy="12" r="1.6" /><circle cx="12" cy="12" r="1.6" /><circle cx="19" cy="12" r="1.6" />
      </svg>
    </button>
    {open && <div ref={entries} id={id} role="group" aria-label={label} className="record-actions-options" onClick={(event) => {
      if (event.target instanceof Element && event.target.closest('button:not(:disabled)')) close()
    }}>
      {children}
    </div>}
  </div>
}
