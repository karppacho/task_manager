import { describe, expect, it } from 'vitest'
import { createLayers, type HistoryEnv } from './layers'

/** A fake browser history: entries with depth marks, go() lands only when the test calls land(). */
function fakeBrowser(startDepth = 0) {
  const entries: number[] = Array.from({ length: startDepth + 1 }, (_, i) => i)
  let index = startDepth
  let pending: number | null = null
  const microtasks: (() => void)[] = []
  const timers: (() => void)[] = []
  const calls: string[] = []
  /** Inside a tap by default; false is a page that opened something by itself (a push). */
  let active = true
  const waiting = new Set<() => void>()
  const env: HistoryEnv = {
    depth: () => entries[index],
    push: (depth) => {
      entries.length = index + 1 // a push drops the forward entries
      entries.push(depth)
      index++
      calls.push(`push ${depth}`)
    },
    replace: (depth) => {
      entries[index] = depth
      calls.push(`replace ${depth}`)
    },
    go: (delta) => {
      pending = delta
      calls.push(`go ${delta}`)
    },
    soon: (fn) => microtasks.push(fn),
    after: (_ms, fn) => {
      timers.push(fn)
      return () => {
        const at = timers.indexOf(fn)
        if (at >= 0) timers.splice(at, 1)
      }
    },
    activated: () => active,
    onActivation: (fn) => waiting.add(fn),
  }
  return {
    env,
    calls,
    entries,
    get index() {
      return index
    },
    /** Code runs outside a tap from now on (a push opened the app or a task). */
    idle() {
      active = false
    },
    /** The user taps the page: what waited for a tap runs inside it. */
    tap() {
      active = true
      const calls = [...waiting]
      waiting.clear()
      for (const fn of calls) fn()
    },
    /** Runs what was scheduled for "after the current code". */
    tick() {
      while (microtasks.length) microtasks.shift()!()
    },
    /** The browser finishes a go() and fires popstate. */
    land(handlePop: () => void) {
      if (pending === null) throw new Error('no go() in flight')
      index = Math.max(0, index + pending)
      pending = null
      handlePop()
    },
    /** The user presses Back. */
    userBack(handlePop: () => void) {
      index = Math.max(0, index - 1)
      handlePop()
    },
    timeout() {
      timers.shift()?.()
    },
  }
}

function setup(startDepth = 0) {
  const browser = fakeBrowser(startDepth)
  const registry = createLayers(browser.env)
  const closed: string[] = []
  /** An owner showing `count` layers, like a component with useLayers. */
  const owner = (name: string, count: number) => {
    const handle = {}
    const open = (n: number) => registry.sync(handle, n, (remaining) => closed.push(`${name}:${remaining}`))
    open(count)
    return { handle, set: open }
  }
  return { browser, registry, closed, owner }
}

describe('layer stack subscriptions', () => {
  it('reports visible stack changes and can unsubscribe', () => {
    const { registry, owner, browser } = setup()
    const states: boolean[] = []
    const off = registry.onChange(() => states.push(registry.hasLayers()))
    owner('card', 1)
    browser.tick()
    registry.closeTop()
    expect(states).toEqual([true, false])
    off()
    owner('next', 1)
    expect(states).toEqual([true, false])
  })
})

