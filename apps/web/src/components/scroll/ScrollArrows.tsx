import type { useOverflowScroll } from './useOverflowScroll'
import './scroll.css'

interface Props {
  scroll: ReturnType<typeof useOverflowScroll>
  label: string
  beforeLabel: string
  afterLabel: string
  hint?: string
  dark?: boolean
}

export function ScrollArrows({ scroll, label, beforeLabel, afterLabel, hint, dark = false }: Props) {
  if (!scroll.overflow) return null
  const vertical = scroll.axis === 'y'
  const arrow = (direction: -1 | 1, text: string, disabled: boolean) => (
    <button
      type="button"
      className="scroll-arrow"
      data-scroll-control
      aria-label={text}
      aria-controls={scroll.id}
      disabled={disabled}
      onClick={event => { event.stopPropagation(); scroll.move(direction) }}
    >
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true">
        <path d={vertical ? direction === -1 ? 'M6 14l6-6 6 6' : 'M6 10l6 6 6-6' : direction === -1 ? 'M14 6l-6 6 6 6' : 'M10 6l6 6-6 6'} />
      </svg>
    </button>
  )
  return (
    <div className={`scroll-arrows${dark ? ' is-dark' : ''}`} role="group" aria-label={label}>
      {hint && <span className="muted scroll-hint">{hint}</span>}
      <span className="scroll-arrow-pair">
        {arrow(-1, beforeLabel, !scroll.before)}
        {arrow(1, afterLabel, !scroll.after)}
      </span>
    </div>
  )
}
