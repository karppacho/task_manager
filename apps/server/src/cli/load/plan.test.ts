import { buildOrg, canAssign, canSee, type Actor, type Task } from '@task-manager/shared/model'
import { describe, expect, it, vi } from 'vitest'
import { MIN_PEOPLE } from './args'
import { DAY_MS, DIRECTOR_LOGIN, EMPLOYEE_LOGIN, MESSAGES_PER_TASK, OPEN_SHARE, OWNER_LOGIN, planCompany, planLoad, taskViewers, type LoadPlan } from './plan'
import { createRng } from './rng'
import { SURNAMES } from './vocab'

// Thousands of rows are checked one by one; on a busy machine the default five seconds are not enough.
vi.setConfig({ testTimeout: 60_000 })

const NOW = Date.parse('2026-11-03T12:00:00Z')
const UNITS = ['Дизайн', 'Служба поддержки', 'Закупки', 'Технический отдел', 'Маркетинг', 'ИТ', 'Бухгалтерия', 'HR', 'Операционное управление']
const OFFICES = ['Офис А', 'Офис Б', 'Склад']
const options = (tasks: number, people = 100) => ({ people, units: UNITS, offices: OFFICES, tasks, months: 12, now: NOW })

// One plan for the whole file: 3 000 tasks is enough to see every kind of row and quick to build.
const plan: LoadPlan = planLoad(options(3000))
const { company, tasks } = plan
const people = company.people

describe('the company', () => {
  it('is the owner and 100 employees: ~6 % directors, ~14 % managers, the rest employees', () => {
    expect(people).toHaveLength(101)
    expect(company.byLevel.map((level) => level.length)).toEqual([1, 6, 14, 80])
    expect(people[0]).toMatchObject({ login: OWNER_LOGIN, level: 0, manager: null })
  })

  it('hangs everyone under a manager one level up, who comes earlier in the list', () => {
    people.forEach((person, index) => {
      if (index === 0) return
      expect(person.manager, person.login).not.toBeNull()
      expect(person.manager!).toBeLessThan(index)
      expect(people[person.manager!]!.level).toBe(person.level - 1)
    })
  })

  it('gives every manager at least one employee and every director at least one manager', () => {
    for (const index of [...company.byLevel[1]!, ...company.byLevel[2]!]) {
      expect(people.some((person) => person.manager === index), people[index]!.login).toBe(true)
    }
  })

  it('has unique lower-case logins (the table checks them) and unique names', () => {
    const logins = people.map((person) => person.login)
    expect(new Set(logins).size).toBe(people.length)
    for (const login of logins) expect(login).toMatch(/^[a-z0-9]+$/)
    expect(new Set(people.map((person) => `${person.firstName} ${person.lastName}`)).size).toBe(people.length)
    expect(logins).toContain(DIRECTOR_LOGIN)
    expect(logins).toContain(EMPLOYEE_LOGIN)
  })

  it('puts everyone but the owner in a department (the branch of their director) and most in an office', () => {
    for (const person of people.slice(1)) expect(person.unit, person.login).not.toBeNull()
    for (const person of people.filter((p) => p.level >= 2)) expect(person.unit).toBe(people[person.manager!]!.unit)
    expect(new Set(people.map((person) => person.unit)).size).toBeGreaterThan(5)
    expect(people.filter((person) => person.office !== null).length).toBeGreaterThan(80)
  })

  it('takes surnames from the list: the men’s form, or with «а» for a woman', () => {
    for (const surname of SURNAMES) expect(surname, surname).toMatch(/(ов|ев|ёв|ин)$/)
    for (const person of people) {
      expect(SURNAMES.includes(person.lastName) || SURNAMES.includes(person.lastName.slice(0, -1)), person.lastName).toBe(true)
    }
  })

  it('can be as small as MIN_PEOPLE and no smaller', () => {
    const tiny = planCompany({ people: MIN_PEOPLE, units: UNITS, offices: OFFICES }, createRng(1))
    expect(tiny.people).toHaveLength(MIN_PEOPLE + 1)
    expect(tiny.byLevel.map((level) => level.length)).toEqual([1, 1, 1, 1])
    expect(() => planCompany({ people: MIN_PEOPLE - 1, units: UNITS, offices: OFFICES }, createRng(1))).toThrow(RangeError)
  })

  it('works without departments and offices', () => {
    const bare = planCompany({ people: 12, units: [], offices: [] }, createRng(1))
    expect(bare.people.every((person) => person.unit === null && person.office === null)).toBe(true)
  })

  it('knows who is above and below whom', () => {
    const employee = company.byLevel[3]![0]!
    const above = company.above(employee)
    expect(above).toHaveLength(3)
    expect(above.at(-1)).toBe(0)
    expect(company.below(0)).toHaveLength(100)
    expect(company.below(employee)).toEqual([])
    for (const boss of above) expect(company.below(boss)).toContain(employee)
  })
})

