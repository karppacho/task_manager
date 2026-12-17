import { randomBytes, randomUUID } from 'node:crypto'
import type { ChatDto, ManagerSummaryPayload, MessagesPage, UnreadDto } from '@task-manager/shared/model'
import { eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../app'
import { hashToken } from '../../auth'
import { loadConfig } from '../../config'
import { chatMembers, chats, managerSummaryClock, managerSummaryTasks, messages, offices, sessions, taskAudienceOffices, tasks, users } from '../../db/schema'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { liveHub } from '../chats/hub'
import { loadOrg } from '../org/org'
import { buildManagerSummaries } from './content'
import { publishManagerSummaries, storeManagerSummaries } from './delivery'
import { nextManagerSummaryWindows } from './periods'

describe.skipIf(!TEST_DATABASE_URL)('manager summaries private channel', { timeout: 30_000 }, () => {
  let db: TestDb
  let app: FastifyInstance
  const tokens = new Map<string, string>()
  beforeAll(async () => {
    db = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test' }), { db: db.db })
    await app.ready()
  }, 60_000)
  afterAll(async () => {
    await app?.close()
    await db?.drop()
  }, 60_000)

  async function person(name: string, managerId?: string, admin = false) {
    const [user] = await db.db.insert(users).values({
      firstName: name, lastName: 'Тест', login: randomUUID(), passwordHash: 'x', managerId, isAdmin: admin,
    }).returning()
    const token = randomBytes(32).toString('base64url')
    await db.db.insert(sessions).values({ userId: user!.id, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 60000 * 60) })
    tokens.set(user!.id, token)
    return user!.id
  }
  async function task(authorId: string, responsibleId = authorId) {
    const [row] = await db.db.insert(tasks).values({
      title: 'Частный результат ' + randomUUID(), authorId, responsibleId, dueDate: '2026-07-31',
      status: 'done', completedAt: new Date('2026-07-31T11:00:00Z'), visibility: 'private',
    }).returning()
    return row!
  }
  function report(list: Awaited<ReturnType<typeof task>>[], period: 'week' | 'month' = 'week'): ManagerSummaryPayload {
    return {
      period, from: period === 'week' ? '2026-07-27' : '2026-07-01', to: '2026-07-31', scheduledAt: '2026-07-31T15:00:00.000Z',
      tasks: list.map(row => ({ taskId: row.id, title: row.title, assignees: [{ id: row.responsibleId, name: 'Исполнитель' }],
        authorName: 'Исходный автор', personal: false, completedAt: row.completedAt!.toISOString(),
        events: [{ at: row.completedAt!.toISOString(), text: 'Результат принят' }], result: 'Закрытая информация' })),
    }
  }
  const http = (id: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
    app.inject({ method, url: '/api' + url, cookies: { tm_session: tokens.get(id)! }, payload })
  const list = async (id: string) => (await http(id, 'GET', '/chats')).json<ChatDto[]>()
  async function page(id: string, chatId: string) {
    const response = await http(id, 'GET', '/chats/' + chatId + '/messages')
    expect(response.statusCode, response.body).toBe(200)
    return response.json<MessagesPage>().messages
  }
  const unread = async (id: string, chatId: string) => (await http(id, 'GET', '/chats/unread')).json<UnreadDto>().chats[chatId] ?? 0

  it('stores the clock once and rolls back both the header and the new private chat when a snapshot insert fails', async () => {
    const clocks = await db.db.select().from(managerSummaryClock)
    expect(clocks).toEqual([{ id: 1, lastCheckedAt: expect.any(Date) }])
    const id = await person('Сбой')
    const valid = report([await task(id)])
    valid.tasks[0]!.taskId = randomUUID()
    await expect(storeManagerSummaries(db.db, new Map([[id, valid]]))).rejects.toThrow()
    expect(await list(id)).toEqual([])
  })

  it('deduplicates overlapping concurrent deliveries and strictly orders two slots in one transaction; reading clears the first two', async () => {
    const id = await person('Получатель')
    const wk = report([await task(id)])
    const mo: ManagerSummaryPayload = { ...wk, period: 'month', from: '2026-07-01' }
    const deliver = () => db.db.transaction(async tx => [
      ...await storeManagerSummaries(tx, new Map([[id, wk]])),
      ...await storeManagerSummaries(tx, new Map([[id, mo]])),
    ])
    expect((await Promise.all([deliver(), deliver()])).flat()).toEqual([id, id])
    const [chat] = await list(id)
    expect(chat).toMatchObject({ kind: 'summaries', title: 'Сводки Task manager', memberIds: [id], lastMessage: { body: 'Месячная сводка' },
      allowed: { manage: false, leave: false, write: false, restore: false } })
    const newestFirst = await page(id, chat!.id)
    expect(newestFirst.map(m => [m.authorId, m.kind, (m.payload as ManagerSummaryPayload).period]))
      .toEqual([[null, 'manager_summary', 'month'], [null, 'manager_summary', 'week']])
    expect(newestFirst[0]!.createdAt > newestFirst[1]!.createdAt).toBe(true)
    const endpoint = '/chats/' + chat!.id + '/messages?limit=1'
    const first = (await http(id, 'GET', endpoint)).json<MessagesPage>()
    expect(first.messages.map(m => m.id)).toEqual([newestFirst[0]!.id])
    const next = (await http(id, 'GET', endpoint + '&before=' + encodeURIComponent(first.nextBefore!))).json<MessagesPage>()
    expect(next.messages.map(m => m.id)).toEqual([newestFirst[1]!.id])
    expect(await unread(id, chat!.id)).toBe(2)
    expect((await http(id, 'POST', '/chats/' + chat!.id + '/read')).statusCode).toBe(204)
    expect(await unread(id, chat!.id)).toBe(0)
    const generic = JSON.stringify(await list(id))
    expect(generic).not.toContain(wk.tasks[0]!.title)
    expect(generic).not.toContain(wk.tasks[0]!.result)
    const later = { ...wk, from: '2026-08-03', tasks: [] }
    await storeManagerSummaries(db.db, new Map([[id, later]]))
    expect(await unread(id, chat!.id)).toBe(1)
    expect((await page(id, chat!.id))[0]!.payload).toEqual(later)
  })

  it('denies writing, file uploads and group management, hides the channel from other people including administrators', async () => {
    const id = await person('Руководитель', undefined, true)
    const admin = await person('Администратор', undefined, true)
    await storeManagerSummaries(db.db, new Map([[id, report([])]]))
    const [chat] = await list(id)
    const url = '/chats/' + chat!.id
    const [msg] = await page(id, chat!.id)
    for (const [method, path, body] of [
      ['POST', url + '/messages', { body: 'нет' }], ['POST', url + '/files', undefined],
      ['PATCH', url, { title: 'нет' }], ['POST', url + '/members', { userIds: [admin] }],
      ['DELETE', url + '/members/' + id, undefined], ['POST', url + '/close', undefined],
      ['POST', url + '/reopen', undefined], ['DELETE', url, undefined],
      ['PATCH', '/messages/' + msg!.id, { body: 'изменить' }], ['DELETE', '/messages/' + msg!.id, undefined],
    ] as const) expect((await http(id, method, path, body)).statusCode, path).toBe(403)
    expect(await list(admin)).toEqual([])
    expect((await http(admin, 'GET', url)).statusCode).toBe(404)
    expect((await http(admin, 'GET', url + '/messages')).statusCode).toBe(404)
    expect((await http(admin, 'POST', url + '/read')).statusCode).toBe(404)
    expect((await http(admin, 'POST', url + '/files')).statusCode).toBe(404)
    expect((await http(admin, 'GET', '/admin/chats')).json()).not.toContainEqual(expect.objectContaining({ id: chat!.id }))
    expect((await http(admin, 'DELETE', '/admin/chats/' + chat!.id)).statusCode).toBe(404)
    expect((await http(id, 'POST', url + '/restore')).statusCode).toBe(404)
    await expect(db.db.insert(chatMembers).values({ chatId: chat!.id, userId: admin })).rejects.toThrow()
    await expect(db.db.insert(messages).values({ chatId: chat!.id, authorId: id, body: 'нет' })).rejects.toThrow()
    const [group] = await db.db.insert(chats).values({ title: 'Группа', kind: 'group', createdBy: id }).returning()
    await expect(db.db.insert(messages).values({ chatId: group!.id, kind: 'manager_summary', body: 'нет', payload: { ...report([]) } })).rejects.toThrow()
  })

  it('projects current access and authorship on HTTP, removes deleted snapshots, and sends only a private invalidation on live', async () => {
    const boss = await person('Босс')
    const branch = await person('Направление', boss)
    const id = await person('Руководитель', branch)
    const employee = await person('Исполнитель', id)
    const authoredByBoss = await task(boss, employee)
    const lost = await task(employee)
    const removed = await task(id)
    const wk = report([authoredByBoss, lost, removed])
    await storeManagerSummaries(db.db, new Map([[id, wk]]))
    const [chat] = await list(id)
    const rows = await page(id, chat!.id)
    expect((rows[0]!.payload as ManagerSummaryPayload).tasks.map(t => t.taskId)).toEqual([authoredByBoss.id, lost.id, removed.id])
    await db.db.update(users).set({ isDirectionRoot: true }).where(eq(users.id, branch))
    const outsider = await person('Вне отдела')
    await db.db.update(tasks).set({ authorId: outsider, responsibleId: outsider }).where(eq(tasks.id, lost.id))
    await db.db.delete(tasks).where(eq(tasks.id, removed.id))
    const [projected] = await page(id, chat!.id)
    expect((projected!.payload as ManagerSummaryPayload).tasks).toEqual([{ ...wk.tasks[0], authorName: 'Направление Тест' }])
    expect(await db.db.select().from(managerSummaryTasks).where(eq(managerSummaryTasks.taskId, removed.id))).toEqual([])
    const raw = await db.db.select({ payload: messages.payload }).from(messages).where(eq(messages.id, projected!.id))
    expect(JSON.stringify(raw)).not.toContain(removed.title)
    const connected = vi.spyOn(liveHub, 'connected').mockReturnValue([id, outsider].map(userId => ({ id: userId, role: 'member', isAdmin: false })))
    const publish = vi.spyOn(liveHub, 'publish')
    try {
      await publishManagerSummaries(db.db, [id, id])
      expect(publish.mock.calls).toEqual([[[id], { type: 'chat.changed', chatId: chat!.id }]])
    } finally {
      publish.mockRestore()
      connected.mockRestore()
    }
  })

  it('keeps a selected office separate from report membership and reapplies its revocation to stored reports', async () => {
    const author = await person('Постановщик')
    const employee = await person('Ответственный', author)
    const manager = await person('Прямой руководитель')
    const outsider = await person('Руководитель другого отдела')
    await person('Другой сотрудник', outsider)
    const [office] = await db.db.insert(offices).values({ name: 'Офис аудитории отчёта' }).returning()
    const target = await task(author, employee)
    await db.db.update(tasks).set({ visibility: 'open' }).where(eq(tasks.id, target.id))
    await db.db.insert(taskAudienceOffices).values({ taskId: target.id, officeId: office!.id })
    // The assignee now reports to the manager. Two managers can read this office's open tasks.
    await db.db.update(users).set({ managerId: manager }).where(eq(users.id, employee))
    for (const id of [manager, outsider]) {
      await db.db.update(users).set({ adminRights: { see_all_tasks: false }, taskVisibilityScope: { unitIds: [], officeIds: [office!.id] } }).where(eq(users.id, id))
    }
    const [week] = nextManagerSummaryWindows(new Date('2026-07-30T15:00:00Z'), new Date('2026-07-31T15:00:00Z'))
    await db.db.transaction(async tx => {
      const reports = await buildManagerSummaries(tx, await loadOrg(tx), week!)
      expect(reports.get(outsider)?.tasks).toEqual([])
      expect(reports.get(manager)?.tasks.map(t => t.taskId)).toEqual([target.id])
      await storeManagerSummaries(tx, new Map([[manager, reports.get(manager)!]]))
    })
    const [chat] = await list(manager)
    const savedIds = async () => ((await page(manager, chat!.id))[0]!.payload as ManagerSummaryPayload).tasks.map(t => t.taskId)
    await db.db.update(users).set({ managerId: author }).where(eq(users.id, employee))
    expect(await savedIds()).toEqual([target.id])
    await db.db.update(users).set({ taskVisibilityScope: null }).where(eq(users.id, manager))
    expect(await savedIds()).toEqual([])
  })
})
