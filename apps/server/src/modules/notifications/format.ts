import { responsibleIdsOf } from '@task-manager/shared/model'
import { PRIORITY_LABELS, isOtherYear, type Priority, type Task } from '@task-manager/shared/model'

// Russian text for the feed and the push (Telegram later). Phrased without the actor's grammatical
// gender: «Новая задача · Иван Петров», not «Иван Петров поставил(а) задачу».

const MONTHS = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек']
const EXCERPT_MAX = 140

export interface NotificationText {
  title: string
  body: string
}

/** One event as the recipient sees it: what happened and a short detail. */
export interface EventLine {
  what: string
  detail: string | null
}

interface Due {
  dueDate: string
  dueTime: string | null
}

/** «30 окт» or «30 окт, 15:00»; a date outside the current year (Moscow) has its year: «30 окт 2027, 15:00». */
export function formatDue(due: Due, now: Date = new Date()): string {
  const [year, month, day] = due.dueDate.split('-')
  const withYear = isOtherYear(due.dueDate, now) ? ` ${year}` : ''
  return `${Number(day)} ${MONTHS[Number(month) - 1]}${withYear}${due.dueTime ? `, ${due.dueTime}` : ''}`
}

const asDue = (value: unknown): Due | null => {
  const due = value as Partial<Due> | null | undefined
  return typeof due?.dueDate === 'string' ? { dueDate: due.dueDate, dueTime: due.dueTime ?? null } : null
}

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null)

export interface DescribeInput {
  type: string
  payload: Record<string, unknown>
  task: Pick<Task, 'parentId' | 'responsibleId' | 'responsibleIds' | 'coexecutorIds' | 'dueDate' | 'dueTime'>
  recipientId: string
  /** «Имя Фамилия» for a user id. */
  name: (userId: unknown) => string
}

export function describeEvent({ type, payload, task, recipientId, name }: DescribeInput): EventLine {
  const due = `срок ${formatDue(task)}`
  const created = task.parentId ? 'Новая подзадача' : 'Новая задача'
  switch (type) {
    case 'task_submitted':
      return { what: 'Результат сдан на проверку', detail: text(payload.resultComment) }
    case 'task_returned':
      return { what: 'Результат вернули в работу', detail: text(payload.comment) }
    case 'task_started':
      return { what: 'Задача принята в работу', detail: text(payload.comment) }
    case 'task_created':
      if (responsibleIdsOf(task).includes(recipientId)) return { what: created, detail: due }
      if (task.coexecutorIds.includes(recipientId)) return { what: 'Вас добавили соисполнителем', detail: due }
      return { what: created, detail: `ответственный ${name(task.responsibleId)}, ${due}` }
    case 'coexecutors_changed':
      return ((payload.added as string[] | undefined) ?? []).includes(recipientId)
        ? { what: 'Вас добавили соисполнителем', detail: due }
        : { what: 'Изменены соисполнители', detail: null }
    case 'observers_changed':
      return { what: ((payload.added as string[] | undefined) ?? []).includes(recipientId) ? 'Вас добавили наблюдателем' : 'Изменены наблюдатели', detail: null }
    case 'task_updated': {
      const changes = (payload.changes ?? {}) as Record<string, { from: unknown; to: unknown }>
      if (changes.responsibleIds && Array.isArray(changes.responsibleIds.to)) {
        return { what: changes.responsibleIds.to.includes(recipientId) ? 'Вы назначены ответственным' : 'Изменён состав ответственных', detail: due }
      }
      if (changes.audience) return { what: 'Изменена аудитория задачи', detail: null }
      if (changes.responsibleId) {
        if (recipientId === changes.responsibleId.to) return { what: 'Задачу передали вам', detail: due }
        return { what: 'Задачу передали другому', detail: `ответственный ${name(changes.responsibleId.to)}` }
      }
      const priority = PRIORITY_LABELS[changes.priority?.to as Priority] ?? '—'
      return { what: 'Изменён приоритет', detail: `приоритет: ${priority.toLowerCase()}` }
    }
    case 'due_changed': {
      const from = asDue(payload.from)
      const to = asDue(payload.to) ?? task
      return { what: 'Перенесён срок', detail: from ? `срок ${formatDue(from)} → ${formatDue(to)}` : `срок ${formatDue(to)}` }
    }
    case 'hot_set':
      return { what: 'Задача горит', detail: 'приоритет «Горит»' }
    case 'task_completed':
    case 'task_cancelled': {
      const done = type === 'task_completed'
      const parentTitle = text((payload.byParent as { title?: unknown } | undefined)?.title)
      // A subtask closed together with its parent.
      if (parentTitle) {
        return { what: done ? 'Подзадача завершена' : 'Подзадача отменена', detail: `вместе с основной задачей «${parentTitle}»` }
      }
      return { what: done ? (payload.from === 'review' ? 'Результат принят' : 'Задача завершена') : 'Задача отменена', detail: text(payload.comment) }
    }
    case 'task_reopened':
      return { what: 'Задачу вернули в работу', detail: text(payload.comment) }
    case 'task_declined':
      return { what: 'Отказ от задачи', detail: text(payload.comment) }
    case 'due_change_requested': {
      const to = asDue(payload.to)
      const reason = text(payload.reason)
      return { what: 'Просят перенести срок', detail: [to ? `на ${formatDue(to)}` : null, reason].filter(Boolean).join(': ') || null }
    }
    case 'due_change_decided':
      return payload.approved === true
        ? { what: 'Перенос срока согласован', detail: `новый ${due}` }
        : { what: 'Перенос срока отклонён', detail: text(payload.comment) }
    case 'due_reminder':
      if (payload.workdays === 5) return { what: 'Срок через неделю', detail: due }
      return { what: payload.tomorrow === true ? 'Срок завтра' : 'Скоро срок', detail: due }
    case 'task_overdue': {
      const was = `срок был ${formatDue(asDue(payload) ?? task)}`
      if (responsibleIdsOf(task).includes(recipientId)) return { what: 'Срок прошёл', detail: was }
      return { what: 'Просрочена задача', detail: `ответственный ${name(task.responsibleId)}, ${was}` }
    }
    default:
      return { what: 'Изменения в задаче', detail: null }
  }
}

