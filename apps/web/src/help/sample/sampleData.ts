import { isWorkday, type UserDto } from '@task-manager/shared/model'
import { formatDue, moscowToday, shiftIsoDate } from '../../dates'
import { fullName } from '../../workspace'

// What the made-up task of the overview's chapter «Учебная задача» says (SampleTask.tsx). Pure functions and constants: the card
// is made up when it opens and is gone when the overview ends, so nothing of it is ever sent or kept anywhere.

export const SAMPLE_TITLE = 'Учебная задача: познакомиться с карточкой'
export const SAMPLE_DESCRIPTION = 'Это ненастоящая задача: она есть только в обзоре и исчезнет, когда он закончится. Здесь работает только «Взять в работу», и ничего не сохраняется.'
/** The author is not an employee: just a word, never a link to a card. */
export const SAMPLE_AUTHOR = 'Наставник'
/** Working days from today to the deadline. */
export const SAMPLE_DUE_WORKDAYS = 2

/** Three steps, the first one done. */
export const SAMPLE_CHECKLIST: readonly { id: string; text: string; done: boolean }[] = [
  { id: 'open', text: 'Открыть карточку задачи', done: true },
  { id: 'accept', text: 'Взять задачу в работу', done: false },
  { id: 'chat', text: 'Заглянуть в обсуждение', done: false },
]

/** One file, shown the way «Файлы» shows one; it is not a link and there is nothing behind it. */
export const SAMPLE_FILE = { name: 'Памятка по задаче.pdf', size: '248 КБ', badge: 'PDF', tone: 'pdf' } as const

const MINUTE_MS = 60_000
/** The mentor made the task a little while ago. */
const CREATED_AGO_MS = 15 * MINUTE_MS

/**
 * The deadline: the second working day after `today` (Moscow, YYYY-MM-DD) by the production calendar, so a Friday gives a Tuesday and
 * a holiday in between does not count. A day without a time: the whole day is the deadline.
 */
export function sampleDueDate(today: string): string {
  let date = today
  for (let left = SAMPLE_DUE_WORKDAYS; left > 0; ) {
    date = shiftIsoDate(date, 1)
    if (isWorkday(date)) left -= 1
  }
  return date
}

/** The deadline as the card writes it, the way the real card does («6 ноя»): a day, never a time. */
export function sampleDueLabel(now: Date): string {
  const today = moscowToday(now)
  return formatDue({ dueDate: sampleDueDate(today), dueTime: null }, today, false, true)
}

/** When the mentor «made» the task: a quarter of an hour ago, but still today (Moscow). */
export function sampleCreatedAt(now: Date): Date {
  const midnight = new Date(`${moscowToday(now)}T00:00:00+03:00`)
  return new Date(Math.max(now.getTime() - CREATED_AGO_MS, midnight.getTime()))
}

export interface SampleMessage {
  id: string
  at: Date
  text: string
}

/** Two messages of the mentor, a minute after the task was made (and never later than now). */
export function sampleMessages(now: Date): [SampleMessage, SampleMessage] {
  const created = sampleCreatedAt(now).getTime()
  const at = (minutes: number) => new Date(Math.min(created + minutes * MINUTE_MS, now.getTime()))
  return [
    { id: 'hello', at: at(1), text: 'Здравствуйте! Это учебная задача.' },
    { id: 'ask', at: at(2), text: 'Вопросы по задаче пишите здесь.' },
  ]
}

export interface SampleEvent {
  id: 'created' | 'started'
  at: Date
  /** Who did it: the mentor, or the person going through the overview. */
  who: string
  what: string
}

/**
 * The history of the card, the newest first as in the real one: the mentor made the task; once «Взять в работу» is tapped
 * (`acceptedAt`), the person has taken it into work — in the words of the real history (task_started).
 */
export function sampleHistory(input: { now: Date; me: Pick<UserDto, 'firstName' | 'lastName'>; acceptedAt: Date | null }): SampleEvent[] {
  const created: SampleEvent = { id: 'created', at: sampleCreatedAt(input.now), who: SAMPLE_AUTHOR, what: 'поставил задачу' }
  if (!input.acceptedAt) return [created]
  return [{ id: 'started', at: input.acceptedAt, who: fullName(input.me), what: 'взял(а) в работу' }, created]
}

const MOSCOW = 'Europe/Moscow'

/** «3 ноября, 13:05»: a line of the history, in the form of the real card's history. */
export function formatMoment(at: Date): string {
  return at.toLocaleString('ru-RU', { timeZone: MOSCOW, day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })
}

/** «13:05»: the time of a message, as in the chats. */
export function formatClock(at: Date): string {
  return at.toLocaleTimeString('ru-RU', { timeZone: MOSCOW, hour: '2-digit', minute: '2-digit' })
}
