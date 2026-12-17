// CLI: npm run db:seed-demo -w apps/server   — adds a fictional company under the real owner;
//      npm run db:unseed-demo -w apps/server — removes it again (people, their tasks and the offices nobody else sits in).
// For the MVP walk-through (demo mode). Demo people have no password and cannot sign in;
// their logins start with «demo.». Rows go in directly: no notifications, no pushes.
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { moscowParts, type RightsMap } from '@task-manager/shared/model'
import { and, eq, inArray, notInArray, like, or, sql } from 'drizzle-orm'
import { createDb, type Db } from './client'
import { dailyReportDays, divisions, divisionOffices, userDivisions, unitDivisions, dueChangeRequests, offices, taskCoexecutors, taskEvents, tasks, units, userJobTitles, users, type NewTask } from './schema'
import { lockAllUsers } from '../modules/org/locks'
import { assertHeadInvariant } from '../modules/structure/guards'

const PREFIX = 'demo.'
const DEMO_DIVISIONS = ['Демо · Проект Альфа', 'Демо · Проект Бета', 'Демо · Проект Гамма']

// Offices (wave C): places shared by departments. Design and support share two offices, the technical department
// in the warehouse; IT has no office at all. Offices that already exist under these names are reused, and the unseed removes
// the ones nobody sits in any more.
const OFFICE_A = 'Офис А'
const OFFICE_B = 'Офис Б'
const OFFICE_WAREHOUSE = 'Склад'
const OFFICES = [OFFICE_A, OFFICE_B, OFFICE_WAREHOUSE]

/** Personal admin rights of the demo people (logins without the prefix): the HR manager invites, places and edits people. */
const RIGHTS: Record<string, RightsMap> = {
  member19: { invite: true, set_structure: true, edit_profile: true },
}

/** login (without the prefix), first, last, job title, manager login ('' = the owner), unit, office ('' = none). */
const PEOPLE: [string, string, string, string, string, string, string][] = [
  ['member01', 'Анна', 'Демо-01', 'Директор дизайна', '', 'Дизайн', OFFICE_A],
  ['member02', 'Илья', 'Демо-02', 'Директор службы поддержки', '', 'Служба поддержки', OFFICE_A],
  ['member03', 'Дмитрий', 'Демо-03', 'Операционный директор', '', 'Операционное управление', OFFICE_A],
  ['member04', 'Ольга', 'Демо-04', 'Директор по маркетингу', '', 'Маркетинг', OFFICE_B],
  ['member05', 'Павел', 'Демо-05', 'Руководитель группы дизайна', 'member01', 'Дизайн', OFFICE_A],
  ['member06', 'Мария', 'Демо-06', 'Руководитель закупок', 'member01', 'Закупки', OFFICE_A],
  ['member07', 'Артём', 'Демо-07', 'Менеджер дизайна', 'member05', 'Дизайн', OFFICE_B],
  ['member08', 'Ксения', 'Демо-08', 'Менеджер дизайна', 'member05', 'Дизайн', OFFICE_B],
  ['member09', 'Сергей', 'Демо-09', 'Инженер', 'member05', 'Технический отдел', OFFICE_WAREHOUSE],
  ['member10', 'Роман', 'Демо-10', 'Менеджер по закупкам', 'member06', 'Закупки', OFFICE_A],
  ['member11', 'Виктор', 'Демо-11', 'Главный инженер', 'member02', 'Технический отдел', OFFICE_WAREHOUSE],
  ['member12', 'Елена', 'Демо-12', 'Руководитель колл-центра', 'member02', 'Служба поддержки', OFFICE_B],
  ['member13', 'Андрей', 'Демо-13', 'Инженер', 'member11', 'Технический отдел', OFFICE_WAREHOUSE],
  ['member14', 'Денис', 'Демо-14', 'Техник', 'member11', 'Технический отдел', OFFICE_WAREHOUSE],
  ['member15', 'Алина', 'Демо-15', 'Оператор колл-центра', 'member12', 'Служба поддержки', OFFICE_B],
  ['member16', 'Глеб', 'Демо-16', 'Оператор колл-центра', 'member12', 'Служба поддержки', OFFICE_B],
  ['member17', 'Наталья', 'Демо-17', 'Главный бухгалтер', 'member03', 'Бухгалтерия', OFFICE_A],
  ['member18', 'Ирина', 'Демо-18', 'Бухгалтер', 'member17', 'Бухгалтерия', OFFICE_A],
  ['member19', 'Татьяна', 'Демо-19', 'HR-менеджер', 'member03', 'HR', OFFICE_A],
  ['member20', 'Максим', 'Демо-20', 'Системный администратор', 'member03', 'ИТ', ''],
  ['member21', 'Дарья', 'Демо-21', 'SMM и видеограф', 'member04', 'Маркетинг', OFFICE_B],
  ['member22', 'Олег', 'Демо-22', 'Маркетолог', 'member04', 'Маркетинг', OFFICE_B],
]

