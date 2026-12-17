import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { attachments, notifications, taskEvents, tasks, units, users } from '../db/schema'
import type { Company, Person } from '../test/company'
import { TEST_DATABASE_URL } from '../test/test-db'
import { calendarSources, datesContext, moscowNow, workdaysAfter } from './tools/read-context'
import { compareKeys, paginate, parseSortKey, sortKeyOf } from './tools/read-list'
import { decodeCursor, encodeCursor } from './tools/read-cursor'
import { detailsText, eventDetails } from './tools/read-history'
import { allowedActionNames, blockedReasons } from './tools/read-task'
import { text, TOMORROW, useMcp, type ToolResult } from './test-helpers'
import { allowedActions, buildOrg, type Actor, type Task } from '@task-manager/shared/model'

/**
 * The reading tools of stage 5.1 (M1): list_tasks, get_task, who_is_busy, get_context, get_history, list_comments,
 * my_queue, list_notifications, mark_notifications_read. Fixtures go through the web API and straight into the
 * tables, not through the write tools of the other agents. The people tools are in people.test.ts.
 */

type NewTask = typeof tasks.$inferInsert

// Dropping the test database (useMcp's afterAll) takes longer than the default 10 s when several suites run at once.
vi.setConfig({ hookTimeout: 60_000 })

const fakeTask = (over: Partial<Task>): Task => ({
  id: randomUUID(),
  parentId: null,
  title: 'Задача',
  description: '',
  authorId: 'a',
  responsibleId: 'b',
  divisionScope: 'unspecified',
  divisionId: null,
  coexecutorIds: [],
  observerIds: [],
  status: 'new',
  priority: 'medium',
  dueDate: '2099-01-02',
  dueTime: null,
  startDate: null,
  requiresDocument: false,
  requireResultComment: false,
  resultComment: null,
  lastSubmittedAt: null,
  cancelled: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  completedAt: null,
  seenAt: null,
  startedAt: null,
  declinedAt: null,
  declineComment: null,
  attachmentCount: 0,
  checklist: { done: 0, total: 0 },
  subtasks: { done: 0, total: 0 },
  commentCount: 0,
  ...over,
})

describe('cursors and the stable order of the list', () => {
  it('orders by due date, due time (no time after the timed ones of that day), creation and id', () => {
    const a = fakeTask({ id: 'a', dueDate: '2099-01-02', dueTime: '09:00' })
    const b = fakeTask({ id: 'b', dueDate: '2099-01-02', dueTime: '23:30' })
    const c = fakeTask({ id: 'c', dueDate: '2099-01-02', dueTime: null })
    const d = fakeTask({ id: 'd', dueDate: '2099-01-01', dueTime: null })
    const sameDayOlder = fakeTask({ id: 'z', dueDate: '2099-01-02', dueTime: null, createdAt: '2025-01-01T00:00:00.000Z' })
    const order = paginate([c, b, a, d, sameDayOlder], 10, null).tasks.map((task) => task.id)
    expect(order).toEqual(['d', 'a', 'b', 'z', 'c'])
    // Equal in everything but the id.
    expect(compareKeys(sortKeyOf(fakeTask({ id: 'x' })), sortKeyOf(fakeTask({ id: 'y' })))).toBeLessThan(0)
  })

  it('pages by the key of the last task, not by an offset', () => {
    const idOf = (name: string) => `00000000-0000-4000-8000-${[...name].map((char) => char.charCodeAt(0).toString(16)).join('').padStart(12, '0')}`
    const all = Array.from({ length: 7 }, (_, i) => fakeTask({ id: idOf(`t${i}`), dueDate: `2099-01-0${i + 1}` }))
    const first = paginate(all, 3, null)
    expect(first).toMatchObject({ total: 7, hasMore: true })
    expect(first.tasks.map((task) => task.id)).toEqual(['t0', 't1', 't2'].map(idOf))
    const key = parseSortKey(decodeCursor(first.nextCursor!))
    expect(key).toEqual(sortKeyOf(all[2]!))
    // A task in front of the cursor appears or disappears: the rest stays where it is.
    const changed = [...all.filter((task) => task.id !== idOf('t1')), fakeTask({ id: idOf('new'), dueDate: '2099-01-01', createdAt: '2027-01-01T00:00:00.000Z' })]
    expect(paginate(changed, 3, key).tasks.map((task) => task.id)).toEqual(['t3', 't4', 't5'].map(idOf))
    const last = paginate(all, 3, parseSortKey(decodeCursor(paginate(all, 6, null).nextCursor!)))
    expect(last).toMatchObject({ hasMore: false, nextCursor: null })
    expect(last.tasks.map((task) => task.id)).toEqual([idOf('t6')])
  })

  it('refuses a cursor it did not hand out', () => {
    expect(parseSortKey(null)).toBeNull()
    expect(parseSortKey(decodeCursor('не-курсор'))).toBeNull()
    expect(parseSortKey(decodeCursor(Buffer.from('[1,2]').toString('base64url')))).toBeNull()
    expect(parseSortKey(decodeCursor(encodeCursor({ d: '2099-13-45', t: null, c: '2026-01-01T00:00:00.000Z', i: randomUUID() })))).toBeNull()
    expect(parseSortKey(decodeCursor(encodeCursor({ d: '2099-01-02', t: '25:99', c: '2026-01-01T00:00:00.000Z', i: randomUUID() })))).toBeNull()
    expect(parseSortKey(decodeCursor(encodeCursor({ d: '2099-01-02', t: null, c: 'вчера', i: randomUUID() })))).toBeNull()
    expect(parseSortKey(decodeCursor(encodeCursor({ d: '2099-01-02', t: null, c: '2026-01-01T00:00:00.000Z', i: 'x' })))).toBeNull()
  })
})

describe('the context: date, weekday and working days', () => {
  it('knows the Moscow date and weekday of an instant', () => {
    // 21:30 UTC on the 3rd is already the 4th in Moscow.
    expect(moscowNow(new Date('2026-11-03T21:30:00Z'))).toEqual({ date: '2026-11-04', time: '00:30', weekday: 'среда', timezone: 'Europe/Moscow' })
    expect(moscowNow(new Date('2026-10-27T09:05:00Z')).weekday).toBe('вторник')
  })

  it('skips weekends and holidays: 2026-11-04 is a day off', () => {
    expect(workdaysAfter('2026-11-03', 5)).toEqual(['2026-11-05', '2026-11-06', '2026-11-09', '2026-11-10', '2026-11-11'])
    // The decree moves 2027-02-20 (Saturday) to a working day.
    expect(workdaysAfter('2027-02-18', 3)).toEqual(['2027-02-19', '2027-02-20', '2027-02-24'])
  })

  it('puts the whole date answer together: 2026-11-04 is a holiday, the next working days skip it', () => {
    const holiday = datesContext(new Date('2026-11-04T09:00:00Z'))
    expect(holiday).toEqual({
      now: { date: '2026-11-04', time: '12:00', weekday: 'среда', timezone: 'Europe/Moscow' },
      today_is_workday: false,
      next_workdays: ['2026-11-05', '2026-11-06', '2026-11-09', '2026-11-10', '2026-11-11'],
      calendar: [
        { year: 2026, source: 'decree' },
        { year: 2027, source: 'decree' },
      ],
    })
    // An ordinary Tuesday, and a Saturday.
    expect(datesContext(new Date('2026-10-27T09:00:00Z'))).toMatchObject({ today_is_workday: true, next_workdays: ['2026-10-28', '2026-10-29', '2026-10-30', '2026-11-02', '2026-11-03'] })
    expect(datesContext(new Date('2026-10-31T09:00:00Z'))).toMatchObject({ now: { weekday: 'суббота' }, today_is_workday: false })
    // A year without a decree: Labour Code holidays only (4 November 2028 is a Saturday, so Monday the 6th is off).
    const later = datesContext(new Date('2028-11-02T09:00:00Z'))
    expect(later.calendar).toEqual([
      { year: 2028, source: 'labor_code' },
      { year: 2029, source: 'labor_code' },
    ])
    expect(later.next_workdays.slice(0, 2)).toEqual(['2028-11-03', '2028-11-07'])
  })

  it('says for which years there is a decree and for which only the Labour Code holidays', () => {
    expect(calendarSources('2026-10-27')).toEqual([
      { year: 2026, source: 'decree' },
      { year: 2027, source: 'decree' },
    ])
    expect(calendarSources('2027-06-01')).toEqual([
      { year: 2027, source: 'decree' },
      { year: 2028, source: 'labor_code' },
    ])
  })
})

describe('what a history record says', () => {
  const name = (id: string) => `Имя ${id}`

  it('turns the payload of an event into before and after with names', () => {
    expect(eventDetails('due_changed', { from: { dueDate: '2099-01-02', dueTime: null }, to: { dueDate: '2099-01-09', dueTime: '10:00' } }, name)).toEqual({
      due: { from: '2099-01-02', to: '2099-01-09 10:00' },
    })
    expect(eventDetails('task_updated', { changes: { responsibleId: { from: 'a', to: 'b' }, priority: { from: 'medium', to: 'high' }, title: { from: 'x', to: 'y' } } }, name)).toEqual({
      responsible: { from: 'Имя a', to: 'Имя b' },
      priority: { from: 'Средний', to: 'Высокий' },
      fields: ['название'],
    })
    expect(eventDetails('coexecutors_changed', { added: ['a'], removed: ['b', 'c'] }, name)).toEqual({ coexecutors: { added: ['Имя a'], removed: ['Имя b', 'Имя c'] } })
    expect(eventDetails('hot_set', { from: null }, name)).toEqual({ priority: { from: null, to: 'Горит' } })
    expect(eventDetails('checklist_item_updated', { itemId: 'i', changes: { done: { from: false, to: true } } }, name)).toEqual({ done: true, done_change: { from: false, to: true } })
    expect(eventDetails('checklist_item_updated', { itemId: 'i', changes: { done: { from: false, to: true } } }, name, (itemId) => `Пункт ${itemId}`)).toEqual({ item: 'Пункт i', done: true, done_change: { from: false, to: true } })
    expect(eventDetails('checklist_item_updated', { itemId: 'i', changes: { text: { from: 'a', to: 'b' } } }, name, () => 'не это')).toEqual({ item: 'b', item_change: { from: 'a', to: 'b' } })
    expect(eventDetails('checklist_item_added', { itemId: 'i', text: 'Собрать материалы' }, name)).toEqual({ item: 'Собрать материалы' })
    expect(eventDetails('task_completed', { from: 'in_progress', to: 'done' }, name)).toEqual({})
    // Odd payloads do not break the answer.
    expect(eventDetails('due_changed', { to: 5 }, name)).toEqual({})
    expect(eventDetails('coexecutors_changed', { added: 'a' }, name)).toEqual({ coexecutors: { added: [], removed: [] } })
  })
})

