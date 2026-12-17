import { useId, useState, type ReactNode } from 'react'
import './fold.css'

export interface FoldProps {
  /** The heading of the block; the whole heading row is the button. */
  title: string
  /** A line under the heading, only while the block is folded: the pulse's load, «есть несохранённые изменения». */
  summary?: ReactNode
  children: ReactNode
}

/**
 * A block of a card that starts folded (decision 30.10: the pulse and the rights of an employee card). The heading is a button
 * with an arrow; the body mounts on the first unfolding — what it loads waits until then — and afterwards is only hidden, so
 * choices not yet saved inside survive folding. Not remembered: a card opens folded every time.
 */
export function Fold({ title, summary, children }: FoldProps) {
  const [open, setOpen] = useState(false)
  const [mounted, setMounted] = useState(false)
  const bodyId = useId()

  function toggle() {
    setMounted(true)
    setOpen(!open)
  }

  return (
    <>
      <h3 className="card-subtitle fold-head">
        <button type="button" className={`fold-toggle${open ? ' is-open' : ''}`} aria-expanded={open} aria-controls={mounted ? bodyId : undefined} onClick={toggle}>
          <span className="fold-title">{title}</span>
          <span className="fold-chevron" aria-hidden="true" />
          {!open && summary ? <span className="fold-summary">{summary}</span> : null}
        </button>
      </h3>
      {mounted && (
        <div id={bodyId} className="fold-body" hidden={!open}>
          {children}
        </div>
      )}
    </>
  )
}
