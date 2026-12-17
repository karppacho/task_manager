import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv'
import type { JsonSchemaType } from '@modelcontextprotocol/sdk/validation/types.js'
import { eq } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import {
  adminJournal, attachments, chatMembers, chatReads, chats, checklistItems, dueChangeRequests, hotRequests,
  mcpRequests, messages, notifications, taskCoexecutors, taskEvents, tasks, users,
} from '../db/schema'
import type { Person } from '../test/company'
import { observed } from '../test/races'
import { TEST_DATABASE_URL } from '../test/test-db'
import { text, TOMORROW, useMcp, type ToolResult } from './test-helpers'

const ROLES = ['o', 'd1', 'm1', 'e1', 'adm'] as const
const TOOLS = [
  'submit_task_result', 'accept_task_result', 'return_task_result', 'set_task_observers',
  'get_rating', 'get_pulse', 'get_person_pulse',
  'list_pending_invites', 'get_admin_journal', 'get_person_rights', 'invite_person', 'update_person_profile',
  'update_person_structure', 'set_person_rights', 'set_person_admin', 'block_person', 'unblock_person',
  'reissue_person_invite', 'issue_person_password_link', 'revoke_pending_invite', 'revoke_person_web_sessions',
  'preview_owner_transfer', 'confirm_owner_transfer',
  'accept_task', 'add_comment', 'cancel_hot_request', 'cancel_task', 'change_status', 'checklist_add',
  'checklist_remove', 'checklist_update', 'create_task', 'daily_summary', 'decide_due_request',
  'decide_hot_request', 'decline_task', 'delete_comment', 'edit_comment', 'get_context', 'get_history',
  'get_person', 'get_task', 'list_comments', 'list_notifications', 'list_people', 'list_tasks',
  'mark_notifications_read', 'my_queue', 'remind_task', 'request_hot', 'update_task', 'who_is_busy',
].sort()
const ajv = new AjvJsonSchemaValidator()

