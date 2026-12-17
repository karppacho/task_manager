import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { TINTS, cardLooks, personTint, sectionTint, tintClass } from './palette'

describe('sectionTint', () => {
  it('always names one of the families, round and round', () => {
    for (let index = 0; index < 40; index += 1) expect(TINTS).toContain(sectionTint(index))
    expect([0, 1, 2, 3, 4, 5].map(sectionTint)).toEqual([...TINTS])
    expect(sectionTint(TINTS.length)).toBe(sectionTint(0))
    expect(sectionTint(2 * TINTS.length + 3)).toBe(sectionTint(3))
  })

  it('gives neighbouring sections different families, also where the round starts over', () => {
    for (let index = 0; index < 40; index += 1) expect(sectionTint(index + 1)).not.toBe(sectionTint(index))
  })

  it('does not fall over on a place that is not a whole count', () => {
    expect(TINTS).toContain(sectionTint(-1))
    expect(sectionTint(-1)).toBe(sectionTint(TINTS.length - 1))
    expect(sectionTint(2.7)).toBe(sectionTint(2))
    expect(sectionTint(Number.NaN)).toBe(sectionTint(0))
  })
})

describe('personTint', () => {
  it('is the same family for the same id, every time', () => {
    for (const id of ['owner', 'belova', '0f8fad5b-d9cb-469f-a165-70867728950e', '']) {
      expect(personTint(id)).toBe(personTint(id))
      expect(TINTS).toContain(personTint(id))
    }
  })

  it('keeps the colours people already have: a change of the hash would repaint everyone', () => {
    expect(['owner', 'belova', 'kovalev', 'morozov', 'zaitseva', 'lebedev', 'orlova'].map(personTint)).toEqual(['pink', 'lavender', 'pink', 'mint', 'mint', 'peach', 'yellow'])
  })

  it('uses every family, none of them for much more than its share', () => {
    const counts = new Map<string, number>()
    const total = 600
    for (let index = 0; index < total; index += 1) counts.set(personTint(`user-${index}`), (counts.get(personTint(`user-${index}`)) ?? 0) + 1)
    expect(counts.size).toBe(TINTS.length)
    for (const count of counts.values()) {
      expect(count).toBeGreaterThan(total / TINTS.length / 1.5)
      expect(count).toBeLessThan((total / TINTS.length) * 1.5)
    }
  })

  it('does not walk the families in a row for ids that differ in the last character', () => {
    const run = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'].map((suffix) => TINTS.indexOf(personTint(`user-${suffix}`)))
    const steps = run.slice(1).filter((place, index) => place === (run[index]! + 1) % TINTS.length)
    expect(steps.length).toBeLessThan(run.length - 1)
  })
})

describe('cardLooks', () => {
  const sections = [
    { title: 'Поддержка', cards: [{ key: 'a' }, { key: 'b' }, { key: 'c' }] },
    { title: 'Дизайн', cards: [{ key: 'd' }] },
    { title: 'Без отдела', cards: [{ key: 'e' }, { key: 'f' }] },
  ]

  it('gives a section its family and its cards the two light backgrounds in turn', () => {
    const looks = cardLooks(sections)
    expect(['a', 'b', 'c'].map((key) => looks.get(key)!.shade)).toEqual([0, 1, 0])
    expect(['e', 'f'].map((key) => looks.get(key)!.shade)).toEqual([0, 1])
    expect(['a', 'b', 'c'].map((key) => looks.get(key)!.tint)).toEqual([sectionTint(0), sectionTint(0), sectionTint(0)])
    expect(looks.get('d')!.tint).toBe(sectionTint(1))
    expect(looks.get('f')!.tint).toBe(sectionTint(2))
  })

  it('remembers the department of a card for its icon', () => {
    const looks = cardLooks(sections)
    expect(looks.get('b')!.unit).toBe('Поддержка')
    expect(looks.get('e')!.unit).toBe('Без отдела')
    expect(looks.has('nobody')).toBe(false)
  })
})

// The colours are in offices.css (.offices .tint-<family>); the rule «text at least 4.5:1» is checked on what is written there.
// The files are read as they are: vitest turns a css import, even a ?raw one, into an empty string.
const readCss = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8')
const officesCss = readCss('./offices.css')
const stylesCss = readCss('../styles.css')

/** The `--name: value` pairs of the first rule with this selector. */
function declared(css: string, selector: string): Record<string, string> {
  const rule = new RegExp(`${selector.replace(/[.\\^$*+?()[\]{}|]/g, '\\$&')}\\s*\\{([^}]*)\\}`).exec(css)
  if (!rule) throw new Error(`no rule for ${selector}`)
  return Object.fromEntries([...rule[1]!.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((match) => [match[1]!, match[2]!.trim()]))
}

type Rgb = [number, number, number]

function rgb(hex: string): Rgb {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) throw new Error(`not a #rrggbb colour: ${hex}`)
  return [1, 3, 5].map((start) => parseInt(hex.slice(start, start + 2), 16)) as Rgb
}

/** WCAG relative luminance. */
function luminance([r, g, b]: Rgb): number {
  const channel = (value: number) => (value / 255 <= 0.03928 ? value / 255 / 12.92 : ((value / 255 + 0.055) / 1.055) ** 2.4)
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}

function contrast(a: Rgb, b: Rgb): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number]
  return (light + 0.05) / (dark + 0.05)
}

/** `top` laid over `under` with this opacity, as the eye sees it. */
const over = (top: Rgb, alpha: number, under: Rgb): Rgb => top.map((value, index) => value * alpha + under[index]! * (1 - alpha)) as Rgb

describe('the colours of the families', () => {
  const tokens = declared(stylesCss, ':root')
  const own = declared(officesCss, '.offices')
  const ink = rgb(tokens['--ink']!)
  const text = rgb(tokens['--text']!)
  const link = rgb(tokens['--tone-blue-ink']!)
  const danger = rgb(tokens['--danger']!)
  const flagAlpha = Number(own['--flag-alpha'])

  it.each(TINTS)('%s: every text on both light backgrounds and on the fuller tone reads at 4.5:1 or better', (tint) => {
    const family = declared(officesCss, `.offices .${tintClass(tint)}`)
    const [first, second, strong] = [rgb(family['--tint-a']!), rgb(family['--tint-b']!), rgb(family['--tint-strong']!)]
    // Titles and names; the facts and roles; the link «Открыть задачи →»; the plaque «Без просрочек» (white laid over the card).
    for (const background of [first, second]) {
      expect(contrast(ink, background)).toBeGreaterThanOrEqual(4.5)
      expect(contrast(text, background)).toBeGreaterThanOrEqual(4.5)
      expect(contrast(link, background)).toBeGreaterThanOrEqual(4.5)
      expect(contrast(text, over([255, 255, 255], flagAlpha, background))).toBeGreaterThanOrEqual(4.5)
    }
    // Initials and icons sit on the fuller tone.
    expect(contrast(ink, strong)).toBeGreaterThanOrEqual(4.5)
  })

  it('keeps the two light backgrounds of a family apart and lighter than the fuller tone', () => {
    for (const tint of TINTS) {
      const family = declared(officesCss, `.offices .${tintClass(tint)}`)
      const [first, second, strong] = [family['--tint-a']!, family['--tint-b']!, family['--tint-strong']!].map((hex) => luminance(rgb(hex)))
      expect(first).not.toBe(second)
      expect(strong).toBeLessThan(second!)
    }
  })

  it('has the red plaque readable too', () => {
    expect(contrast(danger, rgb(own['--late-bg']!))).toBeGreaterThanOrEqual(4.5)
  })
})
