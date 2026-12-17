import {
  responsibleIdsOf, canCreateTaskReminder, CreateTaskReminderInput, UpdateTaskReminderInput, CancelTaskReminderInput, TaskReminderListQuery,
  type Actor, type Task, type TaskReminderDto, type TaskReminderForTask, type TaskRemindersPage,
} from '@task-manager/shared/model'
import { and, asc, eq, sql } from 'drizzle-orm'
import type { Db } from '../../db/client'
import { taskReminders, tasks, type TaskReminder } from '../../db/schema'
import { apiError } from '../../http/errors'
import { recordMcpExecution } from '../../mcp/execution'
import { currentActor } from '../admin/guards'
import { lockStructure } from '../org/locks'
import { loadOrg } from '../org/org'
import { tasksByIds } from '../tasks/archive'
import { isUuid, loadBareTasks, lockTaskFamily, type Conn } from '../tasks/repository'
import { publishRemindersChanged } from './lifecycle'

const missing = () => apiError(404, 'not_found', { message: 'Напоминание или задача не найдены' })
const conflict = (message = 'Напоминание изменилось. Обновите данные и повторите действие') => apiError(409, 'conflict', { message })
const dto = (row: TaskReminder): TaskReminderDto => ({ id: row.id, taskId: row.taskId, remindAt: row.remindAt.toISOString(), comment: row.comment, state: row.state, updatedAt: row.updatedAt.toISOString() })
const member = (actor: Actor, task: Task) => responsibleIdsOf(task).includes(actor.id) || task.coexecutorIds.includes(actor.id)

export class TaskReminderService {
  constructor(private readonly db: Db, private readonly now: () => Date = () => new Date()) {}

  async getForTask(actor: Actor, taskId: string): Promise<TaskReminderForTask> {
    return this.transaction(actor, async (tx, fresh) => {
      const task = await this.task(tx, fresh, taskId, false)
      const canCreate = canCreateTaskReminder(fresh, task)
      if (!member(fresh, task)) return { reminder: null, canCreate: false }
      const [row] = await tx.select().from(taskReminders).where(and(eq(taskReminders.taskId, taskId), eq(taskReminders.userId, fresh.id), eq(taskReminders.state, 'pending')))
      return { reminder: row ? dto(row) : null, canCreate }
    })
  }

  async getOwned(actor: Actor, id: string): Promise<TaskReminderDto> {
    return this.transaction(actor, async (tx, fresh) => {
      const row = await this.owned(tx, fresh, id)
      await this.task(tx, fresh, row.taskId, false)
      return dto(row)
    })
  }

  async list(actor: Actor, input: TaskReminderListQuery = {}): Promise<TaskRemindersPage> {
    const query = TaskReminderListQuery.parse(input)
    return this.transaction(actor, async (tx, fresh) => {
      if (query.taskId) await this.task(tx, fresh, query.taskId, false)
      const [at, id] = query.cursor?.split('|') ?? []
      // An executor always sees this task through their own participation, independently of managerial scope.
      const stillParticipates = sql`EXISTS (SELECT 1 FROM tasks t WHERE t.id = ${taskReminders.taskId}
        AND (t.responsible_id = ${fresh.id} OR EXISTS (SELECT 1 FROM task_additional_responsibles r WHERE r.task_id=t.id AND r.user_id=${fresh.id}) OR EXISTS (SELECT 1 FROM task_coexecutors c WHERE c.task_id=t.id AND c.user_id=${fresh.id})))`
      const rows = await tx.select().from(taskReminders).where(and(eq(taskReminders.userId, fresh.id), stillParticipates,
        query.taskId ? eq(taskReminders.taskId, query.taskId) : undefined,
        query.state ? eq(taskReminders.state, query.state) : undefined,
        at && id ? sql`(date_trunc('milliseconds',${taskReminders.remindAt}),${taskReminders.id}) > (${at}::timestamptz,${id}::uuid)` : undefined,
      )).orderBy(asc(taskReminders.remindAt), asc(taskReminders.id)).limit(query.limit + 1)
      const page = rows.slice(0, query.limit)
      return { items: page.map(dto), nextCursor: rows.length > query.limit ? `${page.at(-1)!.remindAt.toISOString()}|${page.at(-1)!.id}` : null }
    })
  }

  async create(actor: Actor, taskId: string, input: CreateTaskReminderInput): Promise<TaskReminderDto> {
    const parsed = CreateTaskReminderInput.parse(input)
    const row = await this.transaction(actor, async (tx, fresh) => {
      const task = await this.task(tx, fresh, taskId, true)
      this.allowed(fresh, task)
      this.future(parsed.remindAt)
      const [existing] = await tx.select({ id: taskReminders.id }).from(taskReminders).where(and(eq(taskReminders.taskId, taskId), eq(taskReminders.userId, fresh.id), eq(taskReminders.state, 'pending')))
      if (existing) throw conflict('У вас уже есть активное напоминание по этой задаче. Измените его или отмените')
      const [created] = await tx.insert(taskReminders).values({ taskId, userId: fresh.id, remindAt: new Date(parsed.remindAt), comment: parsed.comment || null }).returning()
      await recordMcpExecution(tx, [taskId])
      return dto(created!)
    })
    publishRemindersChanged([actor.id])
    return row
  }

