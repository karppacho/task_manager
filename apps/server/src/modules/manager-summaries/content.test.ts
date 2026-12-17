import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { taskAdditionalResponsibles, taskEvents, tasks, users, type NewTask } from '../../db/schema'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { loadOrg } from '../org/org'
import { buildManagerSummaries } from './content'
import type { ManagerSummaryWindow } from './periods'

const person = {
  owner: randomUUID(), director: randomUUID(), lead: randomUUID(), worker: randomUUID(),
  peer: randomUUID(), other: randomUUID(), otherEmployee: randomUUID(), disabled: randomUUID(),
}
type Person = keyof typeof person

function week(from: string, to: string): ManagerSummaryWindow {
  const end = new Date(to + 'T18:00:00+03:00')
  return { period: 'week', from, to, scheduledAt: end, start: new Date(+end - 7 * 86400000), end, endExclusive: false }
}

describe.skipIf(!TEST_DATABASE_URL)('personal manager summary content', { timeout: 60_000 }, () => {
  let test: TestDb
  beforeAll(async () => {
    test = await createTestDb()
    const managers: Record<Person, Person | null> = {
      owner: null, director: 'owner', lead: 'director', worker: 'lead', peer: 'director',
      other: 'owner', otherEmployee: 'other', disabled: 'director',
    }
    await test.db.insert(users).values((Object.keys(person) as Person[]).map(name => ({
      id: person[name], login: name.toLowerCase(), firstName: name, lastName: 'Тестов',
      role: name === 'owner' ? 'owner' as const : 'member' as const, jobTitle: 'Сотрудник', passwordHash: 'x',
      isAdmin: name === 'owner', isDirectionRoot: name === 'director', managerId: managers[name] ? person[managers[name]!] : null,
      disabledAt: name === 'disabled' ? new Date() : null,
    })))
  }, 60_000)
  afterAll(async () => { await test?.drop() }, 60_000)

  async function task(title: string, author: Person, assignee: Person, extra: Partial<NewTask> = {}) {
    const [row] = await test.db.insert(tasks).values({
      title, authorId: person[author], responsibleId: person[assignee], dueDate: '2026-12-10',
      visibility: 'private', createdAt: new Date('2026-01-01T00:00:00Z'), ...extra,
    }).returning({ id: tasks.id })
    return row!.id
  }

  async function event(id: string, type: string, at: string, payload: Record<string, unknown> = {}) {
    const [row] = await test.db.insert(taskEvents).values({ taskId: id, type, at: new Date(at), payload }).returning({ id: taskEvents.id })
    return row!.id
  }

  function read(window: ManagerSummaryWindow) {
    return test.db.transaction(async tx => buildManagerSummaries(tx, await loadOrg(tx), window), { isolationLevel: 'repeatable read' })
  }

  it('uses direct assignments from any author and personal assignments down the tree, deduplicates joint work, masks authors, and sends empty reports', async () => {
    const at = '2026-07-30T13:00:00Z'
    const completedAt = new Date(at)
    const finished = async (title: string, author: Person, assignee: Person, others: Person[] = []) => {
      const id = await task(title, author, assignee, { status: 'done', completedAt })
      if (others.length) await test.db.insert(taskAdditionalResponsibles).values(others.map(key => ({ taskId: id, userId: person[key] })))
      await event(id, 'task_completed', at, { responsibleIds: [person[assignee], ...others.map(key => person[key])], resultComment: 'Приняты документы' })
      return id
    }
    const self = await finished('Бюджет отдела', 'director', 'director')
    const joint = await finished('Совместная работа', 'director', 'lead', ['peer','worker'])
    const toWorker = await finished('Документация', 'lead', 'worker')
    const fromPeer = await finished('Публикация', 'peer', 'lead')
    const fromOwner = await finished('Проверка оборудования', 'owner', 'worker')
    await event(fromOwner, 'task_started', '2026-07-29T12:00:00Z', { comment: 'owner Тестов' })
    const reports = await read(week('2026-07-27','2026-07-31'))
    expect(new Set(reports.keys())).toEqual(new Set([person.owner, person.director, person.lead, person.other]))
    expect(reports.get(person.other)?.tasks).toEqual([])
    const forManager = reports.get(person.director)!.tasks
    expect(forManager.map(t => t.taskId).sort()).toEqual([joint, fromPeer].sort())
    expect(forManager.find(t => t.taskId === joint)).toMatchObject({ personal: true, authorName: 'director Тестов', assignees: [
      { id: person.lead, name: 'lead Тестов' }, { id: person.peer, name: 'peer Тестов' }, { id: person.worker, name: 'worker Тестов' },
    ] })
    const forLead = reports.get(person.lead)!.tasks
    expect(forLead.map(t => t.taskId).sort()).toEqual([joint,toWorker,fromOwner].sort())
    expect(forLead.find(t => t.taskId === joint)?.personal).toBe(false)
    expect(forLead.find(t => t.taskId === toWorker)?.personal).toBe(true)
    const masked = forLead.find(t => t.taskId === fromOwner)!
    expect(masked.authorName).toBe('director Тестов')
    expect(JSON.stringify(masked.events)).not.toContain('owner')
    expect(reports.get(person.owner)!.tasks.map(t => t.taskId).sort()).toEqual([self,fromOwner].sort())
  })

  it('uses exact SQL cutoffs including fractional milliseconds, counts a weekend close and preserves the final Friday instant', async () => {
    const window = week('2026-08-17','2026-08-21')
    const ids = []
    for (const stamp of ['2026-08-14T15:00:00Z','2026-08-14T15:00:00.000001Z','2026-08-15T15:00:00Z','2026-08-21T15:00:00Z','2026-08-21T15:00:00.000001Z']) {
      const id = await task(stamp, 'lead', 'lead', { status:'done',completedAt:new Date(stamp) })
      await test.db.execute(sql`INSERT INTO ${taskEvents} (task_id,type,at) VALUES (${id},'task_completed',${stamp}::timestamptz)`)
      ids.push(id)
    }
    const report = (await read(window)).get(person.director)!
    expect(report.tasks.map(t=>t.taskId)).toEqual([ids[3],ids[2],ids[1]])
  })

  it('keeps the latest standing close at month end despite later resubmission, restoring the old team/title and only the linked result', async () => {
    const id = await task('Ноябрьский заголовок','other','lead',{status:'done',completedAt:new Date('2026-11-02T09:00:00Z'),resultComment:'Ноябрьский результат'})
    const submission = await event(id,'task_submitted','2026-10-28T10:00:00Z',{resultComment:'Октябрьский результат',responsibleIds:[person.peer]})
    await event(id,'task_completed','2026-10-31T19:30:00Z',{submissionEventId:submission})
    await event(id,'task_reopened','2026-11-01T06:00:00Z')
    await event(id,'task_updated','2026-11-02T08:00:00Z',{changes:{title:{from:'Октябрьский заголовок',to:'Ноябрьский заголовок'}}})
    await event(id,'task_completed','2026-11-02T09:00:00Z',{responsibleIds:[person.lead],resultComment:'Ноябрьский результат'})
    const reviewed = await task('Приёмка в понедельник','director','lead',{status:'done',completedAt:new Date('2026-11-02T11:00:00Z')})
    await event(reviewed,'task_submitted','2026-10-31T17:00:00Z',{reviewRequired:true})
    await event(reviewed,'task_completed','2026-11-02T11:00:00Z')
    const midnight = await task('Начало ноября','lead','lead',{status:'done',completedAt:new Date('2026-10-31T21:00:00Z')})
    await event(midnight,'task_completed','2026-10-31T21:00:00Z')
    const first = await task('Начало октября','lead','lead',{status:'done',completedAt:new Date('2026-09-30T21:00:00Z')})
    await event(first,'task_completed','2026-09-30T21:00:00Z')
    const window: ManagerSummaryWindow = { period:'month',from:'2026-10-01',to:'2026-10-31',start:new Date('2026-09-30T21:00:00Z'),end:new Date('2026-10-31T21:00:00Z'),endExclusive:true,scheduledAt:new Date('2026-11-02T15:00:00Z') }
    const report = (await read(window)).get(person.director)!
    expect(report.tasks.map(t=>t.taskId)).toEqual([id,first])
    expect(report.tasks[0]).toMatchObject({ title:'Октябрьский заголовок', assignees:[{id:person.peer,name:'peer Тестов'}], result:'Октябрьский результат', completedAt:'2026-10-31T19:30:00.000Z' })
    expect(report.tasks[0]!.events.map(e=>e.text)).toEqual(['Результат сдан','Задача завершена'])
  })

  it('rejects cancellation, reopening or reassignment before the cutoff, but keeps a later second completion only once', async () => {
    const window = week('2026-09-07','2026-09-11')
    const cases = ['task_cancelled','task_reopened','task_updated','second']
    const ids: string[] = []
    for (const type of cases) {
      const id = await task(type,'lead','lead',{status:'done',completedAt:new Date('2026-09-09T09:00:00Z')})
      await event(id,'task_completed','2026-09-09T09:00:00Z',{resultComment:'Первый'})
      await event(id,type==='second'?'task_reopened':type,'2026-09-10T09:00:00Z',{changes:{responsibleId:{from:person.lead,to:person.worker}}})
      if (type==='second') await event(id,'task_completed','2026-09-11T09:00:00Z',{resultComment:'Второй'})
      ids.push(id)
    }
    expect((await read(window)).get(person.director)!.tasks).toMatchObject([{ taskId:ids[3],result:'Второй' }])
  })

  it('supports legacy rows and first handover before-images without delivering branch data after access is lost', async () => {
    const window = week('2026-06-15','2026-06-19')
    const at = '2026-06-18T09:00:00Z'
    const legacy = await task('Старая задача','other','lead',{status:'done',completedAt:new Date(at),resultComment:'Старый результат'})
    const historical = await task('Смена ответственного','director','otherEmployee',{status:'in_progress',resultComment:'Поздний результат'})
    await event(historical,'task_completed',at,{})
    await event(historical,'task_updated','2026-06-20T09:00:00Z',{changes:{responsibleId:{from:person.lead,to:person.otherEmployee}}})
    const hidden = await task('Скрыто после переназначения','other','otherEmployee',{status:'in_progress'})
    await event(hidden,'task_completed',at,{responsibleIds:[person.worker]})
    await event(hidden,'task_reopened','2026-06-22T09:00:00Z')
    const reports = await read(window)
    const entries = reports.get(person.director)!.tasks
    expect(entries.find(t=>t.taskId===legacy)).toMatchObject({result:'Старый результат',events:[]})
    expect(entries.find(t=>t.taskId===historical)).toMatchObject({personal:true,result:null,assignees:[{id:person.lead,name:'lead Тестов'}]})
    expect(reports.get(person.lead)!.tasks).toEqual([])
    expect([...reports.values()].flatMap(r=>r.tasks).some(t=>t.taskId===hidden)).toBe(false)
  })
})
