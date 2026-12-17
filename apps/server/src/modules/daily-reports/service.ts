import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {
  type Actor, type DailyReportDay, type DailyReportOwnItemInput, type DailyReportsResponse,
  type DailyReportTaskRef, type Org, type SaveDailyReportInput, moscowParts,
} from '@task-manager/shared/model'
import { and, asc, desc, eq, exists, gt, gte, inArray, isNull, lt, lte, or, sql } from 'drizzle-orm'
import type { Db } from '../../db/client'
import { dailyReportDays, dailyReportOwnItems, taskCoexecutors, taskEvents, tasks } from '../../db/schema'
import { apiError } from '../../http/errors'
import { visibleChatTasks } from '../chats/visibility'
import type { Notifier } from '../notifications/dispatcher'
import { lockStructure } from '../org/locks'
import { loadOrg } from '../org/org'
import { ratingEventAssignments } from '../rating/calc'
import { assignedTo, type Conn } from '../tasks/repository'
import { TaskService } from '../tasks/service'
import { publishDailyReportsChanged } from './scheduler'

type Day = typeof dailyReportDays.$inferSelect
type OwnItem = typeof dailyReportOwnItems.$inferSelect

const DAY_MS = 86_400_000
const OPEN_EVENTS = ['task_created', 'task_started', 'task_reopened', 'task_returned']
const CLOSED_EVENTS = ['task_submitted', 'task_completed', 'task_cancelled', 'task_declined']

type Membership = { at: Date; before?: boolean; after: boolean }
type Participation = { responsible: Membership[]; coexecutor: Membership[] }

function participatedDuringDay(changes: Membership[], start: Date, end: Date, current: boolean): boolean {
  if (changes.some(change => change.at >= start && change.at < end && change.after)) return true
  const first = changes.find(change => change.at >= start)
  if (first?.at.getTime() === start.getTime()) return false
  const previous = changes.filter(change => change.at < start).at(-1)
  return first?.before ?? (previous?.after === true || current)
}

