import { isDirector, moscowParts, overdueAt, taskLink, type Org, type Task } from '@task-manager/shared/model'
import { formatDue } from '../notifications/format'
import { EMPTY_SUMMARY, renderSummary, type SummaryEntry, type SummarySection, type TextFormat } from './messages'

/**
 * «Сводка за день»: what was completed and what became overdue on a Moscow day, among the tasks one person sees.
 * One function for the AI assistants' daily_summary tool; the 18:00 message in Telegram is built from the
 * person's notifications with the same renderSummary, so both read the same.
 */

export interface DaySummaryInput {
  /** Only the tasks the person may see (the caller's workspace). */
  tasks: readonly Task[]
  org: Org
  viewerId: string
  viewerIsOwner: boolean
  now: Date
  /** Moscow day, YYYY-MM-DD; today by default. */
  date?: string
}

export interface DaySummary {
  date: string
  completed: Task[]
  overdue: Task[]
}

const dayOf = (instant: Date) => moscowParts(instant).date

/**
 * Completed (not cancelled) that day, and overdue that day by the notifications' rule (overdueAt: past the time,
 * or 09:00 next day without one) and still open. The owner gets only what concerns the directors, as in their Telegram.
 */
export function summarizeDay({ tasks, org, viewerIsOwner, now, date = dayOf(now) }: DaySummaryInput): DaySummary {
  const relevant = viewerIsOwner ? tasks.filter((task) => isDirector(org, task.authorId) || isDirector(org, task.responsibleId)) : [...tasks]
  const byDue = (a: Task, b: Task) => (a.dueDate + (a.dueTime ?? '24:00')).localeCompare(b.dueDate + (b.dueTime ?? '24:00')) || a.id.localeCompare(b.id)
  const completed = relevant
    .filter((task) => task.status === 'done' && !task.cancelled && task.completedAt !== null && dayOf(new Date(task.completedAt)) === date)
    .sort(byDue)
  const overdue = relevant
    .filter((task) => {
      if (task.status === 'done' || task.status === 'review' || task.declinedAt !== null) return false
      const at = overdueAt(task)
      return at <= now && dayOf(at) === date
    })
    .sort(byDue)
  return { date, completed, overdue }
}

/** The summary as text: `text` for the tool, `html` for Telegram. */
export function summaryText(summary: DaySummary, name: (userId: string) => string, publicUrl: string, format: TextFormat): string {
  const entry = (task: Task): SummaryEntry => ({
    title: task.title,
    note: `ответственный ${name(task.responsibleId)}, срок ${formatDue(task)}`,
    url: taskLink(publicUrl, task.id),
  })
  const sections: SummarySection[] = [
    { heading: 'Завершено', entries: summary.completed.map(entry) },
    { heading: 'Просрочено', entries: summary.overdue.map(entry) },
  ]
  const heading = `Сводка за день · ${formatDue({ dueDate: summary.date, dueTime: null })}`
  return summary.completed.length + summary.overdue.length === 0 ? `${renderSummary(heading, [], format)}\n\n${EMPTY_SUMMARY}` : renderSummary(heading, sections, format)
}
