import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Task, UserDto, WorkspaceDto } from '@task-manager/shared/model'
import { sameMinute, watchMinutes, type ClockPage } from './clock'
import { buildLookup, resolveTask } from './workspace'

// The board's «Сегодня» and «Просрочено» are counted from a moment that moves on by itself: every minute, and when the tab comes back.

/** A page that can be hidden and shown. */
function fakePage(): ClockPage & { hide(): void; show(): void; listeners: Set<() => void> } {
  const listeners = new Set<() => void>()
  const page = {
    visibilityState: 'visible' as DocumentVisibilityState,
    listeners,
    addEventListener: (_type: 'visibilitychange', listener: () => void) => void listeners.add(listener),
    removeEventListener: (_type: 'visibilitychange', listener: () => void) => void listeners.delete(listener),
    hide() {
      page.visibilityState = 'hidden'
      listeners.forEach((listener) => listener())
    },
    show() {
      page.visibilityState = 'visible'
      listeners.forEach((listener) => listener())
    },
  }
  return page
}

const at = (iso: string) => new Date(iso)

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('watchMinutes', () => {
  it('has no timer while hidden and resumes with one tick despite repeated visible events', () => {
    const page = fakePage(), onTick = vi.fn()
    const stop = watchMinutes(onTick, page)
    page.hide()
    vi.advanceTimersByTime(20 * 60_000)
    expect(onTick).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
    page.show(); page.show()
    expect(onTick).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(1)
    stop()
  })
  it('ticks just after every minute begins, not a minute after it was started', () => {
    vi.setSystemTime(at('2026-11-03T20:59:31.000Z')) // 23:59:31 in Moscow
    const onTick = vi.fn()
    watchMinutes(onTick, fakePage())

    vi.advanceTimersByTime(28_000) // 23:59:59
    expect(onTick).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1_100) // 00:00:00.1
    expect(onTick).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(60_000)
    expect(onTick).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(5 * 60_000)
    expect(onTick).toHaveBeenCalledTimes(7)
  })

  it('ticks at once when the tab comes back, and not when it goes away', () => {
    vi.setSystemTime(at('2026-11-03T20:58:10.000Z'))
    const page = fakePage()
    const onTick = vi.fn()
    watchMinutes(onTick, page)

    page.hide()
    expect(onTick).not.toHaveBeenCalled()
    // A hidden phone page does not run its timers: the clock jumps, and nothing has ticked.
    vi.setSystemTime(at('2026-11-03T21:30:00.000Z'))
    page.show()
    expect(onTick).toHaveBeenCalledTimes(1)
  })

  it('stops for good: no more ticks and no listener left on the page', () => {
    vi.setSystemTime(at('2026-11-03T20:58:10.000Z'))
    const page = fakePage()
    const onTick = vi.fn()
    const stop = watchMinutes(onTick, page)
    expect(page.listeners.size).toBe(1)
    stop()
    expect(page.listeners.size).toBe(0)
    vi.advanceTimersByTime(10 * 60_000)
    page.show()
    expect(onTick).not.toHaveBeenCalled()
  })
})

describe('sameMinute', () => {
  it('says whether two moments fall in one minute', () => {
    expect(sameMinute(at('2026-11-03T10:15:00.000Z'), at('2026-11-03T10:15:59.999Z'))).toBe(true)
    expect(sameMinute(at('2026-11-03T10:15:59.999Z'), at('2026-11-03T10:16:00.000Z'))).toBe(false)
    expect(sameMinute(at('2026-11-03T10:15:00.000Z'), at('2026-11-04T10:15:00.000Z'))).toBe(false)
  })
})