/** Use dated lifecycle and participation evidence only for the employee's currently accessible work. */
async function candidateTasks(tx: Conn, userId: string, date: string, taskIds?: string[]) {
  const start = new Date(`${date}T00:00:00+03:00`)
  const end = new Date(start.getTime() + DAY_MS)
  const assignedAgain = and(eq(taskEvents.type, 'task_updated'), sql`${taskEvents.payload}->'changes' ? 'responsibleIds'`)
  const opens = or(inArray(taskEvents.type, OPEN_EVENTS), assignedAgain)
  const lifecycleEvent = or(opens, inArray(taskEvents.type, CLOSED_EVENTS))
  // A legacy row can have a dated completion after its last recorded (open) event.
  const closedSinceEvent = or(and(lt(tasks.completedAt, start), gt(tasks.completedAt, taskEvents.at)),
    and(lt(tasks.lastSubmittedAt, start), gt(tasks.lastSubmittedAt, taskEvents.at)))
  const openBefore = tx.select({ open: sql<boolean>`(${opens}) and not coalesce((${closedSinceEvent}), false)` })
    .from(taskEvents).where(and(eq(taskEvents.taskId, tasks.id), lifecycleEvent, lt(taskEvents.at, start)))
    .orderBy(desc(taskEvents.at), desc(taskEvents.id)).limit(1)
  const activityThatDay = tx.select({ id: taskEvents.id }).from(taskEvents)
    .where(and(eq(taskEvents.taskId, tasks.id), gte(taskEvents.at, start), lt(taskEvents.at, end),
      or(inArray(taskEvents.type, [...OPEN_EVENTS, 'task_submitted', 'task_completed']), assignedAgain)))
  // Older tasks may have only current state and timestamps, without the corresponding event history.
  const openBeforeWithoutHistory = or(gte(tasks.lastSubmittedAt, start), and(isNull(tasks.lastSubmittedAt),
    or(inArray(tasks.status, ['new', 'in_progress']), gte(tasks.completedAt, start))))
  const responsible = assignedTo(tx, tasks, [userId])
  const coexecutor = exists(tx.select({ id: taskCoexecutors.taskId }).from(taskCoexecutors)
    .where(and(eq(taskCoexecutors.taskId, tasks.id), eq(taskCoexecutors.userId, userId))))

  const candidates = await tx.select({ id: tasks.id, title: tasks.title, createdAt: tasks.createdAt,
    responsible: sql<boolean>`${responsible}`, coexecutor: sql<boolean>`${coexecutor}` }).from(tasks)
    .where(and(taskIds ? inArray(tasks.id, taskIds) : undefined, lt(tasks.createdAt, end), eq(tasks.cancelled, false),
      isNull(tasks.declinedAt), or(responsible, coexecutor),
      or(exists(activityThatDay), and(gte(tasks.completedAt, start), lt(tasks.completedAt, end)),
        and(gte(tasks.lastSubmittedAt, start), lt(tasks.lastSubmittedAt, end)),
        sql`coalesce((${openBefore}), (${openBeforeWithoutHistory}))`)))
    .orderBy(asc(tasks.dueDate), asc(tasks.createdAt), asc(tasks.id))
  if (!candidates.length) return candidates

  const history = await tx.select({ taskId: taskEvents.taskId, at: taskEvents.at, type: taskEvents.type, payload: taskEvents.payload })
    .from(taskEvents).where(and(inArray(taskEvents.taskId, candidates.map(task => task.id)),
      inArray(taskEvents.type, ['task_created', 'task_updated', 'coexecutors_changed'])))
    .orderBy(asc(taskEvents.at), asc(taskEvents.id))
  const participation = new Map<string, Participation>()
  for (const { taskId, at, type, payload } of history) {
    const changes = participation.get(taskId) ?? { responsible: [], coexecutor: [] }
    participation.set(taskId, changes)
    if (type === 'task_created') {
      const { assigned } = ratingEventAssignments(payload)
      if (assigned) changes.responsible.push({ at, before: false, after: assigned.includes(userId) })
      if (Array.isArray(payload.coexecutorIds)) {
        changes.coexecutor.push({ at, before: false, after: payload.coexecutorIds.includes(userId) })
      }
    } else if (type === 'task_updated') {
      const { before, after } = ratingEventAssignments(payload)
      if (after) {
        const isResponsible = after.includes(userId)
        changes.responsible.push({ at, before: before?.includes(userId), after: isResponsible })
        // A newly responsible coexecutor is removed from the coexecutor list by the same update.
        if (isResponsible) changes.coexecutor.push({ at, after: false })
      }
    } else if (Array.isArray(payload.added) && payload.added.includes(userId)) {
      changes.coexecutor.push({ at, before: false, after: true })
    } else if (Array.isArray(payload.removed) && payload.removed.includes(userId)) {
      changes.coexecutor.push({ at, before: true, after: false })
    }
  }
  return candidates.filter(({ id, responsible, coexecutor }) => {
    const changes = participation.get(id)
    return !changes || participatedDuringDay(changes.responsible, start, end, responsible)
      || participatedDuringDay(changes.coexecutor, start, end, coexecutor)
  })
}

const ownItemUnchanged = (stored: OwnItem | undefined, input: DailyReportOwnItemInput) =>
  stored?.title === input.title && stored.dueDate === input.dueDate && stored.status === input.status

export async function toDays(
  tx: Conn, rows: Day[], showReminder: boolean, viewer?: { actor: Actor; org: Org },
): Promise<DailyReportDay[]> {
  const submitted = rows.filter(row => row.reportId !== null)
  const ownRows = submitted.length
    ? await tx.select().from(dailyReportOwnItems).where(inArray(dailyReportOwnItems.dayId, submitted.map(row => row.id)))
    : []
  const ownByKey = new Map(ownRows.map(row => [`${row.dayId}:${row.itemId}`, row]))
  const taskIds = new Set(submitted.flatMap(row => row.workedTasks.map(task => task.id)))
  if (viewer) for (const item of ownRows) if (item.taskId) taskIds.add(item.taskId)
  const existing = viewer
    ? await visibleChatTasks(tx, viewer.actor, [...taskIds], viewer.org)
    : new Set((taskIds.size ? await tx.select({ id: tasks.id }).from(tasks).where(inArray(tasks.id, [...taskIds])) : []).map(task => task.id))
  return rows.map(row => ({
    date: row.date,
    reminder: showReminder ? { id: row.id, sentAt: row.remindedAt.toISOString(), shiftEndsAt: row.shiftEndsAt?.toISOString() ?? null } : null,
    report: row.reportId === null ? null : {
      id: row.reportId,
      messageId: row.messageId!,
      version: row.version,
      updatedAt: row.updatedAt!.toISOString(),
      workedTasks: row.workedTasks.filter(task => existing.has(task.id)),
      ownItems: row.ownItemIds.flatMap(id => {
        const item = ownByKey.get(`${row.id}:${id}`)
        if (!item?.taskId || item.title === null || item.dueDate === null || item.status === null) return []
        if (viewer && !existing.has(item.taskId)) return []
        return [{ id, taskId: item.taskId, title: item.title, dueDate: item.dueDate, status: item.status }]
      }),
    },
  }))
}

