// The stack of open "layers" (a task card, a sheet, an open chat, a picker list, the phone menu) tied to the browser history,
// so that Back (a swipe, the system button, the browser button) closes them one by one.
//
// The history holds only anonymous depth marks: `pushState({ depth }, '')` with no new address (the address is written by
// useUrlState). The number of marks above the base entry always aims at "layers + guard". Because the marks carry no identity,
// the registry just compares the wanted depth with the real one: a close and an open in the same tick cancel out without any
// history call, and a Back that lands lower than wanted closes every layer above that depth.

/** What the registry needs from the browser; the tests replace it with a fake history. */
export interface HistoryEnv {
  /** Depth mark of the current history entry (0 when it has none). */
  depth(): number
  push(depth: number): void
  replace(depth: number): void
  go(delta: number): void
  /** Runs `fn` after the current synchronous code (a microtask). */
  soon(fn: () => void): void
  /** A fallback timer for a popstate that never comes; returns the cancel function. */
  after(ms: number, fn: () => void): () => void
  /** The page is handling a tap or a key right now (transient user activation). */
  activated(): boolean
  /** Calls `fn` once, from inside the next tap or key. */
  onActivation(fn: () => void): void
}

interface Layer {
  owner: object
  close: () => void
}

/**
 * Waiting longer than this for a popstate after history.go() means it was a no-op (start of history). Generous: on a busy
 * phone a late popstate after a timeout would mean a second go() — one entry too far, out of the app.
 */
const POP_TIMEOUT_MS = 1500

export function createLayers(env: HistoryEnv) {
  let layers: Layer[] = []
  /** The Android "watchman": one spare entry at the root; Back on it opens the menu instead of leaving. */
  let guard = false
  /** The depth the history really has, as far as we know. */
  let actual = env.depth()
  let cancelWait: (() => void) | null = null
  let scheduled = false
  let pops = 0
  /** A layer was opened outside a tap (a push) and its marks wait for the next tap. */
  let deferred = false
  const rootBackListeners = new Set<() => void>()
  const settledListeners = new Set<() => void>()
  const changeListeners = new Set<() => void>()
  const changed = () => { for (const listener of [...changeListeners]) listener() }

  // After a reload the old marks are stale (their document is gone): the current entry becomes the base.
  if (actual !== 0) {
    env.replace(0)
    actual = 0
  }

  const wanted = () => (guard ? 1 : 0) + layers.length

  function reconcile(): void {
    if (cancelWait) return // a go() is in flight; its popstate calls reconcile again
    let diff = wanted() - actual
    // Closed before the tap came: nothing waits any more.
    if (diff <= 0) deferred = false
    if (diff > 0) {
      // A mark pushed outside a tap (a task opened by a push, at start or from the background) is skipped by Back in WebKit,
      // which then goes one entry further: out of the app, onto a blank page (WebKit 248303). It waits for the next tap.
      if (!env.activated()) {
        deferred = true
        env.onActivation(reconcile)
        return
      }
      // The entry under such a layer was made without a tap too (a window opened by the push): Back would skip it as well.
      // So the tap first lays a watchman of its own under the layer; Back from the layer lands there, inside the app.
      if (deferred && actual === 0 && !guard) {
        guard = true
        diff += 1
      }
      deferred = false
      for (let i = 1; i <= diff; i++) env.push(actual + i)
      actual += diff
    } else if (diff < 0) {
      cancelWait = env.after(POP_TIMEOUT_MS, () => {
        cancelWait = null
        handlePop(true)
      })
      env.go(diff)
    }
  }

  function schedule(): void {
    if (scheduled) return
    scheduled = true
    env.soon(() => {
      scheduled = false
      reconcile()
    })
  }

  /** The browser reported a history change (or the wait for one timed out). */
  function handlePop(timedOut = false): void {
    const own = cancelWait !== null
    cancelWait?.()
    cancelWait = null
    actual = env.depth()
    pops++
    // After our own go() the layers opened meanwhile are not closed: reconcile pushes their marks again.
    if (!own && actual < wanted()) {
      // Back went lower than the stack: every layer above the landed depth is closed, topmost first.
      const base = guard ? 1 : 0
      const gone = layers.splice(Math.max(0, actual - base))
      for (const layer of gone.reverse()) layer.close()
      if (guard && actual < 1) {
        guard = false
        if (gone.length === 0 && !timedOut) for (const listener of [...rootBackListeners]) listener()
      }
    }
    reconcile()
    changed()
    if (own) for (const listener of [...settledListeners]) listener()
  }

  return {
    /**
     * Makes `count` layers of this owner exist. Layers keep their place in the order of opening; the new ones go on top.
     * `closeTo(i)` is called when layer `i` of the owner is closed from outside (Back, closeTop, closeAll).
     */
    sync(owner: object, count: number, closeTo: (index: number) => void): void {
      const mine = layers.filter((layer) => layer.owner === owner)
      if (mine.length > count) {
        const drop = new Set(mine.slice(count))
        layers = layers.filter((layer) => !drop.has(layer))
        mine.length = count
      }
      for (let i = mine.length; i < count; i++) {
        const layer: Layer = { owner, close: () => {} }
        layers.push(layer)
        mine.push(layer)
      }
      mine.forEach((layer, i) => {
        layer.close = () => closeTo(i)
      })
      schedule()
      changed()
    },

    /**
     * Puts this owner's layers on top, in their order: Back closes them first (a «Помощь» tour over a window one of its steps
     * opened). The history is not touched: its marks only count the layers.
     */
    raise(owner: object): void {
      const mine = layers.filter((layer) => layer.owner === owner)
      if (mine.length === 0 || mine.every((layer, i) => layers[layers.length - mine.length + i] === layer)) return
      layers = [...layers.filter((layer) => layer.owner !== owner), ...mine]
    },

    /** Closes the topmost layer. False when there is none. */
    closeTop(): boolean {
      const top = layers.pop()
      if (!top) return false
      top.close()
      schedule()
      changed()
      return true
    },

    /** Closes every layer (a link followed from inside a window). The guard stays. */
    closeAll(): void {
      const gone = layers.splice(0).reverse()
      for (const layer of gone) layer.close()
      schedule()
      changed()
    },

    /** Android: call only from a touch handler, Chrome ignores entries added without a user action. */
    armGuard(): boolean {
      if (guard || layers.length > 0 || cancelWait || actual !== 0) return false
      guard = true
      reconcile()
      return true
    },

    handlePop: () => handlePop(),
    /** Runs synchronously: the tests need the history to be settled. */
    flush: reconcile,
    hasLayers: () => layers.length > 0,
    /** A watchman entry is under the layers: the system Back has somewhere to go inside the app. */
    hasGuard: () => guard,
    popCount: () => pops,
    depth: () => actual,

    /** Back pressed on the guard with nothing open. */
    onRootBack(listener: () => void): () => void {
      rootBackListeners.add(listener)
      return () => rootBackListeners.delete(listener)
    },
    /** A go() started by the registry itself has landed (the address may need to be rewritten). */
    onSettled(listener: () => void): () => void {
      settledListeners.add(listener)
      return () => settledListeners.delete(listener)
    },
    /** The visible layer stack changed; native mobile root handling must stay out while it is nonempty. */
    onChange(listener: () => void): () => void {
      changeListeners.add(listener)
      return () => changeListeners.delete(listener)
    },
  }
}

