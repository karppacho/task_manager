import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { everyTourContext } from './engine/testing'
import { anchorNames, type TourStep } from './engine/types'
import { TOURS } from './tours'
import { BASICS_CHAPTERS, basicsTour } from './tours/basics'

// Every anchor a tour step points at has to be in the code: a renamed or removed data-help would break a tour silently. The
// steps come from every variant of every tour in every layout and for every kind of person (engine/testing.ts), and from the
// overview going on from each of its chapters (the way into a later chapter is there only then).
const STEPS: TourStep[] = [
  ...Object.values(TOURS).flatMap((variants) => variants.flatMap((tour) => everyTourContext().flatMap((ctx) => tour.steps(ctx)))),
  ...BASICS_CHAPTERS.flatMap((chapter) => everyTourContext().flatMap((ctx) => basicsTour.steps(ctx, chapter.ids[0]))),
]
const TOUR_ANCHORS = [...new Set(STEPS.flatMap((step) => anchorNames(step)))]

const SRC = fileURLToPath(new URL('..', import.meta.url))

function componentFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return componentFiles(path)
    return entry.name.endsWith('.tsx') ? [path] : []
  })
}

/** `data-help="…"` on an element, or `anchor: '…'` in a list a component renders in a loop (the views of «Задачи»). */
function anchorsInCode(): Set<string> {
  const found = new Set<string>()
  for (const file of componentFiles(SRC)) {
    for (const match of readFileSync(file, 'utf8').matchAll(/data-help="([^"]+)"|\banchor: '([^']+)'/g)) found.add((match[1] ?? match[2])!)
  }
  return found
}

describe('tour anchors', () => {
  it('the tours point at something', () => {
    expect(TOUR_ANCHORS).toEqual(
      expect.arrayContaining(['nav.help', 'nav.help-button', 'task.head', 'task.help-button', 'tasks.views', 'tasks.my', 'nav.bell']),
    )
  })

  it('each anchor of the tours is in the code', () => {
    const found = anchorsInCode()
    expect(TOUR_ANCHORS.filter((anchor) => !found.has(anchor))).toEqual([])
  })

  it('a «переход» points only at navigation (`nav.*`) or the made-up task (`sample.*`), and one into a section at its menu item', () => {
    for (const step of STEPS.filter((s) => s.kind === 'go')) {
      // The buttons of the made-up task change nothing but the window itself (help/sample).
      for (const anchor of anchorNames(step)) expect(anchor, step.id).toMatch(/^(nav|sample)\./)
      if (step.to) expect(anchorNames(step), step.id).toEqual([`nav.${step.to}`])
    }
    // A step into another section is a «переход» by nature.
    for (const step of STEPS.filter((s) => s.to)) expect(step.kind, step.id).toBe('go')
  })
})