type Who = string // login without the prefix, or 'owner'
interface DemoTask {
  title: string
  description?: string
  author: Who
  responsible: Who
  coexecutors?: Who[]
  status?: 'new' | 'in_progress' | 'done'
  priority?: 'low' | 'medium' | 'high' | 'hot'
  /** Days from today (negative = in the past). */
  due: number
  dueTime?: string
  declined?: string
  /** Rating scenarios, [days ago, 'HH:MM' Moscow]: the week's table gets lively data. */
  completed?: [number, string]
  seen?: [number, string]
  started?: [number, string]
  /** Done, then sent back this many days ago: the task is open again (−5). */
  reopened?: number
  /** An approved due date move: `due` is the new date, `oldDue` the old one (days from today). */
  move?: { oldDue: number; requested: number; decided: number }
  subtasks?: Omit<DemoTask, 'subtasks'>[]
}

const TASKS: DemoTask[] = [
  { title: 'План оформления каталога на ноябрь', author: 'owner', responsible: 'member01', status: 'in_progress', due: 4, priority: 'high' },
  { title: 'Отчёт по загрузке службы поддержки за октябрь', author: 'owner', responsible: 'member02', due: 2 },
  { title: 'Сократить время обработки заявок', author: 'owner', responsible: 'member11', status: 'in_progress', priority: 'hot', due: 1, coexecutors: ['member13'] },
  { title: 'Бюджет маркетинга на декабрь', author: 'owner', responsible: 'member04', due: -2, status: 'in_progress' },
  { title: 'Проверить договоры с подрядчиками', author: 'member01', responsible: 'member05', due: 3, status: 'in_progress',
    subtasks: [
      { title: 'Договоры за сентябрь', author: 'member05', responsible: 'member07', status: 'done', due: -1 },
      { title: 'Договоры за октябрь', author: 'member05', responsible: 'member08', due: 2 },
    ] },
  { title: 'Подготовить презентацию к показу', author: 'member05', responsible: 'member09', due: 0, dueTime: '18:00' },
  { title: 'Уточнить у клиентов сроки сдачи макетов', author: 'member05', responsible: 'member08', due: 1 },
  { title: 'Сравнить три предложения поставщиков', author: 'member06', responsible: 'member10', status: 'in_progress', due: 2 },
  { title: 'Обновить ПО на рабочих местах', author: 'member11', responsible: 'member13', due: -1, status: 'in_progress' },
  { title: 'Проверить качество видеосвязи', author: 'member11', responsible: 'member14', due: 5 },
  { title: 'Подготовить сценарий ответа на обращения', author: 'member12', responsible: 'member15', due: 2, declined: 'В эти дни на больничном, могу взять с понедельника' },
  { title: 'Отчёт по пропущенным звонкам', author: 'member12', responsible: 'member16', status: 'done', due: -3 },
  { title: 'Сверка с поставщиками оборудования', author: 'member17', responsible: 'member18', status: 'in_progress', due: 3 },
  { title: 'Закрыть авансовые отчёты', author: 'member03', responsible: 'member17', due: -4 },
  { title: 'Найти двух специалистов в службу поддержки', author: 'member02', responsible: 'member19', due: 10, coexecutors: ['member11'] },
  { title: 'Обновить ноутбуки колл-центра', author: 'member03', responsible: 'member20', due: 7 },
  { title: 'Записать видеоинструкцию для сайта', author: 'member04', responsible: 'member21', status: 'in_progress', due: 4, coexecutors: ['member06'] },
  { title: 'Анализ конкурентов по дизайну', author: 'member04', responsible: 'member22', due: 6 },
  // Across branches: a director to a peer director's people.
  { title: 'Подготовить памятку для службы поддержки', author: 'member01', responsible: 'member12', due: 1 },
  { title: 'Статья о работе службы поддержки', author: 'member02', responsible: 'member22', due: 8 },
  { title: 'Проверка документов по закупкам', author: 'member06', responsible: 'member18', due: 2 },
]

