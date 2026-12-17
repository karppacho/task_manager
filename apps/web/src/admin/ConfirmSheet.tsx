import type { ReactNode } from 'react'
import { ErrorNote, Sheet } from '../components/ui'
import './admin.css'

export interface ConfirmSheetProps {
  /** The question: «Удалить «Поддержка»?». */
  title: string
  /** What the answer means for the people involved. */
  children?: ReactNode
  confirmLabel: string
  /** A step that cannot be undone: the button is red. */
  danger?: boolean
  busy: boolean
  /** The server’s answer to the confirmation (its own text, e.g. a refusal for a missing right). */
  error: unknown
  onConfirm: () => void
  onClose: () => void
}

/**
 * A question in a window over the screen (Sheet): «Back», the cross and Esc close it, and so does «Отмена». The window stays open
 * on a refusal, with the server’s text, so that the question can be asked again.
 */
export function ConfirmSheet({ title, children, confirmLabel, danger = false, busy, error, onConfirm, onClose }: ConfirmSheetProps) {
  return (
    <Sheet title={title} onClose={onClose}>
      <div className="form admin-confirm">
        {children}
        <ErrorNote error={error} />
        <div className="form-actions">
          <button type="button" className={`btn btn-primary${danger ? ' btn-danger' : ''}`} disabled={busy} onClick={onConfirm}>
            {busy ? 'Подождите…' : confirmLabel}
          </button>
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Отмена
          </button>
        </div>
      </div>
    </Sheet>
  )
}