interface ReportRange {
  from: string
  to: string
  limit: number
  before?: { date: string; inclusive: boolean }
}

export function canReadDailyReports(org: Org, actor: Actor, userId: string): boolean {
  return org.isActive(actor.id) && (actor.id === userId || org.isBelow(userId, actor.id))
}

function submittedDays(tx: Conn, userId: string, range?: ReportRange) {
  const before = range?.before
  const query = tx.select().from(dailyReportDays)
    .where(and(eq(dailyReportDays.userId, userId), gt(dailyReportDays.version, 0),
      range ? gte(dailyReportDays.date, range.from) : undefined,
      range ? lte(dailyReportDays.date, range.to) : undefined,
      before ? (before.inclusive ? lte(dailyReportDays.date, before.date) : lt(dailyReportDays.date, before.date)) : undefined,
    )).orderBy(desc(dailyReportDays.date))
  return range ? query.limit(range.limit) : query
}

/** Read submitted history and keep source task references the viewer can still open. */
export async function loadVisibleDailyReports(
  tx: Conn, org: Org, actor: Actor, userId: string, range: ReportRange,
): Promise<DailyReportDay[]> {
  if (!canReadDailyReports(org, actor, userId)) throw apiError(404, 'not_found')
  return toDays(tx, await submittedDays(tx, userId, range), false, { actor, org })
}

export class DailyReportService {
  private readonly taskService: TaskService

  constructor(private readonly db: Db, notifier?: Notifier) {
    this.taskService = new TaskService(db, notifier)
  }

