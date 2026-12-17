import { describe, expect, it } from 'vitest'
import { formatMoment } from './ui'

const now = new Date('2026-11-03T12:00:00Z')

describe('formatMoment', () => {
  it('writes a moment of this year without its year, in Moscow time, as it always did', () => {
    // The punctuation between the date and the time is the browser's (a comma, or «в»): only the words are pinned.
    const moment = formatMoment('2026-10-21T15:00:00.000Z', now)
    expect(moment).toMatch(/^21 октября/)
    expect(moment).toMatch(/18:00$/)
    expect(moment).not.toMatch(/20\d\d/)
  })

  it('adds the year to a moment of another year', () => {
    expect(formatMoment('2027-10-21T15:00:00.000Z', now)).toMatch(/^21 октября 2027.*18:00$/)
    expect(formatMoment('2025-01-09T07:05:00.000Z', now)).toMatch(/^9 января 2025.*10:05$/)
  })

  it('takes the year in Moscow time: 21:30 UTC on 31 December is already the next year there', () => {
    expect(formatMoment('2026-12-31T21:30:00.000Z', now)).toMatch(/^1 января 2027.*00:30$/)
    expect(formatMoment('2026-12-31T20:30:00.000Z', now)).toMatch(/^31 декабря.*23:30$/)
    expect(formatMoment('2026-12-31T20:30:00.000Z', now)).not.toMatch(/20\d\d/)
  })

  it('compares with the real clock when no moment is given', () => {
    const year = Number(new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Moscow' }).slice(0, 4))
    expect(formatMoment(`${year}-06-15T09:00:00.000Z`)).not.toMatch(/20\d\d/)
    expect(formatMoment(`${year + 1}-06-15T09:00:00.000Z`)).toMatch(new RegExp(String(year + 1)))
  })
})