describe('a layer opened without a tap (a task from a push)', () => {
  it('gets its mark at the first tap, over a watchman made in the same tap, so that Back on iPhone stays in the app', () => {
    const { browser, registry, owner, closed } = setup()
    const roots: string[] = []
    registry.onRootBack(() => roots.push('root'))
    browser.idle()
    owner('task', 1)
    browser.tick()
    expect(browser.calls).toEqual([])
    browser.tap()
    // The entry under the task came without a tap as well (the push opened the window): Back would skip it.
    expect(browser.calls).toEqual(['push 1', 'push 2'])
    expect(registry.hasGuard()).toBe(true)
    browser.userBack(registry.handlePop)
    expect(closed).toEqual(['task:0'])
    expect(browser.index).toBe(1)
    expect(roots).toEqual([])
    // Back on the watchman: the root's own Back (the menu on a phone).
    browser.userBack(registry.handlePop)
    expect(roots).toEqual(['root'])
    expect(registry.hasGuard()).toBe(false)
  })

  it('closes on the first swipe when that swipe is the first touch: the tap lays the marks, closeTop lands on the watchman', () => {
    const { browser, registry, owner, closed } = setup()
    const roots: string[] = []
    registry.onRootBack(() => roots.push('root'))
    browser.idle()
    owner('task', 1)
    browser.tick()
    // Finger down at the edge: the task is open but waits for a tap, iOS has no entry to go back to.
    expect(registry.hasLayers() && registry.depth() === 0).toBe(true)
    // Finger up: the input watcher runs first and lays the watchman and the task's mark; then the swipe closes the task.
    browser.tap()
    expect(registry.closeTop()).toBe(true)
    browser.tick()
    expect(closed).toEqual(['task:0'])
    expect(browser.calls).toEqual(['push 1', 'push 2', 'go -1'])
    browser.land(registry.handlePop)
    expect(browser.index).toBe(1)
    expect(registry.hasLayers()).toBe(false)
    expect(registry.hasGuard()).toBe(true)
    // The next Back is the root's own (the menu on a phone).
    browser.userBack(registry.handlePop)
    expect(roots).toEqual(['root'])
  })

  it('needs no mark when it was closed before the tap', () => {
    const { browser, owner } = setup()
    browser.idle()
    const task = owner('task', 1)
    browser.tick()
    task.set(0)
    browser.tick()
    browser.tap()
    expect(browser.calls).toEqual([])
  })

  it('a layer opened by a tap later pushes at once', () => {
    const { browser, owner } = setup()
    browser.idle()
    owner('task', 1)
    browser.tick()
    browser.tap()
    owner('person', 1)
    browser.tick()
    expect(browser.calls).toEqual(['push 1', 'push 2', 'push 3'])
  })

  it('a task closed before the tap leaves no watchman for a layer opened later by a tap', () => {
    const { browser, registry, owner } = setup()
    browser.idle()
    const task = owner('task', 1)
    browser.tick()
    task.set(0)
    browser.tick()
    browser.tap()
    owner('person', 1)
    browser.tick()
    expect(browser.calls).toEqual(['push 1'])
    expect(registry.hasGuard()).toBe(false)
  })

  it('a layer opened in a tap gets no watchman', () => {
    const { browser, registry, owner } = setup()
    owner('task', 1)
    browser.tick()
    expect(browser.calls).toEqual(['push 1'])
    expect(registry.hasGuard()).toBe(false)
  })
})

