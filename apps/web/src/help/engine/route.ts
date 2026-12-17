// Where the steps of a tour happen, and what a change of the screen means for it. Pure: the tests drive it without a DOM.
import type { Section } from '../../components/Sidebar'
import type { TourAction, TourContext, TourDefinition, TourStep } from './types'

/** The section each step is shown in: the one the tour starts in, then wherever a «переход» leads. One entry more than steps. */
export function sectionsOf(steps: readonly TourStep[], start: Section): Section[] {
  const sections: Section[] = [start]
  steps.forEach((step, i) => sections.push(step.to ?? sections[i]!))
  return sections
}

/**
 * The section on screen while step `index` is on: `stay` — where it should be (or the tap of the step before is still on its
 * way there); `next` — the person reached the section this «переход» leads to; `leave` — they went somewhere else.
 */
export function followSection(steps: readonly TourStep[], sections: readonly Section[], index: number, section: Section): 'stay' | 'next' | 'leave' {
  if (section === sections[index]) return 'stay'
  const step = steps[index]
  if (step?.kind === 'go' && step.to === section) return 'next'
  const before = steps[index - 1]
  if (before?.kind === 'go' && before.to !== undefined && section === sections[index - 1]) return 'stay'
  return 'leave'
}

/**
 * «Назад» does not undo a «переход» or an action: the section before, the open menu, a window or a panel it opened stay as they are,
 * and the element it pointed at may be under them now (the menu button under the drawer, «Создать задачу» under the form); a window
 * an action closed is gone.
 */
export function canGoBack(steps: readonly TourStep[], index: number): boolean {
  const before = steps[index - 1]
  return index > 0 && before?.kind !== 'go' && !before?.action
}

/**
 * What «Далее» does on a step: a «переход» taps its lit element for the person (its click listener then moves on); with nothing to
 * tap, a step into another section opens it the ordinary way; any other step goes on, its action done by the screen first.
 */
export type NextMove = { kind: 'tap' } | { kind: 'navigate'; to: Section } | { kind: 'next'; action?: TourAction }

export function nextMove(step: TourStep, hasTarget: boolean): NextMove {
  if (step.kind === 'go' && hasTarget) return { kind: 'tap' }
  if (step.kind === 'go' && step.to) return { kind: 'navigate', to: step.to }
  return step.action ? { kind: 'next', action: step.action } : { kind: 'next' }
}

/** The line over the hint: «Шаг n из m» of the tour, or «‹глава› · n из m» counted inside the chapter of a long tour. */
export function stepCounter(steps: readonly TourStep[], index: number): string {
  const chapter = steps[index]?.chapter
  if (!chapter) return `Шаг ${index + 1} из ${steps.length}`
  const mine = steps.filter((step) => step.chapter === chapter)
  return `${chapter} · ${mine.indexOf(steps[index]!) + 1} из ${mine.length}`
}

/** The variant of a question's tour that can run here, the first in the list. */
export function pickTour(variants: readonly TourDefinition[] | undefined, ctx: TourContext): TourDefinition | null {
  return variants?.find((tour) => (tour.available?.(ctx) ?? true) === true) ?? null
}

/** What «Показать» of a question says here: true — it runs; a line — the first variant's reason it does not; false — nothing. */
export function availabilityOf(variants: readonly TourDefinition[] | undefined, ctx: TourContext): boolean | string {
  let note: string | false = false
  for (const tour of variants ?? []) {
    const verdict = tour.available?.(ctx) ?? true
    if (verdict === true) return true
    if (typeof verdict === 'string' && note === false) note = verdict
  }
  return note
}
