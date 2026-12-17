import { useEffect, useRef, useState, type ReactNode } from 'react'
import { apiErrorBody, errorMessage, passwordProblems } from '../api/errors'
import { ForeignAnswerError, REOPEN_URL } from '../api/http'
import { hasRight, type UserDto } from '@task-manager/shared/model'
import { yearIfOther } from '../dates'
import { closeTopLayer, useLayer } from '../nav'
import { useOverlayRoot } from '../nav/overlayRoots'
import { rememberPlace } from '../routes'
import type { Lookup } from '../workspace'

/** Runs one request at a time and keeps its error for an inline note. */
export function useAction() {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)

  async function run(work: () => Promise<void>): Promise<boolean> {
    setBusy(true)
    setError(null)
    try {
      await work()
      return true
    } catch (caught) {
      setError(caught)
      return false
    } finally {
      setBusy(false)
    }
  }

  return { busy, error, run, clear: () => setError(null) }
}

interface ErrorNoteProps {
  error: unknown
  /** With both set, a hot_limit error offers to open the conflicting task. */
  lookup?: Lookup
  onOpenTask?: (id: string) => void
  /** Repeats the request with replaceHot; set only when the viewer may take the flag off the other task. */
  onReplaceHot?: () => void
  busy?: boolean
}

/**
 * Moves «Горит» between tasks it sees without asking anyone: the owner, right 9 («Горит» on any visible task) and right 11
 * (as the owner); administrators hold both rights.
 */
export function movesHotFreely(viewer: UserDto): boolean {
  return hasRight(viewer, 'set_hot') || hasRight(viewer, 'edit_tasks')
}

/**
 * Whether the viewer may offer «Снять флаг с …»: «Горит» is set and removed by the author of a task and by those who move it
 * freely (movesHotFreely). The author may only when the conflicting task is theirs too; the server checks again, and for a
 * right holder also that the other task is one they see.
 */
export function canReplaceHot(error: unknown, viewer: UserDto | undefined, lookup: Lookup, thisAuthorId: string): boolean {
  const body = apiErrorBody(error)
  if (!viewer || body?.error !== 'hot_limit' || body.conflictingTaskReadOnly) return false
  if (movesHotFreely(viewer)) return true
  const other = body.conflictingTaskId ? lookup.tasks.get(body.conflictingTaskId) : undefined
  return other !== undefined && other.authorId === viewer.id && thisAuthorId === viewer.id
}

export function ErrorNote({ error, lookup, onOpenTask, onReplaceHot, busy }: ErrorNoteProps) {
  if (!error) return null
  const problems = passwordProblems(error)
  const body = apiErrorBody(error)
  const conflictId = body?.error === 'hot_limit' ? body.conflictingTaskId : undefined
  const conflict = conflictId ? lookup?.tasks.get(conflictId) : undefined
  const conflictTitle = body?.error === 'hot_limit' ? (body.conflictingTaskTitle ?? conflict?.title) : undefined

  return (
    <div className="error-note" role="alert">
      <p>{errorMessage(error)}</p>
      {problems.length > 0 && (
        <ul>
          {problems.map((problem) => (
            <li key={problem}>{problem}</li>
          ))}
        </ul>
      )}
      {onReplaceHot && conflictTitle && (
        <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={onReplaceHot}>
          Снять флаг с «{conflictTitle}» и поставить сюда
        </button>
      )}
      {conflict && onOpenTask && (
        <button type="button" className="link-button" onClick={() => onOpenTask(conflict.id)}>
          Открыть «{conflict.title}»
        </button>
      )}
      <CheckPageButton error={error} />
    </div>
  )
}

/**
 * The way out when a check page of a tunnel, proxy or CDN answers instead of the server (ForeignAnswerError): the browser leaves
 * for that page itself (REOPEN_URL), and once the page lets it through, the app opens again with the same session — no new login —
 * on the address it left from (routes.ts, rememberPlace).
 */
