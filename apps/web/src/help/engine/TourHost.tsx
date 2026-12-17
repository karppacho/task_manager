import { Component, createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react'
import { helpCaps, type UserDto } from '@task-manager/shared/model'
import type { Section } from '../../components/Sidebar'
import type { TasksView } from '../../components/tasksView'
import { useFeatures } from '../../features'
import { useLayer } from '../../nav/useLayer'
import { topOverlayRoot } from '../../nav/overlayRoots'
import { readParam, writeParams } from '../../urlState'
import { PHONE_QUERY, useMedia } from '../../useMedia'
import type { Lookup } from '../../workspace'
import { TOURS } from '../tours'
import { setTourRunning } from './activity'
import { resolveAnchor, waitFor } from './anchors'
import { domAnchorEnv, findAnchor, isReachable } from './dom'
import { IDLE, isActive, reduce, type EndReason } from './machine'
import { availabilityOf, canGoBack, followSection, nextMove, pickTour, sectionsOf, stepCounter } from './route'
import { TourOverlay } from './TourOverlay'
import { anchorNames, type TourAction, type TourContext, type TourDefinition, type TourStep } from './types'

export interface StartOptions {
  /** An interrupted tour goes on from this step (TourDefinition.steps: the overview goes on from the start of its chapter). */
  from?: string
}

/** Who follows the tours of one definition: the first-entry overview keeps its progress on the server. */
export interface TourWatcher {
  onStep?(stepId: string): void
  /** `stepId`: the last step shown, null when none was. */
  onEnd?(reason: EndReason, stepId: string | null): void
}

export interface Tours {
  /** «Показать» of this question here: true — it runs; a line — shown instead; false — nothing to offer. */
  availability(id: string): boolean | string
  /** Starts the tour of a question (or `basics`); false when it cannot run here. Only from a tap of the person. */
  start(id: string, options?: StartOptions): boolean
  /** Follows the tours of one definition id; the returned function stops it. */
  watch(definitionId: string, watcher: TourWatcher): () => void
}

const ToursContext = createContext<Tours | null>(null)

/** The tours of the screen; null outside it (the employee card stands apart: its «Помощь» has no «Показать»). */
export function useTours(): Tours | null {
  return useContext(ToursContext)
}

export interface TourProviderProps {
  section: Section
  /** The task card open on top, if any: a tour step can point inside it. */
  openTaskId: string | null
  tasksView: TasksView
  placesVisible: boolean
  viewer: UserDto
  lookup: Lookup
  showPulse: boolean
  showAdmin: boolean
  /** «Далее» on a «переход» whose menu item is not on screen opens its section this way. */
  onNavigate: (section: Section) => void
  /** «Далее» of a step with an action (types.ts, TourAction): the screen opens or closes what it names, in the same tap. */
  onAction?: (action: TourAction) => void
  /**
   * A tour ended. A tour closed by Back that had led into another section leaves the address of the entry before it (the section it
   * started in) under the new screen: the screen writes its own address again.
   */
  onEnd?: () => void
  children: ReactNode
}

/** What a started tour remembers about itself and the screen it began on. */
interface Session {
  run: number
  definition: TourDefinition
  steps: TourStep[]
  /** Where each step is shown (route.ts, sectionsOf). */
  sections: Section[]
  openTaskId: string | null
  /** Where the focus goes back to when the tour ends. */
  returnFocus: Element | null
}

interface Target {
  /** The lit element; null: the step goes without a frame. */
  el: HTMLElement | null
  host: HTMLElement
}

/**
 * Runs the «Помощь» tours over the screen: «Показать» of a question, the first-entry overview, `?tour=<id>` for checks. Only with
 * HELP_TOURS on (useFeatures().helpTours). The engine sends nothing to the server and imports no API: the overview's progress
 * goes through `watch`.
 */
export function TourProvider({ children, ...screen }: TourProviderProps) {
  const { helpTours, telegram } = useFeatures()
  const phone = useMedia(PHONE_QUERY)
  const caps = useMemo(() => helpCaps(screen.viewer, screen.lookup.org, { tours: helpTours }), [screen.viewer, screen.lookup.org, helpTours])
  const ctx: TourContext = {
    section: screen.section,
    openTaskId: screen.openTaskId,
    phone,
    tasksView: screen.tasksView,
    placesVisible: screen.placesVisible,
    caps,
    showPulse: screen.showPulse,
    showAdmin: screen.showAdmin,
    telegram: telegram !== null,
    me: screen.viewer,
  }
  const latest = useRef({ ctx, helpTours, onNavigate: screen.onNavigate, onAction: screen.onAction, onEnd: screen.onEnd })
  useEffect(() => {
    latest.current = { ctx, helpTours, onNavigate: screen.onNavigate, onAction: screen.onAction, onEnd: screen.onEnd }
  })

  const [state, dispatch] = useReducer(reduce, IDLE)
  const [session, setSession] = useState<Session | null>(null)
  const [target, setTarget] = useState<Target | null>(null)
  const active = isActive(state)
  // A second tap in the same frame must not start a second tour: set at once, kept in step by the effect.
  const busy = useRef(false)
  useEffect(() => {
    busy.current = active
  }, [active])
  const runs = useRef(0)
  const watchers = useRef(new Map<string, Set<TourWatcher>>())
  const shown = useRef<string | null>(null)

  // Back, the edge swipe, the system «Назад» close the tour first: its layer goes back on top at every step (a window one of its
  // «переходы» opened stays under it).
  const exit = useCallback(() => dispatch({ type: 'exit' }), [])
  const raise = useLayer(active, exit)

  const start = useCallback((id: string, options: StartOptions = {}) => {
    const { ctx: now, helpTours: on } = latest.current
    if (!on || busy.current) return false
    const definition = pickTour(TOURS[id], now)
    if (!definition) return false
    let steps = definition.steps(now, options.from).filter(
      (step) => !step.ifPresent || anchorNames(step).some((name) => findAnchor([name]) !== null),
    )
    if (steps.length === 0 && definition.fallback) steps = [{ id: 'fallback', kind: 'explain', ...definition.fallback }]
    if (steps.length === 0) return false
    busy.current = true
    shown.current = null
    setSession({
      run: ++runs.current,
      definition,
      steps,
      sections: sectionsOf(steps, now.section),
      openTaskId: now.openTaskId,
      returnFocus: document.activeElement,
    })
    dispatch({ type: 'start', total: steps.length })
    return true
  }, [])

  const watch = useCallback((definitionId: string, watcher: TourWatcher) => {
    const set = watchers.current.get(definitionId) ?? new Set<TourWatcher>()
    set.add(watcher)
    watchers.current.set(definitionId, set)
    return () => {
      set.delete(watcher)
    }
  }, [])
  const notify = useCallback((definitionId: string, call: (watcher: TourWatcher) => void) => {
    for (const watcher of watchers.current.get(definitionId) ?? []) {
      try {
        call(watcher)
      } catch (error) {
        console.error('Help tour watcher failed', error)
      }
    }
  }, [])

  // `?tour=<id>` (checks, the trial tour): once per page load; the parameter is taken out so that F5 does not restart it. A moment
  // later: a card opened by the same link (`?task=…`) is on screen by then and the steps can point inside it.
  const linked = useRef(false)
  useEffect(() => {
    if (!helpTours || linked.current) return
    const id = readParam('tour')
    if (!id) return
    linked.current = true
    writeParams({ tour: null })
    setTimeout(() => start(id), 300)
  }, [helpTours, start])

  // The tour is about the screen it runs on: another card ends it; another section too, but the one a «переход» leads to.
  useEffect(() => {
    if (!session || (state.status !== 'preparing' && state.status !== 'showing')) return
    if (screen.openTaskId !== session.openTaskId) {
      dispatch({ type: 'leave' })
      return
    }
    const verdict = followSection(session.steps, session.sections, state.index, screen.section)
    if (verdict === 'next' && state.status === 'showing') dispatch({ type: 'next' })
    else if (verdict === 'leave') dispatch({ type: 'leave' })
  }, [session, state, screen.section, screen.openTaskId])

  // Preparing a step: its anchor is looked for (up to 2 s), brought into view and waited for until a tap could reach it (the
  // phone menu sliding in, a window opening). Leaving or stepping again cancels it.
  const preparing = state.status === 'preparing' ? state.index : -1
  useEffect(() => {
    if (preparing < 0 || !session) return
    const step = session.steps[preparing]
    if (!step) {
      dispatch({ type: 'fail' })
      return
    }
    raise()
    const controller = new AbortController()
    const { signal } = controller
    void (async () => {
      const found = await resolveAnchor(anchorNames(step), domAnchorEnv, signal)
      if (signal.aborted) return
      let el: HTMLElement | null = null
      if (found.kind === 'found') {
        // Only the container that needs it scrolls; an element behind a modal window or the drawer gets no frame. It is brought into
        // view again while waiting: on a phone the menu closes by a step back in history, and the browser then puts back the scroll
        // of the screen before, which takes the element off the screen again.
        const bring = () => found.el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' as ScrollBehavior })
        bring()
        const reached = await waitFor(
          () => {
            if (isReachable(found.el)) return true
            bring()
            return false
          },
          domAnchorEnv,
          signal,
        )
        if (signal.aborted) return
        if (reached) el = found.el
      }
      // Once more, now that the step is about to be shown: a window the tap of the step before opened (one's own card, from the name
      // in the menu) puts its layer on the stack in the commit that began this step, after the raise() above had run. Without this the
      // window stays above the tour on the first step after it, Back closes the window first, and the tour — drawn inside it — goes
      // with it in the same stroke.
      raise()
      setTarget({ el, host: topOverlayRoot() })
      dispatch({ type: 'resolved', index: preparing, framed: !!el })
    })().catch(() => dispatch({ type: 'fail' }))
    return () => controller.abort()
  }, [preparing, session, raise])

  // A step on screen: those who follow the tour hear of it once.
  const showing = state.status === 'showing' ? state.index : -1
  useEffect(() => {
    const step = showing >= 0 ? session?.steps[showing] : undefined
    if (!session || !step || shown.current === step.id) return
    shown.current = step.id
    notify(session.definition.id, (watcher) => watcher.onStep?.(step.id))
  }, [showing, session, notify])

  // Esc ends the tour whether or not a window is open (a window's own Esc would close the card under the tour).
  useEffect(() => {
    if (!active) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      dispatch({ type: 'exit' })
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [active])

  // For the parts of the app that must not take the tour's scrolling for the person's own (activity.ts).
  useEffect(() => setTourRunning(active), [active])
  useEffect(() => () => setTourRunning(false), [])

  // The end: the dim goes, the focus goes back to where the tour began if that is still there, the watchers hear why. «Показать» of
  // the «Помощь» window over a card is gone with the window: the focus goes to the «?» of the card that opened it.
  const ended = state.status === 'ended' ? state.reason : null
  useEffect(() => {
    if (!ended || !session) return
    const back = session.returnFocus
    setSession(null)
    setTarget(null)
    notify(session.definition.id, (watcher) => watcher.onEnd?.(ended, shown.current))
    latest.current.onEnd?.()
    // A window the tour opened and the screen closes at its end (the made-up task) is still a modal dialog on the page for a moment,
    // and the page under it takes no focus then (independent review 03.11): the focus is tried again for a few frames.
    const focusBack = (tries: number) => {
      // Another tour begun meanwhile (a card of «Вы освоили основы») keeps the focus it takes.
      if (busy.current) return
      const el = back instanceof HTMLElement && back.isConnected ? back : session.openTaskId ? findAnchor(['task.help-button']) : null
      if (!el) return
      el.focus({ preventScroll: true })
      if (document.activeElement !== el && tries > 0) requestAnimationFrame(() => focusBack(tries - 1))
    }
    focusBack(10)
  }, [ended, session, notify])

  const next = useCallback(() => dispatch({ type: 'next' }), [])
  const leave = useCallback(() => dispatch({ type: 'leave' }), [])
  const fail = useCallback(() => dispatch({ type: 'fail' }), [])
  const tours: Tours = { availability: (id) => helpTours && availabilityOf(TOURS[id], ctx), start, watch }

  const step = state.status === 'showing' ? session?.steps[state.index] : undefined
  return (
    <ToursContext.Provider value={tours}>
      {children}
      {state.status === 'showing' && session && step && target && (
        <TourBoundary key={session.run} onError={fail}>
          <TourOverlay
            key={state.index}
            step={step}
            index={state.index}
            total={state.total}
            counter={stepCounter(session.steps, state.index)}
            target={target.el}
            host={target.host}
            onTargetTap={next}
            onNext={() => {
              // route.ts, nextMove. An action is done by the screen in this very tap, and the tour goes on in the same render.
              const move = nextMove(step, !!target.el)
              if (move.kind === 'tap') target.el?.click()
              else if (move.kind === 'navigate') latest.current.onNavigate(move.to)
              else {
                if (move.action) latest.current.onAction?.(move.action)
                next()
              }
            }}
            canBack={canGoBack(session.steps, state.index)}
            onBack={() => dispatch({ type: 'back' })}
            onExit={exit}
            onGone={leave}
          />
        </TourBoundary>
      )}
    </ToursContext.Provider>
  )
}

/** A render error in the tour takes the tour away (and its dim with it), the app goes on. */
class TourBoundary extends Component<{ children: ReactNode; onError: () => void }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  componentDidCatch(error: unknown) {
    console.error('Help tour failed', error)
    this.props.onError()
  }
  render() {
    return this.state.failed ? null : this.props.children
  }
}
