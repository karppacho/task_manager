// The made-up company of the load commands: who works there, who is whose manager, and a year of tasks with their chats. Pure and
// seeded — no database here; seed-data.ts turns the plan into rows. Everything is built so that what the app reads from the rows
// (visibility, the one «Горит» per person, completed_at of a done task, a subtask under a parent) holds the way the services keep it.
import { moscowParts, type Priority, type TaskStatus } from '@task-manager/shared/model'
import { MIN_PEOPLE } from './args'
import { createRng, type Rng } from './rng'
import { checklistText, chatMessage, personName, staffTitle, taskDescription, taskTitle } from './vocab'

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
export const DAY_MS = 24 * HOUR_MS

/** Share of the tasks that are still open (the rest are done): about 15 %, as in the plan. */
export const OPEN_SHARE = 0.15
export const MESSAGES_PER_TASK = 3
/** Families (a task with its subtasks) that have subtasks. */
const WITH_SUBTASKS_SHARE = 0.1
/** Subtasks of an open task that are open too (the others are done). */
const OPEN_SUBTASK_SHARE = 0.6
const COEXECUTOR_SHARE = 0.12
const CHECKLIST_SHARE = 0.15
const CANCELLED_SHARE = 0.03

export const OWNER_LOGIN = 'owner'
export const DIRECTOR_LOGIN = 'dir01'
export const EMPLOYEE_LOGIN = 'emp001'

// ---------- the company ----------

export interface PlannedPerson {
  login: string
  firstName: string
  lastName: string
  /** 0 the owner, 1 directors, 2 managers of groups, 3 employees. */
  level: 0 | 1 | 2 | 3
  /** Index of the manager in the list; null for the owner. */
  manager: number | null
  unit: string | null
  office: string | null
  jobTitle: string
  /** How busy the person is: tasks go to and come from them in this proportion. */
  weight: number
}

export interface Company {
  /** The owner first, then directors, managers, employees: a manager always comes before the people under them. */
  people: PlannedPerson[]
  byLevel: number[][]
  /** The managers above a person, the nearest first, up to the owner. */
  above(index: number): readonly number[]
  /** Everyone below a person in the tree. */
  below(index: number): readonly number[]
}

export interface CompanyOptions {
  /** Employees besides the owner. */
  people: number
  units: readonly string[]
  offices: readonly string[]
}

const pad = (n: number, width: number) => String(n).padStart(width, '0')

/** The owner, ~6 % directors, ~14 % managers of groups and the rest employees, spread evenly under their managers. */
export function planCompany({ people: staff, units, offices }: CompanyOptions, rng: Rng): Company {
  if (staff < MIN_PEOPLE) throw new RangeError(`at least ${MIN_PEOPLE} employees`)
  const directors = Math.max(1, Math.round(staff * 0.06))
  const managers = Math.max(directors, Math.round(staff * 0.14))
  const employees = staff - directors - managers
  const taken = new Set<string>()
  const people: PlannedPerson[] = []
  const office = () => (offices.length === 0 || rng.chance(0.08) ? null : rng.pick(offices))

  people.push({
    login: OWNER_LOGIN,
    ...personName(rng, taken),
    level: 0,
    manager: null,
    unit: null,
    office: offices[0] ?? null,
    jobTitle: 'Собственник',
    weight: 1,
  })
  for (let i = 0; i < directors; i += 1) {
    const unit = units.length > 0 ? units[i % units.length]! : null
    people.push({
      login: `dir${pad(i + 1, 2)}`,
      ...personName(rng, taken),
      level: 1,
      manager: 0,
      unit,
      office: office(),
      jobTitle: unit ? `Директор направления «${unit}»` : 'Директор',
      weight: 1,
    })
  }
  for (let i = 0; i < managers; i += 1) {
    const manager = 1 + (i % directors)
    const unit = people[manager]!.unit
    people.push({
      login: `mgr${pad(i + 1, 2)}`,
      ...personName(rng, taken),
      level: 2,
      manager,
      unit,
      office: office(),
      jobTitle: unit ? `Руководитель группы (${unit})` : 'Руководитель группы',
      weight: 1,
    })
  }
  for (let i = 0; i < employees; i += 1) {
    const manager = 1 + directors + (i % managers)
    const unit = people[manager]!.unit
    people.push({
      login: `emp${pad(i + 1, 3)}`,
      ...personName(rng, taken),
      level: 3,
      manager,
      unit,
      office: office(),
      jobTitle: staffTitle(rng, unit),
      weight: 0.5 + rng.next() * 1.5,
    })
  }

  const byLevel: number[][] = [[], [], [], []]
  people.forEach((person, index) => byLevel[person.level]!.push(index))
  const aboveCache = new Map<number, number[]>()
  const belowCache = new Map<number, number[]>()
  const above = (index: number): readonly number[] => {
    let chain = aboveCache.get(index)
    if (!chain) {
      chain = []
      for (let up = people[index]!.manager; up !== null; up = people[up]!.manager) chain.push(up)
      aboveCache.set(index, chain)
    }
    return chain
  }
  // Built once for everyone: each person is added to the list of every manager above.
  const reports = people.map<number[]>(() => [])
  people.forEach((_person, index) => {
    for (const boss of above(index)) reports[boss]!.push(index)
  })
  for (const [index, list] of reports.entries()) belowCache.set(index, list)
  return { people, byLevel, above, below: (index) => belowCache.get(index) ?? [] }
}