describe('what stands in the way of an action', () => {
  // o is the owner, a the author, r the responsible (below the author).
  const org = buildOrg([
    { id: 'o', role: 'owner', managerId: null, disabled: false },
    { id: 'a', role: 'member', managerId: 'o', disabled: false },
    { id: 'r', role: 'member', managerId: 'a', disabled: false },
  ])
  type Who = 'o' | 'a' | 'r'
  const actorOf = (id: Who): Actor => ({ id, role: id === 'o' ? 'owner' : 'member', isAdmin: id === 'o' })
  const now = new Date('2026-10-27T10:00:00Z')
  const inputOf = (who: Who, task: Task, extra: Partial<Parameters<typeof blockedReasons>[0]> = {}) => {
    const actor = actorOf(who)
    return {
      actor,
      task,
      allowed: allowedActions(actor, task, { org }),
      allowedIfNotHot: allowedActions(actor, { ...task, priority: 'medium' }, { org }),
      hasPendingDueRequest: false,
      lastPingAt: null,
      now,
      attachUrl: 'https://tasks.example.test/?task=t&attach=1',
      canAttachFiles: false,
      ...extra,
    }
  }
  const open = fakeTask({ authorId: 'a', responsibleId: 'r' })
  const codes = (who: Who, task: Task, extra: Partial<Parameters<typeof blockedReasons>[0]> = {}) =>
    blockedReasons(inputOf(who, task, extra)).map((reason) => `${reason.action}:${reason.code}`)
  const names = (who: Who, task: Task) => allowedActionNames(allowedActions(actorOf(who), task, { org }))

  it('asks for the document and for the reasons, and nothing else of an ordinary open task', () => {
    expect(codes('r', open)).toEqual(['decline:comment_required'])
    expect(codes('a', open)).toEqual(['cancel:comment_required'])
    expect(codes('o', open)).toEqual(['cancel:comment_required'])
    const needsDocument = fakeTask({ authorId: 'a', responsibleId: 'r', requiresDocument: true })
    expect(codes('r', needsDocument)).toEqual(['complete:document_required', 'decline:comment_required'])
    // Only the responsible submits a result; the author cannot complete on their behalf (review workflow).
    expect(codes('a', needsDocument)).toEqual(['cancel:comment_required'])
    expect(codes('r', { ...needsDocument, attachmentCount: 1 })).toEqual(['decline:comment_required'])
    // Claude cannot pass a file on: the message gives the link that opens the task on its files.
    const viaLink = blockedReasons(inputOf('r', needsDocument))[0]!.message
    expect(viaLink).toContain('https://tasks.example.test/?task=t&attach=1')
    expect(viaLink).toContain('«Прикрепить»')
    expect(viaLink).not.toContain('attach_file')
    // ChatGPT has attach_file as well.
    const viaTool = blockedReasons(inputOf('r', needsDocument, { canAttachFiles: true }))[0]!.message
    expect(viaTool).toContain('attach_file')
    expect(viaTool).toContain('https://tasks.example.test/?task=t&attach=1')
  })

  it("refuses to decline one's own task, and a finished task offers only the reopening", () => {
    const own = fakeTask({ authorId: 'r', responsibleId: 'r' })
    expect(codes('r', own)).toEqual(['cancel:comment_required', 'decline:forbidden'])
    const done = fakeTask({ authorId: 'a', responsibleId: 'r', status: 'done', completedAt: '2026-10-20T10:00:00.000Z' })
    expect(codes('a', done)).toEqual(['reopen:comment_required', 'comment:forbidden', 'edit:forbidden'])
    expect(codes('r', done)).toEqual(['comment:forbidden'])
    expect(names('a', done)).toEqual(['reopen'])
    expect(names('r', done)).toEqual([])
  })

  it('explains the hot task, the pending request and the reminder cooldown', () => {
    const hot = fakeTask({ authorId: 'a', responsibleId: 'r', priority: 'hot' })
    expect(codes('r', hot)).toEqual(['decline:comment_required', 'request_due_change:forbidden'])
    expect(codes('a', hot)).toEqual(['cancel:comment_required'])
    expect(codes('r', open, { hasPendingDueRequest: true })).toEqual(['decline:comment_required', 'request_due_change:due_request_pending'])

    const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000)
    const waiting = blockedReasons(inputOf('a', open, { lastPingAt: ago(10) })).find((reason) => reason.action === 'remind')
    expect(waiting).toEqual({ action: 'remind', code: 'conflict', message: 'Уже напоминали в 12:50 по Москве. Повторить можно через 20 мин.' })
    expect(codes('a', open, { lastPingAt: ago(31) })).toEqual(['cancel:comment_required'])
    // Whoever may not remind is told nothing about it.
    expect(codes('r', open, { lastPingAt: ago(10) })).toEqual(['decline:comment_required'])
  })

  it('names the policy flags as the actions of the card; the checklist follows editing or driving the task', () => {
    expect(names('r', open)).toEqual(['accept', 'decline', 'complete', 'request_due_change', 'manage_coexecutors', 'add_subtask', 'comment', 'edit_checklist'])
    const author = ['cancel', 'edit', 'change_due', 'decide_due_request', 'set_hot', 'set_priority', 'manage_coexecutors', 'add_subtask', 'comment', 'edit_checklist', 'remind']
    expect(names('a', open)).toEqual(author)
    expect(names('o', open)).toEqual(author)
    // A declined task: the responsible has stepped back and may only write.
    const declined = fakeTask({ authorId: 'a', responsibleId: 'r', declinedAt: '2026-10-26T10:00:00.000Z', declineComment: 'Нет времени' })
    expect(names('r', declined)).toEqual(['comment'])
    expect(names('a', declined).filter((action) => action !== 'remind')).toEqual(author.filter((action) => action !== 'remind'))
    expect(names('a', declined)).not.toContain('remind')
  })

  it('writes the details of a history record as a short phrase', () => {
    expect(detailsText({ due: { from: '2099-01-02', to: '2099-01-09' } }, 'due_changed')).toBe('2099-01-02 → 2099-01-09')
    expect(detailsText({ due: { from: '2099-01-02', to: '2099-01-09' } }, 'task_updated')).toBe('срок 2099-01-02 → 2099-01-09')
    expect(detailsText({ responsible: { from: null, to: 'Иван' }, due: { from: null, to: '2099-01-02' }, priority: { from: null, to: 'Средний' } }, 'task_created')).toBe(
      'ответственный Иван; срок 2099-01-02; приоритет Средний',
    )
    expect(detailsText({ coexecutors: { added: ['А'], removed: ['Б'] } }, 'coexecutors_changed')).toBe('+А, −Б')
    expect(detailsText({ item: 'Собрать материалы', done: false })).toBe('пункт «Собрать материалы», отметка снята')
    expect(detailsText({ fields: ['название', 'описание'], result: 'ок' })).toBe('изменено: название, описание; ок')
    expect(detailsText({})).toBe('')
  })
})