describe('layers', () => {
  it('opening a layer pushes one depth mark', () => {
    const { browser, owner } = setup()
    owner('sheet', 1)
    browser.tick()
    expect(browser.calls).toEqual(['push 1'])
  })

  it('closing with the button takes the mark back off, and its popstate closes nothing', () => {
    const { browser, registry, owner, closed } = setup()
    const sheet = owner('sheet', 1)
    browser.tick()
    sheet.set(0)
    browser.tick()
    expect(browser.calls).toEqual(['push 1', 'go -1'])
    browser.land(registry.handlePop)
    expect(browser.index).toBe(0)
    expect(closed).toEqual([])
  })

  it('Back closes the layer', () => {
    const { browser, registry, owner, closed } = setup()
    owner('sheet', 1)
    browser.tick()
    browser.userBack(registry.handlePop)
    expect(closed).toEqual(['sheet:0'])
    expect(registry.hasLayers()).toBe(false)
    browser.tick()
    expect(browser.calls).toEqual(['push 1'])
  })

  it('two layers: Back closes them one at a time, the top first', () => {
    const { browser, registry, owner, closed } = setup()
    owner('task', 1)
    browser.tick()
    owner('person', 1)
    browser.tick()
    expect(browser.calls).toEqual(['push 1', 'push 2'])
    browser.userBack(registry.handlePop)
    expect(closed).toEqual(['person:0'])
    browser.userBack(registry.handlePop)
    expect(closed).toEqual(['person:0', 'task:0'])
  })

  it('a jump over two marks closes both layers, topmost first', () => {
    const { browser, registry, owner, closed } = setup()
    owner('task', 1)
    owner('person', 1)
    browser.tick()
    browser.userBack(() => {})
    browser.userBack(registry.handlePop)
    expect(closed).toEqual(['person:0', 'task:0'])
  })

  it('raise puts a layer back on top of one opened after it, without touching the history', () => {
    const { browser, registry, owner, closed } = setup()
    // A tour, then the form one of its steps opened: Back must close the tour first.
    const tour = owner('tour', 1)
    browser.tick()
    owner('form', 1)
    browser.tick()
    registry.raise(tour.handle)
    browser.tick()
    expect(browser.calls).toEqual(['push 1', 'push 2'])
    browser.userBack(registry.handlePop)
    expect(closed).toEqual(['tour:0'])
    browser.userBack(registry.handlePop)
    expect(closed).toEqual(['tour:0', 'form:0'])
    // Nothing of the owner, or already on top: nothing moves.
    registry.raise({})
    expect(registry.hasLayers()).toBe(false)
  })

  it('a close and an open in the same tick change nothing in the history', () => {
    const { browser, owner } = setup()
    const person = owner('person', 1)
    browser.tick()
    // follow(): the card closes, a chat opens, both before the next tick.
    person.set(0)
    owner('chat', 1)
    browser.tick()
    expect(browser.calls).toEqual(['push 1'])
  })

  it('an open during an in-flight go() waits for its popstate and is not closed by it', () => {
    const { browser, registry, owner, closed } = setup()
    const person = owner('person', 1)
    browser.tick()
    person.set(0)
    browser.tick() // go -1 started
    owner('chat', 1)
    browser.tick() // must wait
    expect(browser.calls).toEqual(['push 1', 'go -1'])
    browser.land(registry.handlePop)
    expect(browser.calls).toEqual(['push 1', 'go -1', 'push 1'])
    expect(closed).toEqual([])
    expect(registry.hasLayers()).toBe(true)
  })

  it('steps between tasks: Back returns one step, closing closes the whole card', () => {
    const { browser, registry, owner, closed } = setup()
    const card = owner('card', 1)
    browser.tick()
    card.set(2) // opened a subtask from the card
    browser.tick()
    expect(browser.calls).toEqual(['push 1', 'push 2'])
    browser.userBack(registry.handlePop)
    expect(closed).toEqual(['card:1'])
    card.set(1)
    browser.tick()
    // closed with the cross from step one: one mark left, so one go.
    card.set(0)
    browser.tick()
    expect(browser.calls.at(-1)).toBe('go -1')
    browser.land(registry.handlePop)
    expect(browser.index).toBe(0)
  })

  it('the cross on a card with two steps pops both marks in one go', () => {
    const { browser, registry, owner } = setup()
    const card = owner('card', 2)
    browser.tick()
    card.set(0)
    browser.tick()
    expect(browser.calls).toEqual(['push 1', 'push 2', 'go -2'])
    browser.land(registry.handlePop)
    expect(browser.index).toBe(0)
  })

  it('closeTop closes the topmost layer and takes its mark off', () => {
    const { browser, registry, owner, closed } = setup()
    owner('task', 1)
    owner('sheet', 1)
    browser.tick()
    expect(registry.closeTop()).toBe(true)
    expect(closed).toEqual(['sheet:0'])
    browser.tick()
    expect(browser.calls.at(-1)).toBe('go -1')
  })

  it('closeTop with nothing open says so', () => {
    const { registry } = setup()
    expect(registry.closeTop()).toBe(false)
  })

  it('closeAll closes every layer and pops all marks', () => {
    const { browser, registry, owner, closed } = setup()
    owner('task', 1)
    owner('person', 1)
    browser.tick()
    registry.closeAll()
    expect(closed).toEqual(['person:0', 'task:0'])
    browser.tick()
    expect(browser.calls.at(-1)).toBe('go -2')
  })

  it('is idempotent under a StrictMode double mount', () => {
    const { browser, registry } = setup()
    const handle = {}
    registry.sync(handle, 1, () => {})
    registry.sync(handle, 0, () => {})
    registry.sync(handle, 1, () => {})
    browser.tick()
    expect(browser.calls).toEqual(['push 1'])
    registry.sync(handle, 1, () => {})
    browser.tick()
    expect(browser.calls).toEqual(['push 1'])
  })

  it('a stale mark after a reload becomes the base', () => {
    const { browser, owner } = setup(2)
    expect(browser.calls).toEqual(['replace 0'])
    owner('task', 1)
    browser.tick()
    expect(browser.calls).toEqual(['replace 0', 'push 1'])
  })

  it('a go() that gets no popstate does not hang the registry', () => {
    const { browser, registry, owner } = setup()
    const sheet = owner('sheet', 1)
    browser.tick()
    sheet.set(0)
    browser.tick()
    browser.timeout()
    owner('other', 1)
    browser.tick()
    expect(registry.hasLayers()).toBe(true)
  })

  it('reports a landing after its own go(), not after the user pressed Back', () => {
    const { browser, registry, owner } = setup()
    let settled = 0
    registry.onSettled(() => settled++)
    const sheet = owner('sheet', 1)
    browser.tick()
    sheet.set(0)
    browser.tick()
    browser.land(registry.handlePop)
    expect(settled).toBe(1)
    owner('again', 1)
    browser.tick()
    browser.userBack(registry.handlePop)
    expect(settled).toBe(1)
  })
})

