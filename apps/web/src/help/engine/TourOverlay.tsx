import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import '../tour.css'
import { readSafeInsets, toBox, visualViewportBox } from './dom'
import {
  bottom,
  cardWidth,
  hasSize,
  isCompact,
  placeCard,
  right,
  spotBox,
  usableArea,
  type Box,
  type Insets,
} from './geometry'
import type { TourStep } from './types'

interface Props {
  step: TourStep
  index: number
  total: number
  /** The line over the title: «Шаг n из m», or the chapter and the step in it (route.ts, stepCounter). */
  counter: string
  /** The element to point at; null: the step is shown without a frame. */
  target: HTMLElement | null
  /** Where to draw: the topmost open window or the page (topOverlayRoot()). */
  host: HTMLElement
  onNext: () => void
  /** The person tapped the lit element of a «переход» step. */
  onTargetTap: () => void
  /** «Назад» is there: not on the first step, nor back over a «переход» (route.ts, canGoBack). */
  canBack: boolean
  onBack: () => void
  onExit: () => void
  /** The lit element or the window it is in is gone (the person closed the form): the tour ends. */
  onGone: () => void
}

interface Layout {
  viewport: Box
  safe: Insets
  target: Box | null
  radius: string
  cardHeight: number
}

const same = (a: Layout, b: Layout) => JSON.stringify(a) === JSON.stringify(b)

