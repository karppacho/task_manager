import { randomUUID } from 'node:crypto'
import type { MessageDto, MessagesPage, Task, TaskDetailsDto, TaskProgressResponse } from '@task-manager/shared/model'
import { asc, eq } from 'drizzle-orm'
import type { FastifyInstance, LightMyRequestResponse } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../app'
import { loadConfig } from '../../config'
import { notifications, taskEvents, tasks, units } from '../../db/schema'
import { createCompany, type Company, type Person } from '../../test/company'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'

describe.skipIf(!TEST_DATABASE_URL)('add task responsibles API', { timeout: 30_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  let company: Company
  let unitId: string

  beforeAll(async () => {
    testDb = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test' }), { db: testDb.db })
    await app.ready()
    company = await createCompany(testDb, app)
    const [unit] = await testDb.db.insert(units).values({ name: 'Test task audience' }).returning({ id: units.id })
    unitId = unit!.id
  }, 60_000)

  afterAll(async () => {
    try { await app?.close() } finally { await testDb?.drop() }
  }, 60_000)

  const taskUrl = (id: string) => `/api/tasks/${id}`
  const addUrl = (id: string) => `${taskUrl(id)}/responsibles`
  const replaceUrl = (id: string) => `${addUrl(id)}/replace`
  const removeUrl = (id: string) => `${addUrl(id)}/remove`
  const progressUrl = (id: string) => `${taskUrl(id)}/progress`
  const eventsOf = (id: string) => testDb.db.select().from(taskEvents).where(eq(taskEvents.taskId, id)).orderBy(asc(taskEvents.id))
  const noticesOf = (id: string) => testDb.db.select({
    id: notifications.id, userId: notifications.userId, event: notifications.event, payload: notifications.payload,
  })
    .from(notifications).where(eq(notifications.taskId, id)).orderBy(asc(notifications.id))

  function read<T>(response: LightMyRequestResponse, status = 200): T {
    expect(response.statusCode, response.body).toBe(status)
    return response.json<T>()
  }

  async function create(author: Person = 'm1', responsible: Person = 'e1', fields: Record<string, unknown> = {}) {
    return read<Task>(await company.call(author, 'POST', '/api/tasks', {
      title: 'Assignment integration test', responsibleId: company.ids[responsible], dueDate: '2099-12-20', ...fields,
    }), 201)
  }

  async function details(who: Person, id: string) {
    return read<TaskDetailsDto>(await company.call(who, 'GET', taskUrl(id)))
  }

  const add = (who: Person, id: string, people: Person[], replaceHotTaskId?: string) =>
    company.call(who, 'POST', addUrl(id), { responsibleIds: people.map(person => company.ids[person]), replaceHotTaskId })
  const replace = (who: Person, task: Task, from: Person, to: Person, replaceHotTaskId?: string) =>
    company.call(who, 'POST', replaceUrl(task.id), {
      fromResponsibleId: company.ids[from], toResponsibleId: company.ids[to],
      expectedUpdatedAt: task.updatedAt, replaceHotTaskId,
    })
  const remove = (who: Person, task: Task, people: readonly Person[]) =>
    company.call(who, 'POST', removeUrl(task.id), {
      responsibleIds: people.map(person => company.ids[person]), expectedUpdatedAt: task.updatedAt,
    })
  const start = (who: Person, id: string) => company.call(who, 'POST', `${taskUrl(id)}/transition`, { to: 'in_progress' })
  const submit = (who: Person, id: string, resultComment: string) =>
    company.call(who, 'POST', `${taskUrl(id)}/transition`, { to: 'done', resultComment })

  async function accept(author: Person, id: string) {
    const submissionEventId = (await details(author, id)).currentSubmission?.eventId
    expect(submissionEventId).toEqual(expect.any(String))
    return read<Task>(await company.call(author, 'POST', `${taskUrl(id)}/review`, { action: 'accept', submissionEventId }))
  }

  async function snapshot(id: string) {
    const { task } = await details('o', id)
    return { task, events: await eventsOf(id), notices: await noticesOf(id) }
  }

  it('preserves active work and existing data, promotes a coexecutor, and makes a repeat a no-op', async () => {
    const { ids } = company
    const { id } = await create('m1', 'e1', {
      visibility: 'private', description: 'Existing task description', dueTime: '15:30',
      requireResultComment: true, coexecutorIds: [ids.e2, ids.e3], checklist: ['Existing checklist item'],
    })
    expect((await company.call('e1', 'POST', `${taskUrl(id)}/seen`)).statusCode).toBe(204)
    expect(read<Task>(await start('e1', id)).status).toBe('in_progress')
    const chatUrl = `/api/chats/${id}/messages`
    const comment = read<MessageDto>(await company.call('e1', 'POST', chatUrl, { body: 'Existing discussion' }), 201)
    read<TaskProgressResponse>(await company.call('m1', 'PUT', progressUrl(id), { enabled: true }))
    const progress = read<TaskProgressResponse>(await company.call('e1', 'PUT', progressUrl(id), { percent: 35 }))
    const before = await details('m1', id)
    const previousEvents = await eventsOf(id)
    const previousNotices = await noticesOf(id)
    const previousCoexecutorNotices = previousNotices.filter(notice => notice.userId === ids.e2 && notice.event === 'assigned')
    expect(previousCoexecutorNotices).toMatchObject([{ payload: { event: 'task_created' } }])
    expect(previousNotices.filter(notice => notice.userId === ids.l2)).toEqual([])
    expect(before.task.startedAt).toEqual(expect.any(String))
    expect(before.task.seenAt).toEqual(expect.any(String))

    const added = read<Task>(await add('m1', id, ['e1', 'e2', 'l2', 'e2']))
    const expectedTeam = [ids.e1, ...[ids.e2, ids.l2].sort()]
    expect(added).toMatchObject({
      id, responsibleId: ids.e1, responsibleIds: expectedTeam, coexecutorIds: [ids.e3], visibility: 'private',
      startedAt: before.task.startedAt, seenAt: before.task.seenAt, status: 'in_progress',
      title: before.task.title, description: before.task.description, createdAt: before.task.createdAt,
      dueDate: before.task.dueDate, dueTime: before.task.dueTime,
      requireResultComment: true, commentCount: before.task.commentCount, checklist: before.task.checklist,
    })
    const after = await details('e2', id)
    expect(after.checklist).toEqual(before.checklist)
    expect(read<MessagesPage>(await company.call('e2', 'GET', chatUrl)).messages)
      .toEqual(expect.arrayContaining([expect.objectContaining({ id: comment.id, body: comment.body })]))
    expect(read<TaskProgressResponse>(await company.call('e2', 'GET', progressUrl(id))))
      .toMatchObject({ canRecord: true, history: progress.history })

    const previousEventIds = new Set(previousEvents.map(event => event.id))
    const saved = await snapshot(id)
    expect(saved.events).toEqual(expect.arrayContaining(previousEvents))
    const addedEvents = saved.events.filter(event => !previousEventIds.has(event.id))
    expect(addedEvents).toMatchObject([{
      type: 'task_updated', actorId: ids.m1, payload: { changes: { responsibleIds: { from: [ids.e1], to: expectedTeam } } },
    }])
    const assignment = { event: 'assigned', payload: { event: 'task_updated', eventId: addedEvents[0]!.id } }
    expect(saved.notices.filter(notice => notice.userId === ids.e2 && notice.event === 'assigned'))
      .toMatchObject([{ id: previousCoexecutorNotices[0]!.id, ...assignment }])
    expect(saved.notices.filter(notice => notice.userId === ids.l2)).toMatchObject([assignment])

    expect(read<Task>(await add('m1', id, ['e2', 'l2', 'e1'])).updatedAt).toBe(added.updatedAt)
    expect(await snapshot(id)).toEqual(saved)
  })

  it.each(['e1', 'e2'] as const)('lets %s submit one result for the whole team', async who => {
    const { id } = await create('m1', 'e1', { visibility: 'private', requireResultComment: true })
    read<Task>(await add('m1', id, ['e2']))
    const result = 'One result for the entire team'
    expect(read<Task>(await submit(who, id, result))).toMatchObject({ status: 'review', resultComment: result })

    const other = who === 'e1' ? 'e2' : 'e1'
    const shared = (await details(other, id)).task
    expect(shared).toMatchObject({ status: 'review', resultComment: result })
    expect(read(await submit(other, id, 'A second competing result'), 409)).toMatchObject({ error: 'conflict' })
    const done = await accept('m1', id)
    expect(done).toMatchObject({ status: 'done', resultComment: result })

    const events = await eventsOf(id)
    expect(events.filter(event => event.type === 'task_submitted')).toMatchObject([{
      actorId: company.ids[who], payload: { resultComment: result, responsibleIds: [company.ids.e1, company.ids.e2] },
    }])
    expect(events.filter(event => event.type === 'task_completed')).toMatchObject([{ payload: { resultComment: result } }])
  })

  it('preserves legacy visibility and merges independent concurrent additions', async () => {
    const { id } = await create()
    const candidates = ['e2', 'e3'] as const
    const responses = await Promise.all(candidates.map(who => add('m1', id, [who])))
    expect(responses.some(response => response.statusCode === 200)).toBe(true)
    for (const [index, response] of responses.entries()) {
      if (response.statusCode === 409) read<Task>(await add('m1', id, [candidates[index]!]))
      else read<Task>(response)
    }
    const task = (await details('m1', id)).task
    expect(task).toMatchObject({ visibility: 'legacy', responsibleId: company.ids.e1, status: 'new' })
    expect(new Set(task.responsibleIds)).toEqual(new Set([company.ids.e1, company.ids.e2, company.ids.e3]))
    expect((await eventsOf(id)).filter(event => event.type === 'task_updated')).toHaveLength(2)
  })

  it('preserves the audience of an open task and limits new responsibles to direct reports of its author', async () => {
    const { id } = await create('d1', 'm1', { visibility: 'open', audienceUnitIds: [unitId] })
    const candidates = (await details('o', id)).openResponsibleCandidateIds
    expect(candidates).toContain(company.ids.l2)
    expect(candidates).not.toContain(company.ids.e1)
    expect(candidates).not.toContain(company.ids.m1)
    expect((await details('m1', id)).openResponsibleCandidateIds).toBeUndefined()
    const before = await snapshot(id)
    expect((await add('o', id, ['l2', 'e1'])).statusCode).toBe(403)
    expect((await add('d1', id, ['e3'])).statusCode).toBe(403)
    expect(await snapshot(id)).toEqual(before)
    expect(read<Task>(await add('o', id, ['l2']))).toMatchObject({
      visibility: 'open', audienceUnitIds: [unitId], audienceOfficeIds: [],
      responsibleId: company.ids.m1, responsibleIds: [company.ids.m1, company.ids.l2],
    })
  })

  it('preserves the work already started when the ordinary edit only expands an open team', async () => {
    const { ids } = company
    const { id } = await create('m1', 'e1', { visibility: 'open', audienceUnitIds: [unitId] })
    const started = read<Task>(await start('e1', id))
    expect(started.startedAt).toEqual(expect.any(String))

    const edited = read<Task>(await company.call('m1', 'PATCH', taskUrl(id), { responsibleId: ids.e1, responsibleIds: [ids.e1, ids.e2] }))
    expect(edited).toMatchObject({
      visibility: 'open', audienceUnitIds: [unitId], responsibleId: ids.e1, responsibleIds: [ids.e1, ids.e2],
      status: 'in_progress', startedAt: started.startedAt,
    })
  })

  it('rejects a stale ordinary edit that would discard a responsible added through POST', async () => {
    const { ids } = company
    const { id } = await create('m1', 'e1', { visibility: 'open', audienceUnitIds: [unitId] })
    await testDb.db.update(tasks).set({ updatedAt: new Date('2000-01-01T00:00:00Z') }).where(eq(tasks.id, id))
    const original = (await details('m1', id)).task
    read<Task>(await add('m1', id, ['e2']))
    const expanded = await snapshot(id)

    const stale = await company.call('m1', 'PATCH', taskUrl(id), {
      responsibleId: original.responsibleId, responsibleIds: original.responsibleIds,
      expectedUpdatedAt: original.updatedAt,
    })
    expect(read(stale, 409)).toMatchObject({ error: 'conflict' })
    expect(expanded.task.responsibleIds).toEqual([ids.e1, ids.e2])
    expect(await snapshot(id)).toEqual(expanded)
  })

  it('keeps the existing explicit change of visibility separate from adding people', async () => {
    const { ids } = company
    const { id } = await create('m1', 'e1', { visibility: 'private' })
    const opened = read<Task>(await company.call('m1', 'PATCH', taskUrl(id), {
      visibility: 'open', audienceUnitIds: [unitId], responsibleIds: [ids.e1, ids.e2],
    }))
    expect(opened.responsibleIds).toEqual([ids.e1, ids.e2])
    const hidden = read<Task>(await company.call('m1', 'PATCH', taskUrl(id), {
      visibility: 'private', audienceUnitIds: [], audienceOfficeIds: [], responsibleIds: [ids.e1],
    }))
    expect(hidden).toMatchObject({ visibility: 'private', audienceUnitIds: [], responsibleIds: [ids.e1] })
  })

  it('rejects invalid batches and unauthorized participants without changing the task, history or inbox', async () => {
    const { ids } = company
    const { id } = await create('m1', 'e1', { visibility: 'private' })
    read<Task>(await company.call('m1', 'PUT', `${taskUrl(id)}/observers`, { userIds: [ids.e3] }))
    const before = await snapshot(id)
    expect((await app.inject({ method: 'POST', url: addUrl(id), payload: { responsibleIds: [ids.e2] } })).statusCode).toBe(401)
    expect((await add('e1', id, ['e2'])).statusCode).toBe(403)
    expect((await add('e3', id, ['e2'])).statusCode).toBe(403)
    expect((await add('d2', id, ['e2'])).statusCode).toBe(404)
    expect((await add('m1', id, ['e2', 'd1'])).statusCode).toBe(403)
    expect((await add('m1', id, ['e2', 'e3'])).statusCode).toBe(400)
    expect((await company.call('m1', 'POST', addUrl(id), { responsibleIds: [] })).statusCode).toBe(400)
    expect((await company.call('m1', 'POST', addUrl(id), { responsibleIds: ['not-a-uuid'] })).statusCode).toBe(400)
    expect((await add('m1', id, ['e2'], 'not-a-uuid')).statusCode).toBe(400)
    expect((await add('m1', id, ['e2', 'x'])).statusCode).toBe(403)
    expect((await company.call('m1', 'POST', addUrl(id), { responsibleIds: [ids.e2, randomUUID()] })).statusCode).toBe(403)
    expect(await snapshot(id)).toEqual(before)
  })

  it('allows a manager to edit when the original and expanded team are both in their subtree', async () => {
    const { id } = await create('d1', 'e1', { visibility: 'private' })
    const before = await snapshot(id)
    expect((await add('m1', id, ['e3'])).statusCode).toBe(403)
    expect(await snapshot(id)).toEqual(before)
    expect(read<Task>(await add('m1', id, ['e2'])).responsibleIds).toEqual([company.ids.e1, company.ids.e2])

    const mixedTeam = await create('d1', 'e1', { visibility: 'private' })
    read<Task>(await add('d1', mixedTeam.id, ['e3']))
    const expanded = await snapshot(mixedTeam.id)
    expect((await add('m1', mixedTeam.id, ['e2'])).statusCode).toBe(403)
    expect(await snapshot(mixedTeam.id)).toEqual(expanded)
  })

  it('keeps additional responsibles and active work when the ordinary edit replaces the main responsible', async () => {
    const { ids } = company
    const { id } = await create('m1', 'e1', { visibility: 'private' })
    read<Task>(await add('m1', id, ['e2']))
    expect((await company.call('e1', 'POST', `${taskUrl(id)}/seen`)).statusCode).toBe(204)
    const started = read<Task>(await start('e1', id))
    expect(started).toMatchObject({ status: 'in_progress', startedAt: expect.any(String), seenAt: expect.any(String) })
    read<TaskProgressResponse>(await company.call('m1', 'PUT', progressUrl(id), { enabled: true }))
    const progress = read<TaskProgressResponse>(await company.call('e1', 'PUT', progressUrl(id), { percent: 45 }))

    const replaced = read<Task>(await company.call('m1', 'PATCH', taskUrl(id), { responsibleId: ids.e3, responsibleIds: [ids.e3] }))
    expect(replaced).toMatchObject({
      visibility: 'private', responsibleId: ids.e3, responsibleIds: [ids.e3, ids.e2],
      status: 'in_progress', startedAt: started.startedAt, seenAt: started.seenAt,
    })
    expect((await company.call('e1', 'GET', taskUrl(id))).statusCode).toBe(404)
    expect((await company.call('e2', 'GET', taskUrl(id))).statusCode).toBe(200)
    expect(read<TaskProgressResponse>(await company.call('e3', 'GET', progressUrl(id))))
      .toMatchObject({ canRecord: true, history: progress.history })
  })

  it.each(['declined', 'in_progress'] as const)('rejects dropping a member of a private team through PATCH when %s', async state => {
    const { ids } = company
    const { id } = await create('m1', 'e1', { visibility: 'private' })
    read<Task>(await add('m1', id, ['e2', 'e3']))
    if (state === 'declined') {
      const declined = read<Task>(await company.call('e1', 'POST', `${taskUrl(id)}/decline`, { comment: 'Unavailable' }))
      expect(declined).toMatchObject({ status: 'new', declinedAt: expect.any(String), declineComment: 'Unavailable' })
    } else {
      expect(read<Task>(await start('e2', id))).toMatchObject({ status: 'in_progress', startedAt: expect.any(String) })
    }
    const before = await snapshot(id)

    const patch = await company.call('m1', 'PATCH', taskUrl(id), { responsibleIds: [ids.e1, ids.e2] })
    expect(read(patch, 400)).toMatchObject({ error: 'validation' })
    expect(await snapshot(id)).toEqual(before)
  })

  describe('replace a responsible through POST', () => {
    it.each([
      { visibility: 'private', author: 'm1', primary: 'e1', additional: 'e2', from: 'e1', to: 'l2' },
      { visibility: 'legacy', author: 'm1', primary: 'e1', additional: 'e2', from: 'e2', to: 'l2' },
      { visibility: 'open', author: 'o', primary: 'd1', additional: 'd2', from: 'd1', to: 'z' },
    ] as const)('preserves active work and team history on a $visibility task', async ({ visibility, author, primary, additional, from, to }) => {
      const { ids } = company
      const fields = visibility === 'legacy' ? {} : { visibility, audienceUnitIds: visibility === 'open' ? [unitId] : [] }
      const { id } = await create(author, primary, { ...fields, coexecutorIds: [ids[to]] })
      read<Task>(await add(author, id, [additional]))
      expect((await company.call(primary, 'POST', `${taskUrl(id)}/seen`)).statusCode).toBe(204)
      const started = read<Task>(await start(primary, id))
      expect(started).toMatchObject({ status: 'in_progress', startedAt: expect.any(String), seenAt: expect.any(String) })
      read<TaskProgressResponse>(await company.call(author, 'PUT', progressUrl(id), { enabled: true }))
      const progress = read<TaskProgressResponse>(await company.call(primary, 'PUT', progressUrl(id), { percent: 45 }))
      const before = await snapshot(id)

      const replacement = read<Task>(await replace(author, before.task, from, to))
      const nextTeam = [primary, additional].map(person => person === from ? ids[to] : ids[person])
      expect(replacement).toMatchObject({
        visibility, audienceUnitIds: before.task.audienceUnitIds, responsibleId: nextTeam[0], responsibleIds: nextTeam,
        coexecutorIds: [], status: 'in_progress', startedAt: started.startedAt, seenAt: started.seenAt,
      })
      expect(read<TaskProgressResponse>(await company.call(to, 'GET', progressUrl(id))))
        .toMatchObject({ canRecord: true, history: progress.history })

      const previousEventIds = new Set(before.events.map(event => event.id))
      const after = await snapshot(id)
      expect(after.events).toEqual(expect.arrayContaining(before.events))
      const changes = after.events.filter(event => !previousEventIds.has(event.id))
      expect(changes).toMatchObject([{
        type: 'task_updated', actorId: ids[author], payload: { changes: { responsibleIds: { from: [ids[primary], ids[additional]], to: nextTeam } } },
      }])
      expect(after.notices).toEqual(expect.arrayContaining([expect.objectContaining({
        userId: ids[to], event: 'assigned', payload: expect.objectContaining({ eventId: changes[0]!.id }),
      })]))
    })

    it('sends a single-responsible task to acceptance again on replacement', async () => {
      const { id } = await create('m1', 'e1', { visibility: 'private' })
      expect((await company.call('e1', 'POST', `${taskUrl(id)}/seen`)).statusCode).toBe(204)
      const started = read<Task>(await start('e1', id))
      expect(started).toMatchObject({ status: 'in_progress', startedAt: expect.any(String), seenAt: expect.any(String) })

      const replacement = read<Task>(await replace('m1', started, 'e1', 'e2'))
      expect(replacement).toMatchObject({
        responsibleId: company.ids.e2, responsibleIds: [company.ids.e2], status: 'new', startedAt: null, seenAt: null,
      })
      expect((await company.call('e1', 'GET', taskUrl(id))).statusCode).toBe(404)
      expect((await details('e2', id)).task.viewerActions?.start).toBe(true)
      expect(read<Task>(await start('e2', id)).status).toBe('in_progress')
    })

    it('serializes competing replacements and refuses to write from a stale or already applied request', async () => {
      const { ids } = company
      const { id } = await create()
      const original = read<Task>(await add('m1', id, ['e2']))
      const requests = [
        { from: 'e1', to: 'e3' },
        { from: 'e2', to: 'l2' },
      ] as const
      const responses = await Promise.all(requests.map(({ from, to }) => replace('m1', original, from, to)))
      expect(responses.map(response => response.statusCode).sort()).toEqual([200, 409])
      const won = responses.findIndex(response => response.statusCode === 200)
      const first = requests[won]!
      const second = requests[1 - won]!
      expect(read(responses[1 - won]!, 409)).toMatchObject({ error: 'conflict' })
      const settled = await snapshot(id)
      expect(new Set(settled.task.responsibleIds)).toEqual(new Set([ids[first.to], ids[second.from]]))

      expect(read(await replace('m1', original, first.from, first.to), 409)).toMatchObject({ error: 'conflict' })
      expect(read(await replace('m1', settled.task, first.from, first.to), 409)).toMatchObject({ error: 'conflict' })
      expect(await snapshot(id)).toEqual(settled)
      const refreshed = read<Task>(await replace('m1', settled.task, second.from, second.to))
      expect(refreshed).toMatchObject({ responsibleId: ids.e3, responsibleIds: [ids.e3, ids.l2] })
    })

    it('rejects invalid roles, candidates and request versions without removing the current responsible', async () => {
      const { ids } = company
      const { id } = await create('m1', 'e1', { visibility: 'private' })
      read<Task>(await add('m1', id, ['e2']))
      read<Task>(await company.call('m1', 'PUT', `${taskUrl(id)}/observers`, { userIds: [ids.e3] }))
      const before = await snapshot(id)

      expect((await replace('e1', before.task, 'e1', 'l2')).statusCode).toBe(403)
      expect((await replace('e3', before.task, 'e1', 'l2')).statusCode).toBe(403)
      expect((await replace('m1', before.task, 'e1', 'd1')).statusCode).toBe(403)
      expect((await replace('m1', before.task, 'e1', 'x')).statusCode).toBe(403)
      expect(read(await replace('m1', before.task, 'e1', 'e3'), 400)).toMatchObject({ error: 'validation' })
      expect(read(await replace('m1', before.task, 'e1', 'e2'), 400)).toMatchObject({ error: 'validation' })
      expect(read(await replace('m1', before.task, 'e1', 'e1'), 400)).toMatchObject({ error: 'validation' })
      for (const expectedUpdatedAt of [undefined, 'not-a-timestamp']) {
        const malformed = await company.call('m1', 'POST', replaceUrl(id), {
          fromResponsibleId: ids.e1, toResponsibleId: ids.l2, expectedUpdatedAt,
        })
        expect(read(malformed, 400)).toMatchObject({ error: 'validation' })
      }
      expect(await snapshot(id)).toEqual(before)

      const open = await create('d1', 'm1', { visibility: 'open', audienceUnitIds: [unitId] })
      expect((await replace('o', open, 'm1', 'e1')).statusCode).toBe(403)
      expect((await details('d1', open.id)).task.responsibleIds).toEqual([ids.m1])
    })

    it('uses the latest decline to replace only the responsible who actually declined', async () => {
      const { ids } = company
      const { id } = await create('m1', 'e1', { visibility: 'private' })
      read<Task>(await add('m1', id, ['e2']))
      expect((await company.call('e1', 'POST', `${taskUrl(id)}/seen`)).statusCode).toBe(204)
      read<Task>(await company.call('e1', 'POST', `${taskUrl(id)}/decline`, { comment: 'Earlier decline' }))
      read<Task>(await company.call('m1', 'PATCH', taskUrl(id), { dueDate: '2099-12-21' }))
      read<Task>(await company.call('e2', 'POST', `${taskUrl(id)}/decline`, { comment: 'Current decline' }))
      expect((await details('m1', id)).declinedById).toBe(ids.e2)
      const before = await snapshot(id)
      expect(before.events.filter(event => event.type === 'task_declined').map(event => event.actorId))
        .toEqual(expect.arrayContaining([ids.e1, ids.e2]))
      expect(before.task).toMatchObject({
        status: 'new', seenAt: expect.any(String), declinedAt: expect.any(String), declineComment: 'Current decline',
      })

      expect(read(await replace('m1', before.task, 'e1', 'e3'), 400)).toMatchObject({ error: 'invalid_transition' })
      const oldEdit = await company.call('m1', 'PATCH', taskUrl(id), { responsibleId: ids.e3, responsibleIds: [ids.e3] })
      expect(read(oldEdit, 400)).toMatchObject({ error: 'invalid_transition' })
      expect(await snapshot(id)).toEqual(before)

      const replacement = read<Task>(await replace('m1', before.task, 'e2', 'e3'))
      expect(replacement).toMatchObject({
        responsibleId: ids.e1, responsibleIds: [ids.e1, ids.e3], status: 'new', seenAt: before.task.seenAt,
        startedAt: before.task.startedAt, declinedAt: null, declineComment: null,
      })
      expect(await eventsOf(id)).toEqual(expect.arrayContaining(before.events))
    })

    it('requires confirmation of the exact hot conflict before replacing a member', async () => {
      const holding = await create('o', 'z', { visibility: 'private', priority: 'hot' })
      const { id } = await create('o', 'd1', { visibility: 'private', priority: 'hot' })
      read<Task>(await add('o', id, ['d2']))
      const started = read<Task>(await start('d1', id))
      const before = await snapshot(id)
      const holdingBefore = await snapshot(holding.id)

      expect(read(await replace('o', before.task, 'd2', 'z'), 409))
        .toMatchObject({ error: 'hot_limit', conflictingTaskId: holding.id })
      expect(read(await replace('o', before.task, 'd2', 'z', id), 409))
        .toMatchObject({ error: 'hot_limit', conflictingTaskId: holding.id })
      expect(await snapshot(id)).toEqual(before)
      expect(await snapshot(holding.id)).toEqual(holdingBefore)

      const confirmed = read<Task>(await replace('o', before.task, 'd2', 'z', holding.id))
      expect(confirmed).toMatchObject({
        status: 'in_progress', startedAt: started.startedAt, priority: 'hot', responsibleIds: [company.ids.d1, company.ids.z],
      })
      expect((await details('o', holding.id)).task.priority).toBe('high')
      expect((await create('o', 'd2', { visibility: 'private', priority: 'hot' })).priority).toBe('hot')
    })
  })

  describe('remove responsibles through POST', () => {
    it.each([
      { visibility: 'private', author: 'm1', primary: 'e1', additional: ['e2', 'e3'], removed: ['e1'] },
      { visibility: 'legacy', author: 'm1', primary: 'e1', additional: ['e2', 'e3'], removed: ['e2'] },
      { visibility: 'open', author: 'o', primary: 'd1', additional: ['d2', 'z'], removed: ['d2', 'd1'] },
    ] as const)('preserves active work and selects the first remaining responsible on a $visibility task', async ({ visibility, author, primary, additional, removed }) => {
      const { ids } = company
      const fields = visibility === 'legacy' ? {} : { visibility, audienceUnitIds: visibility === 'open' ? [unitId] : [] }
      const { id } = await create(author, primary, fields)
      read<Task>(await add(author, id, [...additional]))
      expect((await company.call(primary, 'POST', `${taskUrl(id)}/seen`)).statusCode).toBe(204)
      const started = read<Task>(await start(primary, id))
      expect(started).toMatchObject({ status: 'in_progress', startedAt: expect.any(String), seenAt: expect.any(String) })
      read<TaskProgressResponse>(await company.call(author, 'PUT', progressUrl(id), { enabled: true }))
      const progress = read<TaskProgressResponse>(await company.call(primary, 'PUT', progressUrl(id), { percent: 45 }))
      expect(progress.history).toMatchObject([{ percent: 45, recordedBy: ids[primary] }])
      const before = await snapshot(id)

      const result = read<Task>(await remove(author, before.task, removed))
      const previousTeam = [ids[primary], ...additional.map(person => ids[person]).sort()]
      const removedIds = new Set(removed.map(person => ids[person]))
      const remaining = previousTeam.filter(userId => !removedIds.has(userId))
      const nextPrimary = additional.find(person => ids[person] === remaining[0]) ?? primary
      expect(result).toMatchObject({
        id, visibility, audienceUnitIds: before.task.audienceUnitIds, audienceOfficeIds: before.task.audienceOfficeIds,
        responsibleId: remaining[0], responsibleIds: remaining, status: 'in_progress',
        startedAt: started.startedAt, seenAt: started.seenAt,
      })
      expect(read<TaskProgressResponse>(await company.call(nextPrimary, 'GET', progressUrl(id))))
        .toMatchObject({ canRecord: true, history: progress.history })

      const previousEventIds = new Set(before.events.map(event => event.id))
      const after = await snapshot(id)
      expect(after.task.responsibleIds).toEqual(remaining)
      expect(after.events).toEqual(expect.arrayContaining(before.events))
      const edited = after.events.filter(event => !previousEventIds.has(event.id))
      const changes = {
        responsibleIds: { from: previousTeam, to: remaining },
        ...(remaining[0] !== ids[primary] ? { responsibleId: { from: ids[primary], to: remaining[0] } } : {}),
      }
      expect(edited).toMatchObject([{ type: 'task_updated', actorId: ids[author], payload: { changes } }])
      if (visibility === 'private') expect((await company.call(primary, 'GET', taskUrl(id))).statusCode).toBe(404)
    })

    it('rejects invalid batches, stale versions and unauthorized removals atomically', async () => {
      const { ids } = company
      const original = await create('m1', 'e1', { visibility: 'private' })
      read<Task>(await add('m1', original.id, ['e2', 'e3']))
      const before = await snapshot(original.id)

      expect((await remove('e1', before.task, ['e2'])).statusCode).toBe(403)
      expect((await remove('d2', before.task, ['e1', 'e2'])).statusCode).toBe(403)
      expect((await remove('z', before.task, ['e2'])).statusCode).toBe(404)
      expect(read(await remove('m1', original, ['e1']), 409)).toMatchObject({ error: 'conflict' })
      for (const invalid of [[], ['e2', 'e2'], ['e1', 'e2', 'e3']] as const) {
        expect(read(await remove('m1', before.task, invalid), 400)).toMatchObject({ error: 'validation' })
      }
      const unknownMember = await company.call('m1', 'POST', removeUrl(original.id), {
        responsibleIds: [ids.e2, randomUUID()], expectedUpdatedAt: before.task.updatedAt,
      })
      expect(read(unknownMember, 409)).toMatchObject({ error: 'conflict' })
      expect(await snapshot(original.id)).toEqual(before)
    })

    it('leaves declined, review and completed tasks unchanged', async () => {
      const { id } = await create('m1', 'e1', { visibility: 'private' })
      read<Task>(await add('m1', id, ['e2']))
      read<Task>(await company.call('e2', 'POST', `${taskUrl(id)}/decline`, { comment: 'Unavailable' }))
      const declined = await snapshot(id)
      expect(read(await remove('m1', declined.task, ['e2']), 400)).toMatchObject({ error: 'invalid_transition' })
      expect(await snapshot(id)).toEqual(declined)

      read<Task>(await company.call('m1', 'PATCH', taskUrl(id), { dueDate: '2099-12-21' }))
      expect(read<Task>(await submit('e1', id, 'Result ready for review')).status).toBe('review')
      const review = await snapshot(id)
      expect((await remove('m1', review.task, ['e2'])).statusCode).toBe(403)
      expect(await snapshot(id)).toEqual(review)

      expect((await accept('m1', id)).status).toBe('done')
      const done = await snapshot(id)
      expect((await remove('m1', done.task, ['e2'])).statusCode).toBe(403)
      expect(await snapshot(id)).toEqual(done)
    })
  })

  it('replaces only the confirmed hot task and rolls back an addition with another conflict', async () => {
    const holding = await create('m1', 'e2', { visibility: 'private', priority: 'hot' })
    const other = await create('m1', 'e3', { visibility: 'private', priority: 'hot' })
    const growing = await create('m1', 'e1', { visibility: 'private', priority: 'hot' })
    const targetBefore = await snapshot(growing.id)
    const holdingBefore = await snapshot(holding.id)
    const otherBefore = await snapshot(other.id)
    expect(read(await add('m1', growing.id, ['e2']), 409))
      .toMatchObject({ error: 'hot_limit', conflictingTaskId: holding.id })
    expect(read(await add('m1', growing.id, ['e2'], other.id), 409))
      .toMatchObject({ error: 'hot_limit', conflictingTaskId: holding.id })
    const multiple = read(await add('m1', growing.id, ['e2', 'e3'], holding.id), 409)
    expect(multiple).toMatchObject({ error: 'conflict' })
    expect(multiple).not.toHaveProperty('conflictingTaskId')
    expect(await snapshot(growing.id)).toEqual(targetBefore)
    expect(await snapshot(holding.id)).toEqual(holdingBefore)
    expect(await snapshot(other.id)).toEqual(otherBefore)

    expect(read<Task>(await add('m1', growing.id, ['e2'], holding.id)))
      .toMatchObject({ priority: 'hot', responsibleIds: [company.ids.e1, company.ids.e2] })
    expect((await details('m1', holding.id)).task.priority).toBe('high')
    expect(await snapshot(other.id)).toEqual(otherBefore)
    const next = await company.call('m1', 'POST', '/api/tasks', {
      title: 'Another hot task', responsibleId: company.ids.e2, dueDate: '2099-12-20', priority: 'hot',
    })
    expect(read(next, 409)).toMatchObject({ error: 'hot_limit', conflictingTaskId: growing.id })
  })

  it('leaves review, completed and declined tasks unchanged', async () => {
    const { id } = await create()
    expect(read<Task>(await submit('e1', id, 'Result ready for review')).status).toBe('review')
    const inReview = await snapshot(id)
    expect((await add('m1', id, ['e2'])).statusCode).toBe(403)
    expect((await replace('m1', inReview.task, 'e1', 'e2')).statusCode).toBe(403)
    expect(await snapshot(id)).toEqual(inReview)

    expect((await accept('m1', id)).status).toBe('done')
    const done = await snapshot(id)
    expect((await add('m1', id, ['e2'])).statusCode).toBe(403)
    expect((await replace('m1', done.task, 'e1', 'e2')).statusCode).toBe(403)
    expect(await snapshot(id)).toEqual(done)

    const declined = await create()
    read<Task>(await company.call('e1', 'POST', `${taskUrl(declined.id)}/decline`, { comment: 'Unavailable' }))
    const beforeDeclined = await snapshot(declined.id)
    expect(read(await add('m1', declined.id, ['e2']), 400)).toMatchObject({ error: 'invalid_transition' })
    expect(await snapshot(declined.id)).toEqual(beforeDeclined)
  })

  it('rejects dropping an additional responsible after the primary declines an open task', async () => {
    const { ids } = company
    const { id } = await create('o', 'd1', {
      visibility: 'open', audienceUnitIds: [unitId], responsibleIds: [ids.d1, ids.d2],
    })
    read<Task>(await company.call('d1', 'POST', `${taskUrl(id)}/decline`, { comment: 'Unavailable' }))
    const before = await snapshot(id)

    const reduced = await company.call('o', 'PATCH', taskUrl(id), { responsibleIds: [ids.d1] })
    expect(read(reduced, 400)).toMatchObject({ error: 'invalid_transition' })
    expect(read(await add('o', id, ['z']), 400)).toMatchObject({ error: 'invalid_transition' })
    expect(await snapshot(id)).toEqual(before)
  })

  it('keeps a decline on reordering and clears it when an existing additional responsible becomes primary', async () => {
    const { ids } = company
    const { id } = await create('o', 'd1', {
      visibility: 'open', audienceUnitIds: [unitId], responsibleIds: [ids.d1, ids.d2, ids.z],
    })
    read<Task>(await company.call('d1', 'POST', `${taskUrl(id)}/decline`, { comment: 'Unavailable' }))
    const before = await snapshot(id)
    const reorderedIds = [ids.d1, ...[ids.d2, ids.z].sort().reverse()]

    read<Task>(await company.call('o', 'PATCH', taskUrl(id), { responsibleIds: reorderedIds }))
    expect(await snapshot(id)).toEqual(before)

    const promoted = read<Task>(await company.call('o', 'PATCH', taskUrl(id), { responsibleId: ids.d2 }))
    expect(promoted).toMatchObject({
      responsibleId: ids.d2, responsibleIds: [ids.d2, ids.z], status: 'new', declinedAt: null, declineComment: null,
    })
    const expanded = read<Task>(await add('o', id, ['d1']))
    expect(expanded.responsibleIds).toEqual([ids.d2, ...[ids.d1, ids.z].sort()])
  })

  it('keeps an active child frozen while its parent is in review', async () => {
    const parent = await create('d1', 'm1')
    const child = await create('m1', 'e1', { parentId: parent.id })
    read<Task>(await add('m1', child.id, ['e2']))
    // A real submission requires closed children; seed the stored state to verify the child-write guard.
    await testDb.db.update(tasks).set({ status: 'review' }).where(eq(tasks.id, parent.id))
    const before = await snapshot(child.id)
    expect(read(await add('m1', child.id, ['e3']), 400)).toMatchObject({ error: 'invalid_transition' })
    expect(read(await replace('m1', before.task, 'e1', 'e3'), 400)).toMatchObject({ error: 'invalid_transition' })
    expect(read(await remove('m1', before.task, ['e2']), 400)).toMatchObject({ error: 'invalid_transition' })
    expect(await snapshot(child.id)).toEqual(before)
  })

  it.each(['deadline', 'replacement'])('allows adding multiple people once a %s resolves a decline', async reason => {
    const { ids } = company
    const { id } = await create('m1', 'e1', { visibility: 'private' })
    read<Task>(await company.call('e1', 'POST', `${taskUrl(id)}/decline`, { comment: 'Unavailable' }))
    const patch = reason === 'deadline' ? { dueDate: '2099-12-21' } : { responsibleId: ids.e3 }
    const reset = read<Task>(await company.call('m1', 'PATCH', taskUrl(id), patch))
    expect(reset.declinedAt).toBeNull()
    const expanded = read<Task>(await add('m1', id, ['e2', 'l2']))
    expect(expanded.responsibleIds).toEqual([reset.responsibleId, ...[ids.e2, ids.l2].sort()])
    expect(expanded).toMatchObject({ status: 'new', declinedAt: null, dueDate: reset.dueDate })
  })
})