describe('the tasks', () => {
  it('are as many as asked, subtasks counted', () => {
    expect(tasks).toHaveLength(3000)
  })

  it('keep a subtask after its parent, one level deep, in a family of up to four tasks', () => {
    tasks.forEach((task, index) => {
      if (task.parent === null) return
      expect(task.parent).toBeLessThan(index)
      expect(tasks[task.parent]!.parent).toBeNull()
    })
    const subtasks = tasks.filter((task) => task.parent !== null).length
    expect(subtasks / tasks.length).toBeGreaterThan(0.08)
    expect(subtasks / tasks.length).toBeLessThan(0.3)
    const sizes = new Map<number, number>()
    for (const task of tasks) if (task.parent !== null) sizes.set(task.parent, (sizes.get(task.parent) ?? 0) + 1)
    expect(Math.max(...sizes.values())).toBeLessThanOrEqual(3)
  })

  it('are about 15 % open, the rest done', () => {
    const open = tasks.filter((task) => task.status !== 'done').length
    expect(open / tasks.length).toBeGreaterThan(OPEN_SHARE - 0.03)
    expect(open / tasks.length).toBeLessThan(OPEN_SHARE + 0.02)
    expect(tasks.some((task) => task.status === 'new')).toBe(true)
    expect(tasks.some((task) => task.status === 'in_progress')).toBe(true)
  })

  it('have completed_at exactly when done, cancelled only when done (the table checks both)', () => {
    for (const task of tasks) {
      expect(task.completedAt !== null, task.title).toBe(task.status === 'done')
      if (task.cancelled) expect(task.status).toBe('done')
    }
    expect(tasks.some((task) => task.cancelled)).toBe(true)
  })

  it('keep the order of time: created, seen, taken into work, done — nothing after now', () => {
    for (const task of tasks) {
      const marks = [task.createdAt, task.seenAt, task.startedAt, task.completedAt].filter((at): at is number => at !== null)
      expect(marks, task.title).toEqual([...marks].sort((a, b) => a - b))
      expect(task.updatedAt).toBeGreaterThanOrEqual(task.createdAt)
      expect(task.updatedAt).toBeLessThanOrEqual(NOW)
      expect(Math.max(...marks)).toBeLessThanOrEqual(NOW)
      if (task.status !== 'new') expect(task.startedAt).not.toBeNull()
      if (task.status === 'new') expect(task.startedAt).toBeNull()
    }
  })

  it('spread the done ones over the twelve months, some of them in the last 30 days', () => {
    const done = tasks.filter((task) => task.completedAt !== null)
    const recent = done.filter((task) => task.completedAt! > NOW - 30 * DAY_MS)
    expect(recent.length / done.length).toBeGreaterThan(0.04)
    expect(recent.length / done.length).toBeLessThan(0.14)
    expect(done.filter((task) => task.completedAt! < NOW - 330 * DAY_MS).length).toBeGreaterThan(0)
  })

  it('keep a done parent’s subtasks done and before it; an open parent may have both kinds', () => {
    for (const task of tasks) {
      if (task.parent === null) continue
      const parent = tasks[task.parent]!
      expect(task.createdAt).toBeGreaterThanOrEqual(parent.createdAt)
      if (parent.status === 'done') {
        expect(task.status).toBe('done')
        expect(task.completedAt!).toBeLessThanOrEqual(parent.completedAt!)
      }
    }
    const underOpen = tasks.filter((task) => task.parent !== null && tasks[task.parent]!.status !== 'done')
    expect(underOpen.some((task) => task.status === 'done')).toBe(true)
    expect(underOpen.some((task) => task.status !== 'done')).toBe(true)
  })

  it('have at most one open «Горит» per responsible (the unique index), done ones are free', () => {
    const holders = new Map<number, number>()
    for (const task of tasks) {
      if (task.priority === 'hot' && task.status !== 'done') holders.set(task.responsible, (holders.get(task.responsible) ?? 0) + 1)
    }
    expect(holders.size).toBeGreaterThan(5)
    expect(Math.max(...holders.values())).toBe(1)
    expect(tasks.some((task) => task.priority === 'hot' && task.status === 'done')).toBe(true)
  })

  it('go to people on the author’s level or lower, the owner only by the owner (canAssign)', () => {
    const org = buildOrg(people.map((person, index) => ({ id: String(index), role: index === 0 ? 'owner' : 'member', managerId: person.manager === null ? null : String(person.manager), disabled: false })))
    for (const task of tasks) {
      const actor: Actor = { id: String(task.author), role: task.author === 0 ? 'owner' : 'member', isAdmin: task.author === 0 }
      expect(canAssign(actor, String(task.responsible), org), `responsible of ${task.title}`).toBe(true)
      for (const coexecutor of task.coexecutors) expect(canAssign(actor, String(coexecutor), org)).toBe(true)
    }
  })

  it('keep coexecutors to top-level tasks, never the author or the responsible, no repeats', () => {
    const withCoexecutors = tasks.filter((task) => task.coexecutors.length > 0)
    expect(withCoexecutors.length / tasks.length).toBeGreaterThan(0.05)
    expect(withCoexecutors.length / tasks.length).toBeLessThan(0.2)
    for (const task of withCoexecutors) {
      expect(task.parent).toBeNull()
      expect(task.coexecutors).not.toContain(task.author)
      expect(task.coexecutors).not.toContain(task.responsible)
      expect(new Set(task.coexecutors).size).toBe(task.coexecutors.length)
      expect(task.coexecutors.length).toBeLessThanOrEqual(2)
    }
  })

  it('have three chat messages each, in order, between creation and the end, from people of the task', () => {
    for (const task of tasks) {
      expect(task.messages).toHaveLength(MESSAGES_PER_TASK)
      const times = task.messages.map((message) => message.at)
      expect(times).toEqual([...times].sort((a, b) => a - b))
      expect(times[0]!).toBeGreaterThanOrEqual(task.createdAt)
      expect(times[2]!).toBeLessThanOrEqual(task.completedAt ?? NOW)
      const participants = [task.author, task.responsible, ...task.coexecutors]
      for (const message of task.messages) {
        expect(participants).toContain(message.author)
        expect(message.body.trim()).not.toBe('')
        expect(message.body).not.toMatch(/\{[a-z]+\}/)
      }
    }
  })

  it('are written in Russian with «ё» in titles, descriptions and messages (search folds it to «е»)', () => {
    const share = (pick: (task: (typeof tasks)[number]) => string) => tasks.filter((task) => /ё/.test(pick(task))).length / tasks.length
    expect(share((task) => task.title)).toBeGreaterThan(0.1)
    expect(share((task) => task.messages.map((message) => message.body).join(' '))).toBeGreaterThan(0.2)
    for (const task of tasks) {
      expect(task.title).toMatch(/[а-яё]/i)
      expect(task.title.length).toBeLessThanOrEqual(200)
      expect(task.title).not.toMatch(/\{[a-z]+\}/)
    }
  })

  it('have a due date and, now and then, a time, in the formats the table reads', () => {
    for (const task of tasks) {
      expect(task.dueDate).toMatch(/^\d{4}-\d{2}-\d{2}$/)
      if (task.dueTime !== null) expect(task.dueTime).toMatch(/^([01]\d|2[0-3]):[0-5]0:00$/)
    }
    expect(tasks.filter((task) => task.dueTime !== null).length / tasks.length).toBeGreaterThan(0.25)
    const open = tasks.filter((task) => task.status !== 'done')
    const today = '2026-11-03'
    expect(open.some((task) => task.dueDate < today)).toBe(true)
    expect(open.some((task) => task.dueDate > today)).toBe(true)
  })

  it('have checklists on some tasks, all ticked on the done ones', () => {
    const withList = tasks.filter((task) => task.checklist.length > 0)
    expect(withList.length / tasks.length).toBeGreaterThan(0.08)
    for (const task of withList) {
      expect(task.parent).toBeNull()
      if (task.status === 'done') expect(task.checklist.every((item) => item.done)).toBe(true)
      else expect(task.checklist.some((item) => !item.done)).toBe(true)
    }
  })

  it('are spread over the employees unevenly, and every kind of person takes part', () => {
    const counts = new Map<number, number>()
    for (const task of tasks) counts.set(task.responsible, (counts.get(task.responsible) ?? 0) + 1)
    const sizes = [...counts.values()].sort((a, b) => a - b)
    expect(counts.size).toBeGreaterThan(60)
    expect(sizes.at(-1)!).toBeGreaterThan(sizes[0]! * 2)
    expect(tasks.some((task) => task.author === 0)).toBe(true)
  })
})

