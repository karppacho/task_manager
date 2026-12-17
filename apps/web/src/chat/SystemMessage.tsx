import { useEffect, useState } from 'react'
import type { ColleaguePollDto, ColleaguePollPayload, MessageDto, TopFivePayload, UserDto } from '@task-manager/shared/model'
import { formatPoints, formatRange } from '../components/ratingFormat'
import { Avatar } from '../components/TaskParts'
import { PersonLink } from '../people/PersonLink'
import { openAppLink } from '../urlState'
import { currentPoll, pollCardState } from './pollCard'
import { ManagerSummaryMessage } from './ManagerSummaryMessage'

/** The poll card follows the poll: an invitation, «вы проголосовали» or closed (texts as on the «Рейтинг» page). */
function PollMessage({ payload }: { payload: ColleaguePollPayload | null }) {
  // undefined until known; a failed request leaves the card an invitation, as before.
  const [current, setCurrent] = useState<ColleaguePollDto | null | undefined>(undefined)
  const [settled, setSettled] = useState(false)

  useEffect(() => {
    let alive = true
    currentPoll().then(
      (poll) => {
        if (!alive) return
        setCurrent(poll)
        setSettled(true)
      },
      () => alive && setSettled(true),
    )
    return () => {
      alive = false
    }
  }, [])

  const state = pollCardState(payload, current)
  return (
    <section className="chat-system chat-top-five chat-poll" aria-label="Опрос коллег">
      <h3 className="chat-system-title">Опрос коллег</h3>
      {state === 'vote' && (
        <>
          <p className="chat-poll-text">Кто самый продуктивный на этой неделе? Голос анонимный.</p>
          {settled && (
            <button type="button" className="btn btn-primary chat-poll-button" onClick={() => openAppLink('/?poll=1')}>
              Проголосовать
            </button>
          )}
        </>
      )}
      {state === 'voted' && <p className="chat-poll-text">Вы проголосовали. Итог — в пятёрке недели.</p>}
      {state === 'closed' && (
        <>
          <p className="chat-poll-text">Опрос закрыт — итог в пятёрке недели.</p>
          <button type="button" className="btn btn-secondary chat-poll-button" onClick={() => openAppLink('/?poll=1')}>
            Пульс
          </button>
        </>
      )}
    </section>
  )
}

/** A message without an author (MessageDto.kind), shown as a card in the chat. 'top_five': the week's best. */
export function SystemMessage({ message, people }: { message: MessageDto; people: ReadonlyMap<string, UserDto> }) {
  if (!message.deleted && message.kind === 'manager_summary' && message.payload && 'tasks' in message.payload) {
    return <ManagerSummaryMessage summary={message.payload} />
  }
  const payload = message.kind === 'top_five' && !message.deleted ? (message.payload as TopFivePayload | null) : null
  if (message.kind === 'colleague_poll' && !message.deleted) {
    return <PollMessage payload={message.payload as ColleaguePollPayload | null} />
  }
  if (payload) {
    const audience = (payload as TopFivePayload & { audienceKey?: string }).audienceKey
    const leader = audience && audience !== 'company' ? people.get(audience) : undefined
    const colleague = payload.colleagues ? people.get(payload.colleagues.userId) : undefined
    const rows = payload.rows.flatMap((row) => {
      const user = people.get(row.userId)
      return user ? [{ ...row, user }] : []
    })
    if (rows.length > 0 || colleague) {
      return (
        <section className="chat-system chat-top-five" aria-label="Пятёрка недели">
          <h3 className="chat-system-title">
            {rows.length ? 'Пятёрка недели' : 'Выбор коллег'} <span>· {formatRange(payload.from, payload.to)}</span>
          </h3>
          <small>{leader ? `Направление · ${leader.firstName} ${leader.lastName}` : 'Вся компания'}</small>
          <ol className="chat-top-five-list">
            {rows.map(({ userId, place, points, user }) => (
              <li key={userId}>
                <span className="chat-top-five-place">{place}</span>
                <Avatar user={user} small />
                <PersonLink user={user} />
                <span className="chat-top-five-points">{formatPoints(points)}</span>
              </li>
            ))}
          </ol>
          {colleague && (
            <p className="chat-top-five-colleagues">
              <span className="chat-top-five-caption">по мнению коллег</span>
              <Avatar user={colleague} small />
              <PersonLink user={colleague} />
            </p>
          )}
        </section>
      )
    }
  }
  return <div className="chat-system">{message.body}</div>
}
