import { canSeePulse, type Actor, type EmployeeEfficiencyDto } from '@task-manager/shared/model'
import { and, asc, eq, gte, inArray, lte, or } from 'drizzle-orm'
import { taskAdditionalResponsibles, taskEvents, tasks, users } from '../../db/schema'
import { loadOrg } from '../org/org'
import { toHhmm } from '../tasks/mapping'
import type { Conn } from '../tasks/repository'
import { calculateEfficiency, efficiencyBounds } from './efficiency'

const HISTORY = ['task_created', 'task_updated', 'task_submitted', 'task_completed', 'task_returned', 'task_reopened', 'task_cancelled', 'due_changed']

export async function loadEfficiency(conn: Conn, viewer: Actor, now: Date): Promise<EmployeeEfficiencyDto> {
  return conn.transaction(async tx => {
    const org = await loadOrg(tx)
    const directory = await tx.select({ id: users.id }).from(users)
    const visible = directory.map(person => person.id).filter(id => canSeePulse(org, viewer, id))
    if (!visible.length) return calculateEfficiency([], [], visible, now)

    const { start, to } = efficiencyBounds(now)
    const rows = await tx.select({
      id: tasks.id, authorId: tasks.authorId, responsibleId: tasks.responsibleId, status: tasks.status,
      cancelled: tasks.cancelled, declinedAt: tasks.declinedAt, dueDate: tasks.dueDate, dueTime: tasks.dueTime,
    }).from(tasks).where(and(eq(tasks.cancelled, false), or(
      and(eq(tasks.status, 'done'), gte(tasks.completedAt, start)),
      and(inArray(tasks.status, ['new', 'in_progress']), lte(tasks.dueDate, to)),
    )))

    const completed = rows.filter(task => task.status === 'done').map(task => task.id)
    const open = rows.filter(task => task.status !== 'done').map(task => task.id)
    const [events, extra] = await Promise.all([
      completed.length ? tx.select({ id: taskEvents.id, taskId: taskEvents.taskId, type: taskEvents.type, payload: taskEvents.payload, at: taskEvents.at })
        .from(taskEvents).where(and(inArray(taskEvents.taskId, completed), inArray(taskEvents.type, HISTORY)))
        .orderBy(asc(taskEvents.at), asc(taskEvents.id)) : [],
      open.length ? tx.select().from(taskAdditionalResponsibles).where(inArray(taskAdditionalResponsibles.taskId, open)) : [],
    ])
    const additional = new Map<string, string[]>()
    for (const row of extra) {
      const ids = additional.get(row.taskId) ?? []
      ids.push(row.userId)
      additional.set(row.taskId, ids)
    }
    return calculateEfficiency(rows.map(task => ({
      ...task,
      dueTime: toHhmm(task.dueTime),
      responsibleIds: [task.responsibleId, ...additional.get(task.id) ?? []],
    })), events, visible, now)
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' })
}
