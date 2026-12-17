import { useEffect, useRef, type ReactNode } from 'react'
import { closeTopLayer, useLayer } from '../nav'
import { useOverlayRoot } from '../nav/overlayRoots'

/** Task-owned forms keep the existing navigation layer and native focus restoration. */
export function TaskCardDialog({ title, onClose, children, closeDisabled = false }: { title: string; onClose: () => void; children: ReactNode; closeDisabled?: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const backdropPress = useRef<{ pointerId: number; outside: boolean } | null>(null)
  const backdropRelease = useRef(false)
  const outside = (event: { clientX: number; clientY: number }, element: HTMLDialogElement) => {
    const rect = element.getBoundingClientRect()
    return event.clientX < rect.left || event.clientX >= rect.right || event.clientY < rect.top || event.clientY >= rect.bottom
  }
  useEffect(() => { dialog.current?.showModal() }, [])
  const requestClose = () => { if (!closeDisabled) onClose() }
  useLayer(true, requestClose)
  useOverlayRoot(dialog)
  return <dialog ref={dialog} className="task-card-dialog" aria-label={title}
    onClose={event => { event.stopPropagation(); requestClose() }}
    onCancel={event => { event.stopPropagation(); if (event.target !== event.currentTarget) return; if (closeDisabled || closeTopLayer()) event.preventDefault() }}
    // Keep this modal's gesture inside its React layer, above any notification row or sheet.
    onPointerDown={event => {
      event.stopPropagation()
      backdropPress.current = { pointerId: event.pointerId, outside: event.button === 0 && event.target === event.currentTarget && outside(event, event.currentTarget) }
      backdropRelease.current = false
    }}
    onPointerUp={event => {
      event.stopPropagation()
      backdropRelease.current = backdropPress.current?.pointerId === event.pointerId && backdropPress.current.outside && event.target === event.currentTarget && outside(event, event.currentTarget)
    }}
    onPointerCancel={event => { event.stopPropagation(); backdropPress.current = null; backdropRelease.current = false }}
    onClick={event => {
      event.stopPropagation()
      const close = backdropRelease.current && event.target === event.currentTarget && outside(event, event.currentTarget)
      backdropPress.current = null; backdropRelease.current = false
      if (event.target === event.currentTarget) event.preventDefault()
      if (close) requestClose()
    }}>
    <header><h2>{title}</h2><button type="button" className="panel-close" aria-label="Закрыть окно" disabled={closeDisabled} onClick={requestClose}>×</button></header>
    <div className="task-card-dialog-body">{children}</div>
  </dialog>
}
