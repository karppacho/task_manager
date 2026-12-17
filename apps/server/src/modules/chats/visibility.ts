import { type Actor, type Org, type Task } from '@task-manager/shared/model'
import { inArray, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { tasks } from '../../db/schema'
import { keepVisible, loadBareTasks, type Conn } from '../tasks/repository'

/** Visibility of a referenced task depends on its whole family, just as it does in the task list. */
export async function visibleChatTasks(conn: Conn, actor: Actor, ids: string[], org: Org): Promise<Map<string, Task>> {
  if (!ids.length) return new Map()
  const p = alias(tasks, 'chat_task')
  const roots = conn.select({ id: sql<string>`coalesce(${p.parentId}, ${p.id})` }).from(p)
    .where(sql`${p.id} = ANY(${sql.param(ids)}::uuid[])`)
  const family = await loadBareTasks(conn, or(inArray(tasks.id, roots), inArray(tasks.parentId, roots)))
  return new Map(keepVisible(actor, family, org, false).map(task => [task.id, task]))
}