describe('who sees a task', () => {
  it('is the rule canSee of the app, for every task and every person', { timeout: 120_000 }, () => {
    const org = buildOrg(people.map((person, index) => ({ id: String(index), role: index === 0 ? 'owner' : 'member', managerId: person.manager === null ? null : String(person.manager), disabled: false })))
    const actors: Actor[] = people.map((_person, index) => ({ id: String(index), role: index === 0 ? 'owner' : 'member', isAdmin: index === 0 }))
    const asTask = (task: (typeof tasks)[number], index: number): Task => ({
      id: String(index),
      parentId: task.parent === null ? null : String(task.parent),
      authorId: String(task.author),
      responsibleId: String(task.responsible),
      coexecutorIds: task.coexecutors.map(String),
      observerIds: [] as string[],
    }) as Task
    const all = tasks.map(asTask)
    const children = new Map<string, Task[]>()
    for (const task of all) if (task.parentId !== null) children.set(task.parentId, [...(children.get(task.parentId) ?? []), task])
    const participants = (task: Task) => [task.authorId, task.responsibleId, ...task.coexecutorIds]
    const viewers = taskViewers(company, tasks)

    // Every task is checked against everyone: 3 000 × 101 evaluations of the real rule; the disagreements are collected, not asserted one by one.
    const disagreements: string[] = []
    all.forEach((task, index) => {
      const ctx = {
        org,
        parent: task.parentId === null ? undefined : all[Number(task.parentId)],
        subtaskParticipantIds: (children.get(task.id) ?? []).flatMap(participants),
      }
      for (const actor of actors) {
        if (viewers[index]!.has(Number(actor.id)) !== canSee(actor, task, ctx)) disagreements.push(`task ${task.id} for person ${actor.id}`)
      }
    })
    expect(disagreements).toEqual([])
  })

  it('leaves most of the company without a given task, but never the owner', () => {
    const viewers = taskViewers(company, tasks)
    expect(viewers.every((set) => set.has(0))).toBe(true)
    const average = viewers.reduce((total, set) => total + set.size, 0) / viewers.length
    expect(average).toBeGreaterThan(3)
    expect(average).toBeLessThan(15)
  })
})