export type Layers = ReturnType<typeof createLayers>

export const browserEnv: HistoryEnv = {
  depth: () => {
    const state = window.history.state as { depth?: unknown } | null
    return typeof state?.depth === 'number' ? state.depth : 0
  },
  push: (depth) => window.history.pushState({ depth }, ''),
  replace: (depth) => window.history.replaceState({ depth }, ''),
  go: (delta) => window.history.go(delta),
  soon: (fn) => queueMicrotask(fn),
  after: (ms, fn) => {
    const id = window.setTimeout(fn, ms)
    return () => window.clearTimeout(id)
  },
  // The browser's own flag, or a real tap, click or key of the last moment: on the iPhone (29.10) a plain tap in a task
  // did not set `isActive`, only typing did, so the marks waited and the swipe did nothing. Without the API (iOS before
  // 16.4) every moment counts as a tap, as before.
  activated: () => {
    const flag = navigator.userActivation?.isActive
    if (flag === undefined) return true
    return flag || performance.now() - lastInputAt < RECENT_INPUT_MS
  },
  onActivation: (fn) => {
    watchInput()
    waiting.add(fn)
  },
}

/** Events of a user's input (pointerup and touchend for a finger, click, mousedown and keydown otherwise). */
const ACTIVATION_EVENTS = ['pointerup', 'touchend', 'click', 'mousedown', 'keydown'] as const
/** How long after a tap the page still counts as inside it: a layer opens a microtask or a render after the event. */
const RECENT_INPUT_MS = 1000
let lastInputAt = Number.NEGATIVE_INFINITY
let watching = false
const waiting = new Set<() => void>()

/** One listener for the page's life: notes every real input and runs what waited for a tap inside that input. */
function watchInput(): void {
  if (watching) return
  watching = true
  for (const type of ACTIVATION_EVENTS) document.addEventListener(type, onInput, true)
}

function onInput(event: Event): void {
  // A script's synthetic event is not the user's.
  if (!event.isTrusted) return
  lastInputAt = performance.now()
  if (waiting.size === 0) return
  const calls = [...waiting]
  waiting.clear()
  for (const fn of calls) fn()
}

let shared: Layers | null = null

/** The one registry of the page (StrictMode mounts twice; the registry is not tied to a component). */
export function layers(): Layers {
  if (!shared) {
    watchInput()
    shared = createLayers(browserEnv)
    window.addEventListener('popstate', () => shared?.handlePop())
  }
  return shared
}