// ---------- tasks ----------

export interface PlannedMessage {
  author: number
  body: string
  at: number
}

export interface PlannedTask {
  /** Index of the parent in the same list; a subtask always comes after its parent. */
  parent: number | null
  title: string
  description: string
  author: number
  responsible: number
  coexecutors: number[]
  status: TaskStatus
  priority: Priority
  cancelled: boolean
  /** Moscow dates and times, as the app writes them. */
  dueDate: string
  dueTime: string | null
  createdAt: number
  seenAt: number | null
  startedAt: number | null
  completedAt: number | null
  updatedAt: number
  checklist: { text: string; done: boolean }[]
  messages: PlannedMessage[]
}

export interface TaskOptions {
  /** Rows in `tasks`, subtasks included. */
  tasks: number
  months: number
  /** The moment the history ends at (the seed time). */
  now: number
}

const moscowDate = (at: number): string => moscowParts(new Date(at)).date
const addDays = (date: string, days: number): string => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10)

/** Employees get the tasks most; owners and directors set them less often. */
const AUTHOR_LEVEL_SHARE = [0.04, 0.14, 0.42, 0.4] as const

export function planTasks(company: Company, options: TaskOptions, rng: Rng): PlannedTask[] {
  const { people, byLevel } = company
  const { now } = options
  const span = options.months * 30.4 * DAY_MS
  const start = now - span
  const today = moscowDate(now)
  const target = Math.round(options.tasks * OPEN_SHARE)

  // Families: a task and its 0–3 subtasks. The open ones are picked at random until they hold the open share of the rows.
  const families: { size: number; open: boolean }[] = []
  for (let rows = 0; rows < options.tasks; ) {
    const size = Math.min(1 + (rng.chance(WITH_SUBTASKS_SHARE) ? rng.int(1, 3) : 0), options.tasks - rows)
    families.push({ size, open: false })
    rows += size
  }
  // A subtask of an open task is open in 60 % of the cases, so such a family holds that many open rows, not all of its rows.
  let openRows = 0
  for (const index of rng.shuffle([...families.keys()])) {
    if (openRows >= target) break
    families[index]!.open = true
    openRows += 1 + OPEN_SUBTASK_SHARE * (families[index]!.size - 1)
  }

  // ----- who -----
  const notOwner = (level: number) => people.map((_p, i) => i).filter((i) => people[i]!.level >= level && people[i]!.level > 0)
  const atOrBelow = [0, 1, 2, 3].map(notOwner)
  const crowd = (list: readonly number[]) => rng.weighted(list, (index) => people[index]!.weight)

  const pickAuthor = (): number => {
    const level = rng.weighted([0, 1, 2, 3], (l) => (byLevel[l]!.length > 0 ? AUTHOR_LEVEL_SHARE[l]! : 0))
    return crowd(byLevel[level]!)
  }
  /** Down to the people below, to oneself, or sideways: never up (canAssign), the owner only by the owner. */
  const pickResponsible = (author: number): number => {
    const level = people[author]!.level
    if (level === 0) return crowd(rng.chance(0.55) ? byLevel[1]! : atOrBelow[1]!)
    const below = company.below(author)
    const toBelow = below.length > 0 ? 0.6 : 0
    const toSelf = below.length > 0 ? 0.1 : 0.4
    const roll = rng.next()
    if (roll < toBelow) return crowd(below)
    if (roll < toBelow + toSelf) return author
    const peers = atOrBelow[level]!.filter((i) => i !== author)
    return peers.length > 0 ? crowd(peers) : author
  }
  /** Mostly from the author's own branch; anyone on the author's level or lower (canAssign), never the author or the responsible. */
  const pickCoexecutors = (author: number, responsible: number): number[] => {
    if (!rng.chance(COEXECUTOR_SHARE)) return []
    const near = company.below(author).filter((i) => i !== responsible)
    const far = atOrBelow[Math.max(1, people[author]!.level)]!.filter((i) => i !== author && i !== responsible)
    const picked = new Set<number>()
    for (let n = rng.chance(0.75) ? 1 : 2; n > 0; n -= 1) {
      const pool = near.length > 0 && rng.chance(0.7) ? near : far
      if (pool.length === 0) break
      picked.add(crowd(pool))
    }
    return [...picked]
  }

  // ----- when -----
  const duration = (): number => Math.min(60, Math.max(0.02, Math.exp(Math.log(2.5) + 0.9 * rng.normal()))) * DAY_MS
  const between = (from: number, to: number): number => from + rng.next() * Math.max(0, to - from)
  const dueFor = (createdAt: number, completedAt: number | null): string => {
    let due: string
    if (completedAt !== null) {
      const day = moscowDate(completedAt)
      due = rng.chance(0.68) ? addDays(day, rng.int(0, 5)) : addDays(day, -rng.int(1, 6))
    } else {
      const roll = rng.next()
      // Mostly ahead; some overdue lately; a few forgotten for months (the scheduler looks back a week only).
      due =
        roll < 0.78
          ? addDays(today, Math.floor(rng.next() ** 1.5 * 29))
          : roll < 0.95
            ? addDays(today, -rng.int(1, 14))
            : addDays(today, -rng.int(15, 150))
    }
    const created = moscowDate(createdAt)
    return due < created ? created : due
  }
  const dueTime = (): string | null => (rng.chance(0.35) ? `${pad(rng.int(9, 18), 2)}:${rng.chance(0.5) ? '00' : '30'}:00` : null)

  // At most one open «Горит» per responsible — the index of the table; done tasks are free of it.
  const hotHolders = new Set<number>()
  const priorityFor = (open: boolean, responsible: number): Priority => {
    if (rng.chance(open ? 0.12 : 0.03) && !(open && hotHolders.has(responsible))) {
      if (open) hotHolders.add(responsible)
      return 'hot'
    }
    const roll = rng.next()
    return roll < 0.12 ? 'low' : roll < 0.67 ? 'medium' : 'high'
  }

  const out: PlannedTask[] = []

  /** Everything but the times and the people, which the caller has decided. */
  const finish = (task: {
    parent: number | null
    author: number
    responsible: number
    coexecutors: number[]
    createdAt: number
    completedAt: number | null
  }): PlannedTask => {
    const { createdAt, completedAt } = task
    const open = completedAt === null
    const end = completedAt ?? now - MINUTE_MS
    const status: TaskStatus = open ? (rng.chance(0.4) ? 'new' : 'in_progress') : 'done'
    // Seen and taken into work between creation and the end; a new task may not have been seen yet.
    let seenAt: number | null = null
    let startedAt: number | null = null
    if (status !== 'new' || rng.chance(0.55)) seenAt = between(createdAt + MINUTE_MS, Math.min(end, createdAt + 12 * HOUR_MS))
    if (status !== 'new') startedAt = between(seenAt ?? createdAt, Math.min(end, (seenAt ?? createdAt) + 24 * HOUR_MS))
    const participants = [task.author, task.responsible, ...task.coexecutors]

    const checklist: PlannedTask['checklist'] = []
    if (task.parent === null && rng.chance(CHECKLIST_SHARE)) {
      const items = rng.int(2, 5)
      const ticked = open ? rng.int(0, items - 1) : items
      for (let i = 0; i < items; i += 1) checklist.push({ text: checklistText(rng), done: i < ticked })
    }

    // Three messages in order: the author sets the task, the responsible answers, anyone adds an update.
    const moments = [rng.next(), rng.next(), rng.next()].sort((a, b) => a - b)
    const speakers = [task.author, task.responsible === task.author ? rng.pick(participants) : task.responsible, rng.pick(participants)]
    const phases = ['opening', 'reply', 'update'] as const
    let previous = createdAt
    const messages = speakers.map<PlannedMessage>((author, k) => {
      const at = Math.min(end, Math.max(previous + 1000, createdAt + (end - createdAt) * (0.01 + 0.94 * moments[k]!)))
      previous = at
      return { author, body: chatMessage(rng, phases[k]!), at }
    })

    return {
      parent: task.parent,
      title: taskTitle(rng),
      description: task.parent !== null && !rng.chance(0.25) ? '' : rng.chance(0.85) ? taskDescription(rng) : '',
      author: task.author,
      responsible: task.responsible,
      coexecutors: task.coexecutors,
      status,
      priority: priorityFor(open, task.responsible),
      cancelled: !open && rng.chance(CANCELLED_SHARE),
      dueDate: dueFor(createdAt, completedAt),
      dueTime: dueTime(),
      createdAt,
      seenAt,
      startedAt,
      completedAt,
      updatedAt: Math.max(createdAt, seenAt ?? 0, startedAt ?? 0, completedAt ?? 0),
      checklist,
      messages,
    }
  }

  for (const family of families) {
    const author = pickAuthor()
    const responsible = pickResponsible(author)
    // The parent: an open one is mostly young (around three weeks), now and then forgotten for months; a done one finished
    // at a random moment of the period, after a few days of work.
    let createdAt: number
    let completedAt: number | null = null
    if (family.open) {
      const age = rng.chance(0.85) ? Math.min(span, -Math.log(1 - rng.next()) * 21 * DAY_MS) : rng.next() * span
      createdAt = now - Math.max(age, 10 * MINUTE_MS)
    } else {
      completedAt = start + HOUR_MS + rng.next() * (span - 2 * HOUR_MS)
      createdAt = Math.min(Math.max(completedAt - duration(), start - 5 * DAY_MS), completedAt - 5 * MINUTE_MS)
    }
    const parentIndex = out.length
    const parent = finish({ parent: null, author, responsible, coexecutors: pickCoexecutors(author, responsible), createdAt, completedAt })
    out.push(parent)

    for (let k = 1; k < family.size; k += 1) {
      // Subtasks are made by the parent's responsible (mostly) or author, for people below them, and come a little later.
      const subAuthor = rng.chance(0.6) ? parent.responsible : parent.author
      const horizon = (parent.completedAt ?? now - 5 * MINUTE_MS) - 2 * MINUTE_MS
      const subCreated = Math.min(horizon, parent.createdAt + rng.next() * Math.min(2 * DAY_MS, (horizon - parent.createdAt) / 2))
      let subDone: number | null = null
      if (parent.completedAt !== null) {
        // Closed together with the parent, or a little before.
        subDone = rng.chance(0.5) ? parent.completedAt : Math.max(subCreated + MINUTE_MS, between(subCreated, parent.completedAt))
      } else if (!rng.chance(OPEN_SUBTASK_SHARE)) {
        const finished = subCreated + duration()
        if (finished < now - 30 * MINUTE_MS) subDone = finished
      }
      out.push(
        finish({
          parent: parentIndex,
          author: subAuthor,
          responsible: pickResponsible(subAuthor),
          coexecutors: [],
          createdAt: Math.max(parent.createdAt, subCreated),
          completedAt: subDone,
        }),
      )
    }
  }
  return out
}

