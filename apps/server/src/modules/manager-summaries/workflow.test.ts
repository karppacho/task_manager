import { moscowParts, weekBounds, type ChatDto, type ManagerSummaryPayload, type MessagesPage, type Task } from '@task-manager/shared/model'
import { eq } from 'drizzle-orm'
import { expect, it } from 'vitest'
import { buildApp } from '../../app'
import { loadConfig } from '../../config'
import { managerSummaryClock, taskEvents } from '../../db/schema'
import { createCompany, type Person } from '../../test/company'
import { createTestDb, TEST_DATABASE_URL } from '../../test/test-db'
import { Notifier } from '../notifications/dispatcher'
import { Scheduler } from '../notifications/scheduler'

it.skipIf(!TEST_DATABASE_URL)('delivers a self-completed task through the normal ticker only to the manager above its author', async () => {
  const instance = await createTestDb()
  const config = loadConfig({ NODE_ENV: 'test' })
  const app = buildApp(config, { db: instance.db, schedule: false })
  try {
    const { ids, call } = await createCompany(instance, app)
    const create = async (title: string) => {
      const response = await call('m1', 'POST', '/api/tasks', { title, responsibleId: ids.m1, dueDate: '2099-04-05' })
      expect(response.statusCode, response.body).toBe(201)
      return response.json<Task>()
    }
    const completed = await create('Отправить документы')
    await create('Подготовить следующий комплект')
    const result = 'Подписанные документы переданы в бухгалтерию.'
    const close = await call('m1', 'POST', `/api/tasks/${completed.id}/transition`, { to: 'done', resultComment: result })
    expect(close.statusCode, close.body).toBe(200)

    const events = await instance.db.select().from(taskEvents).where(eq(taskEvents.taskId, completed.id))
    const closed = events.find(event => event.type === 'task_completed')!
    const cutoff = new Date(weekBounds(moscowParts(closed.at).date).to + 'T18:00:00+03:00')
    if (closed.at > cutoff) cutoff.setUTCDate(cutoff.getUTCDate() + 7)
    await instance.db.update(managerSummaryClock).set({ lastCheckedAt: new Date(+cutoff - 1) })
    await new Scheduler(instance.db, config, new Notifier(instance.db, config)).tick(cutoff)

    async function weekly(who: Person) {
      const chats = (await call(who, 'GET', '/api/chats')).json<ChatDto[]>()
      const chat = chats.find(chat => chat.kind === 'summaries')!
      const response = await call(who, 'GET', `/api/chats/${chat.id}/messages`)
      expect(response.statusCode, response.body).toBe(200)
      const messages = response.json<MessagesPage>().messages
      return messages.map(message => message.payload as ManagerSummaryPayload).find(report => report.period === 'week')!
    }
    const supervisor = await weekly('d1')
    expect(supervisor.tasks).toHaveLength(1)
    expect(supervisor.tasks[0]).toMatchObject({ taskId: completed.id, title: completed.title, personal: false, result,
      assignees: [{ id: ids.m1 }], events: expect.arrayContaining([expect.objectContaining({ text: 'Задача завершена' })]) })
    expect((await weekly('m1')).tasks).toEqual([])
    expect((await weekly('o')).tasks).toEqual([])
  } finally {
    try { await app.close() } finally { await instance.drop() }
  }
}, 45_000)
