import { randomBytes } from 'node:crypto'
import type { HotRequestDto, Task, TaskDetailsDto } from '@task-manager/shared/model'
import { and, desc, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../app'
import { hashToken } from '../../auth'
import { loadConfig } from '../../config'
import { hotRequests, notifications, sessions, taskEvents, tasks, users } from '../../db/schema'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'

type Who = 'owner' | 'alpha' | 'beta' | 'gamma' | 'delta'
type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE'

// «Горит» asked from another author: alpha holds gamma's hot task, beta wants it for another task.
describe.skipIf(!TEST_DATABASE_URL)('hot requests', { timeout: 20_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  const ids = {} as Record<Who, string>
  const tokens = {} as Record<Who, string>

  beforeAll(async () => {
    testDb = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test' }), { db: testDb.db })
    await app.ready()
    const people: [Who, 'owner' | 'member'][] = [
      ['owner', 'owner'],
      ['alpha', 'member'],
      ['beta', 'member'],
      ['gamma', 'member'],
      ['delta', 'member'],
    ]
    for (const [who, role] of people) {
      const [user] = await testDb.db
        .insert(users)
        .values({ login: who, firstName: who, lastName: 'Тестов', role, isAdmin: role === 'owner', passwordHash: 'x' })
        .returning()
      const token = randomBytes(32).toString('base64url')
      await testDb.db
        .insert(sessions)
        .values({ userId: user!.id, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 86_400_000) })
      ids[who] = user!.id
      tokens[who] = token
    }
  }, 60_000)

  beforeEach(async () => {
    await testDb.db.update(tasks).set({ priority: 'high' }).where(eq(tasks.priority, 'hot'))
    await testDb.db.update(hotRequests).set({ state: 'cancelled', decidedAt: new Date() }).where(eq(hotRequests.state, 'pending'))
  })

  afterAll(async () => {
    await app?.close()
    testDb?.pool.on('error', () => {})
    await testDb?.drop()
  }, 60_000)

  const call = (who: Who | null, method: Method, url: string, payload?: object) =>
    app.inject({ method, url, payload, cookies: who ? { tm_session: tokens[who] } : {} })

  async function create(who: Who, body: Record<string, unknown>): Promise<Task> {
    const response = await call(who, 'POST', '/api/tasks', { title: 'Задача', dueDate: '2099-11-20', ...body })
    expect(response.statusCode, response.body).toBe(201)
    return response.json<Task>()
  }

  const priorityOf = async (id: string) => (await testDb.db.select().from(tasks).where(eq(tasks.id, id)))[0]!.priority
  const eventTypes = async (taskId: string) =>
    (await testDb.db.select().from(taskEvents).where(eq(taskEvents.taskId, taskId))).map((e) => e.type)
  const notices = (userId: string, kind: 'hot_request' | 'hot_decision') =>
    testDb.db.select().from(notifications).where(and(eq(notifications.userId, userId), eq(notifications.event, kind))).orderBy(desc(notifications.createdAt))
  const ask = (who: Who, taskId: string, body: object = {}) => call(who, 'POST', `/api/tasks/${taskId}/hot-request`, body)
  const decide = (who: Who, requestId: string, body: object) => call(who, 'POST', `/api/hot-requests/${requestId}/decide`, body)
  const details = async (who: Who, taskId: string) => (await call(who, 'GET', `/api/tasks/${taskId}`)).json<TaskDetailsDto>()
  const stateOf = async (id: string) => (await testDb.db.select().from(hotRequests).where(eq(hotRequests.id, id)))[0]!

  /** alpha's hot task for gamma and beta's «Высокий» task for gamma, with beta's request. */
  async function scenario() {
    const holder = await create('alpha', { title: 'Отчёт', responsibleId: ids.gamma, priority: 'hot' })
    const asking = await create('beta', { title: 'Ремонт', responsibleId: ids.gamma, priority: 'high' })
    const response = await ask('beta', asking.id, { comment: 'срочно клиент' })
    expect(response.statusCode, response.body).toBe(201)
    return { holder, asking, request: response.json<HotRequestDto>() }
  }

  it('hot_limit names the author of the hot task', async () => {
    const holder = await create('alpha', { responsibleId: ids.gamma, priority: 'hot' })
    const refused = await call('beta', 'POST', '/api/tasks', {
      title: 'Новая', responsibleId: ids.gamma, dueDate: '2099-11-20', priority: 'hot',
    })
    expect(refused.statusCode).toBe(409)
    expect(refused.json()).toMatchObject({ error: 'hot_limit', conflictingTaskId: holder.id, conflictingTaskAuthorId: ids.alpha })
  })

  describe('asking', () => {
    it('stores the request, keeps the priority, writes both histories and notifies the holder author', async () => {
      const { holder, asking, request } = await scenario()
      expect(request).toMatchObject({ taskId: asking.id, holderTaskId: holder.id, requestedBy: ids.beta, comment: 'срочно клиент', state: 'pending' })
      expect(await priorityOf(asking.id)).toBe('high')
      expect(await priorityOf(holder.id)).toBe('hot')
      expect(await eventTypes(asking.id)).toContain('hot_requested')
      expect(await eventTypes(holder.id)).toContain('hot_requested')
      const [notice] = await notices(ids.alpha, 'hot_request')
      expect(notice).toMatchObject({ taskId: holder.id })
      expect((notice!.payload as { body: string }).body).toContain('Ремонт')
      expect((notice!.payload as { body: string }).body).toContain('Отчёт')
      expect((notice!.payload as { body: string }).body).toContain('срочно клиент')
      expect(await notices(ids.beta, 'hot_request')).toHaveLength(0)
    })

    it('refuses when the responsible has no other hot task', async () => {
      const task = await create('beta', { responsibleId: ids.gamma })
      const response = await ask('beta', task.id)
      expect(response.statusCode).toBe(400)
    })

    it('refuses when the replacement is available at once (author of both, owner)', async () => {
      const holder = await create('beta', { responsibleId: ids.gamma, priority: 'hot' })
      const mine = await create('beta', { responsibleId: ids.gamma })
      expect((await ask('beta', mine.id)).statusCode).toBe(400)
      expect(holder.priority).toBe('hot')
      const byOwner = await create('owner', { responsibleId: ids.gamma })
      expect((await ask('owner', byOwner.id)).statusCode).toBe(400)
    })

    it('is for the author of the task only', async () => {
      await create('alpha', { responsibleId: ids.gamma, priority: 'hot' })
      const task = await create('beta', { responsibleId: ids.gamma })
      expect((await ask('gamma', task.id)).statusCode).toBe(403)
      expect((await ask('delta', task.id)).statusCode).toBeGreaterThanOrEqual(403)
    })

    it('refuses a second open request for one task', async () => {
      const { asking } = await scenario()
      const again = await ask('beta', asking.id)
      expect(again.statusCode).toBe(409)
      expect(again.json()).toMatchObject({ error: 'conflict' })
    })

    it('shows the open request on both cards', async () => {
      const { holder, asking, request } = await scenario()
      expect((await details('beta', asking.id)).hotRequests.map((r) => r.id)).toEqual([request.id])
      expect((await details('gamma', asking.id)).hotRequests.map((r) => r.id)).toEqual([request.id])
      expect((await details('alpha', holder.id)).hotRequests.map((r) => r.id)).toEqual([request.id])
      expect((await details('gamma', holder.id)).hotRequests.map((r) => r.id)).toEqual([request.id])
    })
  })

  describe('answering', () => {
    it('approve: the holder drops to «Высокий», the asking task turns hot, histories and a notice', async () => {
      const { holder, asking, request } = await scenario()
      const response = await decide('alpha', request.id, { approve: true, comment: 'берите' })
      expect(response.statusCode, response.body).toBe(200)
      expect(await priorityOf(holder.id)).toBe('high')
      expect(await priorityOf(asking.id)).toBe('hot')
      expect(await eventTypes(holder.id)).toEqual(expect.arrayContaining(['task_updated', 'hot_request_decided']))
      expect(await eventTypes(asking.id)).toEqual(expect.arrayContaining(['hot_set', 'hot_request_decided']))
      const row = await stateOf(request.id)
      expect(row).toMatchObject({ state: 'approved', decidedBy: ids.alpha, decisionComment: 'берите' })
      const [notice] = await notices(ids.beta, 'hot_decision')
      expect((notice!.payload as { title: string }).title).toContain('Уступили')
      expect((notice!.payload as { body: string }).body).toContain('берите')
      expect((await details('alpha', holder.id)).hotRequests).toEqual([])
    })

    it('reject: the asking task gets «Высокий», a notice goes to the asker', async () => {
      const holder = await create('alpha', { responsibleId: ids.gamma, priority: 'hot' })
      const asking = await create('beta', { title: 'Ремонт', responsibleId: ids.gamma, priority: 'medium' })
      const request = (await ask('beta', asking.id)).json<HotRequestDto>()
      const response = await decide('alpha', request.id, { approve: false, comment: 'моя важнее' })
      expect(response.statusCode, response.body).toBe(200)
      expect(await priorityOf(holder.id)).toBe('hot')
      expect(await priorityOf(asking.id)).toBe('high')
      expect(await eventTypes(asking.id)).toEqual(expect.arrayContaining(['task_updated', 'hot_request_decided']))
      expect(await stateOf(request.id)).toMatchObject({ state: 'rejected', decidedBy: ids.alpha })
      const [notice] = await notices(ids.beta, 'hot_decision')
      expect((notice!.payload as { title: string }).title).toContain('Оставили')
    })

    it('the owner may answer; others may not', async () => {
      const { request } = await scenario()
      expect((await decide('gamma', request.id, { approve: true })).statusCode).toBe(403)
      expect((await decide('beta', request.id, { approve: true })).statusCode).toBeGreaterThanOrEqual(403)
      expect((await decide('owner', request.id, { approve: true })).statusCode).toBe(200)
    })

    it('a closed request is a 409', async () => {
      const { request } = await scenario()
      expect((await decide('alpha', request.id, { approve: false })).statusCode).toBe(200)
      const again = await decide('alpha', request.id, { approve: true })
      expect(again.statusCode).toBe(409)
      expect((await call('beta', 'DELETE', `/api/hot-requests/${request.id}`)).statusCode).toBe(409)
    })

    it('a request gone stale is closed by the answer and reported as 409', async () => {
      const { holder, asking, request } = await scenario()
      // Changed behind the service's back, as a missed hook would leave it.
      await testDb.db.update(tasks).set({ status: 'done', completedAt: new Date() }).where(eq(tasks.id, holder.id))
      const response = await decide('alpha', request.id, { approve: true })
      expect(response.statusCode).toBe(409)
      expect((await stateOf(request.id)).state).toBe('cancelled')
      expect(await priorityOf(asking.id)).toBe('high')
    })
  })

  describe('taking back and closing by itself', () => {
    it('the asker cancels; others cannot', async () => {
      const { holder, request } = await scenario()
      expect((await call('alpha', 'DELETE', `/api/hot-requests/${request.id}`)).statusCode).toBe(403)
      expect((await call('beta', 'DELETE', `/api/hot-requests/${request.id}`)).statusCode).toBe(204)
      expect(await stateOf(request.id)).toMatchObject({ state: 'cancelled', decidedBy: null })
      expect((await details('alpha', holder.id)).hotRequests).toEqual([])
      expect(await eventTypes(holder.id)).toContain('hot_request_cancelled')
    })

    it('closes when the asking task is done', async () => {
      const { asking, request } = await scenario()
      const done = await call('gamma', 'POST', `/api/tasks/${asking.id}/transition`, { to: 'done' })
      expect(done.statusCode, done.body).toBe(200)
      expect(await stateOf(request.id)).toMatchObject({ state: 'cancelled', decidedBy: null })
    })

    it('closes when the holder task is done', async () => {
      const { holder, request } = await scenario()
      expect((await call('gamma', 'POST', `/api/tasks/${holder.id}/transition`, { to: 'done' })).statusCode).toBe(200)
      expect((await stateOf(request.id)).state).toBe('cancelled')
    })

    it('closes when the flag is taken off the holder', async () => {
      const { holder, request } = await scenario()
      const response = await call('alpha', 'PATCH', `/api/tasks/${holder.id}`, { priority: 'high' })
      expect(response.statusCode, response.body).toBe(200)
      expect((await stateOf(request.id)).state).toBe('cancelled')
    })

    it('closes when the owner replaces the holder at once', async () => {
      const { asking, request } = await scenario()
      const response = await call('owner', 'PATCH', `/api/tasks/${asking.id}`, { priority: 'hot', replaceHot: true })
      expect(response.statusCode, response.body).toBe(200)
      expect((await stateOf(request.id)).state).toBe('cancelled')
    })

    it('closes when the asking task changes its responsible', async () => {
      const { asking, request } = await scenario()
      const response = await call('beta', 'PATCH', `/api/tasks/${asking.id}`, { responsibleId: ids.delta })
      expect(response.statusCode, response.body).toBe(200)
      expect((await stateOf(request.id)).state).toBe('cancelled')
    })

    it('closes when the holder task changes its responsible', async () => {
      const { holder, request } = await scenario()
      const response = await call('alpha', 'PATCH', `/api/tasks/${holder.id}`, { responsibleId: ids.delta })
      expect(response.statusCode, response.body).toBe(200)
      expect((await stateOf(request.id)).state).toBe('cancelled')
    })

    it('approving one request closes the others for the same holder', async () => {
      const { asking, request } = await scenario()
      const other = await create('delta', { title: 'Третья', responsibleId: ids.gamma })
      const second = (await ask('delta', other.id)).json<HotRequestDto>()
      expect((await decide('alpha', request.id, { approve: true })).statusCode).toBe(200)
      expect((await stateOf(second.id)).state).toBe('cancelled')
      expect(await priorityOf(asking.id)).toBe('hot')
    })
  })
})