// ---------- read markers ----------

export interface PlannedRead {
  person: number
  task: number
  at: number
}

/**
 * Who can see a task: the people of its family (author, responsible and coexecutors of the task, of its parent and of its
 * subtasks) and everyone above them in the tree, the owner among them — the rule canSee of the app.
 */
export function taskViewers(company: Company, tasks: readonly PlannedTask[]): Set<number>[] {
  const children = new Map<number, number[]>()
  tasks.forEach((task, index) => {
    if (task.parent !== null) children.set(task.parent, [...(children.get(task.parent) ?? []), index])
  })
  const participants = (task: PlannedTask) => [task.author, task.responsible, ...task.coexecutors]
  return tasks.map((task, index) => {
    const family = new Set(participants(task))
    if (task.parent !== null) for (const person of participants(tasks[task.parent]!)) family.add(person)
    for (const child of children.get(index) ?? []) for (const person of participants(tasks[child]!)) family.add(person)
    const viewers = new Set<number>([0])
    for (const person of family) {
      viewers.add(person)
      for (const boss of company.above(person)) viewers.add(boss)
    }
    return viewers
  })
}

/**
 * Read markers of the task chats (chat_reads): people open the chats of the tasks they see, most of the time, so what is
 * unread is mostly the recent. A chat of a task nobody can show a person never gets a marker for them — as in a real
 * database, where /chats/unread counts such chats anyway and the visibility is checked afterwards.
 */