// Tasks for the rating demo: «days ago» inside the current Mon–Fri week (earlier days collapse to Monday,
// nothing is dated after now), so the table is lively on any weekday.
const rated = (title: string, author: Who, responsible: Who, rest: Partial<DemoTask> & { due: number }): DemoTask => ({
  title,
  author,
  responsible,
  ...rest,
})
const RATING_TASKS: DemoTask[] = [
  // Done early (+12), on time (+10), late (+3 after the overdue day).
  rated('Согласовать график работ с заказчиком', 'member01', 'member05', { status: 'done', due: 3, completed: [2, '10:20'], seen: [5, '10:00'], started: [5, '11:00'] }),
  rated('Свести отчёт по выручке за неделю', 'member01', 'member05', { status: 'done', due: 3, completed: [1, '15:40'], seen: [4, '09:30'], started: [4, '10:10'] }),
  rated('Подготовить договоры для новых клиентов', 'member05', 'member07', { status: 'done', due: 0, completed: [0, '09:30'], seen: [3, '12:00'], started: [3, '12:30'] }),
  rated('Закрыть акты по готовым макетам', 'member05', 'member07', { status: 'done', due: 0, completed: [1, '17:10'], seen: [3, '12:00'], started: [3, '12:40'] }),
  rated('Перезвонить клиентам с просроченной оплатой', 'member05', 'member08', { status: 'done', due: -3, completed: [0, '09:10'], seen: [6, '10:00'], started: [6, '10:30'] }),
  rated('Проверить принтеры на втором этаже', 'member11', 'member14', { status: 'done', due: 4, completed: [2, '16:00'], seen: [5, '10:00'], started: [5, '10:20'] }),
  rated('Заказать расходные материалы для офиса', 'member11', 'member13', { status: 'done', due: 2, completed: [0, '11:15'], seen: [3, '09:00'], started: [3, '09:20'] }),
  rated('Сверить расходы по проектам', 'member03', 'member17', { status: 'done', due: 2, completed: [1, '12:30'], seen: [3, '09:00'], started: [3, '09:20'] }),
  rated('Смонтировать ролик про акцию', 'member04', 'member21', { status: 'done', due: 1, completed: [0, '10:45'], seen: [3, '09:00'], started: [3, '09:20'] }),
  // Overdue and still open.
  rated('Фотоотчёт с мероприятия', 'member05', 'member08', { status: 'in_progress', due: -4, seen: [6, '10:00'], started: [6, '10:30'] }),
  rated('Обновить прайс на услуги', 'member01', 'member06', { status: 'in_progress', due: -5, seen: [8, '10:00'], started: [8, '10:30'] }),
  // Sent back for rework.
  rated('Собрать отчёт по обращениям за квартал', 'member05', 'member09', { status: 'in_progress', due: 5, reopened: 1, seen: [6, '10:00'], started: [6, '10:30'] }),
  // An approved due move: −2 when asked late, 0 when asked in good time.
  rated('Инвентаризация оборудования', 'member11', 'member13', { status: 'in_progress', due: 6, seen: [5, '10:00'], started: [5, '10:30'], move: { oldDue: 1, requested: 1, decided: 0 } }),
  rated('Сверить остатки по расходным материалам', 'member11', 'member14', { status: 'in_progress', due: 7, seen: [8, '10:00'], started: [8, '10:30'], move: { oldDue: 6, requested: 8, decided: 1 } }),
  // Taken into work late: seen days ago, started only now (−1).
  rated('Оценить предложение поставщика', 'member06', 'member10', { status: 'in_progress', due: 5, seen: [4, '09:30'], started: [0, '09:40'] }),
]
TASKS.push(...RATING_TASKS)