export function CheckPageButton({ error, className = 'btn btn-secondary btn-sm' }: { error: unknown; className?: string }) {
  if (!(error instanceof ForeignAnswerError)) return null
  return (
    <button
      type="button"
      className={className}
      onClick={() => {
        rememberPlace()
        window.location.assign(REOPEN_URL)
      }}
    >
      Открыть страницу подтверждения
    </button>
  )
}

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      {children}
      {hint && <span className="field-hint">{hint}</span>}
    </label>
  )
}

export function CopyButton({ text, label = 'Скопировать' }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false)

  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 2000)
    } catch {
      // Clipboard API needs https or localhost; fall back to a manual copy.
      window.prompt('Скопируйте вручную:', text)
    }
  }

  return (
    <button type="button" className="btn btn-secondary btn-sm" onClick={copy}>
      {copied ? 'Скопировано' : label}
    </button>
  )
}

/** Right-hand side sheet on a native modal dialog; closes on Esc, ✕ or a backdrop click. */
export function Sheet({ title, caption, onClose, children }: { title: string; caption?: ReactNode; onClose: () => void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const backdropPress = useRef<{ pointerId: number; outside: boolean } | null>(null)
  const backdropRelease = useRef(false)
  const outside = (event: { clientX: number; clientY: number }, element: HTMLDialogElement) => {
    const rect = element.getBoundingClientRect()
    return event.clientX < rect.left || event.clientX >= rect.right || event.clientY < rect.top || event.clientY >= rect.bottom
  }
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  // Back (a swipe, the system button) closes the sheet like the cross does.
  useLayer(true, onClose)
  // A modal dialog sits above the page: the «Помощь» tour draws inside it.
  useOverlayRoot(dialog)

  return (
    <dialog
      ref={dialog}
      className="panel"
      aria-label={title}
      // A sheet opened inside another sheet or the task card: React passes its close and cancel on to the outer dialog's
      // handlers (synthetic events follow the component tree, not the DOM), and one Esc closed both. They stop here.
      onClose={(e) => {
        e.stopPropagation()
        onClose()
      }}
      // Esc and Android's system Back close the topmost layer (this sheet, or a list open inside it), one per press.
      onCancel={(e) => {
        e.stopPropagation()
        // A file input's cancel bubbles too; cancelling the picker keeps its sheet open.
        if (e.target !== e.currentTarget) return
        if (closeTopLayer()) e.preventDefault()
      }}
      // Browsers may synthesize a click on the common dialog ancestor after an inside→outside drag.
      // Only a pointer gesture that both starts and ends on the real external backdrop can close it.
      onPointerDown={event => {
        backdropPress.current = { pointerId: event.pointerId, outside: event.button === 0 && event.target === event.currentTarget && outside(event, event.currentTarget) }
        backdropRelease.current = false
      }}
      onPointerUp={event => {
        backdropRelease.current = backdropPress.current?.pointerId === event.pointerId && backdropPress.current.outside && event.target === event.currentTarget && outside(event, event.currentTarget)
      }}
      onPointerCancel={() => { backdropPress.current = null; backdropRelease.current = false }}
      onClick={event => {
        const close = backdropRelease.current && event.target === event.currentTarget && outside(event, event.currentTarget)
        backdropPress.current = null; backdropRelease.current = false
        if (event.target === event.currentTarget) { event.preventDefault(); event.stopPropagation() }
        if (close) dialog.current?.close()
      }}
    >
      <div className="panel-body">
        <div className="panel-head">
          {caption == null ? <h2 className="panel-title">{title}</h2> : <div className="panel-heading-with-caption"><h2 className="panel-title">{title}</h2>{caption}</div>}
          <button type="button" className="panel-close" aria-label="Закрыть" onClick={() => dialog.current?.close()}>
            ✕
          </button>
        </div>
        {children}
      </div>
    </dialog>
  )
}

/** "21 октября, 18:00" in Moscow time; another year than the current one has its year ("21 октября 2027 г., 18:00"). */
export function formatMoment(iso: string, now: Date = new Date()): string {
  const at = new Date(iso)
  return at.toLocaleString('ru-RU', {
    timeZone: 'Europe/Moscow',
    day: 'numeric',
    month: 'long',
    ...yearIfOther(at, now),
    hour: '2-digit',
    minute: '2-digit',
  })
}
