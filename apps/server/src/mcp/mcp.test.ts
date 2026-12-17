import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:net'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { AiConnectionDto, OAuthDecisionResponse, OAuthRequestDto } from '@task-manager/shared/model'
import { and, eq, isNull } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../app'
import { loadConfig } from '../config'
import { messages, oauthTokens, taskEvents, tasks } from '../db/schema'
import { createCompany, type Company, type Person } from '../test/company'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../test/test-db'
import { WriteLimiter } from './common'
import { assistantName, authenticateAccessToken, CLI_CLIENT_ID, issueConsoleToken } from './oauth-store'
import { text, TOMORROW, useMcp, type ToolResult } from './test-helpers'

/** The tools of stage 4M; stage 5.1 adds more (each agent checks its own in read/write/content.test.ts). */
const BASE_TOOLS = [
  'accept_task',
  'add_comment',
  'change_status',
  'create_task',
  'decline_task',
  'get_task',
  'list_tasks',
  'update_task',
  'who_is_busy',
]

/** Catalog shared by clients, without the ChatGPT-only attachment adapter. */
const SHARED_TOOLS = [
  'get_daily_reports', 'get_efficiency', 'get_team_summary', 'get_task_progress', 'set_task_progress',
  'create_task_reminder', 'list_my_task_reminders', 'update_task_reminder', 'cancel_task_reminder',
  'get_my_manager_summary', 'get_weekly_awards', 'get_colleague_poll', 'vote_for_colleague', 'get_brief_workloads',
  'submit_task_result', 'accept_task_result', 'return_task_result', 'set_task_observers',
  'list_pending_invites', 'get_admin_journal', 'get_person_rights', 'invite_person', 'update_person_profile',
  'update_person_structure', 'set_person_rights', 'set_person_admin', 'block_person', 'unblock_person',
  'reissue_person_invite', 'issue_person_password_link', 'revoke_pending_invite', 'revoke_person_web_sessions',
  'preview_owner_transfer', 'confirm_owner_transfer',
  ...BASE_TOOLS,
  'cancel_hot_request',
  'cancel_task',
  'checklist_add',
  'checklist_remove',
  'checklist_update',
  'daily_summary',
  'decide_due_request',
  'decide_hot_request',
  'delete_comment',
  'edit_comment',
  'get_context',
  'get_history',
  'get_person',
  'get_rating',
  'get_pulse',
  'get_person_pulse',
  'list_comments',
  'list_notifications',
  'list_people',
  'mark_notifications_read',
  'my_queue',
  'remind_task',
  'request_hot',
].sort()

describe('assistant names and the write limit', () => {
  it('names the assistant for the history from its client_name', () => {
    expect(assistantName({ clientId: 'x', name: 'Claude' })).toBe('Claude')
    expect(assistantName({ clientId: 'x', name: 'ChatGPT' })).toBe('ChatGPT')
    expect(assistantName({ clientId: 'x', name: 'OpenAI connector' })).toBe('ChatGPT')
    expect(assistantName({ clientId: 'x', name: 'MCP Inspector' })).toBe('MCP Inspector')
    expect(assistantName({ clientId: CLI_CLIENT_ID, name: 'Токен из консоли' })).toBe('нейросеть')
  })

  it('counts writes per person in a sliding minute', () => {
    const limiter = new WriteLimiter(2)
    expect(limiter.take('a', 0)).toBe(0)
    expect(limiter.take('a', 10_000)).toBe(0)
    expect(limiter.take('a', 20_000)).toBe(40_000)
    expect(limiter.take('b', 20_000)).toBe(0)
    expect(limiter.take('a', 60_001)).toBe(0)
  })
})

/** ChatGPT also gets attach_file (a file from its chat reaches a tool only through `openai/fileParams`). */
const CHATGPT_TOOLS = [...SHARED_TOOLS, 'attach_file'].sort()

