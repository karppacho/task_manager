// Turns the plan (plan.ts) into rows: the owner and the tree of employees with a session each (cookie tok-<login>, as the
// check stands do), then the tasks with coexecutors, checklists and three chat messages each, and the read markers.
// Rows go in by batches of plain INSERTs, not through the services: ten thousand tasks in seconds, not minutes.
import { randomUUID } from 'node:crypto'
import { asc, sql } from 'drizzle-orm'
import { hashToken, SESSION_TTL_MS } from '../../auth'
import type { Db } from '../../db/client'
import { seedReferenceData } from '../../db/reference-data'
import {
  chatReads,
  checklistItems,
  messages,
  offices,
  sessions,
  taskCoexecutors,
  tasks,
  units,
  userJobTitles,
  users,
  type NewTask,
} from '../../db/schema'
import { UsageError } from './args'
import { DIRECTOR_LOGIN, EMPLOYEE_LOGIN, OWNER_LOGIN, planLoad } from './plan'

/** Offices of the company (the names of the demo company). */
export const OFFICES = ['Офис А', 'Офис Б', 'Склад']

/** The cookie of a person is `tm_session=tok-<login>`: the same token the check stands use. */
export const sessionToken = (login: string): string => `tok-${login}`

export interface SeedOptions {
  tasks: number
  /** Employees besides the owner. */
  people: number
  months: number
  /** The moment the history ends at; now by default. */
  now?: Date
  log?: (line: string) => void
}

export interface SeedSummary {
  users: number
  directors: number
  managers: number
  employees: number
  offices: number
  units: number
  sessions: number
  tasks: number
  openTasks: number
  doneTasks: number
  subtasks: number
  hotTasks: number
  coexecutors: number
  checklistItems: number
  messages: number
  readMarkers: number
  logins: { owner: string; director: string; employee: string }
  /** Time of each step and of the whole seed, in seconds. */
  seconds: { plan: number; insert: number; analyze: number; total: number }
}

async function inChunks<T>(rows: readonly T[], size: number, insert: (chunk: T[]) => Promise<unknown>): Promise<void> {
  for (let from = 0; from < rows.length; from += size) await insert(rows.slice(from, from + size))
}

const elapsed = (from: number, to: number) => Math.round(((to - from) / 1000) * 10) / 10

/**
 * Fills an empty database (after migrate and seed) in one transaction: a failure leaves no people and no tasks behind. The history
 * comes from planLoad and is the same for the same numbers. Tables are analyzed at the end, so the first requests do not
 * run on the planner's guesses about an empty table.
 */
