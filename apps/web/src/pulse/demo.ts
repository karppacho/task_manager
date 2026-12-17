import {
  RATING_POINTS,
  type RatingRangeDto,
  calculatePulse,
  calculatePulseForPeriod,
  type PeriodSelection,
  type PulseRangeDto,
  type PulsePersonRangeDto,
  pulseBounds,
  moscowParts,
  isWorkday,
  type PulseDto,
  type PulseEvent,
  type PulseFigures,
  type PulsePeriod,
  type PulsePersonDto,
  type PulseTask,
} from '@task-manager/shared/model'
import { mockWorkspace } from '../api/mock'
import { shiftIsoDate } from '../dates'

// The demo build has no server: each person gets a made-up history of nine weeks, the same on every visit,
// and the real calculatePulse counts it. Not shown anywhere as real data.

const WEEKS_BACK = 9

/** A small seeded generator (mulberry32) so a person's history does not change between renders. */
function rng(seed: string): () => number {
  let h = 1779033703
  for (let i = 0; i < seed.length; i += 1) h = Math.imul(h ^ seed.charCodeAt(i), 3432918353)
  let a = h >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const moment = (date: string, minutes: number) => new Date(Date.parse(`${date}T00:00:00+03:00`) + minutes * 60_000).toISOString()

function historyOf(userId: string, now: Date): { tasks: PulseTask[]; events: PulseEvent[] } {
  const random = rng(userId)
  const int = (from: number, to: number) => from + Math.floor(random() * (to - from + 1))
  const today = moscowParts(now).date
  const tasks: PulseTask[] = []
  const events: PulseEvent[] = []
  // Some people are quick, some slow, and some carry more than others.
  const pace = 0.5 + random() * 2.5
  let n = 0

  const monday = pulseBounds('week', today).from
  for (let week = WEEKS_BACK; week >= 0; week -= 1) {
    for (let weekday = 0; weekday < 5; weekday += 1) {
      const day = shiftIsoDate(monday, -7 * week + weekday)
      if (day >= today || !isWorkday(day) || random() > 0.7) continue
      n += 1
      const id = `${userId}-demo-${n}`
      const created = int(9 * 60, 17 * 60)
      const reaction = Math.round(int(5, 120) * pace)
      const duration = Math.round(int(30, 2400) * pace)
      const dueDate = shiftIsoDate(day, int(0, 3))
      const completed = created + reaction + duration
      const completedAt = moment(day, completed)
      if (Date.parse(completedAt) > now.getTime()) continue
      tasks.push({ id, responsibleId: userId, status: 'done', priority: 'medium', dueDate, dueTime: null, declinedAt: null, createdAt: moment(day, created) })
      events.push(
        { taskId: id, actorId: 'demo-author', type: 'task_created', payload: { responsibleId: userId }, at: moment(day, created) },
        { taskId: id, actorId: userId, type: 'task_started', payload: {}, at: moment(day, created + reaction) },
        { taskId: id, actorId: userId, type: 'task_completed', payload: {}, at: completedAt },
      )
      if (random() < 0.08) events.push({ taskId: id, actorId: 'demo-author', type: 'task_reopened', payload: {}, at: moment(day, completed + 60) })
      if (random() < 0.1) {
        events.push({
          taskId: id,
          actorId: userId,
          type: 'due_changed',
          payload: { from: { dueDate, dueTime: null }, to: { dueDate: shiftIsoDate(dueDate, 2), dueTime: null } },
          at: moment(day, created + 30),
        })
      }
    }
  }

  return { tasks, events }
}

// The same open tasks feed both the board and Pulse. Include a shared task only once in the batch.
function demoHistory(ids: string[], now: Date) {
  const histories = ids.map(id => historyOf(id, now))
  const tasks: PulseTask[] = histories.flatMap(history => history.tasks)
  const events = histories.flatMap(history => history.events)
  for (const task of mockWorkspace().tasks) {
    if (task.cancelled) continue
    tasks.push(task)
    const add = (type: string, at: string | null | undefined, actorId: string) => {
      if (at) events.push({ type, taskId: task.id, actorId, at, payload: { responsibleId: task.responsibleId } })
    }
    add('task_created', task.createdAt, task.authorId)
    add('task_started', task.startedAt, task.responsibleId)
    add('task_submitted', task.lastSubmittedAt, task.responsibleId)
    add('task_completed', task.completedAt, task.authorId)
  }
  return { tasks, events }
}

function figuresOf(userId: string, period: PulsePeriod, at: string, now: Date): PulseFigures {
  const { tasks, events } = demoHistory([userId], now)
  return calculatePulse({ tasks, events, period, at, now, userIds: [userId] })[0]!
}

export function demoPulseTable(ids: string[], period: PulsePeriod, at: string | undefined, now: Date): PulseDto {
  const day = at ?? moscowParts(now).date
  const { from, to } = pulseBounds(period, day)
  return { period, from, to, people: ids.map((id) => figuresOf(id, period, day, now)) }
}

export function demoPulsePerson(userId: string, period: PulsePeriod, at: string | undefined, now: Date): PulsePersonDto {
  const day = at ?? moscowParts(now).date
  const { from, to } = pulseBounds(period, day)
  return { period, from, to, person: figuresOf(userId, period, day, now) }
}

export function demoPulseForPeriod(ids: string[], selection: PeriodSelection, now: Date): PulseRangeDto {
  return calculatePulseForPeriod({ ...demoHistory(ids, now), selection, now, userIds: ids })
}

export function demoPulsePersonForPeriod(userId: string, selection: PeriodSelection, now: Date): PulsePersonRangeDto {
  const { people, ...bounds } = demoPulseForPeriod([userId], selection, now)
  return { ...bounds, person: people[0]! }
}

// The static site illustrates the table using completions and returns from the same demo history.
export function demoRating(selection: PeriodSelection, now: Date): RatingRangeDto {
  const users = mockWorkspace().users.filter(user => !user.disabled)
  const names = new Map(users.map(user => [user.id, user.lastName]))
  const { period, from, to, people } = demoPulseForPeriod([...names.keys()], selection, now)
  const rows = people.filter(person => person.period.done || person.period.reopened)
    .map(({ userId, period: { done, doneOnTime, reopened } }) => ({
      userId, done, doneOnTime,
      points: doneOnTime * RATING_POINTS.doneOnTime + (done - doneOnTime) * RATING_POINTS.doneLate + reopened * RATING_POINTS.reopened,
    }))
    .sort((a, b) => b.points - a.points || b.doneOnTime - a.doneOnTime || names.get(a.userId)!.localeCompare(names.get(b.userId)!, 'ru'))
    .map((row, i) => ({ ...row, place: i + 1 }))
  const ranked = new Set(rows.map(row => row.userId))
  return { period, from, to, rows, noTasks: users.filter(user => !ranked.has(user.id)).map(user => user.id) }
}