  async update(actor: Actor, id: string, input: UpdateTaskReminderInput): Promise<TaskReminderDto> {
    const parsed = UpdateTaskReminderInput.parse(input)
    const result = await this.transaction(actor, async (tx, fresh) => {
      const first = await this.owned(tx, fresh, id)
      const task = await this.task(tx, fresh, first.taskId, true)
      this.allowed(fresh, task)
      const row = await this.owned(tx, fresh, id, true)
      this.expected(row, parsed.expectedUpdatedAt)
      this.future(parsed.remindAt ?? row.remindAt.toISOString())
      const [changed] = await tx.update(taskReminders).set({
        ...(parsed.remindAt !== undefined && { remindAt: new Date(parsed.remindAt) }),
        ...(parsed.comment !== undefined && { comment: parsed.comment || null }),
        updatedAt: sql`greatest(clock_timestamp(),${taskReminders.updatedAt} + interval '1 millisecond')`,
      }).where(eq(taskReminders.id, row.id)).returning()
      await recordMcpExecution(tx, [row.taskId])
      return dto(changed!)
    })
    publishRemindersChanged([actor.id])
    return result
  }

  async cancel(actor: Actor, id: string, input: CancelTaskReminderInput): Promise<TaskReminderDto> {
    const parsed = CancelTaskReminderInput.parse(input)
    const result = await this.transaction(actor, async (tx, fresh) => {
      const first = await this.owned(tx, fresh, id)
      await this.task(tx, fresh, first.taskId, true)
      const row = await this.owned(tx, fresh, id, true)
      this.expected(row, parsed.expectedUpdatedAt)
      const [changed] = await tx.update(taskReminders).set({ state: 'cancelled', cancelledReason: 'user', deliveryCancelledAt: this.now(),
        updatedAt: sql`greatest(clock_timestamp(),${taskReminders.updatedAt} + interval '1 millisecond')`,
      }).where(eq(taskReminders.id, row.id)).returning()
      await recordMcpExecution(tx, [row.taskId])
      return dto(changed!)
    })
    publishRemindersChanged([actor.id])
    return result
  }

  private future(at: string): void {
    if (Date.parse(at) <= this.now().getTime()) throw apiError(400, 'validation', { message: 'Выберите дату и время в будущем' })
  }
  private allowed(actor: Actor, task: Task): void {
    if (!canCreateTaskReminder(actor, task)) throw apiError(403, 'forbidden', { message: 'Напоминание доступно только исполнителям новой задачи или задачи в работе' })
  }
  private expected(row: TaskReminder, at: string): void {
    if (row.state !== 'pending') throw conflict('Напоминание уже сработало или отменено. Обновите данные')
    if (row.updatedAt.getTime() !== Date.parse(at)) throw conflict()
  }
  private async owned(tx: Conn, actor: Actor, id: string, lock = false): Promise<TaskReminder> {
    if (!isUuid(id)) throw missing()
    const query = tx.select().from(taskReminders).where(and(eq(taskReminders.id, id), eq(taskReminders.userId, actor.id)))
    const [row] = await (lock ? query.for('update', { noWait: true }) : query)
    if (!row) throw missing()
    return row
  }
  private async task(tx: Conn, actor: Actor, id: string, lock: boolean): Promise<Task> {
    if (!isUuid(id)) throw missing()
    if (lock) await lockTaskFamily(tx, id, { noWait: true })
    const [task] = await loadBareTasks(tx, eq(tasks.id, id))
    if (!task) throw missing()
    if (!member(actor, task)) {
      const visible = await tasksByIds(tx, actor, await loadOrg(tx), [id])
      if (!visible.some(item => item.id === id)) throw missing()
    }
    return task
  }
  private async transaction<T>(actor: Actor, action: (tx: Conn, fresh: Actor) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.db.transaction(async tx => {
          await lockStructure(tx, 'read')
          await tx.execute(sql`set local lock_timeout = '100ms'`)
          return action(tx, await currentActor(tx, actor))
        })
      } catch (error) {
        const pg = error as { code?: string; cause?: { code?: string; constraint?: string }; constraint?: string }
        const code = pg.cause?.code ?? pg.code
        if ((code === '55P03' || code === '40P01') && attempt < 4) { await new Promise(resolve => setTimeout(resolve, 10 * (attempt + 1))); continue }
        if (code === '55P03' || code === '40P01') throw conflict('Задача сейчас изменяется. Повторите действие')
        if ((pg.cause?.constraint ?? pg.constraint) === 'task_reminders_one_pending') throw conflict('У вас уже есть активное напоминание по этой задаче')
        throw error
      }
    }
  }
}