describe.skipIf(!TEST_DATABASE_URL)('MCP functional acceptance across roles and client profiles', { timeout: 60_000 }, () => {
  const mcp = useMcp()
  const db = () => mcp.testDb.db
  const success = (result: ToolResult) => {
    expect(result.isError, text(result)).toBeUndefined()
    expect(result.structuredContent).toBeDefined()
    return result.structuredContent!
  }
  const row = async (id: string) => (await db().select().from(tasks).where(eq(tasks.id, id)))[0]!
  const events = (id: string) => db().select().from(taskEvents).where(eq(taskEvents.taskId, id)).orderBy(taskEvents.id)
  async function create(who: Person, responsible: Person | 'я', title: string) {
    return success(await mcp.tool(who, 'create_task', { title, responsible, due_date: TOMORROW })).task as { id: string; title: string; updated_at: string }
  }

  // Compare complete rows, including timestamps, payloads and notification delivery/read state.
  // OAuth/session activity metadata is intentionally outside the business-state snapshot.
  async function businessState() {
    return {
      users: await db().select().from(users).orderBy(users.id),
      tasks: await db().select().from(tasks).orderBy(tasks.id),
      coexecutors: await db().select().from(taskCoexecutors).orderBy(taskCoexecutors.taskId, taskCoexecutors.userId),
      checklist: await db().select().from(checklistItems).orderBy(checklistItems.id),
      events: await db().select().from(taskEvents).orderBy(taskEvents.id),
      dueRequests: await db().select().from(dueChangeRequests).orderBy(dueChangeRequests.id),
      hotRequests: await db().select().from(hotRequests).orderBy(hotRequests.id),
      chats: await db().select().from(chats).orderBy(chats.id),
      members: await db().select().from(chatMembers).orderBy(chatMembers.chatId, chatMembers.userId),
      reads: await db().select().from(chatReads).orderBy(chatReads.chatKey, chatReads.userId),
      messages: await db().select().from(messages).orderBy(messages.id),
      files: await db().select().from(attachments).orderBy(attachments.id),
      notifications: await db().select().from(notifications).orderBy(notifications.id),
      retryKeys: await db().select().from(mcpRequests).orderBy(mcpRequests.userId, mcpRequests.key),
      journal: await db().select().from(adminJournal).orderBy(adminJournal.id),
    }
  }

  async function refusesWithoutWriting(call: () => Promise<ToolResult>, code: string, category: string) {
    const before = await businessState()
    const result = await call()
    expect(result.isError, text(result)).toBe(true)
    expect(result.structuredContent).toMatchObject({ code, category, retryable: false })
    expect(await businessState()).toEqual(before)
    return result.structuredContent!
  }

  for (const profile of ['console', 'ChatGPT'] as const) {
    describe(profile, () => {
      const client = profile === 'console' ? mcp : mcp.chatgpt

      it.each(ROLES)('%s publishes the complete contract and performs permitted writes with no-write refusals', async (who) => {
        const listed = await client.tools(who)
        expect(listed.map((tool) => tool.name).sort()).toEqual(profile === 'console' ? TOOLS : [...TOOLS, 'attach_file'].sort())
        for (const tool of listed) {
          expect(tool.description, tool.name).toMatch(/[а-яё]/i)
          expect(tool.inputSchema, tool.name).toMatchObject({ type: 'object' })
          expect(tool.outputSchema, tool.name).toMatchObject({ type: 'object', additionalProperties: false })
          // Compile every published schema; actual successes and errors below are also validated by useMcp.
          expect(ajv.getValidator(tool.outputSchema as JsonSchemaType), tool.name).toBeTypeOf('function')
        }
        const description = (name: string) => listed.find((tool) => tool.name === name)!.description
        expect(description('get_context')).toMatch(/текущ|сейчас|актуаль/i)
        expect(description('remind_task')).toMatch(/самому себе|себе/i)
        expect(description('decline_task')).toMatch(/сам себе/)
        expect(listed.find((tool) => tool.name === 'get_context')!.annotations).toMatchObject({ readOnlyHint: true })
        expect(listed.find((tool) => tool.name === 'update_task')!.annotations).toMatchObject({ readOnlyHint: false, idempotentHint: true })

        const context = success(await client.tool(who, 'get_context'))
        expect(context.me).toMatchObject({ id: mcp.company.ids[who], login: who, role: who === 'o' ? 'owner' : 'member', is_admin: who === 'o' || who === 'adm' })
        expect(context.sees_all_tasks).toBe(who === 'o' || who === 'adm')
        expect(context.now).toMatchObject({ timezone: 'Europe/Moscow', date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) })

        const made = success(await client.tool(who, 'create_task', { title: `${profile} ${who}: исходная`, responsible: 'я', due_date: TOMORROW })).task
        expect(await row(made.id)).toMatchObject({ authorId: mcp.company.ids[who], responsibleId: mcp.company.ids[who], title: made.title })
        const before = await events(made.id)
        const title = `${profile} ${who}: изменённая`
        const updated = success(await client.tool(who, 'update_task', { task_id: made.id, title, expected_updated_at: made.updated_at }))
        expect(updated).toMatchObject({ changed: ['title'], task: { id: made.id, title } })
        expect(await row(made.id)).toMatchObject({ title })
        const added = (await events(made.id)).filter((event) => !before.some((old) => old.id === event.id))
        expect(added).toHaveLength(1)
        expect(added[0]).toMatchObject({ actorId: mcp.company.ids[who], type: 'task_updated', payload: { via: profile === 'console' ? 'нейросеть' : 'ChatGPT', changes: { title: { from: made.title, to: title } } } })
        expect(success(await client.tool(who, 'get_task', { task_id: made.id })).task).toMatchObject({ id: made.id, title })

        // This business restriction applies even to the owner and administrator.
        await refusesWithoutWriting(() => client.tool(who, 'decline_task', { task_id: made.id, comment: 'Не должен отказаться от собственной постановки' }), 'forbidden', 'forbidden')
        await refusesWithoutWriting(() => client.tool(who, 'remind_task', { task_id: made.id }), 'forbidden', 'forbidden')

        if (who === 'o' || who === 'adm') {
          const foreign = await create('m1', 'e2', `${profile}: чужая задача первой ветки`)
          success(await client.tool(who, 'update_task', { task_id: foreign.id, title: `${profile}: изменено с общим правом` }))
          expect(await row(foreign.id)).toMatchObject({ title: `${profile}: изменено с общим правом`, authorId: mcp.company.ids.m1 })
        } else {
          // Visibility as the responsible (and hierarchy alone) does not grant editing the author's title.
          const fromOwner = await create('o', who, `${profile}: чужая постановка для ${who}`)
          await refusesWithoutWriting(() => client.tool(who, 'update_task', { task_id: fromOwner.id, title: 'Нельзя записать', description: 'Тоже нельзя' }), 'forbidden', 'forbidden')
        }
      })
    })
  }

  it('daily_summary directly isolates both director branches on an ordinary working day', async () => {
    // Date alone is faked: sockets, lock timeouts and PostgreSQL continue using real timers.
    // A Wednesday after the New Year holidays; no scheduler or holiday-accumulation rule is exercised.
    const summaryNow = new Date(`${TOMORROW}T12:00:00Z`)
    const branches = [
      { director: 'd1', manager: 'm1', employee: 'e1', other: 'e2' },
      { director: 'd2', manager: 'm2', employee: 'e3', other: 'adm' },
    ] as const
    const fixtures: { director: 'd1' | 'd2'; completed: string[]; overdue: string[] }[] = []
    for (const branch of branches) {
      const completed: string[] = []
      for (const [author, responsible] of [[branch.director, branch.manager], [branch.manager, branch.employee]] as const) {
        const made = await create(author, responsible, `Сводка ${branch.director}: закрыта ${responsible}`)
        success(await mcp.tool(responsible, 'change_status', { task_id: made.id, status: 'done' }))
        const details = (await mcp.company.call(author, 'GET', `/api/tasks/${made.id}`)).json()
        expect(details.task.status).toBe('review')
        expect((await mcp.company.call(author, 'POST', `/api/tasks/${made.id}/review`, { action: 'accept', submissionEventId: details.currentSubmission.eventId })).statusCode).toBe(200)
        await db().update(tasks).set({ completedAt: new Date(`${TOMORROW}T08:00:00Z`) }).where(eq(tasks.id, made.id))
        completed.push(made.id)
      }
      const overdue: string[] = []
      for (const [author, responsible] of [['o', branch.director], [branch.manager, branch.other]] as const) {
        const made = await create(author, responsible, `Сводка ${branch.director}: просрочена ${responsible}`)
        await db().update(tasks).set({ dueTime: '10:00' }).where(eq(tasks.id, made.id))
        overdue.push(made.id)
      }
      fixtures.push({ director: branch.director, completed, overdue })
    }
    const previous = { d1: mcp.access.d1, d2: mcp.access.d2 }
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(summaryNow)
    try {
      for (const fixture of fixtures) mcp.access[fixture.director] = await mcp.tokenFor(fixture.director)
      const before = await businessState()
      for (const fixture of fixtures) {
        const result = await mcp.tool(fixture.director, 'daily_summary', { date: TOMORROW })
        const summary = success(result)
        expect(summary.date).toBe(TOMORROW)
        expect(summary.completed.map((task: { id: string }) => task.id).sort()).toEqual([...fixture.completed].sort())
        expect(summary.overdue.map((task: { id: string }) => task.id).sort()).toEqual([...fixture.overdue].sort())
        for (const task of [...summary.completed, ...summary.overdue]) {
          expect(task.url).toBe(`https://tasks.example.test/?task=${task.id}`)
          expect(text(result)).toContain(task.title)
          expect(text(result)).toContain(task.url)
        }
        const other = fixtures.find((item) => item.director !== fixture.director)!
        for (const id of [...other.completed, ...other.overdue]) expect(JSON.stringify(result)).not.toContain(id)
      }
      expect(await businessState()).toEqual(before)
    } finally {
      mcp.access.d1 = previous.d1
      mcp.access.d2 = previous.d2
      vi.useRealTimers()
    }
  })

  it('retries a real task NOWAIT collision: one winner, one stale conflict, one event', async () => {
    const made = await create('m1', 'e1', 'MCP: исходная версия для гонки')
    const initial = await row(made.id)
    const before = await events(made.id)
    let releaseFirst!: () => void
    let reachedFirst!: () => void
    let reachedRollback!: () => void
    const firstHeld = new Promise<void>((resolve) => { releaseFirst = resolve })
    const firstLocked = new Promise<void>((resolve) => { reachedFirst = resolve })
    const collisionRolledBack = new Promise<void>((resolve) => { reachedRollback = resolve })
    const locks: { transactionId: number; result: 'locked' | '55P03' }[] = []
    const rolledBack: number[] = []
    const original = db().transaction.bind(db())
    type Transaction = Parameters<Parameters<typeof original>[0]>[0]
    let sequence = 0
    const interception = vi.spyOn(db(), 'transaction').mockImplementation(async <T>(action: (tx: Transaction) => Promise<T>, config?: Parameters<typeof original>[1]): Promise<T> => {
      const transactionId = ++sequence
      let collided = false
      try {
        return await original(async (tx) => {
          const client = (tx as unknown as { session: { client: {
            query: (statement: string | { text: string }, values?: unknown[]) => Promise<unknown>
          } } }).session.client
          const originalQuery = client.query
          client.query = async (statement, values) => {
            const sql = (typeof statement === 'string' ? statement : statement.text).toLowerCase()
            const taskLock = sql.includes('from "tasks"') && sql.includes('for update nowait') && values?.includes(made.id)
            let result: unknown
            try { result = await originalQuery.call(client, statement, values) } catch (error) {
              if (taskLock && (error as { code?: string }).code === '55P03') {
                locks.push({ transactionId, result: '55P03' })
                collided = true
              }
              throw error
            }
            if (taskLock) {
              locks.push({ transactionId, result: 'locked' })
              if (locks.length === 1) {
                reachedFirst()
                await firstHeld
              }
            }
            return result
          }
          try { return await action(tx) } finally { client.query = originalQuery }
        }, config)
      } catch (error) {
        // The original transaction has actually rolled back before the first writer may finish.
        if (collided) {
          rolledBack.push(transactionId)
          reachedRollback()
          releaseFirst()
        }
        throw error
      }
    })
    const reached = async (promise: Promise<void>) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([promise, new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Expected real task lock collision was not reached')), 10_000)
        })])
      } finally { clearTimeout(timer) }
    }
    const attempts: Promise<ToolResult>[] = []
    try {
      attempts.push(observed(mcp.tool('m1', 'update_task', { task_id: made.id, title: 'MCP: первый кандидат', expected_updated_at: made.updated_at })))
      await reached(firstLocked)
      expect(await row(made.id)).toEqual(initial)
      attempts.push(observed(mcp.tool('m1', 'update_task', { task_id: made.id, title: 'MCP: второй кандидат', expected_updated_at: made.updated_at })))
      await reached(collisionRolledBack)
      const results = await Promise.all(attempts)
      expect(locks[0]!.result).toBe('locked')
      const collision = locks.find((lock) => lock.result === '55P03')!
      expect(collision.transactionId).not.toBe(locks[0]!.transactionId)
      expect(rolledBack).toContain(collision.transactionId)
      // The losing request retried in a fresh transaction and reached the actual task lock again.
      expect(locks.some((lock) => lock.result === 'locked' && lock.transactionId !== locks[0]!.transactionId)).toBe(true)
      const winners = results.filter((result) => !result.isError)
      const losers = results.filter((result) => result.isError)
      expect(winners).toHaveLength(1)
      expect(losers).toHaveLength(1)
      expect(losers[0]!.structuredContent).toMatchObject({ code: 'conflict', category: 'conflict', retryable: false })
      const winner = success(winners[0]!).task
      const final = await row(made.id)
      expect(final.title).toBe(winner.title)
      expect(final.updatedAt.toISOString()).toBe(winner.updated_at)
      expect(final.updatedAt.getTime()).toBeGreaterThan(initial.updatedAt.getTime())
      const added = (await events(made.id)).filter((event) => !before.some((old) => old.id === event.id))
      expect(added).toHaveLength(1)
      expect(added[0]).toMatchObject({ type: 'task_updated', actorId: mcp.company.ids.m1, payload: { changes: { title: { from: initial.title, to: final.title } } } })
    } finally {
      releaseFirst()
      // Drain every started request even when an assertion fails; do not leave a waiter in teardown.
      const settled = await Promise.allSettled(attempts)
      interception.mockRestore()
      const errors = settled.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      if (errors.length > 0) throw new AggregateError(errors.map((result) => result.reason), 'MCP race request failed')
    }
  })
})
