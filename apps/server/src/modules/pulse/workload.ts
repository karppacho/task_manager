import { loadLevel, taskWeight, type LoadLevel, type Task } from '@task-manager/shared/model'
import { sql } from 'drizzle-orm'
import { taskAdditionalResponsibles, tasks, users } from '../../db/schema'
import { toHhmm } from '../tasks/mapping'
import type { Conn } from '../tasks/repository'

/** A single batch includes active employees with zero open work. Only the workload level
 * leaves the server, even when an assigned task itself is private to another team. */
export async function loadBriefWorkloads(conn: Conn, activeUserIds: readonly string[] | undefined, now: Date): Promise<Record<string, LoadLevel>> {
  if (activeUserIds?.length === 0) return {}
  const subset = activeUserIds ? sql`AND id = ANY(${sql.param([...activeUserIds])}::uuid[])` : sql``
  type Row = Pick<Task, 'priority' | 'dueDate' | 'dueTime'> & { person: string; status: Task['status'] | null }
  const rows = await conn.execute<Row>(sql`
    WITH people AS (SELECT id FROM ${users} WHERE disabled_at IS NULL ${subset}),
    open_tasks AS (SELECT id, responsible_id, status, priority, due_date, due_time FROM ${tasks}
      WHERE status IN ('new','in_progress') AND declined_at IS NULL),
    open_work AS (
      SELECT t.responsible_id AS person, t.status, t.priority, t.due_date, t.due_time
      FROM open_tasks t JOIN people p ON p.id = t.responsible_id
      UNION ALL
      SELECT a.user_id, t.status, t.priority, t.due_date, t.due_time
      FROM open_tasks t JOIN ${taskAdditionalResponsibles} a ON a.task_id = t.id AND a.user_id <> t.responsible_id
      JOIN people p ON p.id = a.user_id
    )
    SELECT p.id AS person, w.status, w.priority, w.due_date::text AS "dueDate", w.due_time::text AS "dueTime"
    FROM people p LEFT JOIN open_work w ON w.person = p.id
  `)
  const scores = new Map<string, number>()
  for (const row of rows.rows) {
    const weight = row.status === null ? 0 : taskWeight({ ...row, status: row.status, dueTime: toHhmm(row.dueTime) }, now)
    scores.set(row.person, (scores.get(row.person) ?? 0) + weight)
  }
  return Object.fromEntries([...scores].map(([id, score]) => [id, loadLevel(score)]))
}