/**
 * Title «what · actor», body «Задача» · details. Several events of one change for the same person
 * (a new task that is also hot) become one notification: the first event's title, every detail.
 */
export function composeText(lines: EventLine[], taskTitle: string, actorName: string | null): NotificationText {
  const what = lines[0]?.what ?? 'Изменения в задаче'
  const details = [...new Set(lines.map((line) => line.detail).filter((detail): detail is string => detail !== null))]
  return {
    title: actorName ? `${what} · ${actorName}` : what,
    body: [`«${taskTitle}»`, ...details].join(' · '),
  }
}

export function excerpt(body: string): string {
  const flat = body.replace(/\s+/g, ' ').trim()
  return flat.length > EXCERPT_MAX ? `${flat.slice(0, EXCERPT_MAX - 1)}…` : flat
}

/** «Напомнить»: who nudges and about which task. */
export function pingText(actorName: string, taskTitle: string): NotificationText {
  return { title: `Напоминание · ${actorName}`, body: `«${taskTitle}»` }
}

/** @mention: who wrote, where («Общий чат» or the task) and the start of the message. */
export function mentionText(actorName: string, taskTitle: string | null, body: string, chatTitle: string | null = null): NotificationText {
  const place = taskTitle !== null ? `«${taskTitle}»` : chatTitle !== null ? `«${chatTitle}»` : 'Общий чат'
  return { title: `Упоминание · ${actorName}`, body: `${place}: ${excerpt(body) || 'Файл'}` }
}

/** A message in a group («Название · Автор») or a direct chat («Автор»); only files = «Файл». */
export function chatMessageText(actorName: string, groupTitle: string | null, body: string): NotificationText {
  return { title: groupTitle === null ? actorName : `${groupTitle} · ${actorName}`, body: excerpt(body) || 'Файл' }
}

/** «2 новых сообщения», «5 новых сообщений», «21 новое сообщение». */
export function newMessagesText(count: number): string {
  const last = count % 10
  const tens = count % 100
  if (last === 1 && tens !== 11) return `${count} новое сообщение`
  if (last >= 2 && last <= 4 && (tens < 12 || tens > 14)) return `${count} новых сообщения`
  return `${count} новых сообщений`
}

const withComment = (base: string, comment: string | null | undefined) => (comment?.trim() ? `${base} · ${excerpt(comment)}` : base)

/** To the holder task's author: someone asks to take the responsible's «Горит». */
export function hotRequestText(p: {
  askerName: string
  askingTitle: string
  responsibleName: string
  holderTitle: string
  comment?: string | null
}): NotificationText {
  return {
    title: `Просят «Горит» · ${p.askerName}`,
    body: withComment(
      `«${p.askingTitle}» (исполнитель ${p.responsibleName}) — с вашей «${p.holderTitle}» флаг снимется`,
      p.comment,
    ),
  }
}

/** To the one who asked: the holder task's author gave way or kept their own. */
export function hotDecisionText(p: { deciderName: string; askingTitle: string; approved: boolean; comment?: string | null }): NotificationText {
  return {
    title: `${p.approved ? 'Уступили «Горит»' : 'Оставили свою «Горит»'} · ${p.deciderName}`,
    body: withComment(
      p.approved ? `«${p.askingTitle}» теперь горит` : `«${p.askingTitle}» получила приоритет «Высокий»`,
      p.comment,
    ),
  }
}
