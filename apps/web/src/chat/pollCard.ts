import type { ColleaguePollDto, ColleaguePollPayload } from '@task-manager/shared/model'
import { pollApi } from '../api/server'
import { contentGeneration } from '../personalData'
import { sessionRevision } from '../pwa/session'

export type PollCardState = 'vote' | 'voted' | 'closed'

/**
 * What a poll card in the general chat offers, by its payload and this week's poll on the server
 * (undefined: not known — the card stays an invitation, as before). A card of an earlier week is closed.
 */
export function pollCardState(payload: ColleaguePollPayload | null, current: ColleaguePollDto | null | undefined): PollCardState {
  if (!payload || current === undefined) return 'vote'
  if (current?.id !== payload.pollId || current.closedAt) return 'closed'
  return current.voted ? 'voted' : 'vote'
}

const FRESH_MS = 60_000
let cached: { at: number; key: string; poll: Promise<ColleaguePollDto | null> } | null = null
const sessionKey = () => `${sessionRevision()}|${contentGeneration()}`

/** This week's poll for the chat cards: one request for all of them, fresh for a minute. */
export function currentPoll(): Promise<ColleaguePollDto | null> {
  if (!cached || cached.key !== sessionKey() || Date.now() - cached.at > FRESH_MS) {
    const poll = pollApi.get().then((data) => data.poll)
    cached = { at: Date.now(), key: sessionKey(), poll }
    poll.catch(() => {
      if (cached?.poll === poll) cached = null
    })
  }
  return cached.poll
}

/** The «Рейтинг» page has the poll (just voted, or found it closed): the cards follow at once. */
export function rememberPoll(poll: ColleaguePollDto | null): void {
  cached = { at: Date.now(), key: sessionKey(), poll: Promise.resolve(poll) }
}
