import { describe, expect, it } from 'vitest'
import { availabilityOf, canGoBack, followSection, nextMove, pickTour, sectionsOf, stepCounter } from './route'
import { fakeTourContext } from './testing'
import type { TourDefinition, TourStep } from './types'

const explain = (id: string): TourStep => ({ id, kind: 'explain', title: id, body: '' })
const go = (id: string, to?: TourStep['to']): TourStep => ({ id, kind: 'go', title: id, body: '', ...(to ? { to } : {}) })

// From «Помощь»: the phone menu, «Сотрудники», two steps there, then «Задачи» and one step there.
const STEPS = [go('menu'), go('to-people', 'people'), explain('search'), explain('tabs'), go('to-tasks', 'tasks'), explain('my')]

describe('where the steps of a tour happen', () => {
  it('follows the «переходы» into their sections', () => {
    expect(sectionsOf(STEPS, 'help')).toEqual(['help', 'help', 'people', 'people', 'people', 'tasks', 'tasks'])
  })

  it('goes on when the person reaches the section of a «переход», stays while the tap is on its way, ends elsewhere', () => {
    const sections = sectionsOf(STEPS, 'help')
    expect(followSection(STEPS, sections, 1, 'help')).toBe('stay')
    // The tap on «Сотрудники» (step 1): the section came before the tour moved on.
    expect(followSection(STEPS, sections, 1, 'people')).toBe('next')
    // The tour moved on first, the section follows in a moment.
    expect(followSection(STEPS, sections, 2, 'help')).toBe('stay')
    expect(followSection(STEPS, sections, 2, 'people')).toBe('stay')
    // The person went to «Рейтинг» on their own.
    expect(followSection(STEPS, sections, 2, 'rating')).toBe('leave')
    expect(followSection(STEPS, sections, 3, 'help')).toBe('leave')
  })

  it('does not step back over a «переход»: into the section before, nor to the menu it opened', () => {
    expect(canGoBack(STEPS, 0)).toBe(false)
    // The menu is open by then: its button is under the drawer.
    expect(canGoBack(STEPS, 1)).toBe(false)
    expect(canGoBack(STEPS, 2)).toBe(false)
    expect(canGoBack(STEPS, 3)).toBe(true)
    expect(canGoBack(STEPS, 5)).toBe(false)
    // A window or a panel opened in the same section: «Создать задачу» is under the form.
    expect(canGoBack([go('to-create'), explain('title'), explain('due')], 1)).toBe(false)
    expect(canGoBack([go('to-create'), explain('title'), explain('due')], 2)).toBe(true)
  })

  it('does not step back over an action: the window it opened or closed stays so', () => {
    const steps: TourStep[] = [{ ...explain('open'), action: 'open-sample-task' }, explain('head'), { ...explain('close'), action: 'close-sample-task' }, explain('next')]
    expect(canGoBack(steps, 1)).toBe(false)
    expect(canGoBack(steps, 2)).toBe(true)
    expect(canGoBack(steps, 3)).toBe(false)
  })
})

describe('what «Далее» does', () => {
  it('taps the lit element of a «переход», opens the section of one with nothing to tap, has the screen do an action, goes on', () => {
    expect(nextMove(go('to-people', 'people'), true)).toEqual({ kind: 'tap' })
    expect(nextMove(go('to-people', 'people'), false)).toEqual({ kind: 'navigate', to: 'people' })
    expect(nextMove({ ...explain('open'), action: 'open-sample-task' }, false)).toEqual({ kind: 'next', action: 'open-sample-task' })
    expect(nextMove({ ...explain('close'), action: 'close-task-form' }, true)).toEqual({ kind: 'next', action: 'close-task-form' })
    expect(nextMove(explain('title'), true)).toEqual({ kind: 'next' })
    // A «переход» inside the screen (a button of the made-up task, a tab) with its element missing: it goes on.
    expect(nextMove(go('accept'), false)).toEqual({ kind: 'next' })
  })
})

describe('the line over the hint', () => {
  it('counts the steps of the tour, or of the chapter in a long one', () => {
    expect(stepCounter(STEPS, 0)).toBe('Шаг 1 из 6')
    expect(stepCounter(STEPS, 5)).toBe('Шаг 6 из 6')
    const chapters: TourStep[] = [
      { ...explain('a1'), chapter: 'Задачи' },
      { ...explain('a2'), chapter: 'Задачи' },
      { ...explain('b1'), chapter: 'Меню' },
      { ...explain('b2'), chapter: 'Меню' },
      { ...explain('b3'), chapter: 'Меню' },
    ]
    expect(chapters.map((_, i) => stepCounter(chapters, i))).toEqual(['Задачи · 1 из 2', 'Задачи · 2 из 2', 'Меню · 1 из 3', 'Меню · 2 из 3', 'Меню · 3 из 3'])
  })
})

describe('which variant of a question runs', () => {
  const card: TourDefinition = { id: 'q', available: (ctx) => (ctx.openTaskId ? true : 'Показ — из открытой задачи'), steps: () => [] }
  const form: TourDefinition = { id: 'q', available: (ctx) => !ctx.openTaskId, steps: () => [] }
  const never: TourDefinition = { id: 'q', available: () => false, steps: () => [] }

  it('takes the first one available here', () => {
    expect(pickTour([card, form], fakeTourContext({ openTaskId: 'T-1' }))).toBe(card)
    expect(pickTour([card, form], fakeTourContext())).toBe(form)
    expect(pickTour([never], fakeTourContext())).toBeNull()
    expect(pickTour(undefined, fakeTourContext())).toBeNull()
  })

  it('says why «Показать» is not there, or nothing', () => {
    expect(availabilityOf([card, form], fakeTourContext())).toBe(true)
    expect(availabilityOf([card], fakeTourContext())).toBe('Показ — из открытой задачи')
    expect(availabilityOf([never], fakeTourContext())).toBe(false)
    expect(availabilityOf([], fakeTourContext())).toBe(false)
    expect(availabilityOf(undefined, fakeTourContext())).toBe(false)
  })
})