/** Small seeded generator (mulberry32): the made-up history is the same on every run. */
function seeded(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const HISTORY_WEEKS = 8
const HISTORY_TITLES = [
  'Сверка по договорам',
  'Подготовить отчёт',
  'Обзвон клиентов',
  'Проверить документы',
  'Заказать расходники',
  'Согласовать график',
  'Обновить прайс',
  'Разобрать заявки',
]

/**
 * Finished tasks of the last HISTORY_WEEKS weeks for every demo person, with created / started / completed events
 * (some sent back, some with a moved deadline), so the pulse charts have eight weeks to show. Each person is
 * quick or slow on their own scale; nothing is dated after now.
 */
function pulseHistory(input: { owner: string; ids: Map<Who, string>; monday: string; now: number }) {
  const random = seeded(2910)
  const int = (from: number, to: number) => from + Math.floor(random() * (to - from + 1))
  const rows: NewTask[] = []
  const events: (typeof taskEvents.$inferInsert)[] = []
  const minutes = (day: string, offset: number) => new Date(Date.parse(`${day}T00:00:00+03:00`) + offset * 60_000)
  const dayOf = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10)

  for (const [login, , , , manager] of PEOPLE) {
    const responsibleId = input.ids.get(login)!
    const authorId = manager ? input.ids.get(manager)! : input.owner
    const pace = 0.4 + random() * 2.2
    for (let week = HISTORY_WEEKS; week >= 1; week -= 1) {
      for (let k = int(1, 4); k > 0; k -= 1) {
        const day = dayOf(input.monday, -7 * week + int(0, 4))
        const created = int(9 * 60, 17 * 60)
        const started = created + Math.round(int(5, 150) * pace)
        const completed = started + Math.round(int(60, 2400) * pace)
        const dueDate = dayOf(day, int(0, 3))
        const reopened = random() < 0.07
        const moved = random() < 0.1
        const lastCompleted = reopened ? completed + 24 * 60 + int(0, 240) : completed
        if (minutes(day, lastCompleted).getTime() > input.now - 3_600_000) continue

        const id = randomUUID()
        const event = (type: string, actorId: string, offset: number, payload: Record<string, unknown> = {}) =>
          events.push({ taskId: id, type, actorId, payload, at: minutes(day, offset) })
        rows.push({
          id,
          title: HISTORY_TITLES[int(0, HISTORY_TITLES.length - 1)]!,
          authorId,
          responsibleId,
          status: 'done',
          dueDate: moved ? dayOf(dueDate, 2) : dueDate,
          createdAt: minutes(day, created),
          seenAt: minutes(day, started),
          startedAt: minutes(day, started),
          completedAt: minutes(day, lastCompleted),
        })
        event('task_created', authorId, created, { responsibleId })
        event('task_started', responsibleId, started, { from: 'new', to: 'in_progress' })
        if (moved) {
          event('due_changed', authorId, created + 30, { from: { dueDate, dueTime: null }, to: { dueDate: dayOf(dueDate, 2), dueTime: null } })
        }
        event('task_completed', responsibleId, completed, { from: 'in_progress', to: 'done' })
        if (reopened) {
          event('task_reopened', authorId, completed + 60, { from: 'done', to: 'in_progress' })
          event('task_completed', responsibleId, lastCompleted, { from: 'in_progress', to: 'done' })
        }
      }
    }
  }
  return { tasks: rows, events }
}

