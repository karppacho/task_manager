import { randomUUID } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { acceptRawArguments, WriteLimiter, type Kit } from './common'
import { registerReviewTools } from './tools/write-review'

describe('review adapter validation and write limit before domain access', () => {
  let client: Client
  let server: McpServer
  const load = vi.fn()
  beforeEach(async () => {
    load.mockReset()
    const actorId = randomUUID(), instant = new Date(), limiter = new WriteLimiter(1)
    limiter.take(actorId, instant.getTime())
    const kit = { ctx: { actor: { id: actorId }, services: { tasks: {} },
      limiter, now: () => instant, logError: vi.fn() }, load } as unknown as Kit
    server = new McpServer({ name: 'review-adapter-test', version: '1' })
    acceptRawArguments(server)
    registerReviewTools(server, kit)
    client = new Client({ name: 'review-adapter-test', version: '1' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    await client.connect(clientTransport)
  })
  afterEach(async () => { await client?.close(); await server?.close() })

  it.each([
    ['submit_task_result', { result_comment: 'Свежий результат' }],
    ['accept_task_result', { submission_event_id: randomUUID() }],
    ['return_task_result', { submission_event_id: randomUUID(), comment: 'Нужна доработка' }],
    ['set_task_observers', { observers: [] }],
  ])('applies the common limiter to %s before loading or writing', async (name, extra) => {
    const result = await client.callTool({ name, arguments: { task_id: randomUUID(), ...extra } })
    expect(result.isError).toBe(true)
    expect(result.structuredContent).toMatchObject({ code: 'throttled', category: 'rate_limit' })
    expect(load).not.toHaveBeenCalled()
  })

  it('rejects an unknown accept field and missing return reason before the limiter', async () => {
    const extra = await client.callTool({ name: 'accept_task_result', arguments: { task_id: randomUUID(), submission_event_id: randomUUID(), comment: 'Лишнее' } })
    expect(extra.structuredContent).toMatchObject({ code: 'validation' })
    const missing = await client.callTool({ name: 'return_task_result', arguments: { task_id: randomUUID(), submission_event_id: randomUUID() } })
    expect(missing.structuredContent).toMatchObject({ code: 'validation', field: 'comment' })
    expect(load).not.toHaveBeenCalled()
  })
})