describe('watchman (Android)', () => {
  it('is armed once, only from the root, and not while a layer is open', () => {
    const { browser, registry, owner } = setup()
    expect(registry.armGuard()).toBe(true)
    expect(browser.calls).toEqual(['push 1'])
    expect(registry.armGuard()).toBe(false)
    const sheet = owner('sheet', 1)
    browser.tick()
    expect(browser.calls).toEqual(['push 1', 'push 2'])
    expect(registry.armGuard()).toBe(false)
    sheet.set(0)
  })

  it('Back on the watchman with nothing open calls the root handler once', () => {
    const { browser, registry } = setup()
    let roots = 0
    registry.onRootBack(() => roots++)
    registry.armGuard()
    browser.userBack(registry.handlePop)
    expect(roots).toBe(1)
    // The watchman is spent; a second Back would leave the app until a touch arms it again.
    expect(registry.armGuard()).toBe(true)
    expect(browser.calls).toEqual(['push 1', 'push 1'])
  })

  it('Back with a layer open on top of the watchman closes the layer, not the watchman', () => {
    const { browser, registry, owner, closed } = setup()
    let roots = 0
    registry.onRootBack(() => roots++)
    registry.armGuard()
    owner('task', 1)
    browser.tick()
    browser.userBack(registry.handlePop)
    expect(closed).toEqual(['task:0'])
    expect(roots).toBe(0)
    expect(browser.index).toBe(1)
  })

  it('the menu opened from the root handler goes on top and Back closes it', () => {
    const { browser, registry, owner, closed } = setup()
    const menu = {}
    registry.onRootBack(() => registry.sync(menu, 1, () => closed.push('menu')))
    registry.armGuard()
    browser.userBack(registry.handlePop)
    browser.tick()
    expect(browser.index).toBe(1)
    browser.userBack(registry.handlePop)
    expect(closed).toEqual(['menu'])
    expect(registry.armGuard()).toBe(true)
    void owner
  })
})
