import { visibleAuthorId } from '@task-manager/shared/model'
import { inArray } from 'drizzle-orm'
import { tasks, users } from '../../db/schema'
import { loadOrg } from '../org/org'
import type { Conn } from '../tasks/repository'

type Notice = { userId: string; taskId: string | null; payload: Record<string, unknown> }

/** Compose the actor suffix at delivery/read time so changing direction also changes old notices. */
export async function projectNotificationAuthors<T extends Notice>(conn: Conn, rows: T[]): Promise<T[]> {
  const ids = [...new Set(rows.flatMap(row => row.taskId && typeof row.payload.actorId === 'string' ? [row.taskId] : []))]
  if (!ids.length) return rows
  const modern = await conn.select({ id: tasks.id, authorId: tasks.authorId, visibility: tasks.visibility }).from(tasks)
    .where(inArray(tasks.id, ids))
  const byId = new Map(modern.filter(task => task.visibility !== 'legacy').map(task => [task.id, task]))
  if (!byId.size) return rows
  const org = await loadOrg(conn)
  const displayed = rows.map(row => {
    const task = row.taskId ? byId.get(row.taskId) : undefined
    return task && row.payload.actorId === task.authorId ? visibleAuthorId(task, row.userId, org) : undefined
  })
  const names = [...new Set(displayed.filter((id): id is string => !!id))]
  if (!names.length) return rows
  const people = await conn.select({ id: users.id, firstName: users.firstName, lastName: users.lastName }).from(users).where(inArray(users.id, names))
  const labels = new Map(people.map(person => [person.id, `${person.firstName} ${person.lastName}`]))
  return rows.map((row, i) => {
    const id = displayed[i], title = row.payload.title
    if (!id || typeof title !== 'string') return row
    const separator = title.lastIndexOf(' · ')
    if (separator < 0) return row
    return { ...row, payload: { ...row.payload, actorId: id, title: title.slice(0, separator + 3) + (labels.get(id) ?? 'Постановщик') } }
  })
}