describe.skipIf(!TEST_DATABASE_URL)('reading tools over real data', { timeout: 60_000 }, () => {
  const mcp = useMcp()
  const { tool } = mcp
  const id = (who: Person) => mcp.company.ids[who]
  const api: Company['call'] = (...args) => mcp.company.call(...args)
  const db = () => mcp.testDb.db

  /** A task through the web API (the service the assistant uses), so these tests do not lean on the write tools. */
  async function make(author: Person, responsible: Person, body: Record<string, unknown> = {}) {
    const response = await api(author, 'POST', '/api/tasks', { title: 'Задача', dueDate: TOMORROW, responsibleId: id(responsible), ...body })
    expect(response.statusCode, response.body).toBe(201)
    return response.json<{ id: string; title: string }>()
  }

  const ok = (result: ToolResult) => {
    expect(result.isError, text(result)).toBeUndefined()
    return result.structuredContent!
  }
  const titles = (result: ToolResult) => ok(result).tasks.map((task: { title: string }) => task.title)
  const ids = (result: ToolResult) => ok(result).tasks.map((task: { id: string }) => task.id)

  /** Tasks straight into the table: the pagination tests need hundreds of them. */
  async function insert(rows: NewTask[]) {
    const inserted = []
    for (let from = 0; from < rows.length; from += 200) {
      inserted.push(...(await db().insert(tasks).values(rows.slice(from, from + 200)).returning({ id: tasks.id })))
    }
    return inserted.map((row) => row.id)
  }
  const day = (offset: number) => new Date(Date.UTC(2099, 1, 1 + offset)).toISOString().slice(0, 10)
  /** `count` tasks of one tag, due on consecutive days and created in the same order. */
  const series = (tag: string, count: number, over: (i: number) => Partial<NewTask> = () => ({})): NewTask[] =>
    Array.from({ length: count }, (_, i) => ({
      title: `${tag} номер ${i}`,
      authorId: id('m1'),
      responsibleId: id('e1'),
      dueDate: day(i),
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 0, i)),
      ...over(i),
    }))

  /** Reads every page of list_tasks the way the assistant is told to. */
  async function walk(who: Person, args: Record<string, unknown>, limit: number) {
    const pages: Record<string, any>[] = []
    let cursor: string | undefined
    for (let guard = 0; guard < 60; guard += 1) {
      const page = ok(await tool(who, 'list_tasks', { ...args, limit, ...(cursor ? { cursor } : {}) }))
      pages.push(page)
      if (!page.has_more) break
      expect(page.next_cursor).toEqual(expect.any(String))
      cursor = page.next_cursor
    }
    expect(pages.at(-1)!.has_more).toBe(false)
    return { pages, ids: pages.flatMap((page) => page.tasks.map((task: { id: string }) => task.id)) as string[] }
  }

  describe('list_tasks: pages', () => {
    it('is empty for nothing, one page for one task', async () => {
      const none = await tool('o', 'list_tasks', { query: 'несуществующеенаименование' })
      expect(none.structuredContent).toEqual({ tasks: [], total: 0, returned_count: 0, has_more: false, next_cursor: null })
      expect(text(none)).toBe('Задач по этим условиям нет.')

      const [only] = await insert(series('единственная', 1))
      const one = ok(await tool('o', 'list_tasks', { query: 'единственная' }))
      expect(one).toMatchObject({ total: 1, returned_count: 1, has_more: false, next_cursor: null })
      expect(one.tasks[0].id).toBe(only)
    })

    it('40 tasks fit one page, 41 need a second one', async () => {
      const forty = await insert(series('сороковая', 40))
      const page = await tool('o', 'list_tasks', { query: 'сороковая' })
      expect(ok(page)).toMatchObject({ total: 40, returned_count: 40, has_more: false, next_cursor: null })
      expect(ids(page)).toEqual(forty)
      expect(text(page)).toMatch(/^Показано 40 из 40\./)

      const fortyOne = await insert(series('сорокпервая', 41))
      const first = await tool('o', 'list_tasks', { query: 'сорокпервая' })
      expect(ok(first)).toMatchObject({ total: 41, returned_count: 40, has_more: true })
      expect(text(first)).toMatch(/^Показано 40 из 41; есть ещё — вызови list_tasks с cursor=\S+ и теми же фильтрами\./)
      expect(text(first)).not.toContain('Уточните фильтр')
      const second = await tool('o', 'list_tasks', { query: 'сорокпервая', cursor: first.structuredContent!.next_cursor })
      expect(ok(second)).toMatchObject({ total: 41, returned_count: 1, has_more: false, next_cursor: null })
      expect([...ids(first), ...ids(second)]).toEqual(fortyOne)
    })

    it('reads 120 tasks without a duplicate or a gap at any page size', async () => {
      const all = await insert(series('сотня', 120))
      for (const limit of [100, 50, 7]) {
        const { pages, ids: seen } = await walk('o', { query: 'сотня' }, limit)
        expect(seen, `limit ${limit}`).toEqual(all)
        expect(new Set(seen).size).toBe(120)
        expect(pages.every((page) => page.total === 120)).toBe(true)
        expect(pages).toHaveLength(Math.ceil(120 / limit))
      }
      // The default page is 40.
      expect(ok(await tool('o', 'list_tasks', { query: 'сотня' }))).toMatchObject({ returned_count: 40, has_more: true })
    })

    it('keeps tasks with the same day, time and creation moment in a fixed order, by id', async () => {
      const same = new Date(Date.UTC(2026, 5, 1))
      const created = await insert(series('ничья', 30, () => ({ dueDate: '2099-05-05', createdAt: same })))
      const { ids: seen } = await walk('o', { query: 'ничья' }, 7)
      expect(seen).toHaveLength(30)
      expect(new Set(seen).size).toBe(30)
      expect(seen).toEqual([...created].sort())
      // And the same on the second read.
      expect((await walk('o', { query: 'ничья' }, 11)).ids).toEqual(seen)
    })

    it('puts a task without a time after the timed ones of its day', async () => {
      await insert([
        { title: 'порядок вечером', authorId: id('m1'), responsibleId: id('e1'), dueDate: '2099-06-01', dueTime: '23:30' },
        { title: 'порядок без времени', authorId: id('m1'), responsibleId: id('e1'), dueDate: '2099-06-01', dueTime: null, createdAt: new Date(Date.UTC(2025, 0, 1)) },
        { title: 'порядок утром', authorId: id('m1'), responsibleId: id('e1'), dueDate: '2099-06-01', dueTime: '09:00' },
        { title: 'порядок накануне', authorId: id('m1'), responsibleId: id('e1'), dueDate: '2099-05-31' },
      ])
      expect(titles(await tool('o', 'list_tasks', { query: 'порядок' }))).toEqual(['порядок накануне', 'порядок утром', 'порядок вечером', 'порядок без времени'])
    })

    it('does not duplicate or lose the unchanged tasks when others change between the pages', async () => {
      const created = await insert(series('движение', 25))
      const first = ok(await tool('o', 'list_tasks', { query: 'движение', limit: 10 }))
      expect(first.tasks.map((task: { id: string }) => task.id)).toEqual(created.slice(0, 10))

      // One task ahead of the cursor moves before it, one already read moves to the end, one new appears in between.
      await db().update(tasks).set({ dueDate: '2098-01-01' }).where(eq(tasks.id, created[15]!))
      await db().update(tasks).set({ dueDate: '2100-01-01' }).where(eq(tasks.id, created[2]!))
      const [fresh] = await insert([{ title: 'движение новая', authorId: id('m1'), responsibleId: id('e1'), dueDate: day(12), createdAt: new Date(Date.UTC(2027, 0, 1)) }])

      const rest: string[] = []
      let cursor = first.next_cursor as string | null
      while (cursor) {
        const page = ok(await tool('o', 'list_tasks', { query: 'движение', limit: 10, cursor }))
        rest.push(...page.tasks.map((task: { id: string }) => task.id))
        cursor = page.next_cursor
      }
      const seen = [...first.tasks.map((task: { id: string }) => task.id), ...rest]
      const unchanged = created.filter((taskId) => taskId !== created[15] && taskId !== created[2])
      for (const taskId of unchanged) expect(seen.filter((seenId) => seenId === taskId), taskId).toHaveLength(1)
      // The changed ones: the one that moved ahead of the cursor is not shown again, the one that moved back is shown once more.
      expect(seen).not.toContain(created[15])
      expect(seen.filter((seenId) => seenId === created[2])).toHaveLength(2)
      expect(seen).toContain(fresh)
    })

    it('refuses a foreign cursor, reversed periods and an out-of-range page size, in Russian', async () => {
      const garbage = await tool('o', 'list_tasks', { cursor: 'не-курсор-вообще' })
      expect(garbage.structuredContent).toMatchObject({ error: true, code: 'validation', category: 'validation', field: 'cursor', retryable: false })
      expect(text(garbage)).toContain('next_cursor')
      const wrongShape = await tool('o', 'list_tasks', { cursor: Buffer.from(JSON.stringify({ d: 'x' })).toString('base64url') })
      expect(wrongShape.structuredContent).toMatchObject({ code: 'validation', field: 'cursor' })

      const dueBackwards = await tool('o', 'list_tasks', { due_from: '2099-03-05', due_to: '2099-03-01' })
      expect(dueBackwards.structuredContent).toMatchObject({ code: 'validation', category: 'validation', field: 'due_from' })
      const closedBackwards = await tool('o', 'list_tasks', { closed_from: '2026-11-05', closed_to: '2026-11-01' })
      expect(closedBackwards.structuredContent).toMatchObject({ code: 'validation', field: 'closed_from' })

      // An empty cursor is none: some clients send empty strings for what they do not use.
      expect(ok(await tool('o', 'list_tasks', { cursor: '', limit: 1 })).returned_count).toBe(1)
      expect(text(await tool('o', 'list_tasks', { limit: 0 }))).toBe('Параметр limit: не меньше 1.')
      expect(text(await tool('o', 'list_tasks', { limit: 101 }))).toBe('Параметр limit: не больше 100.')
      expect(text(await tool('o', 'list_tasks', { due_from: '5 ноября' }))).toBe('Параметр due_from: Ожидается дата YYYY-MM-DD.')
    })
  })

  describe('list_tasks: filters', () => {
    // Fixed set: A, B, C, D, E (done), sub (a subtask of A), F (declined), G (cancelled).
    const set: Record<string, string> = {}

    beforeAll(async () => {
      // e1 works in «Дизайн», e2 in «Закупки».
      const [design] = await db().select({ id: units.id }).from(units).where(eq(units.name, 'Дизайн'))
      const [procurement] = await db().select({ id: units.id }).from(units).where(eq(units.name, 'Закупки'))
      await db().update(users).set({ unitId: design!.id }).where(eq(users.id, id('e1')))
      await db().update(users).set({ unitId: procurement!.id }).where(eq(users.id, id('e2')))
      const rows: [string, NewTask][] = [
        ['A', { title: 'комбо A', authorId: id('m1'), responsibleId: id('e1'), priority: 'high', dueDate: '2099-04-01' }],
        ['B', { title: 'комбо B', authorId: id('m1'), responsibleId: id('e1'), priority: 'low', dueDate: '2099-04-02' }],
        ['C', { title: 'комбо C', authorId: id('m1'), responsibleId: id('e2'), priority: 'high', status: 'in_progress', dueDate: '2099-04-03' }],
        ['D', { title: 'комбо D', authorId: id('l2'), responsibleId: id('e1'), priority: 'high', status: 'in_progress', dueDate: '2099-04-04' }],
        // Completed at 00:30 on 21 October in Moscow, which is still the 20th in UTC.
        ['E', { title: 'комбо E', authorId: id('m1'), responsibleId: id('e1'), priority: 'high', status: 'done', completedAt: new Date('2026-10-20T21:30:00Z'), dueDate: '2099-04-05' }],
        ['F', { title: 'комбо F', authorId: id('m1'), responsibleId: id('e1'), declinedAt: new Date(), declineComment: 'нет времени', dueDate: '2099-04-07' }],
        ['G', { title: 'комбо G', authorId: id('m1'), responsibleId: id('e1'), status: 'done', cancelled: true, completedAt: new Date('2026-11-02T10:00:00Z'), dueDate: '2099-04-08' }],
      ]
      for (const [key, row] of rows) set[key] = (await insert([row]))[0]!
      set.sub = (await insert([{ title: 'комбо подзадача', authorId: id('m1'), responsibleId: id('e1'), parentId: set.A!, dueDate: '2099-04-06' }]))[0]!
      expect(Object.keys(set)).toHaveLength(8)
    }, 60_000)

    const find = async (args: Record<string, unknown>, who: Person = 'o') => {
      const result = await tool(who, 'list_tasks', { query: 'комбо', ...args })
      return titles(result).map((title: string) => title.replace('комбо ', ''))
    }

    it('filters by people, priority, status and level, and the filters add up', async () => {
      expect(await find({})).toEqual(['A', 'B', 'C', 'D', 'E', 'подзадача', 'F', 'G'])
      expect(await find({ responsible: 'e2' })).toEqual(['C'])
      expect(await find({ responsible: 'я' }, 'e1')).toEqual(['A', 'B', 'D', 'E', 'подзадача', 'F', 'G'])
      expect(await find({ author: 'l2' })).toEqual(['D'])
      expect(await find({ author: 'M1' })).toEqual(['A', 'B', 'C', 'E', 'подзадача', 'F', 'G'])
      expect(await find({ priority: 'high' })).toEqual(['A', 'C', 'D', 'E'])
      expect(await find({ status: 'in_progress' })).toEqual(['C', 'D'])
      expect(await find({ status: 'done' })).toEqual(['E', 'G'])
      expect(await find({ level: 'sub' })).toEqual(['подзадача'])
      expect(await find({ level: 'top' })).toEqual(['A', 'B', 'C', 'D', 'E', 'F', 'G'])
      expect(await find({ author: 'm1', priority: 'high', responsible: 'e1' })).toEqual(['A', 'E'])
      expect(await find({ author: 'm1', priority: 'high', responsible: 'e1', status: 'new' })).toEqual(['A'])
      expect(await find({ mine: true, level: 'top', declined: false, cancelled: false }, 'e1')).toEqual(['A', 'B', 'D', 'E'])
    })

    it('filters by declined, cancelled, the due period and the closing period', async () => {
      expect(await find({ declined: true })).toEqual(['F'])
      expect(await find({ declined: false })).toEqual(['A', 'B', 'C', 'D', 'E', 'подзадача', 'G'])
      expect(await find({ cancelled: true })).toEqual(['G'])
      expect(await find({ cancelled: false })).toEqual(['A', 'B', 'C', 'D', 'E', 'подзадача', 'F'])
      expect(await find({ due_from: '2099-04-02', due_to: '2099-04-04' })).toEqual(['B', 'C', 'D'])
      expect(await find({ due_from: '2099-04-07' })).toEqual(['F', 'G'])
      expect(await find({ due_to: '2099-04-01' })).toEqual(['A'])
      // «Закрыта с … по …»: Moscow days, both ends included; done tasks show up on their own.
      expect(await find({ closed_from: '2026-10-21', closed_to: '2026-10-21' })).toEqual(['E'])
      expect(await find({ closed_to: '2026-10-20' })).toEqual([])
      expect(await find({ closed_from: '2026-10-21' })).toEqual(['E', 'G'])
      expect(await find({ closed_from: '2026-11-02', closed_to: '2026-11-02' })).toEqual(['G'])
      expect(await find({ closed_from: '2026-10-21', cancelled: true })).toEqual(['G'])
    })

    it('finds the unit of the responsible by its name, and refuses an unknown or ambiguous one with the choices', async () => {
      expect(await find({ unit: 'Дизайн' })).toEqual(['A', 'B', 'D', 'E', 'подзадача', 'F', 'G'])
      expect(await find({ unit: 'закупки' })).toEqual(['C'])
      expect(await find({ unit: 'ДИЗАЙН' }, 'e1')).toEqual(['A', 'B', 'D', 'E', 'подзадача', 'F', 'G'])

      const unknown = await tool('o', 'list_tasks', { unit: 'Космос' })
      expect(unknown.structuredContent).toMatchObject({ code: 'unknown_unit', category: 'validation', field: 'unit' })
      expect(unknown.structuredContent!.details.units.map((unit: { name: string }) => unit.name)).toEqual(expect.arrayContaining(['Дизайн', 'Закупки']))
      expect(text(unknown)).toContain('«Дизайн»')

      await db().insert(units).values([{ name: 'Склад север' }, { name: 'Склад юг' }])
      const ambiguous = await tool('o', 'list_tasks', { unit: 'склад' })
      expect(ambiguous.structuredContent).toMatchObject({ code: 'ambiguous_unit', category: 'validation', field: 'unit' })
      expect(ambiguous.structuredContent!.details.units.map((unit: { name: string }) => unit.name).sort()).toEqual(['Склад север', 'Склад юг'])
      expect((await tool('o', 'list_tasks', { unit: 'склад юг' })).isError).toBeUndefined()
    })

    it('searches the title, the description, the name of the responsible and the chat, ё = е', async () => {
      const task = await make('m1', 'e2', { title: 'Покрасить забор', description: 'Охра, два слоя' })
      expect(titles(await tool('m1', 'list_tasks', { query: 'ПОКРАСИТЬ' }))).toContain('Покрасить забор')
      expect(titles(await tool('m1', 'list_tasks', { query: 'охра слоя' }))).toEqual(['Покрасить забор'])
      expect(titles(await tool('m1', 'list_tasks', { query: 'e2 тестов покрасить' }))).toEqual(['Покрасить забор'])
      expect(titles(await tool('m1', 'list_tasks', { query: 'покрасить синий' }))).toEqual([])

      // A word that is only in the chat of the task.
      await api('e2', 'POST', `/api/chats/${task.id}/messages`, { body: 'Краску привезут завтра, доставка подождёт' })
      expect(titles(await tool('m1', 'list_tasks', { query: 'доставка' }))).toEqual(['Покрасить забор'])
      expect(titles(await tool('m1', 'list_tasks', { query: 'подождет доставка' }))).toEqual(['Покрасить забор'])
      // The chat match goes along with the other filters.
      expect(titles(await tool('m1', 'list_tasks', { query: 'доставка', responsible: 'e1' }))).toEqual([])
      expect(titles(await tool('m1', 'list_tasks', { query: 'доставка', responsible: 'e2' }))).toEqual(['Покрасить забор'])
      // Whoever does not see the task does not find it by its chat either.
      expect(titles(await tool('e3', 'list_tasks', { query: 'доставка' }))).toEqual([])
    })

    it('names the person it could not find, with a few look-alikes', async () => {
      const unknown = await tool('o', 'list_tasks', { author: 'Зорро' })
      expect(unknown.structuredContent).toMatchObject({ code: 'unknown_person', field: 'author', candidates: [] })
      const typo = await tool('o', 'list_tasks', { responsible: 'Тестова' })
      expect(typo.structuredContent).toMatchObject({ code: 'unknown_person', field: 'responsible' })
      expect(typo.structuredContent!.candidates.length).toBeLessThanOrEqual(5)
    })
  })

  describe('get_task', () => {
    const actionsOf = async (who: Person, taskId: string) => ok(await tool(who, 'get_task', { task_id: taskId })).allowed_actions as string[]
    const blockedOf = async (who: Person, taskId: string) => ok(await tool(who, 'get_task', { task_id: taskId })).blocked_reasons as { action: string; code: string; message: string }[]

    it('shows the required document before anyone tries to finish, and the files once there are some', async () => {
      const task = await make('m1', 'e1', { title: 'Акт приёмки', requiresDocument: true })
      const result = await tool('e1', 'get_task', { task_id: task.id })
      const card = ok(result)
      expect(card.task).toMatchObject({ requires_document: true, attachment_count: 0 })
      expect(card.files).toEqual([])
      expect(card.allowed_actions).toContain('complete')
      const blocked = card.blocked_reasons.find((reason: { action: string }) => reason.action === 'complete')
      expect(blocked).toMatchObject({ code: 'document_required' })
      expect(blocked.message).toContain(card.task.url)
      expect(text(result)).toContain('нужен документ — не приложен')
      expect(text(result)).toContain('Нужен документ')

      // The refusal of the action itself says the same.
      const refused = await tool('e1', 'change_status', { task_id: task.id, status: 'done' })
      expect(refused.structuredContent).toMatchObject({ code: 'document_required', category: 'rule' })

      await db().insert(attachments).values({ taskId: task.id, storageKey: `tests/${randomUUID()}`, fileName: 'акт.pdf', sizeBytes: 12345, mime: 'application/pdf', uploadedBy: id('e1') })
      const attached = await tool('e1', 'get_task', { task_id: task.id })
      const after = ok(attached)
      expect(after.files).toEqual([{ id: expect.any(String), name: 'акт.pdf', size: 12345, created_at: expect.any(String), author: 'E1 Тестов', source: 'task', comment_id: null }])
      expect(after.blocked_reasons.some((reason: { action: string }) => reason.action === 'complete')).toBe(false)
      expect(after.task.attachment_count).toBe(1)
      expect(text(attached)).toContain('акт.pdf')
      // No way to open the file from here.
      expect(JSON.stringify(after.files)).not.toContain('/api/attachments')
      expect(Object.keys(after.files[0]).sort()).toEqual(['author', 'comment_id', 'created_at', 'id', 'name', 'size', 'source'])
      expect((await tool('e1', 'change_status', { task_id: task.id, status: 'done' })).isError).toBeUndefined()
    })

    it('lists what each role may do with the task', async () => {
      const task = await make('m1', 'e1')
      expect(await actionsOf('e1', task.id)).toEqual(['accept', 'decline', 'complete', 'request_due_change', 'manage_coexecutors', 'add_subtask', 'comment', 'edit_checklist', 'set_personal_reminder'])
      const author = ['manage_observers', 'cancel', 'edit', 'change_due', 'set_hot', 'set_priority', 'manage_coexecutors', 'add_subtask', 'comment', 'edit_checklist', 'remind']
      expect(await actionsOf('m1', task.id)).toEqual(author)
      expect(await actionsOf('o', task.id)).toEqual(author)
      // Hierarchy allows discussion; admin rights allow editing, but do not grant observer management.
      expect(await actionsOf('d1', task.id)).toEqual(['comment'])
      expect(await actionsOf('adm', task.id)).toEqual(author.filter(action => action !== 'manage_observers'))
      // Not a participant and not above them: the task does not exist for them.
      const hidden = await tool('e2', 'get_task', { task_id: task.id })
      expect(hidden.structuredContent).toMatchObject({ code: 'not_found', category: 'not_found' })
    })

    it('says what stands in the way: a reason for cancelling, declining or reopening, and one\'s own task', async () => {
      const task = await make('m1', 'e1', { title: 'Нужна причина' })
      expect(await blockedOf('m1', task.id)).toEqual([{ action: 'cancel', code: 'comment_required', message: expect.stringContaining('Отменить можно только с причиной') }])
      expect(await blockedOf('e1', task.id)).toEqual([{ action: 'decline', code: 'comment_required', message: expect.stringContaining('Отказаться можно только с причиной') }])

      // One's own task cannot be declined, however the reason is worded.
      const own = await make('e1', 'e1', { title: 'Себе' })
      expect(await blockedOf('e1', own.id)).toEqual([
        { action: 'cancel', code: 'comment_required', message: expect.any(String) },
        { action: 'decline', code: 'forbidden', message: expect.stringContaining('поставили себе сами') },
      ])
      expect((await tool('e1', 'decline_task', { task_id: own.id, comment: 'Тест' })).structuredContent).toMatchObject({ code: 'forbidden', category: 'forbidden' })

      // A finished task: only the reopening is left, and that needs a reason; the chat is read-only.
      expect((await api('e1', 'POST', `/api/tasks/${task.id}/transition`, { to: 'done' })).statusCode).toBe(200)
      expect(ok(await tool('m1', 'get_task', { task_id: task.id })).task.status).toBe('review')
      const submitted = (await api('m1', 'GET', `/api/tasks/${task.id}`)).json()
      expect((await api('m1', 'POST', `/api/tasks/${task.id}/review`, { action: 'accept', submissionEventId: submitted.currentSubmission.eventId })).statusCode).toBe(200)
      const closed = ok(await tool('m1', 'get_task', { task_id: task.id }))
      expect(closed.allowed_actions).toEqual(['reopen'])
      expect(closed.blocked_reasons.map((reason: { action: string; code: string }) => [reason.action, reason.code])).toEqual([
        ['reopen', 'comment_required'],
        ['comment', 'forbidden'],
        ['edit', 'forbidden'],
      ])
      expect((await tool('m1', 'change_status', { task_id: task.id, status: 'in_progress' })).structuredContent).toMatchObject({ code: 'comment_required' })
      expect((await tool('m1', 'add_comment', { task_id: task.id, text: 'Поздно' })).structuredContent).toMatchObject({ code: 'forbidden' })
      expect((await tool('m1', 'update_task', { task_id: task.id, title: 'Новое название' })).structuredContent).toMatchObject({ code: 'forbidden' })
      const byResponsible = await tool('e1', 'get_task', { task_id: task.id })
      expect(ok(byResponsible).allowed_actions).toEqual([])
      expect(ok(byResponsible).blocked_reasons.map((reason: { action: string }) => reason.action)).toEqual(['comment'])
      expect(text(byResponsible)).toContain('только читать')
    })

    it('explains why the responsible cannot move the due date of a hot task', async () => {
      const hot = await make('m1', 'e3', { title: 'Горящая для e3', priority: 'hot' })
      expect((await api('e3', 'POST', `/api/tasks/${hot.id}/due-requests`, { dueDate: '2099-03-03', reason: 'Не успеть' })).statusCode).toBe(403)
      const responsible = ok(await tool('e3', 'get_task', { task_id: hot.id }))
      expect(responsible.allowed_actions).not.toContain('request_due_change')
      expect(responsible.blocked_reasons).toContainEqual({ action: 'request_due_change', code: 'forbidden', message: expect.stringContaining('горящей') })
      // The author moves it himself.
      const author = ok(await tool('m1', 'get_task', { task_id: hot.id }))
      expect(author.allowed_actions).toContain('change_due')
      expect(author.blocked_reasons.some((reason: { action: string }) => reason.action === 'request_due_change')).toBe(false)
    })

    it('shows the pending due date request with its id and who asked, and the way to answer it', async () => {
      const task = await make('m1', 'e2', { title: 'Перенос срока' })
      const request = await api('e2', 'POST', `/api/tasks/${task.id}/due-requests`, { dueDate: '2099-01-09', reason: 'Поставка в пути' })
      expect(request.statusCode).toBe(201)
      const asked = ok(await tool('m1', 'get_task', { task_id: task.id }))
      expect(asked.pending_due_request).toEqual({ id: request.json().id, new_due_date: '2099-01-09', new_due_time: null, reason: 'Поставка в пути', requested_by: 'E2 Тестов' })
      expect(asked.allowed_actions).toContain('decide_due_request')
      expect(asked.task.due_date).toBe(TOMORROW)
      // The requester sees the request too, and that another one cannot be sent meanwhile.
      const own = ok(await tool('e2', 'get_task', { task_id: task.id }))
      expect(own.pending_due_request).toMatchObject({ id: request.json().id })
      expect(own.allowed_actions).not.toContain('decide_due_request')
      expect(own.blocked_reasons).toContainEqual({ action: 'request_due_change', code: 'due_request_pending', message: expect.any(String) })
      const again = await api('e2', 'POST', `/api/tasks/${task.id}/due-requests`, { dueDate: '2099-01-10', reason: 'Ещё раз' })
      expect(again.statusCode).toBe(409)
      expect(again.json().error).toBe('due_request_pending')
      // A task nobody asked about has nothing to decide.
      expect((await tool('m1', 'get_task', { task_id: (await make('m1', 'e2')).id })).structuredContent!.pending_due_request).toBeNull()
    })

    it('shows the open «Горит» requests and whose answer they wait for', async () => {
      const { holder, asking, request } = await hotScenario()
      const card = ok(await tool('m1', 'get_task', { task_id: holder.id }))
      const expected = { id: request.id, asking_task: { id: asking.id, title: asking.title }, holder_task: { id: holder.id, title: holder.title }, requested_by: 'L2 Тестов', comment: 'горит клиент' }
      expect(card.hot_requests).toEqual([{ ...expected, waiting_for_me: true }])
      expect(ok(await tool('o', 'get_task', { task_id: holder.id })).hot_requests).toEqual([{ ...expected, waiting_for_me: true }])
      expect(ok(await tool('e1', 'get_task', { task_id: holder.id })).hot_requests).toEqual([{ ...expected, waiting_for_me: false }])
      // The asking task's card shows the same request; its author waits for the answer.
      expect(ok(await tool('l2', 'get_task', { task_id: asking.id })).hot_requests).toEqual([{ ...expected, waiting_for_me: false }])
      expect(ok(await tool('m1', 'get_task', { task_id: asking.id })).hot_requests).toEqual([{ ...expected, waiting_for_me: true }])
      // Both cards say so in their history.
      for (const [who, card] of [['m1', holder], ['l2', asking]] as const) {
        const history = ok(await tool(who, 'get_history', { task_id: card.id })).events
        expect(history[0], card.title).toMatchObject({ type: 'hot_requested', actor: 'L2 Тестов', action: 'попросил(а) «Горит»', comment: 'горит клиент' })
      }
    })

    it('puts the reminder cooldown among the obstacles', async () => {
      const task = await make('m1', 'e1', { title: 'Напомнить' })
      expect(await actionsOf('m1', task.id)).toContain('remind')
      expect((await api('m1', 'POST', `/api/tasks/${task.id}/ping`)).statusCode).toBe(204)
      const card = ok(await tool('m1', 'get_task', { task_id: task.id }))
      expect(card.allowed_actions).toContain('remind')
      const wait = card.blocked_reasons.find((reason: { action: string }) => reason.action === 'remind')
      expect(wait).toMatchObject({ code: 'conflict' })
      expect(wait.message).toMatch(/^Уже напоминали в \d\d:\d\d по Москве\. Повторить можно через \d+ мин\.$/)
      expect((await api('m1', 'POST', `/api/tasks/${task.id}/ping`)).statusCode).toBe(409)
    })

    it('shows the parent, the subtasks the reader sees, and the checklist', async () => {
      const parent = await make('m1', 'e1', { title: 'Родитель' })
      const forE2 = await make('m1', 'e2', { title: 'Подзадача для e2', parentId: parent.id, dueDate: '2099-02-02' })
      const forE1 = await make('m1', 'e1', { title: 'Подзадача для e1', parentId: parent.id, dueDate: '2099-02-03' })
      await api('m1', 'POST', `/api/tasks/${parent.id}/checklist`, { text: 'Первый пункт' })
      const second = (await api('m1', 'POST', `/api/tasks/${parent.id}/checklist`, { text: 'Второй пункт' })).json()
      await api('m1', 'PATCH', `/api/checklist/${second.id}`, { done: true })

      const card = await tool('m1', 'get_task', { task_id: parent.id })
      expect(ok(card).parent).toBeNull()
      expect(ok(card).subtasks).toEqual([
        { id: forE2.id, title: 'Подзадача для e2', status: 'new', responsible: 'E2 Тестов', due_date: '2099-02-02', overdue: false },
        { id: forE1.id, title: 'Подзадача для e1', status: 'new', responsible: 'E1 Тестов', due_date: '2099-02-03', overdue: false },
      ])
      expect(ok(card).checklist).toEqual([
        { id: expect.any(String), text: 'Первый пункт', done: false },
        { id: second.id, text: 'Второй пункт', done: true },
      ])
      // The text carries what the next call needs (claude.ai reads nothing else): the id and the tick of every item and subtask.
      const firstId = ok(card).checklist[0].id as string
      expect(text(card)).toContain('Чек-лист (1/2)')
      expect(text(card)).toContain(`${firstId} — не отмечен: «Первый пункт»`)
      expect(text(card)).toContain(`${second.id} — отмечен: «Второй пункт»`)
      expect(text(card)).toContain('Подзадачи (0/2)')
      expect(text(card)).toContain(`${forE2.id} «Подзадача для e2» — E2 Тестов, срок 2099-02-02`)
      expect(text(card)).toContain(`${forE1.id} «Подзадача для e1» — E1 Тестов, срок 2099-02-03`)

      // The history names the items, also the ticked one (its event has no text) and a removed one.
      const firstItem = ok(card).checklist[0].id as string
      expect((await api('m1', 'DELETE', `/api/checklist/${firstItem}`)).statusCode).toBe(204)
      const log = ok(await tool('m1', 'get_history', { task_id: parent.id })).events as { type: string; details: Record<string, unknown> }[]
      expect(log.slice(0, 4).map((event) => [event.type, event.details])).toEqual([
        ['checklist_item_removed', { item: 'Первый пункт' }],
        ['checklist_item_updated', { item: 'Второй пункт', done: true, done_change: { from: false, to: true } }],
        ['checklist_item_added', { item: 'Второй пункт' }],
        ['checklist_item_added', { item: 'Первый пункт' }],
      ])

      // The subtask knows its parent.
      expect(ok(await tool('e2', 'get_task', { task_id: forE2.id })).parent).toEqual({ id: parent.id, title: 'Родитель' })
      // e2 sees the parent through its own subtask, but only that subtask of it.
      const partial = ok(await tool('e2', 'get_task', { task_id: parent.id }))
      expect(partial.subtasks.map((sub: { id: string }) => sub.id)).toEqual([forE2.id])
      expect(partial.task.subtasks).toEqual({ done: 0, total: 2 })
      // And e3, from the other branch, sees nothing.
      expect((await tool('e3', 'get_task', { task_id: parent.id })).structuredContent).toMatchObject({ code: 'not_found' })
    })

    it('carries the last ten comments with their ids, in the order they were written, and points to the rest', async () => {
      const task = await make('m1', 'e1', { title: 'Много комментариев' })
      const sent: string[] = []
      for (let i = 1; i <= 12; i += 1) {
        const response = await api(i % 2 ? 'm1' : 'e1', 'POST', `/api/chats/${task.id}/messages`, { body: `комментарий ${i}` })
        expect(response.statusCode, response.body).toBe(201)
        sent.push(response.json().id)
      }
      expect((await api('m1', 'PATCH', `/api/messages/${sent[10]}`, { body: 'комментарий 11 (правка)' })).statusCode).toBe(200)
      expect((await tool('e1', 'add_comment', { task_id: task.id, text: 'от нейросети' })).isError).toBeUndefined()
      const result = await tool('m1', 'get_task', { task_id: task.id })
      const { comments, task: card } = ok(result)
      expect(card.comment_count).toBe(13)
      expect(comments).toHaveLength(10)
      expect(comments.map((comment: { text: string }) => comment.text)).toEqual([
        'комментарий 4',
        'комментарий 5',
        'комментарий 6',
        'комментарий 7',
        'комментарий 8',
        'комментарий 9',
        'комментарий 10',
        'комментарий 11 (правка)',
        'комментарий 12',
        'от нейросети',
      ])
      expect(comments[7]).toMatchObject({ id: sent[10], task_id: task.id, author: 'M1 Тестов', edited_at: expect.any(String), via: null })
      expect(comments[9]).toMatchObject({ author: 'E1 Тестов', edited_at: null, via: 'нейросеть' })
      expect(text(result)).toContain('10 из 13, остальные — list_comments')
      // A deleted one is not shown and does not count.
      expect((await api('e1', 'DELETE', `/api/messages/${sent[11]}`)).statusCode).toBe(204)
      const without = ok(await tool('m1', 'get_task', { task_id: task.id }))
      expect(without.task.comment_count).toBe(12)
      expect(without.comments.map((comment: { text: string }) => comment.text)).not.toContain('комментарий 12')
      expect(without.comments).toHaveLength(10)
      expect(ok(await tool('m1', 'get_task', { task_id: (await make('m1', 'e1')).id })).comments).toEqual([])
    })

    it('has a short text: the line of the task, the obstacles, the progress and the link', async () => {
      const task = await make('m1', 'e1', { title: 'Короткий текст', requiresDocument: true, description: 'Описание задачи' })
      const result = await tool('e1', 'get_task', { task_id: task.id })
      const lines = text(result).split('\n')
      expect(lines[0]).toContain(task.id)
      expect(lines.some((line) => line.startsWith('Постановщик: M1 Тестов.'))).toBe(true)
      expect(lines.some((line) => line.startsWith('Описание: Описание задачи'))).toBe(true)
      expect(lines.some((line) => line.startsWith('Что мешает или требует ввода:'))).toBe(true)
      expect(lines.some((line) => line.startsWith('Можно сделать: accept, decline, complete'))).toBe(true)
      expect(lines.some((line) => line === `Ссылка: https://tasks.example.test/?task=${task.id}`)).toBe(true)
      expect(lines.at(-1)).toBe('Комментариев нет.')
      expect(lines.some((line) => line.startsWith(`Приложить файл: https://tasks.example.test/?task=${task.id}&attach=1`))).toBe(true)
      expect(text(result).length).toBeLessThan(2000)
    })
  })

  describe('get_context', () => {
    it('says who «я» is and what that person sees', async () => {
      const before = moscowNow(new Date()).date
      const result = await tool('e1', 'get_context')
      const after = moscowNow(new Date()).date
      const context = ok(result)
      expect(context.me).toEqual({ id: id('e1'), name: 'E1 Тестов', login: 'e1', role: 'member', is_admin: false, job_title: 'Роль e1', manager: 'M1 Тестов', division_scope: 'unspecified', division_ids: [], headed_unit_ids: [] })
      expect(context).toMatchObject({ sees_all_tasks: false, can_assign_count: 4, app_url: 'https://tasks.example.test' })
      expect([before, after]).toContain(context.now.date)
      expect(context.now).toMatchObject({ time: expect.stringMatching(/^\d\d:\d\d$/), weekday: expect.any(String), timezone: 'Europe/Moscow' })
      expect(typeof context.today_is_workday).toBe('boolean')
      expect(context.next_workdays).toHaveLength(5)
      expect(context.next_workdays.every((date: string) => date > context.now.date)).toBe(true)
      expect(context.calendar).toHaveLength(2)
      expect(context.calendar[0]).toMatchObject({ year: Number(context.now.date.slice(0, 4)) })
      expect(text(result)).toContain('Вы — E1 Тестов')
      expect(text(result)).toContain('Календарь:')
      // Nothing secret about the connection.
      expect(JSON.stringify(context)).not.toMatch(/token|secret|password|hash/i)

      expect(ok(await tool('m1', 'get_context')).can_assign_count).toBe(7)
      const owner = ok(await tool('o', 'get_context'))
      expect(owner).toMatchObject({ sees_all_tasks: true, can_assign_count: 11 })
      expect(owner.me).toMatchObject({ role: 'owner', is_admin: true, manager: null })
      const admin = ok(await tool('adm', 'get_context'))
      expect(admin).toMatchObject({ sees_all_tasks: true })
      expect(admin.me).toMatchObject({ role: 'member', is_admin: true, manager: 'M2 Тестов' })
    })

    it('counts a person without a manager in the data as the owner\'s report', async () => {
      mcp.access.z = await mcp.tokenFor('z')
      expect(ok(await tool('z', 'get_context')).me.manager).toBe('O Тестов')
    })
  })

  describe('get_history', () => {
    it('tells who did what and when, with the comment of the action and the mark of the assistant', async () => {
      // Made through the assistant (the console token): the history marks it.
      const created = ok(await tool('m1', 'create_task', { title: 'История задачи', responsible: 'e1', due_date: TOMORROW, due_time: '10:00' }))
      const taskId = created.task.id as string
      ok(await tool('e1', 'change_status', { task_id: taskId, status: 'in_progress', comment: 'Принял, начинаю' }))
      // The web app writes no mark.
      expect((await api('m1', 'PATCH', `/api/tasks/${taskId}`, { dueDate: '2099-01-09' })).statusCode).toBe(200)
      expect((await api('m1', 'PATCH', `/api/tasks/${taskId}`, { priority: 'high' })).statusCode).toBe(200)
      expect((await api('m1', 'PATCH', `/api/tasks/${taskId}`, { responsibleId: id('e2') })).statusCode).toBe(200)
      expect((await api('m1', 'PUT', `/api/tasks/${taskId}/coexecutors`, { userIds: [id('e1')] })).statusCode).toBe(200)
      expect((await api('e2', 'POST', `/api/tasks/${taskId}/due-requests`, { dueDate: '2099-01-20', reason: 'Поставка в пути' })).statusCode).toBe(201)
      expect((await api('e2', 'POST', `/api/tasks/${taskId}/decline`, { comment: 'Нет допуска' })).statusCode).toBe(200)

      const result = await tool('m1', 'get_history', { task_id: taskId })
      const { events, has_more, next_cursor } = ok(result)
      expect(has_more).toBe(false)
      expect(next_cursor).toBeNull()
      expect(events.map((event: { type: string }) => event.type)).toEqual([
        'task_declined',
        'due_change_requested',
        'coexecutors_changed',
        'task_updated',
        'task_updated',
        'due_changed',
        'task_started',
        'task_created',
      ])
      const [declined, requested, coexecutors, reassigned, reprioritized, moved, started, made] = events
      expect(declined).toMatchObject({ actor: 'E2 Тестов', action: 'отказ от задачи', comment: 'Нет допуска', via: null, details: {} })
      expect(requested).toMatchObject({ actor: 'E2 Тестов', action: 'попросил(а) перенос срока', comment: 'Поставка в пути', details: { due: { from: '2099-01-09 10:00', to: '2099-01-20' } } })
      expect(coexecutors.details).toEqual({ coexecutors: { added: ['E1 Тестов'], removed: [] } })
      expect(reassigned.details).toEqual({ responsible: { from: 'E1 Тестов', to: 'E2 Тестов' } })
      expect(reprioritized.details).toEqual({ priority: { from: 'Средний', to: 'Высокий' } })
      expect(moved).toMatchObject({ actor: 'M1 Тестов', action: 'изменил(а) срок', via: null, details: { due: { from: `${TOMORROW} 10:00`, to: '2099-01-09 10:00' } } })
      expect(started).toMatchObject({ actor: 'E1 Тестов', action: 'взял(а) в работу', comment: 'Принял, начинаю', via: 'нейросеть' })
      expect(made).toMatchObject({
        actor: 'M1 Тестов',
        action: 'поставил(а) задачу',
        comment: null,
        via: 'нейросеть',
        details: { due: { from: null, to: `${TOMORROW} 10:00` }, responsible: { from: null, to: 'E1 Тестов' }, priority: { from: null, to: 'Средний' } },
      })
      for (const event of events) {
        expect(Date.parse(event.at)).not.toBeNaN()
        expect(event.id).toEqual(expect.any(String))
      }
      expect(text(result)).toContain('E1 Тестов взял(а) в работу — «Принял, начинаю» (через нейросеть)')
      expect(text(result)).toContain(`M1 Тестов изменил(а) срок: ${TOMORROW} 10:00 → 2099-01-09 10:00\n`)
      expect(text(result)).toContain('попросил(а) перенос срока: 2099-01-09 10:00 → 2099-01-20 — «Поставка в пути»')
      expect(text(result)).toContain('изменил(а) задачу: ответственный E1 Тестов → E2 Тестов')
      expect(text(result)).toContain('изменил(а) задачу: приоритет Средний → Высокий')
      expect(text(result)).toContain('изменил(а) соисполнителей: +E1 Тестов')
      expect(text(result)).toContain(`поставил(а) задачу: ответственный E1 Тестов; срок ${TOMORROW} 10:00; приоритет Средний (через нейросеть)`)
      expect(text(result)).toMatch(/^История «История задачи», новые сверху/)

      // Pages of three: no gap, no repeat, the same order.
      const seen: string[] = []
      let cursor: string | undefined
      const sizes: number[] = []
      for (let guard = 0; guard < 10; guard += 1) {
        const page = ok(await tool('m1', 'get_history', { task_id: taskId, limit: 3, ...(cursor ? { cursor } : {}) }))
        sizes.push(page.events.length)
        seen.push(...page.events.map((event: { id: string }) => event.id))
        if (!page.has_more) break
        cursor = page.next_cursor
      }
      expect(sizes).toEqual([3, 3, 2])
      expect(seen).toEqual(events.map((event: { id: string }) => event.id))
      // Whoever sees the task sees the same history; whoever does not, nothing.
      expect(ok(await tool('e1', 'get_history', { task_id: taskId })).events).toHaveLength(8)
    })

    it('pages events that share a millisecond or even the very same instant', async () => {
      // A hot task writes two events in one transaction: closer than a millisecond.
      const hot = await make('m1', 'e2', { title: 'Горит и история', priority: 'hot' })
      const pair: string[] = []
      let next: string | undefined
      for (let guard = 0; guard < 5; guard += 1) {
        const page = ok(await tool('m1', 'get_history', { task_id: hot.id, limit: 1, ...(next ? { cursor: next } : {}) }))
        pair.push(...page.events.map((event: { type: string }) => event.type))
        if (!page.has_more) break
        next = page.next_cursor
      }
      expect(pair).toEqual(['hot_set', 'task_created'])

      // And events with exactly the same time are told apart by id.
      const task = await make('m1', 'e1', { title: 'Ничья в истории' })
      const instant = new Date('2030-01-01T10:00:00.123Z')
      await db().insert(taskEvents).values(Array.from({ length: 5 }, () => ({ taskId: task.id, actorId: id('m1'), type: 'task_pinged', payload: {}, at: instant })))
      const seen: string[] = []
      next = undefined
      for (let guard = 0; guard < 10; guard += 1) {
        const page = ok(await tool('m1', 'get_history', { task_id: task.id, limit: 2, ...(next ? { cursor: next } : {}) }))
        seen.push(...page.events.map((event: { id: string }) => event.id))
        if (!page.has_more) break
        next = page.next_cursor
      }
      expect(seen).toHaveLength(6)
      expect(new Set(seen).size).toBe(6)
    })

    it('refuses a cursor it did not hand out, and a task that does not exist for the reader', async () => {
      const task = await make('m1', 'e1', { title: 'Курсор истории' })
      for (const cursor of ['вчера', 'abc', Buffer.from(JSON.stringify({ a: '2026-10-27', i: 'x' })).toString('base64url')]) {
        const refused = await tool('m1', 'get_history', { task_id: task.id, cursor })
        expect(refused.structuredContent, cursor).toMatchObject({ code: 'validation', category: 'validation', field: 'cursor' })
      }
      expect((await tool('m1', 'get_history', { task_id: task.id, limit: 0 })).structuredContent).toMatchObject({ field: 'limit' })
      expect((await tool('e2', 'get_history', { task_id: task.id })).structuredContent).toMatchObject({ code: 'not_found', category: 'not_found' })
      expect((await tool('m1', 'get_history', { task_id: 'не-идентификатор' })).structuredContent).toMatchObject({ code: 'not_found' })
    })
  })

  describe('list_comments', () => {
    it('lists the chat of the task, newest first, with ids, edits and the mark of the assistant, page by page', async () => {
      const task = await make('m1', 'e1', { title: 'Переписка' })
      const sent: string[] = []
      for (let i = 1; i <= 5; i += 1) {
        const response = await api(i % 2 ? 'm1' : 'e1', 'POST', `/api/chats/${task.id}/messages`, { body: `сообщение ${i}` })
        expect(response.statusCode, response.body).toBe(201)
        sent.push(response.json().id)
      }
      expect((await api('m1', 'PATCH', `/api/messages/${sent[4]}`, { body: 'сообщение 5 (правка)' })).statusCode).toBe(200)
      expect((await tool('e1', 'add_comment', { task_id: task.id, text: 'от нейросети' })).isError).toBeUndefined()

      const all = await tool('m1', 'list_comments', { task_id: task.id })
      const { comments } = ok(all)
      expect(comments.map((comment: { text: string }) => comment.text)).toEqual(['от нейросети', 'сообщение 5 (правка)', 'сообщение 4', 'сообщение 3', 'сообщение 2', 'сообщение 1'])
      expect(comments[1]).toEqual({ id: sent[4], task_id: task.id, author: 'M1 Тестов', text: 'сообщение 5 (правка)', created_at: expect.any(String), edited_at: expect.any(String), via: null, files: [] })
      expect(comments[0]).toMatchObject({ author: 'E1 Тестов', via: 'нейросеть', edited_at: null })
      expect(ok(all)).toMatchObject({ has_more: false, next_cursor: null })
      expect(text(all)).toContain(`id ${sent[4]}`)

      // Pages of two walk the same list.
      const seen: string[] = []
      let cursor: string | undefined
      const sizes: number[] = []
      for (let guard = 0; guard < 10; guard += 1) {
        const page = ok(await tool('m1', 'list_comments', { task_id: task.id, limit: 2, ...(cursor ? { cursor } : {}) }))
        sizes.push(page.comments.length)
        seen.push(...page.comments.map((comment: { id: string }) => comment.id))
        if (!page.has_more) break
        expect(page.next_cursor).toEqual(expect.any(String))
        cursor = page.next_cursor
      }
      expect(sizes).toEqual([2, 2, 2])
      expect(seen).toEqual(comments.map((comment: { id: string }) => comment.id))

      // A deleted message is gone from the list, and a page of deleted ones is skipped, not returned empty.
      expect((await api('m1', 'DELETE', `/api/messages/${sent[2]}`)).statusCode).toBe(204)
      expect((await api('e1', 'DELETE', `/api/messages/${sent[3]}`)).statusCode).toBe(204)
      const trimmed = ok(await tool('m1', 'list_comments', { task_id: task.id }))
      expect(trimmed.comments.map((comment: { text: string }) => comment.text)).toEqual(['от нейросети', 'сообщение 5 (правка)', 'сообщение 2', 'сообщение 1'])
      const skipped = ok(await tool('m1', 'list_comments', { task_id: task.id, limit: 1, cursor: ok(await tool('m1', 'list_comments', { task_id: task.id, limit: 2 })).next_cursor }))
      expect(skipped.comments.map((comment: { text: string }) => comment.text)).toEqual(['сообщение 2'])
      expect(skipped.has_more).toBe(true)
      expect(ok(await tool('m1', 'list_comments', { task_id: (await make('m1', 'e1')).id }))).toEqual({ comments: [], has_more: false, next_cursor: null })
    })

    it('never shows the general chat or a group, only the chat of a task', async () => {
      expect((await api('e1', 'POST', '/api/chats/general/messages', { body: 'Только для общего чата' })).statusCode).toBe(201)
      const group = (await api('e1', 'POST', '/api/chats', { title: 'Своя группа', memberIds: [id('e2')] })).json()
      expect((await api('e1', 'POST', `/api/chats/${group.id}/messages`, { body: 'Тайное слово группы' })).statusCode).toBe(201)
      for (const chatKey of ['general', group.id as string]) {
        const refused = await tool('e1', 'list_comments', { task_id: chatKey })
        expect(refused.structuredContent, chatKey).toMatchObject({ code: 'not_found', category: 'not_found' })
        expect(text(refused)).not.toContain('Тайное слово')
        expect(text(refused)).not.toContain('Только для общего')
      }
      const task = await make('e1', 'e2', { title: 'Рядом с группой' })
      expect(text(await tool('e1', 'list_comments', { task_id: task.id }))).not.toContain('Тайное слово')
    })

    it('refuses a foreign cursor and a task the reader does not see', async () => {
      const task = await make('m1', 'e1', { title: 'Курсор комментариев' })
      for (const cursor of ['вчера', '2026-10-27T10:00:00Z', '2026-13-45T10:00:00.000000Z']) {
        expect((await tool('m1', 'list_comments', { task_id: task.id, cursor })).structuredContent, cursor).toMatchObject({ code: 'validation', field: 'cursor' })
      }
      expect((await tool('e2', 'list_comments', { task_id: task.id })).structuredContent).toMatchObject({ code: 'not_found' })
    })
  })

  describe('my_queue', () => {
    it('collects what waits for the responsible: tasks to accept and his overdue ones', async () => {
      const fresh = await make('m1', 'e1', { title: 'Принять меня' })
      const declined = await make('m1', 'e1', { title: 'От меня откажутся' })
      expect((await api('e1', 'POST', `/api/tasks/${declined.id}/decline`, { comment: 'Нет допуска' })).statusCode).toBe(200)
      const [late] = await insert([{ title: 'Давно просрочена', authorId: id('m1'), responsibleId: id('e1'), dueDate: '2020-01-01', status: 'in_progress' }])

      const result = await tool('e1', 'my_queue')
      const queue = ok(result)
      expect(queue.to_accept).toContainEqual({ id: fresh.id, title: 'Принять меня', due_date: TOMORROW, due_time: null, author: 'M1 Тестов', responsible: 'E1 Тестов', overdue: false })
      expect(queue.to_accept.map((task: { id: string }) => task.id)).not.toContain(declined.id)
      expect(queue.my_overdue).toContainEqual({ id: late, title: 'Давно просрочена', due_date: '2020-01-01', due_time: null, author: 'M1 Тестов', responsible: 'E1 Тестов', overdue: true })
      expect(queue.my_overdue.map((task: { id: string }) => task.id)).not.toContain(declined.id)
      expect(queue.declined).toEqual([])
      expect(queue.counts.to_accept).toBeGreaterThanOrEqual(1)
      expect(queue.notifications.unread).toBeGreaterThan(0)
      expect(queue.notifications.latest.length).toBeLessThanOrEqual(5)
      expect(queue.notifications.latest.every((item: { read: boolean; task_id: string | null }) => item.read === false)).toBe(true)
      expect(text(result)).toContain(`${fresh.id} «Принять меня»`)
      expect(text(result)).toContain('Ждут вашего принятия')
      // A short row, not a whole task.
      expect(Object.keys(queue.to_accept[0]).sort()).toEqual(['author', 'due_date', 'due_time', 'id', 'overdue', 'responsible', 'title'])
    })

    it('collects what waits for the author: the declined, the requests to move a due date and the «Горит» requests', async () => {
      const declined = await make('m1', 'e1', { title: 'Отказ автору' })
      expect((await api('e1', 'POST', `/api/tasks/${declined.id}/decline`, { comment: 'Нет допуска' })).statusCode).toBe(200)
      const moved = await make('m1', 'e2', { title: 'Просят перенос' })
      const dueRequest = await api('e2', 'POST', `/api/tasks/${moved.id}/due-requests`, { dueDate: '2099-01-09', dueTime: '12:00', reason: 'Нужна поставку' })
      expect(dueRequest.statusCode).toBe(201)
      const { holder, asking, request } = await hotScenario()

      const result = await tool('m1', 'my_queue')
      const queue = ok(result)
      expect(queue.declined).toContainEqual({ id: declined.id, title: 'Отказ автору', due_date: TOMORROW, due_time: null, author: 'M1 Тестов', responsible: 'E1 Тестов', overdue: false, decline_comment: 'Нет допуска' })
      expect(queue.due_requests).toContainEqual({
        request_id: dueRequest.json().id,
        task: { id: moved.id, title: 'Просят перенос', due_date: TOMORROW, due_time: null, author: 'M1 Тестов', responsible: 'E2 Тестов', overdue: false },
        requested_by: 'E2 Тестов',
        new_due_date: '2099-01-09',
        new_due_time: '12:00',
        reason: 'Нужна поставку',
      })
      expect(queue.hot_requests).toEqual([
        { id: request.id, asking_task: { id: asking.id, title: asking.title }, holder_task: { id: holder.id, title: holder.title }, requested_by: 'L2 Тестов', comment: 'горит клиент', created_at: expect.any(String) },
      ])
      expect(queue.counts).toMatchObject({ declined: queue.declined.length, due_requests: queue.due_requests.length, hot_requests: 1 })
      expect(text(result)).toContain('Исполнитель отказался от ваших задач')
      expect(text(result)).toContain('Нет допуска')
      expect(text(result)).toContain('Просят перенести срок')
      expect(text(result)).toContain('Просят «Горит» вместо уже горящей задачи — уступить или оставить')

      // The owner answers for everyone; the one who asked, the responsible and a bystander answer for nobody.
      const owner = ok(await tool('o', 'my_queue'))
      expect(owner.due_requests.map((item: { request_id: string }) => item.request_id)).toContain(dueRequest.json().id)
      expect(owner.hot_requests.map((item: { id: string }) => item.id)).toEqual([request.id])
      for (const who of ['l2', 'e1', 'e2', 'd1'] as const) {
        const other = ok(await tool(who, 'my_queue'))
        expect(other.hot_requests, who).toEqual([])
        expect(other.due_requests.map((item: { request_id: string }) => item.request_id), who).not.toContain(dueRequest.json().id)
      }
      // The request is answered: it leaves the queue.
      const decided = await api('m1', 'POST', `/api/hot-requests/${request.id}/decide`, { approve: false })
      expect(decided.statusCode, decided.body).toBe(200)
      expect(ok(await tool('m1', 'my_queue')).hot_requests).toEqual([])
    })

    it('shows the first 30 of a long list and the true number', async () => {
      await insert(
        Array.from({ length: 35 }, (_, i) => ({
          title: `Очередь просрочена ${i}`,
          authorId: id('m1'),
          responsibleId: id('e2'),
          dueDate: '2020-02-01',
          status: 'in_progress' as const,
          createdAt: new Date(Date.UTC(2020, 0, 1, 0, 0, 0, i)),
        })),
      )
      const result = await tool('e2', 'my_queue')
      const queue = ok(result)
      expect(queue.my_overdue).toHaveLength(30)
      expect(queue.counts.my_overdue).toBeGreaterThanOrEqual(35)
      expect(text(result)).toContain('показаны первые 30')
    })

    it('has nothing to show a person with nothing to decide', async () => {
      mcp.access.z = mcp.access.z ?? (await mcp.tokenFor('z'))
      const queue = ok(await tool('z', 'my_queue'))
      expect(queue).toEqual({
        to_accept: [],
        declined: [],
        due_requests: [],
        hot_requests: [],
        my_overdue: [],
        counts: { to_accept: 0, declined: 0, due_requests: 0, hot_requests: 0, my_overdue: 0 },
        notifications: { unread: 0, latest: [] },
      })
      const result = await tool('z', 'my_queue')
      expect(text(result)).toContain('Сейчас ничего не ждёт вашего решения.')
      expect(text(result)).toContain('Непрочитанных уведомлений нет.')
    })
  })

  describe('list_notifications and mark_notifications_read', () => {
    const unreadOf = async (who: Person) => ok(await tool(who, 'list_notifications', { limit: 1 })).unread as number
    type Item = { id: string; kind: string; title: string; body: string; task_id: string | null; created_at: string; read: boolean }
    const feed = async (who: Person, args: Record<string, unknown> = {}) => ok(await tool(who, 'list_notifications', { limit: 100, ...args })).notifications as Item[]

    it('lists the bell like the app does: newest first, with the task and the read mark', async () => {
      const base = await unreadOf('e3')
      const first = await make('m2', 'e3', { title: 'Первое уведомление' })
      const second = await make('m2', 'e3', { title: 'Второе уведомление' })
      const result = await tool('e3', 'list_notifications')
      const { notifications: items, unread } = ok(result)
      expect(unread).toBe(base + 2)
      expect(items.slice(0, 2).map((item: Item) => item.task_id)).toEqual([second.id, first.id])
      expect(items[0]).toEqual({ id: expect.any(String), kind: 'assigned', title: 'Новая задача · M2 Тестов', body: expect.stringContaining('Второе уведомление'), task_id: second.id, created_at: expect.any(String), read: false })
      expect(items.map((item: Item) => item.created_at)).toEqual([...items.map((item: Item) => item.created_at)].sort().reverse())
      expect(text(result)).toContain(`Непрочитанных: ${base + 2}`)
      expect(text(result)).toContain(`id ${items[0].id}, задача ${second.id})`)

      // Through the web API the bell shows the same ones.
      const bell = (await api('e3', 'GET', '/api/notifications?limit=2')).json()
      expect(bell.items.map((item: { id: string }) => item.id)).toEqual(items.slice(0, 2).map((item: Item) => item.id))
    })

    it('reads, filters, pages and marks as read', async () => {
      const task = await make('m1', 'e2', { title: 'Лента уведомлений' })
      const other = await make('m1', 'e2', { title: 'Вторая лента' })
      const third = await make('m1', 'e2', { title: 'Третья лента' })
      const base = await unreadOf('e2')
      expect(base).toBeGreaterThanOrEqual(3)
      const all = await feed('e2')
      const ours = (taskId: string) => all.find((item) => item.task_id === taskId)!

      // Pages of two walk the whole feed.
      const seen: string[] = []
      let cursor: string | undefined
      for (let guard = 0; guard < 50; guard += 1) {
        const page = ok(await tool('e2', 'list_notifications', { limit: 2, ...(cursor ? { cursor } : {}) }))
        expect(page.notifications.length).toBeGreaterThan(0)
        seen.push(...page.notifications.map((item: Item) => item.id))
        if (!page.has_more) break
        cursor = page.next_cursor
      }
      expect(seen).toEqual(all.map((item) => item.id))

      // Some ids.
      const one = ok(await tool('e2', 'mark_notifications_read', { ids: [ours(task.id).id] }))
      expect(one).toEqual({ unread: base - 1 })
      expect((await feed('e2')).find((item) => item.id === ours(task.id).id)!.read).toBe(true)
      expect((await feed('e2', { unread_only: true })).every((item) => !item.read)).toBe(true)
      expect((await feed('e2', { unread_only: true })).map((item) => item.id)).not.toContain(ours(task.id).id)
      // One task.
      expect(ok(await tool('e2', 'mark_notifications_read', { task_id: other.id }))).toEqual({ unread: base - 2 })
      // Repeating changes nothing.
      expect(ok(await tool('e2', 'mark_notifications_read', { task_id: other.id }))).toEqual({ unread: base - 2 })
      // A notification of another person is not touched.
      const foreign = (await feed('e3'))[0]!
      const e3Before = await unreadOf('e3')
      ok(await tool('e2', 'mark_notifications_read', { ids: [foreign.id] }))
      expect(await unreadOf('e3')).toBe(e3Before)
      // Everything.
      const marked = await tool('e2', 'mark_notifications_read', { all: true })
      expect(ok(marked)).toEqual({ unread: 0 })
      expect(text(marked)).toContain('Осталось непрочитанных уведомлений: 0')
      expect(await feed('e2', { unread_only: true })).toEqual([])
      const none = await tool('e2', 'list_notifications', { unread_only: true })
      expect(text(none)).toBe('Непрочитанных уведомлений нет.')
      expect(ok(none)).toEqual({ notifications: [], unread: 0, has_more: false, next_cursor: null })
      expect((await feed('e2')).find((item) => item.task_id === third.id)!.read).toBe(true)
    })

    it('fills a page when the filter drops rows: an unread page is not empty while more unread exist', async () => {
      // Two tasks, the newest notification read, the older one unread: asking for one unread must skip the read one.
      const older = await make('m1', 'e1', { title: 'Старое непрочитанное' })
      const newest = await make('m1', 'e1', { title: 'Новое прочитанное' })
      const top = await feed('e1', { limit: 2 })
      expect(top.map((item) => item.task_id)).toEqual([newest.id, older.id])
      ok(await tool('e1', 'mark_notifications_read', { ids: [top[0]!.id] }))
      const page = ok(await tool('e1', 'list_notifications', { unread_only: true, limit: 1 }))
      expect(page.notifications).toHaveLength(1)
      expect(page.notifications[0]).toMatchObject({ id: top[1]!.id, read: false, task_id: older.id })
    })

    it('does not carry the text of the general chat, groups and direct chats to the assistant', async () => {
      const group = (await api('e1', 'POST', '/api/chats', { title: 'Закрытая группа', memberIds: [id('l2')] })).json()
      expect((await api('e1', 'POST', `/api/chats/${group.id}/messages`, { body: 'Пароль от сейфа 4321' })).statusCode).toBe(201)
      // The two-letter logins of the test company cannot be @mentioned: the mention of the general chat is written as the app would.
      await db().insert(notifications).values({
        userId: id('l2'),
        event: 'mention',
        payload: { title: 'Упоминание · E1 Тестов', body: 'Общий чат: Привет, это про отпуск', url: '/?chat=general' },
        dedupeKey: `test:${randomUUID()}`,
        deliveredAt: new Date(),
      })
      const direct = (await api('e1', 'POST', '/api/chats/direct', { userId: id('l2') })).json()
      expect((await api('e1', 'POST', `/api/chats/${direct.id}/messages`, { body: 'Личное: зарплата' })).statusCode).toBe(201)

      const result = await tool('l2', 'list_notifications', { limit: 100 })
      const items = ok(result).notifications as Item[]
      const aboutChats = items.filter((item) => item.task_id === null)
      expect(aboutChats.length).toBeGreaterThanOrEqual(2)
      for (const item of aboutChats) {
        expect(item.body).toBe('Это не про задачи: подробности в приложении.')
        expect(item.title).not.toMatch(/сейф|отпуск|зарплат/)
      }
      expect(aboutChats.map((item) => item.kind)).toEqual(expect.arrayContaining(['chat_message', 'mention']))
      expect(JSON.stringify(result.structuredContent)).not.toMatch(/4321|отпуск|зарплат/)
      expect(text(result)).not.toMatch(/4321|отпуск|зарплат/)
      // The count is the bell's, chats included, and «прочитать всё» clears them too.
      const unread = ok(result).unread as number
      expect(unread).toBeGreaterThanOrEqual(aboutChats.length)
      expect((await api('l2', 'GET', '/api/notifications/unread')).json().count).toBe(unread)
      expect(ok(await tool('l2', 'mark_notifications_read', { all: true }))).toEqual({ unread: 0 })
      expect((await api('l2', 'GET', '/api/notifications/unread')).json().count).toBe(0)
    })

    it('shows a mention in the chat of a task with its text', async () => {
      const task = await make('m1', 'e2', { title: 'Упоминание в задаче' })
      await db().insert(notifications).values({
        userId: id('e2'),
        event: 'mention',
        taskId: task.id,
        payload: { title: 'Упоминание · M1 Тестов', body: '«Упоминание в задаче»: Посмотри, @e2, фото', url: `/?task=${task.id}` },
        dedupeKey: `test:${randomUUID()}`,
        deliveredAt: new Date(),
      })
      const mention = (await feed('e2')).find((item) => item.kind === 'mention' && item.task_id === task.id)!
      expect(mention.body).toContain('Посмотри, @e2, фото')
      expect(mention.title).toContain('M1 Тестов')
    })

    it('refuses an empty or ambiguous request and malformed ids, in Russian', async () => {
      const none = await tool('e2', 'mark_notifications_read', {})
      expect(none.structuredContent).toMatchObject({ code: 'validation', category: 'validation' })
      expect(text(none)).toContain('ровно одно')
      expect((await tool('e2', 'mark_notifications_read', { all: false })).structuredContent).toMatchObject({ code: 'validation' })
      expect((await tool('e2', 'mark_notifications_read', { all: true, task_id: randomUUID() })).structuredContent).toMatchObject({ code: 'validation' })
      expect((await tool('e2', 'mark_notifications_read', { ids: [randomUUID()], all: true })).structuredContent).toMatchObject({ code: 'validation' })
      expect(text(await tool('e2', 'mark_notifications_read', { ids: ['abc'] }))).toBe('Параметр ids.0: Ожидается идентификатор уведомления (uuid).')
      expect(text(await tool('e2', 'mark_notifications_read', { task_id: '12' }))).toBe('Параметр task_id: Ожидается идентификатор задачи (uuid).')
      expect(text(await tool('e2', 'mark_notifications_read', { ids: [] }))).toBe('Параметр ids: не меньше 1 элементов.')
      expect((await tool('e2', 'list_notifications', { cursor: 'вчера' })).structuredContent).toMatchObject({ code: 'validation', field: 'cursor' })
      expect((await tool('e2', 'list_notifications', { cursor: '2026-10-27T10:00:00.123Z' })).structuredContent).toMatchObject({ code: 'validation', field: 'cursor' })
    })
  })

  describe('who_is_busy', () => {
    it('counts open tasks by the main responsible, without finished ones and without the ones refused', async () => {
      const row = async () => {
        const people = ok(await tool('o', 'who_is_busy')).people as { name: string; open: number; overdue: number }[]
        return people.find((person) => person.name === 'E3 Тестов') ?? { name: 'E3 Тестов', open: 0, overdue: 0 }
      }
      const before = await row()
      await insert([
        { title: 'Занят: новая', authorId: id('m2'), responsibleId: id('e3'), dueDate: '2099-07-01' },
        { title: 'Занят: просрочена', authorId: id('m2'), responsibleId: id('e3'), dueDate: '2020-07-01', status: 'in_progress' },
        { title: 'Занят: отказались', authorId: id('m2'), responsibleId: id('e3'), dueDate: '2020-07-02', declinedAt: new Date(), declineComment: 'Нет времени' },
        { title: 'Занят: завершена', authorId: id('m2'), responsibleId: id('e3'), dueDate: '2020-07-03', status: 'done', completedAt: new Date() },
      ])
      const after = await row()
      expect(after.open - before.open).toBe(2)
      expect(after.overdue - before.overdue).toBe(1)

      // A coexecutor is not counted.
      const task = await make('m2', 'e3', { title: 'Занят: с соисполнителем', coexecutorIds: [id('adm')] })
      expect(task.id).toEqual(expect.any(String))
      const people = ok(await tool('o', 'who_is_busy')).people as { name: string; open: number }[]
      const adm = people.find((person) => person.name === 'ADM Тестов')
      expect(adm?.open ?? 0).toBe(0)

      const result = await tool('o', 'who_is_busy')
      expect(text(result)).toContain('без завершённых и без задач, от которых отказались')
      expect(text(result)).toContain('у каждого ответственного')
      // The same figures for the one who sees only a part: e1 never hears of the second department.
      expect((ok(await tool('e1', 'who_is_busy')).people as { name: string }[]).map((person) => person.name)).not.toContain('E3 Тестов')
    })
  })

  describe('rights', () => {
    it('hides the tasks of the other branch in every reading tool', async () => {
      const secret = await make('m2', 'e3', { title: 'Тайна второго отдела' })
      expect((await api('m2', 'POST', `/api/chats/${secret.id}/messages`, { body: 'совершенносекретноеслово' })).statusCode).toBe(201)

      expect(titles(await tool('e1', 'list_tasks'))).not.toContain('Тайна второго отдела')
      expect(titles(await tool('e1', 'list_tasks', { query: 'совершенносекретноеслово' }))).toEqual([])
      expect(titles(await tool('e1', 'list_tasks', { query: 'Тайна' }))).toEqual([])
      expect(titles(await tool('e3', 'list_tasks', { query: 'совершенносекретноеслово' }))).toEqual(['Тайна второго отдела'])
      expect(titles(await tool('o', 'list_tasks', { query: 'совершенносекретноеслово' }))).toEqual(['Тайна второго отдела'])
      for (const name of ['get_task', 'get_history', 'list_comments']) {
        const refused = await tool('e1', name, { task_id: secret.id })
        expect(refused.structuredContent, name).toMatchObject({ error: true, code: 'not_found', category: 'not_found', retryable: false })
        expect(text(refused), name).not.toContain('Тайна второго отдела')
      }
      const queue = ok(await tool('e1', 'my_queue'))
      expect(JSON.stringify(queue)).not.toContain('Тайна второго отдела')
      expect(JSON.stringify(ok(await tool('e1', 'list_notifications', { limit: 100 })))).not.toContain('Тайна второго отдела')
      // The people who do see it get the full card.
      for (const who of ['m2', 'e3', 'd2', 'o', 'adm'] as const) expect(ok(await tool(who, 'get_task', { task_id: secret.id })).task.title, who).toBe('Тайна второго отдела')
    })
  })

  describe('the published tools', () => {
    it('are read-only (the notification mark is an idempotent write) and carry strict output schemas', async () => {
      const listed = await mcp.tools()
      const byName = (name: string) => listed.find((entry) => entry.name === name)!
      const reads = ['list_tasks', 'get_task', 'who_is_busy', 'get_context', 'get_history', 'list_comments', 'my_queue', 'list_notifications']
      for (const name of reads) {
        const entry = byName(name)
        expect(entry, name).toBeDefined()
        expect(entry.annotations, name).toMatchObject({ readOnlyHint: true, openWorldHint: false })
        const output = entry.outputSchema as { additionalProperties: boolean; required?: string[] }
        expect(output.additionalProperties, name).toBe(false)
        expect(output.required ?? [], name).toEqual([])
        expect(entry.description, name).toMatch(/[а-яё]/i)
      }
      expect(byName('mark_notifications_read').annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false })
      expect(byName('mark_notifications_read').outputSchema).toBeDefined()

      // Nested objects are strict as well.
      const card = (byName('get_task').outputSchema as { properties: Record<string, any> }).properties
      expect(card.files.items.additionalProperties).toBe(false)
      expect(card.blocked_reasons.items.additionalProperties).toBe(false)
      expect(card.hot_requests.items.properties.asking_task.additionalProperties).toBe(false)
      expect(card.allowed_actions.items.enum).toEqual([
        'accept', 'decline', 'complete', 'accept_result', 'return_result', 'manage_observers', 'reopen', 'cancel', 'edit', 'change_due', 'request_due_change', 'decide_due_request',
        'set_hot', 'set_priority', 'manage_coexecutors', 'add_subtask', 'comment', 'edit_checklist', 'remind', 'set_personal_reminder',
      ])
      expect(Object.keys(card).sort()).toEqual(
        expect.arrayContaining(['task', 'parent', 'subtasks', 'checklist', 'files', 'allowed_actions', 'blocked_reasons', 'pending_due_request', 'hot_requests', 'comments']),
      )

      expect(byName('list_tasks').inputSchema.properties.limit).toMatchObject({ minimum: 1, maximum: 100, default: 40 })
      expect(byName('list_tasks').description).toMatch(/has_more/)
      expect(byName('list_tasks').description).toMatch(/подзадачи/)
      expect(byName('get_task').description).toContain('complete → submit_task_result')
      expect(byName('get_task').description).toContain('reopen → change_status in_progress с причиной')
      expect(byName('get_task').description).toContain('attach_url')
      expect(byName('get_history').description).toMatch(/новые записи сверху/)
      expect(byName('list_comments').description).toMatch(/новые сверху/)
      expect(byName('get_context').description).toMatch(/«я»/)
      expect(byName('my_queue').description).toMatch(/decide_due_request/)
    })
  })

  /** Holder: m1's hot task for e1. Asking: l2's task for e1 with a «Горит» request to m1. Made once. */
  let scenario: Promise<{ holder: { id: string; title: string }; asking: { id: string; title: string }; request: { id: string } }> | undefined
  function hotScenario() {
    scenario ??= (async () => {
      const holder = await make('m1', 'e1', { title: 'Горящая у e1', priority: 'hot' })
      const asking = await make('l2', 'e1', { title: 'Тоже нужна горящей', priority: 'high' })
      const response = await api('l2', 'POST', `/api/tasks/${asking.id}/hot-request`, { comment: 'горит клиент' })
      expect(response.statusCode, response.body).toBe(201)
      return { holder, asking, request: response.json<{ id: string }>() }
    })()
    return scenario
  }
})

describe.skipIf(!TEST_DATABASE_URL)('marking notifications is a write for the limit', { timeout: 30_000 }, () => {
  const limited = useMcp({ MCP_WRITE_LIMIT_PER_MINUTE: '2' })

  it('is counted like any change, reading is not', async () => {
    for (let i = 0; i < 2; i += 1) expect((await limited.tool('e1', 'mark_notifications_read', { all: true })).isError).toBeUndefined()
    const third = await limited.tool('e1', 'mark_notifications_read', { all: true })
    expect(third.structuredContent).toMatchObject({ code: 'throttled', category: 'rate_limit', retryable: true })
    expect(third.structuredContent!.retry_after_ms).toBeGreaterThan(0)
    for (const name of ['list_notifications', 'my_queue', 'get_context', 'list_tasks']) expect((await limited.tool('e1', name)).isError, name).toBeUndefined()
  })
})
