import { canSee, responsibleIdsOf, visibleAuthorId, type ManagerSummaryPayload, type Org, type Task } from '@task-manager/shared/model'
import { inArray, or, sql, type SQL } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { taskEvents, tasks } from '../../db/schema'
import { nameMap } from '../rating/service'
import { loadActors } from '../rights/actor'
import { contextFrom, loadBareTasks, type Conn } from '../tasks/repository'
import type { ManagerSummaryWindow } from './periods'

const batchSize = 100

function within(at: SQL, window: ManagerSummaryWindow) {
  const lower = window.period === 'week' ? sql`>` : sql`>=`
  const upper = window.endExclusive ? sql`<` : sql`<=`
  return sql`${at} ${lower} ${window.start.toISOString()}::timestamptz AND ${at} ${upper} ${window.end.toISOString()}::timestamptz`
}

// Reassignment resets the task to new even when old records have no separate reopen event.
const invalidatesCompletion = sql`(e.type IN ('task_reopened','task_returned','task_started','task_submitted','task_cancelled')
  OR (e.type='task_updated' AND (e.payload->'changes') ?| ARRAY['responsibleIds','responsibleId']))`

type Candidate = { id: string; event_id: string | null; at: string }

/** Only the completion still standing at the cut. Keep the database's microseconds for subsequent comparisons. */
async function candidates(conn: Conn, window: ManagerSummaryWindow) {
  const upper = window.endExclusive ? sql`<` : sql`<=`
  const result = await conn.execute<Candidate>(sql`
    WITH closed AS (
      SELECT DISTINCT ON (e.task_id) e.task_id AS id, e.id AS event_id, e.at
      FROM ${taskEvents} e WHERE e.type='task_completed' AND ${within(sql`e.at`, window)}
      ORDER BY e.task_id, e.at DESC, e.id DESC
    ), possible AS (
      SELECT * FROM closed
      UNION ALL
      SELECT t.id, NULL::uuid, t.completed_at FROM ${tasks} t
      WHERE t.status='done' AND NOT t.cancelled AND ${within(sql`t.completed_at`, window)}
        AND NOT EXISTS (SELECT 1 FROM ${taskEvents} e WHERE e.task_id=t.id AND e.type IN ('task_completed','task_cancelled'))
    )
    SELECT c.id, c.event_id, c.at::text AS at FROM possible c
    WHERE NOT EXISTS (SELECT 1 FROM ${taskEvents} e WHERE e.task_id=c.id
      AND (e.at, e.id) > (c.at, coalesce(c.event_id,'00000000-0000-0000-0000-000000000000'::uuid))
      AND e.at ${upper} ${window.end.toISOString()}::timestamptz AND ${invalidatesCompletion})
    ORDER BY c.at DESC, c.id`)
  return result.rows
}

// A private summary must not reinstate a masked author's name, deleted comment text or a hidden related task title.
const movement = {
  task_created: 'Задача поставлена', task_started: 'Взята в работу',
  task_submitted: 'Результат сдан', task_returned: 'Возвращена на доработку',
  task_completed: 'Задача завершена', task_cancelled: 'Задача отменена', task_reopened: 'Открыта повторно',
  due_changed: 'Изменён срок', task_declined: 'Исполнитель отказался от задачи',
  task_updated: 'Изменены ответственные', task_commented: 'Добавлен комментарий',
}

type Fact = {
  id: string
  title: string
  assignees: string | string[] | null
  result: string | null
  history: { at: string; type: keyof typeof movement }[]
}