/** Dim, frame and hint card for one step, drawn inside `host`. */
export function TourOverlay({ step, index, total, counter, target, host, onNext, onTargetTap, canBack, onBack, onExit, onGone }: Props) {
  const titleId = useId()
  const bodyId = useId()
  const card = useRef<HTMLDivElement>(null)
  const probe = useRef<HTMLDivElement>(null)
  const [layout, setLayout] = useState<Layout | null>(null)

  // A target that moved after its step brought it into view (something above it came in later, like the note about an unlinked
  // Telegram) and now sticks out past the edge is brought back: when it fits on the screen at all, and a few times a step at most,
  // so that a page that keeps moving cannot keep it scrolling.
  const rebrought = useRef(0)

  // Reads where everything is now. A moved target is noticed here, so the frame never stays at an old place; a vanished one
  // (or its window) ends the tour instead of dimming a screen it no longer explains.
  const measure = useCallback(() => {
    if ((target && !target.isConnected) || !host.isConnected) {
      onGone()
      return
    }
    const viewport = visualViewportBox()
    let box = target ? toBox(target.getBoundingClientRect()) : null
    if (target && box && hasSize(box) && rebrought.current < 3) {
      const spot = spotBox(box)
      if (spot.height <= viewport.height && (spot.top < viewport.top - 1 || bottom(spot) > bottom(viewport) + 1)) {
        rebrought.current += 1
        target.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' as ScrollBehavior })
        box = toBox(target.getBoundingClientRect())
      }
    }
    const next: Layout = {
      viewport,
      safe: readSafeInsets(probe.current),
      target: box && hasSize(box) ? box : null,
      radius: target?.isConnected ? getComputedStyle(target).borderRadius : '',
      cardHeight: card.current?.getBoundingClientRect().height ?? 0,
    }
    setLayout((prev) => (prev && same(prev, next) ? prev : next))
  }, [target, host, onGone])

  useLayoutEffect(measure, [measure, step])

  useEffect(() => {
    let frame = 0
    // Updates of one frame are merged into one measurement.
    const schedule = () => {
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        measure()
      })
    }
    const vv = window.visualViewport
    window.addEventListener('resize', schedule)
    window.addEventListener('scroll', schedule, true)
    vv?.addEventListener('resize', schedule)
    vv?.addEventListener('scroll', schedule)
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule)
    if (target) observer?.observe(target)
    if (card.current) observer?.observe(card.current)
    // Layout changes nobody announces (an animation, a font arriving): a cheap look now and then.
    const timer = setInterval(schedule, 250)
    return () => {
      if (frame) cancelAnimationFrame(frame)
      window.removeEventListener('resize', schedule)
      window.removeEventListener('scroll', schedule, true)
      vv?.removeEventListener('resize', schedule)
      vv?.removeEventListener('scroll', schedule)
      observer?.disconnect()
      clearInterval(timer)
    }
  }, [measure, target])

  // «Переход»: the person taps the lit element themself and the tour goes on.
  useEffect(() => {
    if (step.kind !== 'go' || !target) return
    target.addEventListener('click', onTargetTap)
    return () => target.removeEventListener('click', onTargetTap)
  }, [step.kind, target, onTargetTap])

  // A new step: the card takes the focus (no input, so no on-screen keyboard) and the screen reader reads it.
  // (Only once measured: the card is hidden until then and a hidden element cannot take focus.)
  const measured = layout !== null
  useEffect(() => {
    if (measured) card.current?.focus({ preventScroll: true })
  }, [index, measured])

  const placement = layout
    ? placeCard({
        target: layout.target,
        cardHeight: layout.cardHeight,
        viewport: layout.viewport,
        safe: layout.safe,
        prefer: step.placement,
      })
    : null
  const framed = !!layout?.target && placement?.mode === 'spot'
  const spot = framed && layout?.target ? spotBox(layout.target) : null
  const area = layout ? usableArea(layout.viewport, layout.safe) : null

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Tab' || !card.current) return
    // The page behind is not for the keyboard while the tour is on: Tab goes round the card.
    const buttons = [...card.current.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
    const first = buttons[0]
    const last = buttons[buttons.length - 1]
    if (!first || !last) return
    const active = document.activeElement
    if (e.shiftKey && (active === first || active === card.current)) {
      e.preventDefault()
      last.focus()
    } else if (!e.shiftKey && active === last) {
      e.preventDefault()
      first.focus()
    }
  }

  const last = index + 1 >= total
  return createPortal(
    <div
      className={`tour-root${spot ? '' : ' is-plain'}`}
      data-tour-root=""
      // A click on the dim, the frame or the card's text keeps the focus where it is: on the page it would fall to the body, and the
      // next Tab would reach the page behind (ТЗ §12). The buttons of the card still get their clicks.
      onMouseDown={(e) => e.preventDefault()}
    >
      <div className="tour-safe" ref={probe} aria-hidden="true" />
      {spot && step.kind === 'go' ? (
        // The lit place stays open for a tap, the rest of the screen is blocked.
        <>
          <div className="tour-block" style={{ left: 0, top: 0, right: 0, height: Math.max(0, spot.top) }} />
          <div className="tour-block" style={{ left: 0, top: bottom(spot), right: 0, bottom: 0 }} />
          <div className="tour-block" style={{ left: 0, top: spot.top, width: Math.max(0, spot.left), height: spot.height }} />
          <div className="tour-block" style={{ left: right(spot), top: spot.top, right: 0, height: spot.height }} />
        </>
      ) : (
        <div className="tour-block tour-block-full" />
      )}
      {spot && (
        <div
          className="tour-frame"
          style={{ left: spot.left, top: spot.top, width: spot.width, height: spot.height, borderRadius: layout?.radius || undefined }}
        />
      )}
      <div
        ref={card}
        className={`tour-card${step.image ? ' tour-card-illustrated' : ''}`}
        role="dialog"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        style={
          placement
            ? { left: placement.left, top: placement.top, width: placement.width, maxHeight: placement.maxHeight }
            : // Not measured yet: out of sight, but laid out at its width so that its height can be read.
              { left: 0, top: 0, visibility: 'hidden', width: area ? cardWidth(area, isCompact(layout!.viewport)) : undefined }
        }
      >
        <p className="tour-step">{counter}</p>
        <div className="tour-text">
          <h2 className="tour-title" id={titleId}>
            {step.title}
          </h2>
          <p className="tour-body" id={bodyId}>
            {step.body}
          </p>
          {step.image && (
            <img
              className="tour-image"
              src={step.image.src}
              alt={step.image.alt}
              width={step.image.width}
              height={step.image.height}
            />
          )}
        </div>
        <div className="tour-actions">
          <button type="button" className="tour-btn tour-btn-quiet" onClick={onExit}>
            Выйти
          </button>
          <span className="tour-actions-main">
            <button type="button" className="tour-btn" disabled={!canBack} onClick={onBack}>
              Назад
            </button>
            <button type="button" className="tour-btn tour-btn-primary" onClick={onNext}>
              {last ? 'Понятно' : 'Далее'}
            </button>
          </span>
        </div>
      </div>
    </div>,
    host,
  )
}