describe('read markers', () => {
  it('belong to people who can see the task, once per pair', () => {
    const viewers = taskViewers(company, tasks)
    const seen = new Set<string>()
    for (const read of plan.reads) {
      expect(viewers[read.task]!.has(read.person)).toBe(true)
      const key = `${read.person}:${read.task}`
      expect(seen.has(key)).toBe(false)
      seen.add(key)
      expect(read.at).toBeLessThanOrEqual(NOW)
      expect(read.at).toBeGreaterThan(tasks[read.task]!.messages[2]!.at)
    }
  })

  it('cover most of what people see, and leave the recent unread', () => {
    const viewers = taskViewers(company, tasks)
    const pairs = viewers.reduce((total, set) => total + set.size, 0)
    expect(plan.reads.length / pairs).toBeGreaterThan(0.5)
    expect(plan.reads.length / pairs).toBeLessThan(0.9)
    const recent = tasks.map((task, index) => ({ task, index })).filter(({ task }) => task.messages[2]!.at > NOW - 2 * DAY_MS)
    expect(recent.length).toBeGreaterThan(0)
    const readShare = (index: number) => plan.reads.filter((read) => read.task === index).length / viewers[index]!.size
    const old = tasks.map((_task, index) => index).filter((index) => tasks[index]!.messages[2]!.at < NOW - 30 * DAY_MS)
    const mean = (indexes: number[]) => indexes.reduce((total, index) => total + readShare(index), 0) / indexes.length
    expect(mean(recent.map(({ index }) => index))).toBeLessThan(mean(old) - 0.2)
  })
})

describe('determinism', () => {
  it('gives the same company and history for the same numbers', () => {
    const data = (plan: LoadPlan) => ({ people: plan.company.people, tasks: plan.tasks, reads: plan.reads })
    expect(data(planLoad(options(400, 30)))).toEqual(data(planLoad(options(400, 30))))
  })

  it('gives a different history for other numbers', () => {
    expect(planLoad(options(400, 30)).tasks.map((task) => task.title)).not.toEqual(planLoad(options(401, 30)).tasks.map((task) => task.title))
  })

  it('builds a small company with a short history without failing', () => {
    const small = planLoad(options(5, 3))
    expect(small.tasks).toHaveLength(5)
    expect(small.company.people).toHaveLength(4)
  })
})

describe('size', () => {
  it('stays near three quarters of a kilobyte of JSON per task, like the stand’s tasks (plan: 0.75 MB per thousand)', () => {
    // Not the exact body of /api/workspace, only the text the plan decides: titles and descriptions are most of the variable part.
    const text = tasks.reduce((total, task) => total + Buffer.byteLength(task.title) + Buffer.byteLength(task.description), 0) / tasks.length
    expect(text).toBeGreaterThan(100)
    expect(text).toBeLessThan(450)
  })
})