  async list(actor: Actor): Promise<DailyReportsResponse> {
    return this.db.transaction(async tx => {
      const rows = await tx.select().from(dailyReportDays)
        .where(eq(dailyReportDays.userId, actor.id)).orderBy(desc(dailyReportDays.date))
      const candidates = rows[0] ? await candidateTasks(tx, actor.id, rows[0].date) : []
      return {
        days: await toDays(tx, rows, true),
        candidateTasks: candidates.map(({ id, title, createdAt }) => ({ id, title, createdDate: moscowParts(createdAt).date })),
      }
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' })
  }

  async latest(actor: Actor): Promise<DailyReportDay | null> {
    return this.db.transaction(async tx => {
      const rows = await tx.select().from(dailyReportDays)
        .where(eq(dailyReportDays.userId, actor.id)).orderBy(desc(dailyReportDays.date)).limit(1)
      return (await toDays(tx, rows, true))[0] ?? null
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' })
  }

  async candidates(actor: Actor, date: string): Promise<DailyReportTaskRef[]> {
    return this.db.transaction(async tx => {
      const [day] = await tx.select({ id: dailyReportDays.id }).from(dailyReportDays)
        .where(and(eq(dailyReportDays.userId, actor.id), eq(dailyReportDays.date, date))).limit(1)
      if (!day) throw apiError(404, 'not_found')
      return (await candidateTasks(tx, actor.id, date)).map(({ id, title }) => ({ id, title }))
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' })
  }

  async history(actor: Actor, userId: string): Promise<DailyReportDay[]> {
    return this.db.transaction(async tx => {
      await lockStructure(tx, 'read')
      const org = await loadOrg(tx)
      if (actor.id === userId || !canReadDailyReports(org, actor, userId)) throw apiError(404, 'not_found')
      return toDays(tx, await submittedDays(tx, userId), false, { actor, org })
    })
  }

  async save(actor: Actor, date: string, input: SaveDailyReportInput): Promise<DailyReportDay> {
    const saved = await this.taskService.saveWithDailyReportTasks(actor, async (tx, ownTasks) => {
      const [day] = await tx.select().from(dailyReportDays)
        .where(and(eq(dailyReportDays.userId, actor.id), eq(dailyReportDays.date, date))).for('update')
      if (!day) throw apiError(404, 'not_found', { message: 'Напоминание за этот день ещё не пришло' })
      const ownRows = input.ownItems.length
        ? await tx.select().from(dailyReportOwnItems).where(and(eq(dailyReportOwnItems.dayId, day.id),
          inArray(dailyReportOwnItems.itemId, input.ownItems.map(item => item.id))))
        : []
      const storedItems = new Map(ownRows.map(item => [item.itemId, item]))
      const ownItemIds = input.ownItems.map(item => item.id)
      const identical = day.version > 0
        && isDeepStrictEqual(day.workedTasks.map(task => task.id), input.workedTaskIds)
        && isDeepStrictEqual(day.ownItemIds, ownItemIds)
        && input.ownItems.every(item => ownItemUnchanged(storedItems.get(item.id), item))
      if (identical && input.expectedVersion <= day.version) {
        return { value: (await toDays(tx, [day], true))[0]!, changed: false }
      }
      if (input.expectedVersion !== day.version) {
        throw apiError(409, 'conflict', { details: 'daily_report_version', message: 'Отчёт уже изменился. Откройте свежую версию' })
      }

      const workedTasks = await this.workedTasks(tx, actor.id, date, day.workedTasks, input.workedTaskIds)
      for (const item of input.ownItems) {
        const stored = storedItems.get(item.id)
        if (stored) {
          if (!stored.taskId) throw apiError(409, 'conflict', { message: 'Удалённую задачу нельзя восстановить из отчёта' })
          if (ownItemUnchanged(stored, item)) continue
          if (stored.status === 'completed') {
            throw apiError(409, 'conflict', { message: 'Завершённую задачу нельзя изменить из отчёта' })
          }
          const patch = {
            ...(stored.title !== item.title ? { title: item.title } : {}),
            ...(stored.dueDate !== item.dueDate ? { dueDate: item.dueDate } : {}),
          }
          if (patch.dueDate && patch.dueDate < moscowParts(new Date()).date) {
            throw apiError(400, 'validation', { message: 'Новый срок задачи уже прошёл по московскому времени' })
          }
          await ownTasks.change(stored.taskId, patch, item.status === 'completed')
          await tx.update(dailyReportOwnItems).set({ title: item.title, dueDate: item.dueDate, status: item.status })
            .where(and(eq(dailyReportOwnItems.dayId, day.id), eq(dailyReportOwnItems.itemId, item.id)))
        } else {
          const taskId = await ownTasks.create(item)
          await tx.insert(dailyReportOwnItems).values({
            dayId: day.id, itemId: item.id, taskId, title: item.title, dueDate: item.dueDate, status: item.status,
          })
        }
      }
      const [updated] = await tx.update(dailyReportDays).set({
        reportId: day.reportId ?? randomUUID(),
        messageId: day.messageId ?? randomUUID(),
        version: day.version + 1,
        updatedAt: sql`clock_timestamp()`,
        workedTasks,
        ownItemIds,
      }).where(eq(dailyReportDays.id, day.id)).returning()
      return { value: (await toDays(tx, [updated!], true))[0]!, changed: true }
    })
    if (saved.changed) publishDailyReportsChanged([actor.id])
    return saved.value
  }

  private async workedTasks(tx: Conn, actorId: string, date: string, previous: DailyReportTaskRef[], requested: string[]): Promise<DailyReportTaskRef[]> {
    const refs = new Map(previous.map(task => [task.id, task]))
    const added = requested.filter(id => !refs.has(id))
    if (added.length) {
      // Check eligibility after waiting for any concurrent task/participant mutations to settle.
      await tx.select({ id: tasks.id }).from(tasks).where(inArray(tasks.id, added)).orderBy(asc(tasks.id)).for('share')
      const available = await candidateTasks(tx, actorId, date, added)
      if (available.length !== added.length) {
        throw apiError(409, 'conflict', { message: 'Одна из отмеченных задач больше недоступна. Обновите список' })
      }
      for (const { id, title } of available) refs.set(id, { id, title })
    }
    return requested.map(id => refs.get(id)!)
  }
}