async function loadFacts(conn: Conn, window: ManagerSummaryWindow, batch: Candidate[]) {
  const afterCut = window.endExclusive ? sql`>=` : sql`>`
  // A single candidate batch joins only the linked submission and the first later changes to title/assignment.
  // A completion without an assignment snapshot uses the first handover's before-image, then the standing team.
  const result = await conn.execute<Fact>(sql`
    WITH closed AS (SELECT * FROM unnest(
      ${sql.param(batch.map(c => c.id))}::uuid[],
      ${sql.param(batch.map(c => c.event_id))}::uuid[],
      ${sql.param(batch.map(c => c.at))}::timestamptz[]) AS c(id,event_id,at))
    SELECT c.id,
      coalesce((SELECT e.payload#>>'{changes,title,from}' FROM ${taskEvents} e WHERE e.task_id=c.id
        AND e.type='task_updated' AND (e.payload->'changes') ? 'title'
        AND e.at ${afterCut} ${window.end.toISOString()}::timestamptz ORDER BY e.at,e.id LIMIT 1),t.title) AS title,
      coalesce(nullif(f.payload->'responsibleIds','null'::jsonb),nullif(f.payload->'responsibleId','null'::jsonb),
        nullif(s.payload->'responsibleIds','null'::jsonb),nullif(s.payload->'responsibleId','null'::jsonb),
        (SELECT coalesce(e.payload#>'{changes,responsibleIds,from}',e.payload#>'{changes,responsibleId,from}')
         FROM ${taskEvents} e WHERE e.task_id=c.id AND e.type='task_updated'
           AND (e.at,e.id) > (c.at,coalesce(c.event_id,'00000000-0000-0000-0000-000000000000'::uuid))
           AND (e.payload->'changes') ?| ARRAY['responsibleIds','responsibleId'] ORDER BY e.at,e.id LIMIT 1)) AS assignees,
      CASE WHEN f.payload ? 'resultComment' THEN f.payload->>'resultComment'
           WHEN s.payload ? 'resultComment' THEN s.payload->>'resultComment'
           WHEN t.status='done' AND NOT t.cancelled AND ${within(sql`t.completed_at`, window)}
             AND (t.last_submitted_at IS NULL OR t.last_submitted_at<=c.at) AND NOT EXISTS (
             SELECT 1 FROM ${taskEvents} e WHERE e.task_id=c.id
               AND (e.at,e.id) > (c.at,coalesce(c.event_id,'00000000-0000-0000-0000-000000000000'::uuid))
               AND (${invalidatesCompletion} OR e.type='task_completed'))
           THEN t.result_comment END AS result,
      ARRAY(SELECT jsonb_build_object('at',recent.at,'type',recent.type) FROM (
        SELECT e.at,e.id,e.type FROM ${taskEvents} e
        WHERE e.task_id=c.id AND ${within(sql`e.at`,window)} AND e.at<=c.at
          AND (c.event_id IS NULL OR (e.at,e.id)<=(c.at,c.event_id))
          AND e.type=ANY(${sql.param(Object.keys(movement))}::text[])
          AND (e.type <> 'task_updated' OR (e.payload->'changes') ?| ARRAY['responsibleIds','responsibleId'])
          AND (e.type <> 'task_submitted' OR e.payload->>'reviewRequired' IS DISTINCT FROM 'false')
        ORDER BY e.at DESC,e.id DESC LIMIT 6
      ) recent ORDER BY recent.at,recent.id) AS history
    FROM closed c JOIN ${tasks} t ON t.id=c.id
    LEFT JOIN ${taskEvents} f ON f.id=c.event_id
    LEFT JOIN ${taskEvents} s ON s.task_id=c.id AND s.type='task_submitted' AND s.at<=c.at
      AND s.id::text=f.payload->>'submissionEventId'`)
  return new Map(result.rows.map(fact => [fact.id, fact]))
}

async function loadFamilies(conn: Conn, ids: string[]) {
  const candidate = alias(tasks, 'candidate')
  const roots = conn.select({ id: sql<string>`coalesce(${candidate.parentId},${candidate.id})` }).from(candidate).where(inArray(candidate.id, ids))
  const family = await loadBareTasks(conn, or(inArray(tasks.id, roots), inArray(tasks.parentId, roots)))
  const byId = new Map(family.map(task => [task.id, task]))
  const children = new Map<string, Task[]>()
  for (const task of family) {
    if (!task.parentId) continue
    const siblings = children.get(task.parentId) ?? []
    siblings.push(task)
    children.set(task.parentId, siblings)
  }
  return { byId, children }
}

/** The scheduler holds the structure lock while reading the tree and its task history. */
export async function buildManagerSummaries(conn: Conn, org: Org, window: ManagerSummaryWindow): Promise<Map<string, ManagerSummaryPayload>> {
  const names = await nameMap(conn)
  const recipients = [...names.keys()].filter(id => org.isActive(id) && (id === org.ownerId || org.reportsOf(id).some(org.isActive)))
  const actors = await loadActors(conn, recipients)
  const reports = new Map<string, ManagerSummaryPayload>()
  const { period, from, to, scheduledAt } = window
  for (const id of actors.keys()) reports.set(id, { period, from, to, scheduledAt: scheduledAt.toISOString(), tasks: [] })
  if (!reports.size) return reports

  const closed = await candidates(conn, window)
  for (let offset = 0; offset < closed.length; offset += batchSize) {
    const batch = closed.slice(offset, offset + batchSize)
    const facts = await loadFacts(conn, window, batch)
    const { byId, children } = await loadFamilies(conn, batch.map(row => row.id))
    for (const { id, at } of batch) {
      const task = byId.get(id)
      const fact = facts.get(id)
      if (!task || !fact) continue
      const snapshot = fact.assignees
      const ids = Array.isArray(snapshot) ? snapshot : typeof snapshot === 'string' ? [snapshot] : responsibleIdsOf(task)
      const assignees = [...new Set(ids)].filter(id => names.has(id)).map(id => ({ id, name: names.get(id)! }))
      const receivers = new Set<string>()
      for (const { id } of assignees) {
        const manager = org.managerOf(id)
        if (manager && org.isActive(id)) receivers.add(manager)
      }
      const personal = assignees.some(person => org.isBelow(person.id, task.authorId))
      if (personal) receivers.add(task.authorId)
      const ctx = contextFrom(task, byId, children.get(id) ?? [], org)
      const events = fact.history.map(event => ({ at: new Date(event.at).toISOString(), text: movement[event.type] }))
      for (const recipient of receivers) {
        const actor = actors.get(recipient)
        if (!actor || !canSee(actor, task, ctx)) continue
        const authorId = visibleAuthorId(task, recipient, org)
        reports.get(recipient)!.tasks.push({
          taskId: id, title: fact.title, assignees, authorName: names.get(authorId) ?? 'Сотрудник',
          personal: personal && task.authorId === recipient, completedAt: new Date(at).toISOString(),
          result: fact.result?.trim() || null, events,
        })
      }
    }
  }
  return reports
}