describe.skipIf(!TEST_DATABASE_URL)('MCP over real data', { timeout: 30_000 }, () => {
  const mcp = useMcp()
  const { tool, rpc } = mcp

  describe('auth', () => {
    it('answers 401 with the resource metadata pointer when there is no token', async () => {
      const response = await rpc(undefined, 'tools/list')
      expect(response.statusCode).toBe(401)
      expect(response.headers['www-authenticate']).toBe(
        'Bearer resource_metadata="https://tasks.example.test/.well-known/oauth-protected-resource"',
      )
      expect(response.headers['x-robots-tag']).toBe('noindex, nofollow, noarchive')
    })

    it('rejects an unknown, revoked, expired token and a token of a disabled user', async () => {
      const unknown = await rpc('nope-nope-nope', 'tools/list')
      expect(unknown.statusCode).toBe(401)
      expect(unknown.headers['www-authenticate']).toContain('resource_metadata=')
      expect(unknown.headers['www-authenticate']).toContain('invalid_token')

      const revoked = await mcp.tokenFor('e1')
      expect((await rpc(revoked, 'tools/list')).statusCode).toBe(200)
      await mcp.testDb.db.update(oauthTokens).set({ revokedAt: new Date() }).where(eq(oauthTokens.tokenHash, hash(revoked)))
      expect((await rpc(revoked, 'tools/list')).statusCode).toBe(401)

      const expired = await mcp.tokenFor('e1', { ttlMs: -1000 })
      expect((await rpc(expired, 'tools/list')).statusCode).toBe(401)

      const disabled = await mcp.tokenFor('x')
      expect((await rpc(disabled, 'tools/list')).statusCode).toBe(401)
    })

    it('issues a console token (npm run mcp:token) to an active person by login, in any case, and to no one else', async () => {
      const issued = await issueConsoleToken(mcp.testDb.db, 'E1')
      expect(issued?.user.login).toBe('e1')
      expect(await authenticateAccessToken(mcp.testDb.db, issued!.tokens.accessToken)).toMatchObject({ id: mcp.company.ids.e1, via: 'нейросеть' })
      expect(await issueConsoleToken(mcp.testDb.db, 'x'), 'a blocked person').toBeUndefined()
      expect(await issueConsoleToken(mcp.testDb.db, 'nobody')).toBeUndefined()
    })

    it('stores only hashes and keeps GET /mcp out', async () => {
      const rows = await mcp.testDb.db.select().from(oauthTokens)
      for (const token of Object.values(mcp.access)) expect(rows.some((row) => row.tokenHash === token)).toBe(false)
      const get = await mcp.app.inject({ method: 'GET', url: '/mcp', headers: { authorization: `Bearer ${mcp.access.e1}` } })
      expect(get.statusCode).toBe(405)
    })
  })

  describe('tools', () => {
    it('lists the tools with Russian descriptions', async () => {
      const tools = await mcp.tools()
      expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(BASE_TOOLS))
      expect(tools.find((t) => t.name === 'create_task')!.description).toMatch(/никогда не придумывай/i)
    })

    let taskId = ''

    it('create_task puts a real task in the system with the right responsible and due date', async () => {
      const result = await tool('m1', 'create_task', {
        title: 'Проверить проектор',
        responsible: 'E1',
        due_date: TOMORROW,
        due_time: '15:30',
        priority: 'high',
        description: 'Кабинет 2',
        coexecutors: ['E2 Тестов'],
      })
      expect(result.isError).toBeUndefined()
      taskId = result.structuredContent!.task.id
      const [row] = await mcp.testDb.db.select().from(tasks).where(eq(tasks.id, taskId))
      expect(row).toMatchObject({ responsibleId: mcp.company.ids.e1, authorId: mcp.company.ids.m1, dueDate: TOMORROW, dueTime: '15:30:00', priority: 'high' })
      // The same task is in the web API for the responsible.
      const ws = (await mcp.company.call('e1', 'GET', '/api/workspace')).json()
      expect(ws.tasks.map((t: { id: string }) => t.id)).toContain(taskId)
    })

    it('list_tasks, get_task and who_is_busy see it', async () => {
      const list = await tool('e1', 'list_tasks', { mine: true })
      expect(text(list)).toContain('Проверить проектор')
      expect(list.structuredContent!.tasks[0]).toMatchObject({ responsible: 'E1 Тестов', due_date: TOMORROW })
      expect(text(await tool('e1', 'list_tasks', { responsible: 'e1', status: 'done' }))).toBe('Задач по этим условиям нет.')
      expect(text(await tool('e1', 'list_tasks', { only_overdue: true }))).toContain('нет')

      const details = await tool('e1', 'get_task', { task_id: taskId })
      expect(text(details)).toContain('Кабинет 2')
      expect(details.structuredContent!.task).toMatchObject({
        coexecutors: ['E2 Тестов'],
        requires_document: false,
        cancelled: false,
        attachment_count: 0,
        url: `https://tasks.example.test/?task=${taskId}`,
      })
      expect(Date.parse(details.structuredContent!.task.updated_at)).not.toBeNaN()

      const busy = await tool('m1', 'who_is_busy')
      expect(busy.structuredContent!.people).toContainEqual({ name: 'E1 Тестов', open: 1, overdue: 0 })
    })

    it('walks the responsible through accept, comment, due change request and done', async () => {
      const accepted = await tool('e1', 'accept_task', { task_id: taskId })
      expect(accepted.isError).toBeUndefined()
      expect(accepted.structuredContent!.task.status).toBe('in_progress')

      expect((await tool('e1', 'add_comment', { task_id: taskId, text: 'Начал, жду поставку' })).isError).toBeUndefined()
      const withComment = await tool('m1', 'get_task', { task_id: taskId })
      expect(text(withComment)).toContain('Начал, жду поставку')

      // The responsible may not move the due date himself: a reason is needed, then it becomes a request.
      const noReason = await tool('e1', 'update_task', { task_id: taskId, due_date: '2099-01-09' })
      expect(noReason.isError).toBe(true)
      expect(noReason.structuredContent).toMatchObject({ code: 'reason_required', category: 'rule', field: 'reason' })
      const requested = await tool('e1', 'update_task', { task_id: taskId, due_date: '2099-01-09', reason: 'Поставка в пути' })
      expect(requested.structuredContent!.due_change_requested).toBe(true)
      expect(requested.structuredContent!.task.due_date).toBe(TOMORROW)
      expect(text(await tool('m1', 'get_task', { task_id: taskId }))).toContain('Поставка в пути')

      // The author changes the title and the date directly.
      const edited = await tool('m1', 'update_task', { task_id: taskId, title: 'Проверить проектор и свет', due_date: '2099-01-05' })
      expect(edited.structuredContent!.task).toMatchObject({ title: 'Проверить проектор и свет', due_date: '2099-01-05' })

      const done = await tool('e1', 'change_status', { task_id: taskId, status: 'done', comment: 'Готово' })
      expect(done.structuredContent!.task.status).toBe('review')
      const submitted = (await mcp.company.call('m1', 'GET', `/api/tasks/${taskId}`)).json()
      expect((await mcp.company.call('m1', 'POST', `/api/tasks/${taskId}/review`, { action: 'accept', submissionEventId: submitted.currentSubmission.eventId })).statusCode).toBe(200)
      expect((await tool('e1', 'get_task', { task_id: taskId })).structuredContent!.task.status).toBe('done')
    })

    it('decline_task needs a reason from the responsible', async () => {
      const created = await tool('m1', 'create_task', { title: 'Помыть склад', responsible: 'e2', due_date: TOMORROW })
      const id = created.structuredContent!.task.id
      expect((await tool('e2', 'decline_task', { task_id: id, comment: '   ' })).isError).toBe(true)
      const declined = await tool('e2', 'decline_task', { task_id: id, comment: 'Нет допуска' })
      expect(declined.isError).toBeUndefined()
      expect(declined.structuredContent!.task.declined).toBe(true)
    })

    it('answers an unknown person with at most five look-alikes and an ambiguous one with a short choice', async () => {
      const before = (await mcp.testDb.db.select().from(tasks)).length
      const unknown = await tool('m1', 'create_task', { title: 'Что-то сделать', responsible: 'Зорро', due_date: TOMORROW })
      expect(unknown.isError).toBe(true)
      expect(unknown.structuredContent).toMatchObject({ code: 'unknown_person', category: 'validation', field: 'responsible', candidates: [] })
      expect(text(unknown)).not.toContain('Тестов')

      const typo = await tool('m1', 'create_task', { title: 'Что-то сделать', responsible: 'Тестова', due_date: TOMORROW })
      expect(typo.structuredContent!.code).toBe('unknown_person')
      expect(typo.structuredContent!.candidates.length).toBeGreaterThan(0)
      expect(typo.structuredContent!.candidates.length).toBeLessThanOrEqual(5)

      const ambiguous = await tool('m1', 'create_task', { title: 'Что-то сделать', responsible: 'Тестов', due_date: TOMORROW })
      expect(ambiguous.isError).toBe(true)
      expect(ambiguous.structuredContent!.code).toBe('ambiguous_person')
      const candidates = ambiguous.structuredContent!.candidates as { id: string; name: string; job_title: string }[]
      expect(candidates.length).toBeGreaterThan(1)
      expect(candidates.length).toBeLessThanOrEqual(5)
      expect(candidates[0]).toEqual({ id: expect.any(String), name: expect.stringMatching(/Тестов$/), job_title: expect.any(String) })
      expect((await mcp.testDb.db.select().from(tasks)).length).toBe(before)

      // The id of a candidate picks exactly that person.
      const e2 = await tool('m1', 'create_task', { title: 'По id', responsible: mcp.company.ids.e2, due_date: TOMORROW })
      expect(e2.structuredContent!.task.responsible).toBe('E2 Тестов')
    })

    it('does not let a rank-and-file member assign upwards', async () => {
      const before = (await mcp.testDb.db.select().from(tasks)).length
      for (const person of ['M1', 'D1', 'O']) {
        const result = await tool('e1', 'create_task', { title: 'Поручение наверх', responsible: person, due_date: TOMORROW })
        expect(result.isError, person).toBe(true)
        expect(result.structuredContent).toMatchObject({ code: 'not_allowed_person', category: 'forbidden' })
      }
      expect((await mcp.testDb.db.select().from(tasks)).length).toBe(before)
      // Sideways is fine.
      expect((await tool('e1', 'create_task', { title: 'Коллеге', responsible: 'e2', due_date: TOMORROW })).isError).toBeUndefined()
    })

    it('hides tasks outside the member visibility and refuses to change them', async () => {
      const secret = (await tool('m2', 'create_task', { title: 'Секрет второго отдела', responsible: 'e3', due_date: TOMORROW })).structuredContent!.task.id
      expect(text(await tool('e1', 'list_tasks'))).not.toContain('Секрет второго отдела')
      expect(text(await tool('e3', 'list_tasks'))).toContain('Секрет второго отдела')

      for (const [name, args] of [
        ['get_task', { task_id: secret }],
        ['change_status', { task_id: secret, status: 'done' }],
        ['accept_task', { task_id: secret }],
        ['add_comment', { task_id: secret, text: 'Подслушиваю' }],
        ['update_task', { task_id: secret, title: 'Взлом' }],
      ] as const) {
        const result = await tool('e1', name, args)
        expect(result.isError, name).toBe(true)
        expect(result.structuredContent!.category, name).toBe('not_found')
      }
      const [row] = await mcp.testDb.db.select().from(tasks).where(eq(tasks.id, secret))
      expect(row).toMatchObject({ title: 'Секрет второго отдела', status: 'new' })
      // A non-uuid id is just «не найдено», not a crash.
      expect((await tool('e1', 'get_task', { task_id: '12' })).isError).toBe(true)
    })

    it('shows the owner everything', async () => {
      expect(text(await tool('o', 'list_tasks'))).toContain('Секрет второго отдела')
    })
  })

  describe('stage 5.1 base', () => {
    const create = async (who: Person, args: Record<string, unknown>) => {
      const result = await tool(who, 'create_task', { due_date: TOMORROW, ...args })
      expect(result.isError, text(result)).toBeUndefined()
      return result.structuredContent!.task as { id: string; responsible: string }
    }

    it('publishes annotations for every tool, the limits in the input schema and an output schema', async () => {
      const tools = await mcp.tools()
      const byName = (name: string) => tools.find((t) => t.name === name)!
      for (const t of tools) {
        expect(t.annotations?.openWorldHint, t.name).toBe(false)
        expect(typeof t.annotations?.readOnlyHint, t.name).toBe('boolean')
        if (!t.annotations!.readOnlyHint) expect(typeof t.annotations?.destructiveHint, t.name).toBe('boolean')
      }
      expect(tools.map((t) => t.name).sort()).toEqual(SHARED_TOOLS)
      for (const t of tools) expect(t.outputSchema, t.name).toBeDefined()
      // The connection of ChatGPT has one more.
      const forChatGpt = await mcp.chatgpt.tools()
      expect(forChatGpt.map((t) => t.name).sort()).toEqual(CHATGPT_TOOLS)
      for (const t of forChatGpt) expect(t.outputSchema, t.name).toBeDefined()
      for (const name of ['list_tasks', 'get_task', 'who_is_busy']) expect(byName(name).annotations!.readOnlyHint, name).toBe(true)
      expect(byName('decline_task').annotations!.destructiveHint).toBe(true)
      expect(byName('create_task').annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false })
      expect(byName('create_task').inputSchema.properties.title.maxLength).toBe(200)
      // Subtasks come with create_task, not as a tool of their own (the set above is the same).
      expect(byName('create_task').inputSchema.properties.subtasks.maxItems).toBe(20)
      // Clients reject undeclared keys, and the SDK client checks error answers too: the envelope is declared, nothing is required.
      const output = byName('add_comment').outputSchema as { additionalProperties: boolean; required?: string[]; properties: Record<string, unknown> }
      expect(output.additionalProperties).toBe(false)
      expect(output.required ?? []).toEqual([])
      expect(Object.keys(output.properties)).toEqual(expect.arrayContaining(['comment', 'error', 'message', 'code', 'category', 'retryable', 'repeated']))
    })

    it('answers bad arguments in Russian, with the argument and the limit', async () => {
      const task = await create('m1', { title: 'Для проверки аргументов', responsible: 'e1' })
      const cases: [string, Record<string, unknown>, Person, string, string][] = [
        ['create_task', { title: 'x'.repeat(201), responsible: 'e1', due_date: TOMORROW }, 'm1', 'title', 'Параметр title: не длиннее 200 символов (сейчас 201).'],
        ['create_task', { title: 'Без срока', responsible: 'e1' }, 'm1', 'due_date', 'Не указан параметр due_date.'],
        ['create_task', { title: 'Дата', responsible: 'e1', due_date: '28.10.2026' }, 'm1', 'due_date', 'Параметр due_date: Ожидается дата YYYY-MM-DD.'],
        ['add_comment', { task_id: task.id, text: '   ' }, 'e1', 'body', 'Параметр body: Напишите сообщение или прикрепите файл.'],
        ['change_status', { task_id: task.id, status: 'cancelled' }, 'e1', 'status', 'Параметр status: допустимые значения — in_progress, done.'],
        ['list_tasks', { mine: 'да' }, 'e1', 'mine', 'Параметр mine: неверный тип, нужно true или false.'],
      ]
      for (const [name, args, who, field, message] of cases) {
        const result = await tool(who, name, args)
        expect(result.isError, name).toBe(true)
        expect(text(result), name).toBe(message)
        expect(result.structuredContent, name).toMatchObject({ error: true, code: 'validation', category: 'validation', field, retryable: false })
      }
      const long = await tool('m1', 'create_task', { title: 'x'.repeat(201), responsible: 'e1', due_date: TOMORROW })
      expect(long.structuredContent!.details).toEqual({ issues: [{ field: 'title', message: text(long), limit: 200 }] })
    })

    it('tells a rule, a refusal and a missing task apart', async () => {
      const task = await create('m1', { title: 'Нужен акт', responsible: 'e1' })
      expect((await mcp.company.call('m1', 'PATCH', `/api/tasks/${task.id}`, { requiresDocument: true })).statusCode).toBe(200)
      await tool('e1', 'accept_task', { task_id: task.id })
      const blocked = await tool('e1', 'change_status', { task_id: task.id, status: 'done' })
      expect(blocked.structuredContent).toMatchObject({ code: 'document_required', category: 'rule', retryable: false })
      expect((await tool('e1', 'get_task', { task_id: task.id })).structuredContent!.task).toMatchObject({
        status: 'in_progress',
        requires_document: true,
        attachment_count: 0,
      })

      // «Себе» is the signed-in person; one's own task cannot be declined.
      const own = await create('e1', { title: 'Себе', responsible: 'я' })
      expect(own.responsible).toBe('E1 Тестов')
      const declined = await tool('e1', 'decline_task', { task_id: own.id, comment: 'Тест' })
      expect(declined.structuredContent).toMatchObject({ code: 'forbidden', category: 'forbidden', retryable: false })

      await tool('e1', 'change_status', { task_id: own.id, status: 'done' })
      const reopen = await tool('e1', 'change_status', { task_id: own.id, status: 'in_progress' })
      expect(reopen.structuredContent).toMatchObject({ code: 'comment_required', category: 'rule', field: 'comment' })

      const missing = await tool('e1', 'get_task', { task_id: randomUUID() })
      expect(missing.structuredContent).toMatchObject({ code: 'not_found', category: 'not_found', retryable: false })

      // «мне» in a filter too.
      expect(text(await tool('e1', 'list_tasks', { responsible: 'мне' }))).toContain('Себе')
    })

    it('add_comment writes only to a task chat', async () => {
      const group = (await mcp.company.call('e1', 'POST', '/api/chats', { title: 'Своя группа', memberIds: [mcp.company.ids.e2] })).json()
      for (const chatKey of ['general', group.id as string]) {
        const result = await tool('e1', 'add_comment', { task_id: chatKey, text: `Мимо задачи ${chatKey}` })
        expect(result.structuredContent, chatKey).toMatchObject({ code: 'not_found', category: 'not_found' })
        expect(text(result), chatKey).toBe('Задача не найдена: через нейросеть комментарий пишется только в чат задачи')
      }
      const outside = await mcp.testDb.db.select().from(messages).where(isNull(messages.taskId))
      expect(outside.some((message) => message.body.startsWith('Мимо задачи'))).toBe(false)
    })

    it('marks events and comments made through an assistant', async () => {
      const task = await create('m1', { title: 'Через нейросеть', responsible: 'e1' })
      const [created] = await mcp.testDb.db.select().from(taskEvents).where(eq(taskEvents.taskId, task.id))
      expect(created!.payload).toMatchObject({ via: 'нейросеть' })

      const comment = await tool('e1', 'add_comment', { task_id: task.id, text: 'Принял к сведению' })
      expect(comment.structuredContent!.comment).toMatchObject({ author: 'E1 Тестов', text: 'Принял к сведению', via: 'нейросеть', edited_at: null })

      // The web app writes no mark.
      expect((await mcp.company.call('m1', 'PATCH', `/api/tasks/${task.id}`, { title: 'Через приложение' })).statusCode).toBe(200)
      const events = await mcp.testDb.db.select().from(taskEvents).where(and(eq(taskEvents.taskId, task.id), eq(taskEvents.type, 'task_updated')))
      expect(events).toHaveLength(1)
      expect(events[0]!.payload).not.toHaveProperty('via')
    })

    it('repeats a comment with the same request_id without a second message', async () => {
      const task = await create('m1', { title: 'Повтор комментария', responsible: 'e1' })
      const args = { task_id: task.id, text: 'Один раз', request_id: 'retry-key-0001' }
      const first = await tool('e1', 'add_comment', args)
      const again = await tool('e1', 'add_comment', args)
      expect(again.isError).toBeUndefined()
      expect(again.structuredContent).toMatchObject({ repeated: true, comment: { id: first.structuredContent!.comment.id } })
      expect(text(again)).toMatch(/^Повтор запроса/)
      // Another person's key is their own.
      expect((await tool('m1', 'add_comment', args)).structuredContent!.repeated).toBeUndefined()
      const rows = await mcp.testDb.db.select().from(messages).where(and(eq(messages.taskId, task.id), eq(messages.body, 'Один раз')))
      expect(rows).toHaveLength(2)

      // A failed attempt keeps nothing: the same key works once the problem is gone.
      const closed = await create('m1', { title: 'Закрытая', responsible: 'e1' })
      await tool('e1', 'accept_task', { task_id: closed.id })
      await tool('e1', 'change_status', { task_id: closed.id, status: 'done' })
      const submitted = (await mcp.company.call('m1', 'GET', `/api/tasks/${closed.id}`)).json()
      expect((await mcp.company.call('m1', 'POST', `/api/tasks/${closed.id}/review`, { action: 'accept', submissionEventId: submitted.currentSubmission.eventId })).statusCode).toBe(200)
      const refused = await tool('e1', 'add_comment', { task_id: closed.id, text: 'Поздно', request_id: 'retry-key-0002' })
      expect(refused.structuredContent!.category).toBe('forbidden')
      const later = await tool('e1', 'add_comment', { task_id: task.id, text: 'Теперь можно', request_id: 'retry-key-0002' })
      expect(later.isError).toBeUndefined()
    })
  })
})

