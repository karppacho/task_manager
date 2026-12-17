import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { PING_COOLDOWN_MINUTES } from '@task-manager/shared/model'
import { and, eq } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import { notifications, taskEvents } from '../db/schema'
import { TaskService } from '../modules/tasks/service'
import { TEST_DATABASE_URL } from '../test/test-db'
import { WriteLimiter, type McpContext } from './common'
import { authenticateAccessToken } from './oauth-store'
import { createMcpServer } from './server'
import { text, TOMORROW, useMcp, type ToolResult } from './test-helpers'

describe.skipIf(!TEST_DATABASE_URL)('current MCP dates, applicable actions and reminder contract (real Postgres)', { timeout: 30_000 }, () => {
  const mcp = useMcp()
  const { tool } = mcp
  const db = () => mcp.testDb.db
  const ok = (result: ToolResult) => {
    expect(result.isError, text(result)).toBeUndefined()
    return result.structuredContent!
  }
  const card = async (who: 'm1' | 'e1' | 'o' | 'adm', taskId: string) => ok(await tool(who, 'get_task', { task_id: taskId }))
  const create = async (title: string, responsible = 'e1') =>
    ok(await tool('m1', 'create_task', { title, responsible, due_date: TOMORROW })).task as { id: string }

  it('gets the next Moscow day over the same initialized MCP connection, without a fixed date in instructions', async () => {
    let instant = new Date('2026-11-05T20:59:59.000Z')
    const actor = await authenticateAccessToken(db(), mcp.access.e1!)
    expect(actor).not.toBeNull()
    // Only get_context is invoked on this connection; its directory is loaded by the real task service.
    const server = createMcpServer({
      actor: actor!,
      services: { tasks: new TaskService(db()) } as McpContext['services'],
      db: db(),
      limiter: new WriteLimiter(100),
      publicUrl: 'https://tasks.example.test',
      now: () => instant,
      logError: (error) => { throw error },
      logInfo: () => {},
      fileHosts: [],
    })
    const client = new Client({ name: 'current-context-test', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    try {
      await server.connect(serverTransport)
      await client.connect(clientTransport)
      const instructions = client.getInstructions()!
      expect(instructions).not.toMatch(/\b\d{4}-\d{2}-\d{2}\b/)
      expect(instructions).toContain('заново вызови get_context')
      expect(instructions).toContain('свежего now.date по Москве')
      const contextTool = (await client.listTools()).tools.find((entry) => entry.name === 'get_context')!
      expect(contextTool.description).toContain('вызывай заново')

      const before = await client.callTool({ name: 'get_context', arguments: {} })
      expect(before.isError).toBeUndefined()
      expect(before.structuredContent).toMatchObject({ now: { date: '2026-11-05', time: '23:59', weekday: 'четверг', timezone: 'Europe/Moscow' } })
      instant = new Date('2026-11-05T21:00:00.000Z')
      const after = await client.callTool({ name: 'get_context', arguments: {} })
      expect(after.isError).toBeUndefined()
      expect(after.structuredContent).toMatchObject({ now: { date: '2026-11-06', time: '00:00', weekday: 'пятница', timezone: 'Europe/Moscow' } })
      expect(client.getInstructions()).toBe(instructions)
    } finally {
      await client.close()
      await server.close()
    }
  })

  it.each(['m1', 'o', 'adm'] as const)('offers %s a due-date decision only while a real request is pending', async (decider) => {
    const task = await create(`Перенос: ${decider}`)
    const before = await card(decider, task.id)
    expect(before.pending_due_request).toBeNull()
    expect(before.allowed_actions).not.toContain('decide_due_request')
    expect(text(await tool(decider, 'get_task', { task_id: task.id }))).not.toContain('решить перенос срока')
    // Shared policy flags still describe the person's authority in the web API; filtering applies only to the MCP answer.
    const web = await mcp.company.call(decider, 'GET', `/api/tasks/${task.id}`)
    expect(web.statusCode, web.body).toBe(200)
    expect(web.json().allowedActions.decideDueRequest).toBe(true)

    const request = await mcp.company.call('e1', 'POST', `/api/tasks/${task.id}/due-requests`, { dueDate: '2099-01-15', reason: 'Ожидаем поставку' })
    expect(request.statusCode, request.body).toBe(201)
    const pending = await card(decider, task.id)
    expect(pending.pending_due_request).toMatchObject({ id: request.json().id, new_due_date: '2099-01-15' })
    expect(pending.allowed_actions).toContain('decide_due_request')
    expect((await card('e1', task.id)).allowed_actions).not.toContain('decide_due_request')
    ok(await tool(decider, 'decide_due_request', { task_id: task.id, approve: true }))
    const decided = await card(decider, task.id)
    expect(decided.pending_due_request).toBeNull()
    expect(decided.allowed_actions).not.toContain('decide_due_request')
    expect(decided.task.due_date).toBe('2099-01-15')
  })

  it('publishes the self-reminder restriction and refuses the owner on a self-assigned task without writing a notification', async () => {
    const description = (await mcp.tools('o')).find((entry) => entry.name === 'remind_task')!.description
    expect(description).toContain('Себе напомнить нельзя')
    const task = ok(await tool('o', 'create_task', { title: 'Своя задача', responsible: 'я', due_date: TOMORROW })).task as { id: string }
    const ownCard = await card('o', task.id)
    expect(ownCard.allowed_actions).not.toContain('remind')
    const refusal = await tool('o', 'remind_task', { task_id: task.id })
    expect(refusal.isError).toBe(true)
    expect(refusal.structuredContent).toMatchObject({ code: 'forbidden', category: 'forbidden', message: expect.stringContaining('себе напомнить нельзя') })
    expect(await db().select().from(taskEvents).where(and(eq(taskEvents.taskId, task.id), eq(taskEvents.type, 'task_pinged')))).toHaveLength(0)
    expect(await db().select().from(notifications).where(and(eq(notifications.taskId, task.id), eq(notifications.event, 'ping')))).toHaveLength(0)
  })

  it('notifies another responsible, refuses a repeat until the 30-minute boundary, then permits it', async () => {
    const task = await create('Напоминание другому')
    const start = Date.now()
    const cooldown = 30 * 60_000
    expect(PING_COOLDOWN_MINUTES).toBe(30)
    const pings = () => db().select().from(notifications).where(and(eq(notifications.taskId, task.id), eq(notifications.event, 'ping')))
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(start)
    try {
      const first = ok(await tool('m1', 'remind_task', { task_id: task.id }))
      expect(first.next_allowed_at).toBe(new Date(start + cooldown).toISOString())
      expect(await pings()).toMatchObject([{ userId: mcp.company.ids.e1 }])
      // EventLog uses the database clock; measure the cooldown from the actual stored event rather than the request start.
      const [event] = await db().select().from(taskEvents).where(and(eq(taskEvents.taskId, task.id), eq(taskEvents.type, 'task_pinged')))
      const pingAt = event!.at.getTime()
      vi.setSystemTime(pingAt + cooldown - 1)
      const blocked = await tool('m1', 'remind_task', { task_id: task.id })
      expect(blocked.isError).toBe(true)
      expect(blocked.structuredContent).toMatchObject({ code: 'conflict', category: 'rate_limit', retryable: true, retry_after_ms: 1 })
      expect(await pings()).toHaveLength(1)
      vi.setSystemTime(pingAt + cooldown)
      ok(await tool('m1', 'remind_task', { task_id: task.id }))
      expect(await pings()).toHaveLength(2)
      expect(await db().select().from(taskEvents).where(and(eq(taskEvents.taskId, task.id), eq(taskEvents.type, 'task_pinged')))).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })
})