const today = () => moscowParts(new Date()).date
const shift = (days: number) => new Date(Date.parse(`${today()}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10)

export async function seed(db: Db): Promise<void> {
  await db.transaction(async (tx) => {
    await lockAllUsers(tx)
    const [owner] = await tx.select().from(users).where(eq(users.role, 'owner'))
    if (!owner) throw new Error('Сначала создайте собственника: npm run create-owner -w apps/server')
    const [existing] = await tx.select({ id: users.id }).from(users).where(like(users.login, `${PREFIX}%`)).limit(1)
    if (existing) throw new Error('Демо-компания уже есть. Удалить: npm run db:unseed-demo -w apps/server')

    const unitRows = await tx.select().from(units)
    const unitId = (name: string) => unitRows.find((unit) => unit.name === name)?.id ?? null
    const ids = new Map<Who, string>([['owner', owner.id]])
    const now = Date.now()
    const monday = shift(-((new Date(`${today()}T00:00:00Z`).getUTCDay() + 6) % 7))
    /** Moscow moment `daysAgo` days back: inside this week, never in the future (`free`: any day, e.g. a request). */
    const moment = (daysAgo: number, hhmm: string, free = false): Date => {
      const day = shift(-daysAgo)
      const instant = new Date(`${free || day >= monday ? day : monday}T${hhmm}:00+03:00`)
      return new Date(Math.min(instant.getTime(), now - 60_000))
    }

    await tx.insert(divisions).values(DEMO_DIVISIONS.map((name, sort) => ({ name, sort }))).onConflictDoNothing()
    const demoDivisions = await tx.select().from(divisions).where(inArray(divisions.name, DEMO_DIVISIONS)).orderBy(divisions.sort)
    // The offices of the walk-through: those already there (names are unique without case) are reused, the rest are made.
    const officeRows = await tx.select({ id: offices.id, name: offices.name }).from(offices)
    const officeIds = new Map<string, string>()
    for (const [sort, name] of OFFICES.entries()) {
      const found = officeRows.find((row) => row.name.trim().toLowerCase() === name.toLowerCase())
      if (found) officeIds.set(name, found.id)
      else {
        const [made] = await tx.insert(offices).values({ name, sort: officeRows.length + sort }).returning({ id: offices.id })
        officeIds.set(name, made!.id)
      }
    }

    for (const [i, [login, firstName, lastName, jobTitle, manager, unit, office]] of PEOPLE.entries()) {
      const [row] = await tx
        .insert(users)
        .values({
          login: `${PREFIX}${login}`,
          firstName,
          lastName,
          role: 'member',
          managerId: manager ? ids.get(manager)! : owner.id,
          jobTitle,
          unitId: unitId(unit),
          officeId: office ? (officeIds.get(office) ?? null) : null,
          divisionScope: unit === 'Маркетинг' || unit === 'ИТ' ? 'all' : 'selected',
          adminRights: RIGHTS[login] ?? {},
          phone: null,
          email: `${login}@example.invalid`,
          lastLoginAt: i % 5 === 4 ? null : new Date(now - (i + 1) * 3_600_000 * 7),
        })
        .returning({ id: users.id })
      ids.set(login, row!.id)
      if (unit !== 'Маркетинг' && unit !== 'ИТ') await tx.insert(userDivisions).values({ userId: row!.id, divisionId: demoDivisions[i % demoDivisions.length]!.id })
      await tx.insert(userJobTitles).values({ userId: row!.id, title: jobTitle, changedBy: null })
    }

    const insert = async (task: DemoTask, parentId: string | null) => {
      const status = task.declined ? 'new' : (task.status ?? 'new')
      const completedAt = task.completed ? moment(...task.completed) : status === 'done' ? new Date(now - 86_400_000) : null
      const startedAt = task.started ? moment(task.started[0], task.started[1], true) : status === 'new' ? null : new Date(now - 2 * 86_400_000)
      const seenAt = task.seen ? moment(task.seen[0], task.seen[1], true) : status === 'new' && !task.declined ? null : new Date(now - 3 * 86_400_000)
      // Made shortly before the first mark on it, so the pulse reads a sane history.
      const marks = [startedAt, seenAt, completedAt].filter((mark): mark is Date => mark !== null)
      const createdAt = marks.length > 0 ? new Date(Math.min(...marks.map((mark) => mark.getTime())) - 90 * 60_000) : new Date(now - 86_400_000)
      const [row] = await tx
        .insert(tasks)
        .values({
          parentId,
          title: task.title,
          description: task.description ?? '',
          authorId: ids.get(task.author)!,
          responsibleId: ids.get(task.responsible)!,
          divisionScope: 'company',
          status,
          priority: task.priority ?? 'medium',
          dueDate: shift(task.due),
          dueTime: task.dueTime ?? null,
          createdAt,
          completedAt,
          startedAt,
          seenAt,
          declinedAt: task.declined ? new Date(now - 3_600_000) : null,
          declineComment: task.declined ?? null,
        })
        .returning({ id: tasks.id })
      const taskId = row!.id
      const responsibleId = ids.get(task.responsible)!
      const authorId = ids.get(task.author)!
      if (status === 'done') {
        const [days, hhmm] = task.completed ?? [1, '12:00']
        await tx.insert(taskEvents).values({ taskId, actorId: responsibleId, type: 'task_completed', payload: { from: 'in_progress', to: 'done' }, at: moment(days, hhmm) })
      }
      if (task.reopened !== undefined) {
        await tx.insert(taskEvents).values([
          { taskId, actorId: responsibleId, type: 'task_completed', payload: { from: 'in_progress', to: 'done' }, at: moment(task.reopened + 1, '16:00') },
          { taskId, actorId: authorId, type: 'task_reopened', payload: { from: 'done', to: 'in_progress', comment: 'Не хватает данных по двум случаям' }, at: moment(task.reopened, '11:30') },
        ])
      }
      if (task.move) {
        const from = { dueDate: shift(task.move.oldDue), dueTime: null }
        const to = { dueDate: shift(task.due), dueTime: null }
        const reason = 'Не успеваю: жду данные от смежного отдела'
        const requestedAt = moment(task.move.requested, '10:00', true)
        const decidedAt = moment(task.move.decided, '14:00')
        const [request] = await tx
          .insert(dueChangeRequests)
          .values({ taskId, requestedBy: responsibleId, newDueDate: to.dueDate, reason, state: 'approved', decidedBy: authorId, decidedAt, createdAt: requestedAt })
          .returning({ id: dueChangeRequests.id })
        const requestId = request!.id
        await tx.insert(taskEvents).values([
          { taskId, actorId: responsibleId, type: 'due_change_requested', payload: { requestId, from, to, reason }, at: requestedAt },
          { taskId, actorId: authorId, type: 'due_changed', payload: { from, to, requestId }, at: decidedAt },
          { taskId, actorId: authorId, type: 'due_change_decided', payload: { requestId, approved: true, requestedBy: responsibleId }, at: decidedAt },
        ])
      }
      await tx.insert(taskEvents).values({ taskId, actorId: authorId, type: 'task_created', payload: { parentId, responsibleId }, at: createdAt })
      if (startedAt) {
        await tx.insert(taskEvents).values({ taskId, actorId: responsibleId, type: 'task_started', payload: { from: 'new', to: 'in_progress' }, at: startedAt })
      }
      if (task.declined) {
        await tx.insert(taskEvents).values({ taskId, actorId: responsibleId, type: 'task_declined', payload: { comment: task.declined }, at: new Date(now - 3_600_000) })
      }
      for (const who of task.coexecutors ?? []) await tx.insert(taskCoexecutors).values({ taskId, userId: ids.get(who)! })
      for (const subtask of 'subtasks' in task ? (task.subtasks ?? []) : []) await insert(subtask, taskId)
    }
    for (const task of TASKS) await insert(task, null)

    // Eight past weeks for the pulse: finished tasks with their whole history, the same on every run.
    const history = pulseHistory({ owner: owner.id, ids, monday, now })
    for (let i = 0; i < history.tasks.length; i += 200) await tx.insert(tasks).values(history.tasks.slice(i, i + 200))
    for (let i = 0; i < history.events.length; i += 500) await tx.insert(taskEvents).values(history.events.slice(i, i + 500))
    await assertHeadInvariant(tx)
  })
  console.log(
    `Демо-компания добавлена. Сотрудников: ${PEOPLE.length}, офисов: ${OFFICES.length}, задач: ${TASKS.length} (без подзадач), плюс история за ${HISTORY_WEEKS} недель для пульса.`,
  )
}

export async function unseed(db: Db): Promise<void> {
  await db.transaction(async (tx) => {
    await lockAllUsers(tx)
    const demo = await tx.select({ id: users.id }).from(users).where(like(users.login, `${PREFIX}%`))
    const ids = demo.map((row) => row.id)
    if (ids.length === 0) {
      console.log('Демо-компании нет.')
      return
    }
    // Tasks of demo people (subtasks go with their parent), then the people; managers first re-hung
    // under the owner so the RESTRICT on manager_id does not depend on the delete order.
    await tx.delete(dailyReportDays).where(inArray(dailyReportDays.userId, ids))
    await tx.delete(tasks).where(or(inArray(tasks.authorId, ids), inArray(tasks.responsibleId, ids)))
    const [owner] = await tx.select({ id: users.id }).from(users).where(eq(users.role, 'owner'))
    await tx.update(users).set({ managerId: owner?.id ?? null }).where(and(inArray(users.id, ids), sql`true`))
    // Real people invited under a demo manager during a walk-through stay, moved under the owner.
    const adopted = await tx
      .update(users)
      .set({ managerId: owner?.id ?? null })
      .where(and(inArray(users.managerId, ids), notInArray(users.id, ids)))
      .returning({ login: users.login })
    if (adopted.length > 0) console.log(`Перешли к собственнику: ${adopted.map((row) => row.login).join(', ')}`)
    await tx.update(units).set({ headUserId: null }).where(inArray(units.headUserId, ids))
    await tx.delete(users).where(inArray(users.id, ids))
    // Keep shared offices even without occupants: a real division may still refer to this location.
    const gone = await tx
      .delete(offices)
      .where(and(inArray(offices.name, OFFICES),
        sql`NOT EXISTS (SELECT 1 FROM ${users} WHERE ${users.officeId} = ${offices.id})`,
        sql`NOT EXISTS (SELECT 1 FROM ${divisionOffices} WHERE ${divisionOffices.officeId} = ${offices.id})`))
      .returning({ id: offices.id })
    // Only our named synthetic rows with no surviving references; never clear real memberships or office links.
    await tx.delete(divisions).where(and(inArray(divisions.name, DEMO_DIVISIONS),
      sql`NOT EXISTS (SELECT 1 FROM ${userDivisions} WHERE ${userDivisions.divisionId} = ${divisions.id})`,
      sql`NOT EXISTS (SELECT 1 FROM ${unitDivisions} WHERE ${unitDivisions.divisionId} = ${divisions.id})`,
      sql`NOT EXISTS (SELECT 1 FROM ${divisionOffices} WHERE ${divisionOffices.divisionId} = ${divisions.id})`,
      sql`NOT EXISTS (SELECT 1 FROM ${tasks} WHERE ${tasks.divisionId} = ${divisions.id})`))
    await assertHeadInvariant(tx)
    console.log(`Демо-компания удалена. Сотрудников: ${ids.length}, вместе с их задачами; офисов: ${gone.length}.`)
  })
}

// Imports from integration tests exercise exactly these transactions without starting the CLI.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const url = process.env.DATABASE_URL
  if (!url) {
    console.error('DATABASE_URL is not set. Copy apps/server/.env.example to apps/server/.env or export it.')
    process.exitCode = 1
  } else {
    const { db, close } = createDb(url, { max: 1 })
    try {
      await (process.argv[2] === 'unseed' ? unseed(db) : seed(db))
    } catch (error) {
      console.error(error instanceof Error ? error.message : error)
      process.exitCode = 1
    } finally {
      await close()
    }
  }
}
