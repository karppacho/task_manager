import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DivisionDto } from '@task-manager/shared/model'
import type { Lookup } from '../workspace'
import { useDivisionFilters, writeDivisionFilters } from './useDivisionFilters'

interface Instance {
  values: unknown[]
  cursor: number
  effects: (() => void | (() => void))[]
  mounted: boolean
}
// Run real mount effects/listeners for independent hook owners; no DOM renderer or timers needed.
const hooks = vi.hoisted(() => ({ current: null as Instance | null }))
vi.mock('react', async original => ({
  ...(await original<typeof import('react')>()),
  useState: (initial: unknown) => {
    const owner = hooks.current!
    const index = owner.cursor++
    if (!(index in owner.values)) owner.values[index] = typeof initial === 'function' ? initial() : initial
    return [owner.values[index], (next: unknown) => {
      owner.values[index] = typeof next === 'function' ? next(owner.values[index]) : next
    }]
  },
  useEffect: (effect: () => void | (() => void)) => {
    if (!hooks.current!.mounted) hooks.current!.effects.push(effect)
  },
}))

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  vi.unstubAllGlobals()
})

function browser(start = 'http://localhost/?view=list') {
  let location = new URL(start)
  const events = new EventTarget()
  vi.stubGlobal('window', {
    get location() { return location },
    history: { state: { depth: 1 }, replaceState: (_state: unknown, _title: string, href: string) => { location = new URL(href, location) } },
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    dispatchEvent: events.dispatchEvent.bind(events),
  })
  return {
    href: () => location.href,
    returnTo: (url: string) => { location = new URL(url); events.dispatchEvent(new Event('popstate')) },
  }
}

function mount(taskOnly = false) {
  const owner: Instance = { values: [], cursor: 0, effects: [], mounted: false }
  const lookup: Pick<Lookup, 'divisions'> = { divisions: new Map([['projectA', { id: 'projectA', archivedAt: null } as DivisionDto]]) }
  return () => {
    owner.cursor = 0
    hooks.current = owner
    const value = useDivisionFilters(lookup as Lookup, taskOnly)
    hooks.current = null
    if (!owner.mounted) {
      owner.mounted = true
      for (const effect of owner.effects) {
        const cleanup = effect()
        if (cleanup) cleanups.push(cleanup)
      }
    }
    return value
  }
}

describe('division filter state across layer history returns', () => {
  it.each(['projectA', 'company', 'unspecified'])("keeps %s in Shell and task owners when closing the choice lands on the old URL", selection => {
    const page = browser()
    const shell = mount()
    const tasks = mount(true)
    shell(); tasks()
    const beforePopup = page.href()
    tasks().setTaskSelection(selection)
    const selectedAddress = page.href()
    expect(shell().taskDivisionId ?? shell().taskDivisionScope).toBe(selection)

    // Closing useLayer performs history.go(-1): URL reverts before Shell's deferred rewrite.
    page.returnTo(beforePopup)
    expect(tasks().taskDivisionId ?? tasks().taskDivisionScope).toBe(selection)
    const retained = shell()
    expect(retained.taskDivisionId ?? retained.taskDivisionScope).toBe(selection)
    writeDivisionFilters({ taskDivisionId: retained.taskDivisionId, taskDivisionScope: retained.taskDivisionScope })
    expect(page.href()).toBe(selectedAddress)
    const reloaded = mount(true)()
    expect(reloaded.taskDivisionId ?? reloaded.taskDivisionScope).toBe(selection)

    tasks().clear()
    expect(shell().taskDivisionId).toBeNull()
    expect(shell().taskDivisionScope).toBeNull()
  })

  it('keeps employee/Places membership state on layer Back and still synchronizes explicit changes', () => {
    const page = browser('http://localhost/?s=people')
    const shell = mount(), people = mount(), places = mount()
    shell(); people(); places()
    const beforePopup = page.href()
    people().setEmployee('projectA')
    page.returnTo(beforePopup)
    expect(shell().employeeDivisionId).toBe('projectA')
    expect(people().employeeDivisionId).toBe('projectA')
    expect(places().employeeDivisionId).toBe('projectA')
    writeDivisionFilters({ employeeDivisionId: shell().employeeDivisionId })
    expect(mount()().employeeDivisionId).toBe('projectA')
    places().setEmployee(null)
    expect(shell().employeeDivisionId).toBeNull()
    expect(people().employeeDivisionId).toBeNull()
  })
})