export async function seedLoadData(db: Db, options: SeedOptions): Promise<SeedSummary> {
  const started = performance.now()
  const now = (options.now ?? new Date()).getTime()
  const [someone] = await db.select({ id: users.id }).from(users).limit(1)
  if (someone) {
    throw new UsageError('В базе уже есть сотрудники: посев — только на чистую базу. Создайте её заново (команды — docs/load-testing.md).')
  }
  // Departments and notification defaults, as `db:seed` does (idempotent; the departments only in a database without people).
  await seedReferenceData(db)
  const unitRows = await db.select({ id: units.id, name: units.name }).from(units).orderBy(asc(units.sort), asc(units.name))

  const plan = planLoad({
    people: options.people,
    units: unitRows.map((unit) => unit.name),
    offices: OFFICES,
    tasks: options.tasks,
    months: options.months,
    now,
  })
  const { company } = plan
  const planned = performance.now()
  options.log?.(`План готов: ${company.people.length} человек, ${plan.tasks.length} задач, ${plan.reads.length} отметок о прочтении`)

  const userIds = company.people.map(() => randomUUID())
  const taskIds = plan.tasks.map(() => randomUUID())
  const unitId = new Map(unitRows.map((unit) => [unit.name, unit.id]))
  const officeIds = new Map<string, string>()
  const date = (at: number | null) => (at === null ? null : new Date(at))

  const taskRows = plan.tasks.map(
    (task, i): NewTask => ({
      id: taskIds[i]!,
      parentId: task.parent === null ? null : taskIds[task.parent]!,
      title: task.title,
      description: task.description,
      authorId: userIds[task.author]!,
      responsibleId: userIds[task.responsible]!,
      status: task.status,
      priority: task.priority,
      dueDate: task.dueDate,
      dueTime: task.dueTime,
      cancelled: task.cancelled,
      createdAt: new Date(task.createdAt),
      updatedAt: new Date(task.updatedAt),
      completedAt: date(task.completedAt),
      seenAt: date(task.seenAt),
      startedAt: date(task.startedAt),
    }),
  )
  const coexecutorRows = plan.tasks.flatMap((task, i) =>
    task.coexecutors.map((person) => ({ taskId: taskIds[i]!, userId: userIds[person]!, addedAt: new Date(task.createdAt) })),
  )
  const checklistRows = plan.tasks.flatMap((task, i) =>
    task.checklist.map((item, sort) => ({ taskId: taskIds[i]!, text: item.text, done: item.done, sort: sort + 1, createdAt: new Date(task.createdAt) })),
  )
  const messageRows = plan.tasks.flatMap((task, i) =>
    task.messages.map((message) => ({
      taskId: taskIds[i]!,
      authorId: userIds[message.author]!,
      body: message.body,
      createdAt: new Date(message.at),
    })),
  )
  const readRows = plan.reads.map((read) => ({ userId: userIds[read.person]!, chatKey: taskIds[read.task]!, lastReadAt: new Date(read.at) }))

  await db.transaction(async (tx) => {
    for (const [sort, name] of OFFICES.entries()) {
      const [made] = await tx.insert(offices).values({ name, sort }).returning({ id: offices.id })
      officeIds.set(name, made!.id)
    }

    // The owner first, then each level: a manager is in the table before the people under them.
    await tx.insert(users).values(
      company.people.map((person, i) => ({
        id: userIds[i]!,
        login: person.login,
        firstName: person.firstName,
        lastName: person.lastName,
        role: person.level === 0 ? ('owner' as const) : ('member' as const),
        isAdmin: person.level === 0,
        managerId: person.manager === null ? null : userIds[person.manager]!,
        jobTitle: person.jobTitle,
        unitId: person.unit === null ? null : (unitId.get(person.unit) ?? null),
        officeId: person.office === null ? null : (officeIds.get(person.office) ?? null),
        phone: null,
        email: `${person.login}@load.example`,
        lastLoginAt: new Date(now - ((i * 37) % 72) * 3_600_000),
      })),
    )
    await tx.insert(userJobTitles).values(company.people.map((person, i) => ({ userId: userIds[i]!, title: person.jobTitle, changedBy: null })))
    const expiresAt = new Date(now + SESSION_TTL_MS)
    await tx
      .insert(sessions)
      .values(company.people.map((person, i) => ({ userId: userIds[i]!, tokenHash: hashToken(sessionToken(person.login)), expiresAt })))

    // A parent comes before its subtasks in the list, so a batch never holds a subtask whose parent is not in yet.
    await inChunks(taskRows, 500, (chunk) => tx.insert(tasks).values(chunk))
    await inChunks(coexecutorRows, 5000, (chunk) => tx.insert(taskCoexecutors).values(chunk))
    await inChunks(checklistRows, 3000, (chunk) => tx.insert(checklistItems).values(chunk))
    await inChunks(messageRows, 2000, (chunk) => tx.insert(messages).values(chunk))
    await inChunks(readRows, 5000, (chunk) => tx.insert(chatReads).values(chunk))
  })
  const inserted = performance.now()
  options.log?.('Строки записаны, считаю статистику таблиц')

  await db.execute(sql`analyze`)
  const finished = performance.now()

  const levels = company.byLevel.map((list) => list.length)
  return {
    users: company.people.length,
    directors: levels[1]!,
    managers: levels[2]!,
    employees: levels[3]!,
    offices: OFFICES.length,
    units: unitRows.length,
    sessions: company.people.length,
    tasks: taskRows.length,
    openTasks: plan.tasks.filter((task) => task.status !== 'done').length,
    doneTasks: plan.tasks.filter((task) => task.status === 'done').length,
    subtasks: plan.tasks.filter((task) => task.parent !== null).length,
    hotTasks: plan.tasks.filter((task) => task.priority === 'hot' && task.status !== 'done').length,
    coexecutors: coexecutorRows.length,
    checklistItems: checklistRows.length,
    messages: messageRows.length,
    readMarkers: readRows.length,
    logins: { owner: OWNER_LOGIN, director: DIRECTOR_LOGIN, employee: EMPLOYEE_LOGIN },
    seconds: {
      plan: elapsed(started, planned),
      insert: elapsed(planned, inserted),
      analyze: elapsed(inserted, finished),
      total: elapsed(started, finished),
    },
  }
}
