import { describe, expect, it } from 'vitest'
import { formatReminder, reminderFields, reminderInstant } from './dates'

describe('reminder Moscow date and time', () => {
  it('keeps the chosen wall clock independent of the browser timezone, across midnight and year boundary', () => {
    expect(reminderFields('2026-12-31T21:15:00Z')).toEqual({ date: '2027-01-01', time: '00:15' })
    const chosen = reminderInstant('2027-01-01', '00:15', Date.parse('2026-12-31T20:00:00Z'))
    expect(new Date(chosen.at!).toISOString()).toBe('2026-12-31T21:15:00.000Z')
  })
  it('requires both fields, a real calendar date and strictly future time', () => {
    expect(reminderInstant('', '10:30').error).toContain('дату')
    expect(reminderInstant('2026-11-18', '').error).toContain('время')
    expect(reminderInstant('2027-02-30', '10:30').error).toBeTruthy()
    expect(reminderInstant('2027-01-01', '00:15', Date.parse('2026-12-31T21:15:00Z')).error).toContain('будущем')
  })
  it('shows a different Moscow year even when UTC still belongs to the current year', () => {
    expect(formatReminder('2026-12-31T21:15:00Z', new Date('2026-11-17T12:00:00Z'))).toContain('2027')
    expect(formatReminder('2026-12-31T21:15:00Z', new Date('2026-12-31T21:00:00Z'))).not.toContain('2027')
  })
})
