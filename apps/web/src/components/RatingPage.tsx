import { useEffect, useMemo, useRef, useState } from 'react'
import { lastWorkdayOfWeek, type ColleaguePollDto, type RatingDto, type RatingPeriod, type UserDto } from '@task-manager/shared/model'
import { DEMO } from '../api'
import { pollApi, ratingApi } from '../api/server'
import { rememberPoll } from '../chat/pollCard'
import { subscribeLive } from '../chat/useLive'
import { HelpButton } from '../help/HelpButton'
import { PersonLink } from '../people/PersonLink'
import { byName, fullName, type Lookup } from '../workspace'
import { formatMonth, formatPoints, formatRange } from './ratingFormat'
import { Avatar } from './TaskParts'
import { ErrorNote, Sheet } from './ui'
import { contentGeneration, onContentChange, useContentGeneration } from '../personalData'
import { onSessionEnded, sessionRevision } from '../pwa/session'

/**
 * Wednesday's poll «кто самый продуктивный на этой неделе». Anonymous: after voting the page only
 * says «Вы проголосовали» and never shows whom; vote counts are not shown to anyone.
 */
export function PollCard({ users, me, onVoted, onAvailable }: {
  users: UserDto[]
  me: UserDto
  onVoted?(): void
  onAvailable?(available: boolean): void
}) {
  const content = useContentGeneration(), session = sessionRevision()
  const identity = useMemo(() => ({}), [content, session, me.id])
  const active = useRef<object | null>(null)
  const current = () => active.current === identity && content === contentGeneration() && session === sessionRevision()
  const [poll, setPoll] = useState<ColleaguePollDto | null>(null)
  const [candidate, setCandidate] = useState('')
  const [choosing, setChoosing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [allowed, setAllowed] = useState<string[]>([])
  const [direction, setDirection] = useState<string | null>(null)
  const requestVersion = useRef(0)
  const voting = useRef(false)
  const options = useMemo(() => {
    const ids = new Set(allowed)
    return users.filter(user => ids.has(user.id) && !user.disabled && user.id !== me.id).sort(byName)
  }, [users, me.id, allowed])

  useEffect(() => {
    active.current = identity
    setPoll(null)
    setChoosing(false)
    setCandidate('')
    setError(null)
    setBusy(false)
    const clear = () => { active.current = null; setPoll(null); setCandidate(''); setError(null); setBusy(false) }
    const offContent = onContentChange(clear), offSession = onSessionEnded(clear)
    voting.current = false
    const refresh = () => {
      if (voting.current) return
      const version = ++requestVersion.current
      void pollApi.get()
      .then((data) => {
        if (!current() || version !== requestVersion.current) return
        setAllowed(data.candidateIds ?? [])
        setDirection(data.audienceRootId ?? null)
        rememberPoll(data.poll)
        setPoll(data.poll)
      })
      .catch(() => undefined) // The card is optional: the rating table works without it.
    }
    void refresh()
    const visible = () => { if (!document.hidden) void refresh() }
    document.addEventListener('visibilitychange', visible)
    const offLive = subscribeLive(event => {
      if (event.type === 'directory.changed' || (event.type === 'message.created' &&
        (event.message.kind === 'colleague_poll' || event.message.kind === 'top_five'))) visible()
    })
    return () => {
      offLive()
      document.removeEventListener('visibilitychange', visible)
      active.current = null
      offContent()
      offSession()
    }
  }, [content, session, me.id])

  const available = !!poll && !poll.closedAt && !poll.voted
  useEffect(() => { onAvailable?.(available) }, [available, onAvailable])

  // The poll in whichever state it is (to vote, voted, closed) is the place a «Помощь» tour lights for «Что такое пятёрка недели и
  // опрос коллег?»; the vote button is only explained.
  if (!poll || poll.closedAt || poll.voted || active.current !== identity) return null
  const leader = users.find(user => user.id === direction)
  const deadline = lastWorkdayOfWeek(poll.weekFrom)
  const closes = deadline && new Date(deadline + 'T12:00:00Z').toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', timeZone: 'Europe/Moscow' })

  const submit = async () => {
    if (!candidate || voting.current) return
    voting.current = true
    requestVersion.current++
    setBusy(true)
    setError(null)
    try {
      const { poll: voted } = await pollApi.vote(candidate)
      if (!current()) return
      setAllowed([])
      rememberPoll(voted)
      setPoll(voted)
      onVoted?.()
    } catch (e) {
      if (!current()) return
      setError(e)
      // A second vote or a closed poll: show the actual state.
      await pollApi
        .get()
        .then((data) => {
          if (!current()) return
          setAllowed(data.candidateIds ?? [])
          setDirection(data.audienceRootId ?? null)
          setCandidate('')
          rememberPoll(data.poll)
          setPoll(data.poll)
        })
        .catch(() => undefined)
    } finally {
      if (current()) { voting.current = false; setBusy(false) }
    }
  }

  const ballot = (
    <div className="poll-ballot">
      <small className="poll-scope">{leader ? `Направление · ${fullName(leader)}` : 'Вся компания'}</small>
      <p className="poll-lead">Кто самый продуктивный на этой неделе?</p>
      <p>Один анонимный голос. За себя голосовать нельзя.</p>
      <div className="poll-controls">
        <label>Коллега<select className="filter-choice" value={candidate} disabled={busy} onChange={event => setCandidate(event.target.value)}>
          <option value="">Выберите сотрудника</option>
          {options.map(person => <option key={person.id} value={person.id}>{fullName(person)}</option>)}
        </select></label>
        <button type="button" className="btn btn-primary poll-submit" disabled={!options.some(person => person.id === candidate) || busy} onClick={() => void submit()}>
          {busy ? 'Отправляем…' : 'Проголосовать'}
        </button>
      </div>
      <ErrorNote error={error} />
    </div>
  )

  return (
    <section className="card poll-card" aria-label="Опрос коллег" data-help="rating.poll">
      <div className="poll-summary"><h2 className="poll-title">Выбор коллег</h2>{closes && <small>До {closes} · 16:00 МСК</small>}</div>
      {onAvailable ? <>
        <button type="button" className="btn btn-primary" aria-haspopup="dialog" onClick={() => setChoosing(true)}>Голосовать</button>
        {choosing && <Sheet title="Выбор коллег" onClose={() => setChoosing(false)}>{ballot}</Sheet>}
      </> : ballot}
    </section>
  )
}

const PERIODS: { id: RatingPeriod; label: string }[] = [
  { id: 'week', label: 'Неделя' },
  { id: 'month', label: 'Месяц' },
]

/**
 * «Рейтинг»: the table of places for the week (Mon–Fri) or the month; people without tasks in
 * the period wait below without a place. How points are earned (agreed with the PM) is an answer of «Помощь»
 * («Как считается рейтинг?»): the «?» at the end of the period row (on a phone the page head is hidden) opens it
 * in a window, so the rules do not crowd the page.
 */
export function RatingPage({ users, me, lookup }: { users: UserDto[]; me: UserDto; lookup: Lookup }) {
  const content = useContentGeneration()
  const [period, setPeriod] = useState<RatingPeriod>('week')
  const [rating, setRating] = useState<RatingDto | null>(null)
  const [error, setError] = useState<unknown>(null)
  const people = useMemo(() => new Map(users.map((user) => [user.id, user])), [users])

  useEffect(() => {
    if (DEMO) return
    let current = true
    setRating(null)
    setError(null)
    ratingApi
      .get({ period })
      .then((data) => current && setRating(data))
      .catch((e: unknown) => current && setError(e))
    return () => {
      current = false
    }
  }, [period, content])

  const shown = rating && rating.period === period ? rating : null
  const caption = shown ? (period === 'week' ? formatRange(shown.from, shown.to) : formatMonth(shown.from)) : ''

  return (
    <>
      <header className="page-head">
        <div className="page-head-title">
          <span className="mono-label with-checker">Продуктивность</span>
          <h1>
            <span className="marker">Рейтинг</span>
          </h1>
        </div>
      </header>

      <div className="rating-bar">
        {!DEMO && (
          <>
            <div className="segmented" role="group" aria-label="Период" data-help="rating.period">
              {PERIODS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className={p.id === period ? 'is-active' : undefined}
                  aria-pressed={p.id === period}
                  onClick={() => setPeriod(p.id)}
                >
                  {p.label}
                </button>
              ))}
            </div>
            <span className="rating-caption">{caption}</span>
          </>
        )}
        {/* Lit by the tour of the question «Как считается рейтинг?», never tapped: it opens «Помощь», which ends the tour. */}
        <HelpButton
          className="rating-info"
          topic="rating"
          questionId="rating-how"
          me={me}
          lookup={lookup}
          aria-label="Как начисляются баллы"
          data-help="rating.info"
        />
      </div>


      {DEMO ? (
        <p className="card rating-soon">Рейтинг считается в рабочей версии с сервером — в демо таблицы мест нет.</p>
      ) : (
        <>
          <ErrorNote error={error} />
          {!shown && !error && <p className="card rating-soon">Считаем…</p>}
          {shown && (
            <>
              {shown.rows.length === 0 ? (
                <p className="card rating-soon">За этот период пока никто не получил баллов.</p>
              ) : (
                <ol className="card rating-list">
                  {shown.rows.map((row) => {
                    const user = people.get(row.userId)
                    if (!user) return null
                    const mine = row.userId === me.id
                    return (
                      <li key={row.userId} className={`rating-row${mine ? ' is-me' : ''}`} aria-current={mine ? 'true' : undefined}>
                        <span className="rating-place">{row.place}</span>
                        <Avatar user={user} />
                        <span className="rating-name">
                          <PersonLink user={user} />
                          <span className="rating-facts">
                            в срок {row.doneOnTime} из {row.done}
                          </span>
                        </span>
                        <span className={`rating-score${row.points < 0 ? ' is-negative' : ''}`}>{formatPoints(row.points)}</span>
                      </li>
                    )
                  })}
                </ol>
              )}

              {shown.noTasks.length > 0 && (
                <section className="rating-none" aria-label="Нет задач">
                  <h2 className="mono-label">Нет задач</h2>
                  <ul className="rating-none-list">
                    {shown.noTasks.map((id) => {
                      const user = people.get(id)
                      return (
                        user && (
                          <li key={id} className={id === me.id ? 'is-me' : undefined}>
                            <Avatar user={user} small />
                            <PersonLink user={user} />
                          </li>
                        )
                      )
                    })}
                  </ul>
                </section>
              )}
            </>
          )}
        </>
      )}
    </>
  )
}