describe('«Сегодня» over midnight', () => {
  const person = (id: string): UserDto => ({
    id,
    login: id,
    firstName: id,
    lastName: '',
    role: id === 'owner' ? 'owner' : 'member',
    managerId: id === 'owner' ? null : 'owner',
    jobTitle: '',
    positionId: null,
    unitId: null,
    officeId: null,
    phone: null,
    email: null,
    lastLoginAt: null,
    isAdmin: id === 'owner',
    disabled: false,
    avatarVersion: null,
    divisionScope: 'unspecified',
    divisionIds: [],
    headedUnitIds: [],
    workSchedule: null,
  })
  const task = (id: string, extra: Partial<Task>): Task => ({
    id,
    parentId: null,
    title: id,
    description: '',
    authorId: 'owner',
    responsibleId: 'anna',
    divisionScope: 'unspecified',
    divisionId: null,
    coexecutorIds: [],
    observerIds: [],
    status: 'in_progress',
    priority: 'medium',
    dueDate: '2026-11-03',
    dueTime: null,
    startDate: null,
    requiresDocument: false,
    requireResultComment: false,
    resultComment: null,
    lastSubmittedAt: null,
    cancelled: false,
    createdAt: '2026-10-20T09:00:00.000Z',
    updatedAt: '2026-10-20T09:00:00.000Z',
    completedAt: null,
    seenAt: null,
    startedAt: null,
    declinedAt: null,
    declineComment: null,
    attachmentCount: 0,
    checklist: { done: 0, total: 0 },
    subtasks: { done: 0, total: 0 },
    commentCount: 0,
    ...extra,
  })
  const workspace: WorkspaceDto = {
    me: person('anna'),
    users: [person('owner'), person('anna')],
    positions: [], divisions: [],
    units: [],
    offices: [],
    tasks: [
      task('today', { dueDate: '2026-11-03' }),
      task('tomorrow', { dueDate: '2026-11-04' }),
      task('at-ten', { dueDate: '2026-11-04', dueTime: '10:00' }),
    ],
  }

  /** What the board shows for each task, counted from the clock as MainScreen does on every tick. */
  const board = () => {
    const lookup = buildLookup(workspace, new Date())
    return Object.fromEntries(workspace.tasks.map((t) => [t.id, resolveTask(t, lookup)])) as Record<string, ReturnType<typeof resolveTask>>
  }

  it('a deadline of «Сегодня» is overdue two minutes after midnight, without anyone touching the page', () => {
    vi.setSystemTime(at('2026-11-03T20:59:00.000Z')) // 23:59 in Moscow
    let shown = board()
    watchMinutes(() => {
      shown = board()
    }, fakePage())

    expect(shown.today).toMatchObject({ dueLabel: 'Сегодня', overdue: false })
    expect(shown.tomorrow).toMatchObject({ dueLabel: 'Завтра', overdue: false })

    vi.advanceTimersByTime(30_000) // 23:59:30: nothing yet
    expect(shown.today).toMatchObject({ dueLabel: 'Сегодня', overdue: false })

    vi.advanceTimersByTime(90_000) // 00:01 on 4 November
    expect(shown.today).toMatchObject({ dueLabel: '3 ноя · −1 день', overdue: true })
    expect(shown.tomorrow).toMatchObject({ dueLabel: 'Сегодня', overdue: false })
    expect(shown['at-ten']).toMatchObject({ dueLabel: 'Сегодня, 10:00', overdue: false })
  })

  it('a timed deadline turns overdue in the minute it passes', () => {
    vi.setSystemTime(at('2026-11-04T06:58:30.000Z')) // 09:58:30 in Moscow
    let shown = board()
    watchMinutes(() => {
      shown = board()
    }, fakePage())
    expect(shown['at-ten'].overdue).toBe(false)
    vi.advanceTimersByTime(3 * 60_000) // 10:01:30
    expect(shown['at-ten'].overdue).toBe(true)
  })

  it('a tab left hidden over midnight catches up the moment it is shown', () => {
    vi.setSystemTime(at('2026-11-03T20:30:00.000Z')) // 23:30 in Moscow
    const page = fakePage()
    let shown = board()
    watchMinutes(() => {
      shown = board()
    }, page)
    page.hide()
    vi.setSystemTime(at('2026-11-04T05:00:00.000Z')) // 08:00 next morning; the page's timers did not run
    expect(shown.today).toMatchObject({ dueLabel: 'Сегодня', overdue: false })
    page.show()
    expect(shown.today).toMatchObject({ dueLabel: '3 ноя · −1 день', overdue: true })
  })
})