describe.skipIf(!TEST_DATABASE_URL)('MCP write limit', { timeout: 30_000 }, () => {
  const mcp = useMcp({ MCP_WRITE_LIMIT_PER_MINUTE: '3' })

  it('lets a person make so many changes a minute, then answers throttled; reads go on', async () => {
    for (let i = 1; i <= 3; i += 1) {
      const created = await mcp.tool('m1', 'create_task', { title: `Задача ${i}`, responsible: 'e1', due_date: TOMORROW })
      expect(created.isError, text(created)).toBeUndefined()
    }
    const fourth = await mcp.tool('m1', 'create_task', { title: 'Задача 4', responsible: 'e1', due_date: TOMORROW })
    expect(fourth.structuredContent).toMatchObject({ code: 'throttled', category: 'rate_limit', retryable: true })
    expect(fourth.structuredContent!.retry_after_ms).toBeGreaterThan(0)
    expect(fourth.structuredContent!.retry_after_ms).toBeLessThanOrEqual(60_000)
    expect(text(fourth)).toMatch(/^Слишком много изменений через нейросеть подряд\. Повторите через \d+ с\.$/)
    expect((await mcp.testDb.db.select().from(tasks)).length).toBe(3)

    expect((await mcp.tool('m1', 'list_tasks')).isError).toBeUndefined()
    // The limit is per person.
    expect((await mcp.tool('e1', 'create_task', { title: 'Своя', responsible: 'я', due_date: TOMORROW })).isError).toBeUndefined()
  })
})