export function planReads(company: Company, tasks: readonly PlannedTask[], now: number, rng: Rng): PlannedRead[] {
  const viewers = taskViewers(company, tasks)
  const reads: PlannedRead[] = []
  tasks.forEach((task, index) => {
    const own = new Set([task.author, task.responsible, ...task.coexecutors])
    const last = task.messages[task.messages.length - 1]!.at
    const recent = last > now - 2 * DAY_MS
    for (const person of viewers[index]!) {
      const odds = (own.has(person) ? 0.93 : person === 0 ? 0.85 : 0.55) * (recent ? 0.35 : 1)
      if (rng.chance(odds)) reads.push({ person, task: index, at: Math.min(now, last + 30 * MINUTE_MS) })
    }
  })
  return reads
}

// ---------- all together ----------

export interface LoadPlan {
  company: Company
  tasks: PlannedTask[]
  reads: PlannedRead[]
}

export interface LoadPlanOptions extends CompanyOptions, TaskOptions {}

/** The seed of the generator: fixed, so every database seeded with the same numbers holds the same company and history. */
export const PLAN_SEED = 20261103

export function planLoad(options: LoadPlanOptions): LoadPlan {
  const rng = createRng(PLAN_SEED)
  const company = planCompany(options, rng)
  const tasks = planTasks(company, options, rng)
  return { company, tasks, reads: planReads(company, tasks, options.now, rng) }
}
