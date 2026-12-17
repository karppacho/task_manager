import type { ColleaguePollDto } from '@task-manager/shared/model'
import { describe, expect, it } from 'vitest'
import { pollCardState } from './pollCard'

const payload = { pollId: 'p1', weekFrom: '2026-10-26' }

function poll(overrides: Partial<ColleaguePollDto> = {}): ColleaguePollDto {
  return { id: 'p1', weekFrom: '2026-10-26', openedAt: '2026-10-28T09:00:00Z', closedAt: null, voted: false, winnerId: null, ...overrides }
}

describe('pollCardState', () => {
  it('invites to vote while the poll is open and the viewer has not voted', () => {
    expect(pollCardState(payload, poll())).toBe('vote')
  })

  it('says the viewer has voted', () => {
    expect(pollCardState(payload, poll({ voted: true }))).toBe('voted')
  })

  it('says the poll is closed after the top five', () => {
    expect(pollCardState(payload, poll({ closedAt: '2026-10-30T13:00:00Z', voted: true }))).toBe('closed')
  })

  it('closes a card of an earlier week, before and after this week’s poll opens', () => {
    expect(pollCardState(payload, poll({ id: 'p2', weekFrom: '2026-11-02' }))).toBe('closed')
    expect(pollCardState(payload, null)).toBe('closed')
  })

  it('stays an invitation when the poll could not be loaded or the card has no payload', () => {
    expect(pollCardState(payload, undefined)).toBe('vote')
    expect(pollCardState(null, poll({ voted: true }))).toBe('vote')
  })
})