const hash = (token: string) => createHash('sha256').update(token).digest('hex')

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number }
      server.close(() => resolve(port))
    })
    server.on('error', reject)
  })
}

const b64url = (buffer: Buffer) => buffer.toString('base64url')

describe.skipIf(!TEST_DATABASE_URL)('OAuth for claude.ai and ChatGPT, end to end', { timeout: 30_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  let company: Company
  let origin: string
  const redirectUri = 'https://claude.ai/api/mcp/auth_callback'

  beforeAll(async () => {
    testDb = await createTestDb()
    const port = await freePort()
    origin = `http://127.0.0.1:${port}`
    app = buildApp(loadConfig({ NODE_ENV: 'test', PUBLIC_URL: origin }), { db: testDb.db })
    await app.listen({ host: '127.0.0.1', port })
    company = await createCompany(testDb, app)
  }, 60_000)

  // Under the load of a full run dropping the database can outlast the default 10 s and leave it behind.
  afterAll(async () => {
    await app?.close()
    await testDb?.drop()
  }, 60_000)

  const cookie = (who: Person) => ({ cookie: `tm_session=${company.tokens[who]}`, 'content-type': 'application/json' })
  const form = (data: Record<string, string>) => ({
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(data).toString(),
  })

  async function register(uris: string[] = [redirectUri], name = 'Claude') {
    const response = await fetch(`${origin}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: name, redirect_uris: uris, token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }),
    })
    return response
  }

  async function authorize(clientId: string, challenge: string, extra: Record<string, string> = {}) {
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'xyz',
      ...extra,
    })
    return fetch(`${origin}/api/oauth/authorize?${query}`, { redirect: 'manual' })
  }

  it('publishes discovery documents from PUBLIC_URL', async () => {
    const resource = (await (await fetch(`${origin}/.well-known/oauth-protected-resource`)).json()) as any
    expect(resource).toMatchObject({ resource: `${origin}/mcp`, authorization_servers: [origin] })
    const meta = (await (await fetch(`${origin}/.well-known/oauth-authorization-server`)).json()) as any
    expect(meta).toMatchObject({
      issuer: origin,
      authorization_endpoint: `${origin}/api/oauth/authorize`,
      token_endpoint: `${origin}/token`,
      registration_endpoint: `${origin}/register`,
      code_challenge_methods_supported: ['S256'],
    })
  })

  it('keeps the old /authorize as an alias and ignores a login cookie on the /api address', async () => {
    const { client_id: clientId } = (await (await register()).json()) as { client_id: string }
    const challenge = b64url(createHash('sha256').update(b64url(randomBytes(48))).digest())
    const query = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: redirectUri, code_challenge: challenge, code_challenge_method: 'S256' })
    const old = await fetch(`${origin}/authorize?${query}`, { redirect: 'manual' })
    expect(old.status).toBe(302)
    expect(new URL(old.headers.get('location')!).pathname).toBe('/oauth/consent')
    const withSession = await fetch(`${origin}/api/oauth/authorize?${query}`, { redirect: 'manual', headers: { cookie: cookie('e1').cookie } })
    expect(withSession.status).toBe(302)
    expect(new URL(withSession.headers.get('location')!).pathname).toBe('/oauth/consent')
  })

  it('registers only https (or loopback) redirects', async () => {
    expect((await register(['http://evil.example/cb'])).status).toBe(400)
    expect((await register(['https://claude.ai/cb#frag'])).status).toBe(400)
    expect((await register([])).status).toBe(400)
    expect((await register(['http://localhost:6274/cb'])).status).toBe(201)
    expect((await register(['http://127.0.0.1:1234/cb'])).status).toBe(201)
  })

  it('runs the whole flow: register, consent, token, MCP, refresh rotation, disconnect', async () => {
    const registered = (await (await register()).json()) as any
    const clientId = registered.client_id as string
    expect(clientId).toBeTruthy()

    const verifier = b64url(randomBytes(48))
    const challenge = b64url(createHash('sha256').update(verifier).digest())

    // Without a login the consent endpoints refuse.
    const authz = await authorize(clientId, challenge)
    expect(authz.status).toBe(302)
    const consent = new URL(authz.headers.get('location')!)
    expect(consent.origin + consent.pathname).toBe(`${origin}/oauth/consent`)
    const requestId = consent.searchParams.get('request')!
    expect((await fetch(`${origin}/api/oauth/requests/${requestId}`)).status).toBe(401)

    const shown = ((await (await fetch(`${origin}/api/oauth/requests/${requestId}`, { headers: cookie('e1') })).json()) as any) as OAuthRequestDto
    expect(shown).toEqual({ id: requestId, clientName: 'Claude', redirectHost: 'claude.ai' })

    const decision = await fetch(`${origin}/api/oauth/requests/${requestId}/decision`, { method: 'POST', headers: cookie('e1'), body: JSON.stringify({ approve: true }) })
    expect(decision.status).toBe(200)
    const { redirectUrl } = (await decision.json()) as OAuthDecisionResponse
    const back = new URL(redirectUrl)
    expect(back.origin + back.pathname).toBe(redirectUri)
    expect(back.searchParams.get('state')).toBe('xyz')
    const code = back.searchParams.get('code')!

    // A request is decided once.
    expect((await fetch(`${origin}/api/oauth/requests/${requestId}/decision`, { method: 'POST', headers: cookie('e1'), body: JSON.stringify({ approve: true }) })).status).toBe(410)

    // Wrong verifier burns the code; the right one afterwards no longer works either.
    const wrong = await fetch(`${origin}/token`, form({ grant_type: 'authorization_code', client_id: clientId, code, redirect_uri: redirectUri, code_verifier: b64url(randomBytes(48)) }))
    expect(wrong.status).toBe(400)
    expect((await wrong.json()).error).toBe('invalid_grant')

    // A fresh authorization for the real exchange.
    const second = new URL((await authorize(clientId, challenge)).headers.get('location')!).searchParams.get('request')!
    const approved = ((await (await fetch(`${origin}/api/oauth/requests/${second}/decision`, { method: 'POST', headers: cookie('e1'), body: JSON.stringify({ approve: true }) })).json()) as any) as OAuthDecisionResponse
    const code2 = new URL(approved.redirectUrl).searchParams.get('code')!
    const exchange = (verifierValue: string, withCode = code2, uri = redirectUri) =>
      fetch(`${origin}/token`, form({ grant_type: 'authorization_code', client_id: clientId, code: withCode, redirect_uri: uri, code_verifier: verifierValue }))
    expect((await exchange(verifier, code2, 'https://claude.ai/other')).status).toBe(400)
    // (the redirect mismatch consumed the code: start over once more)
    const third = new URL((await authorize(clientId, challenge)).headers.get('location')!).searchParams.get('request')!
    const approved3 = ((await (await fetch(`${origin}/api/oauth/requests/${third}/decision`, { method: 'POST', headers: cookie('e1'), body: JSON.stringify({ approve: true }) })).json()) as any) as OAuthDecisionResponse
    const code3 = new URL(approved3.redirectUrl).searchParams.get('code')!
    const tokenResponse = await exchange(verifier, code3)
    expect(tokenResponse.status).toBe(200)
    expect(tokenResponse.headers.get('cache-control')).toBe('no-store')
    const tokens = await tokenResponse.json()
    expect(tokens).toMatchObject({ token_type: 'Bearer', expires_in: 3600 })
    expect((await exchange(verifier, code3)).status).toBe(400)

    // The MCP client of the SDK, exactly as an assistant would use it.
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), { requestInit: { headers: { authorization: `Bearer ${tokens.access_token}` } } }))
    const listed = await client.listTools()
    expect(listed.tools.map((t) => t.name)).toContain('create_task')
    const created = (await client.callTool({
      name: 'create_task',
      arguments: { title: 'Через OAuth', responsible: 'E2', due_date: TOMORROW },
    })) as ToolResult
    expect(created.isError).toBeFalsy()
    await client.close()
    const [row] = await testDb.db.select().from(tasks).where(eq(tasks.title, 'Через OAuth'))
    // Acts as the signed-in person: e1 on the company tree.
    expect(row).toMatchObject({ authorId: company.ids.e1, responsibleId: company.ids.e2, dueDate: TOMORROW })
    // The history says which assistant did it.
    const [event] = await testDb.db.select().from(taskEvents).where(eq(taskEvents.taskId, row!.id))
    expect(event!.payload).toMatchObject({ via: 'Claude' })

    // The profile lists the connection by client name.
    const connections = ((await (await fetch(`${origin}/api/ai-connections`, { headers: cookie('e1') })).json()) as any) as AiConnectionDto[]
    expect(connections).toHaveLength(1)
    expect(connections[0]).toMatchObject({ clientName: 'Claude' })
    expect(connections[0]!.lastUsedAt).not.toBeNull()
    expect((await (await fetch(`${origin}/api/ai-connections`, { headers: cookie('e2') })).json()) as any).toEqual([])

    // Refresh rotates: the old refresh token is dead after one use.
    const refreshed = await fetch(`${origin}/token`, form({ grant_type: 'refresh_token', client_id: clientId, refresh_token: tokens.refresh_token }))
    expect(refreshed.status).toBe(200)
    const next = await refreshed.json()
    expect(next.refresh_token).not.toBe(tokens.refresh_token)
    const replay = await fetch(`${origin}/token`, form({ grant_type: 'refresh_token', client_id: clientId, refresh_token: tokens.refresh_token }))
    expect(replay.status).toBe(400)
    expect((await replay.json()).error).toBe('invalid_grant')
    expect((await fetch(`${origin}/token`, form({ grant_type: 'refresh_token', client_id: 'other', refresh_token: next.refresh_token }))).status).toBe(401)

    const ping = (access: string) =>
      fetch(`${origin}/mcp`, {
        method: 'POST',
        headers: { authorization: `Bearer ${access}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      })
    expect((await ping(next.access_token)).status).toBe(200)

    // Another person cannot disconnect it; the owner of the connection can, and the next call is a 401.
    expect((await fetch(`${origin}/api/ai-connections/${connections[0]!.id}`, { method: 'DELETE', headers: { cookie: cookie('e2').cookie } })).status).toBe(404)
    expect((await fetch(`${origin}/api/ai-connections/${connections[0]!.id}`, { method: 'DELETE', headers: { cookie: cookie('e1').cookie } })).status).toBe(204)
    const dead = await ping(next.access_token)
    expect(dead.status).toBe(401)
    expect(dead.headers.get('www-authenticate')).toContain(`${origin}/.well-known/oauth-protected-resource`)
    expect((await fetch(`${origin}/token`, form({ grant_type: 'refresh_token', client_id: clientId, refresh_token: next.refresh_token }))).status).toBe(400)
    expect((await (await fetch(`${origin}/api/ai-connections`, { headers: cookie('e1') })).json()) as any).toEqual([])
  })

  it('refuses a denied request, plain PKCE, foreign redirects and expired requests', async () => {
    const { client_id: clientId } = (await (await register()).json()) as any
    const challenge = b64url(createHash('sha256').update('x'.repeat(50)).digest())

    const denied = new URL((await authorize(clientId, challenge)).headers.get('location')!).searchParams.get('request')!
    const answer = ((await (await fetch(`${origin}/api/oauth/requests/${denied}/decision`, { method: 'POST', headers: cookie('e1'), body: JSON.stringify({ approve: false }) })).json()) as any) as OAuthDecisionResponse
    const back = new URL(answer.redirectUrl)
    expect(back.searchParams.get('error')).toBe('access_denied')
    expect(back.searchParams.get('code')).toBeNull()
    expect(back.searchParams.get('state')).toBe('xyz')

    const plain = await authorize(clientId, challenge, { code_challenge_method: 'plain' })
    expect(plain.status).toBe(302)
    expect(new URL(plain.headers.get('location')!).searchParams.get('error')).toBe('invalid_request')

    const foreign = await authorize(clientId, challenge, { redirect_uri: 'https://evil.example/cb' })
    expect(foreign.status).toBe(400)
    expect((await authorize('unknown-client', challenge)).status).toBe(400)

    const stale = new URL((await authorize(clientId, challenge)).headers.get('location')!).searchParams.get('request')!
    const { oauthRequests } = await import('../db/schema')
    await testDb.db.update(oauthRequests).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(oauthRequests.id, stale))
    const gone = await fetch(`${origin}/api/oauth/requests/${stale}`, { headers: cookie('e1') })
    expect(gone.status).toBe(410)
    expect((await gone.json()).message).toMatch(/устарел/)
    expect((await fetch(`${origin}/api/oauth/requests/not-a-uuid`, { headers: cookie('e1') })).status).toBe(410)
  })

  it('revokes through the OAuth endpoint', async () => {
    const { client_id: clientId } = (await (await register()).json()) as any
    const verifier = b64url(randomBytes(48))
    const challenge = b64url(createHash('sha256').update(verifier).digest())
    const id = new URL((await authorize(clientId, challenge)).headers.get('location')!).searchParams.get('request')!
    const approved = ((await (await fetch(`${origin}/api/oauth/requests/${id}/decision`, { method: 'POST', headers: cookie('e3'), body: JSON.stringify({ approve: true }) })).json()) as any) as OAuthDecisionResponse
    const code = new URL(approved.redirectUrl).searchParams.get('code')!
    const tokens = (await (await fetch(`${origin}/token`, form({ grant_type: 'authorization_code', client_id: clientId, code, redirect_uri: redirectUri, code_verifier: verifier }))).json()) as any
    expect((await fetch(`${origin}/revoke`, form({ token: tokens.refresh_token, client_id: clientId }))).status).toBe(200)
    const list = await fetch(`${origin}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokens.access_token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: '{}',
    })
    expect(list.status).toBe(401)
  })
})

declare global {
  interface Response {
    json(): Promise<any>
  }
}
