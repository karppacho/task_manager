import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { defineTool, ok, READ_ONLY, type Kit } from './common'
import { executedReceipt, removedReceipt } from './receipts'

describe('MCP success output validation and durable receipts', () => {
  let client: Client
  let server: McpServer
  let structured: Record<string, unknown>
  const logError = vi.fn()

  beforeEach(async () => {
    logError.mockClear()
    server = new McpServer({ name: 'output-validation-test', version: '1.0' })
    const kit = { ctx: { logError } } as unknown as Kit
    defineTool(server, kit, 'checked_output', {
      title: 'Проверка ответа', description: 'Тест строгой проверки ответа', input: {},
      output: { value: z.string() }, annotations: READ_ONLY,
    }, async () => ok('Ответ', structured))
    client = new Client({ name: 'output-validation-test', version: '1.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    await client.listTools()
  })

  afterEach(async () => { await client?.close(); await server?.close() })
  const call = () => client.callTool({ name: 'checked_output', arguments: {} })

  it.each([executedReceipt(), removedReceipt()])('accepts the exact content-free receipt $structuredContent', async (receipt) => {
    structured = receipt.structuredContent!
    const result = await call()
    expect(result.isError).toBeUndefined()
    expect(result.structuredContent).toEqual(structured)
    expect(logError).not.toHaveBeenCalled()
  })

  it.each([
    {}, { repeated: false }, { repeated: true, removed: false }, { removed: true },
    { repeated: true, extra: 'private' }, { repeated: true, removed: true, extra: 'private' },
    { value: 1 }, { value: 'ok', extra: true }, { value: 'ok', repeated: true, extra: true },
  ])('keeps incomplete, invalid and unknown success fields forbidden: %j', async (invalid) => {
    structured = invalid
    const result = await call()
    expect(result.isError).toBe(true)
    expect(result.structuredContent).toMatchObject({ code: 'internal' })
    expect(logError).toHaveBeenCalledOnce()
  })

  it.each([{ value: 'ok' }, { value: 'ok', repeated: true }])('accepts an ordinary validated success: %j', async (valid) => {
    structured = valid
    const result = await call()
    expect(result.isError).toBeUndefined()
    expect(result.structuredContent).toEqual(valid)
    expect(logError).not.toHaveBeenCalled()
  })
})
