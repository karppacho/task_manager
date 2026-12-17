import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv'
import type { JsonSchemaType, JsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/types.js'
import type { FastifyInstance, LightMyRequestResponse } from 'fastify'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, expect } from 'vitest'
import { buildApp } from '../app'
import { loadConfig } from '../config'
import { oauthClients } from '../db/schema'
import { createCompany, type Company, type Person } from '../test/company'
import { createTestDb, type TestDb } from '../test/test-db'
import { consoleClient, issueTokens } from './oauth-store'

export interface ToolResult {
  isError?: boolean
  content: { type: string; text: string }[]
  structuredContent?: Record<string, any>
}

/** A far-away working day (a Wednesday after the New Year holidays): never overdue, no due_warning. */
export const TOMORROW = '2099-01-14'

/** The same calls over a connection of ChatGPT (the client is registered as «ChatGPT»): attach_file is among its tools. */
export interface ChatGptCalls {
  tool(who: Person, name: string, args?: Record<string, unknown>): Promise<ToolResult>
  tools(who?: Person): Promise<{ name: string; description: string; annotations?: Record<string, unknown>; outputSchema?: unknown; inputSchema: any; _meta?: Record<string, unknown> }[]>
}

export interface McpHarness {
  readonly testDb: TestDb
  readonly app: FastifyInstance
  readonly company: Company
  /** MCP access tokens (console client) of the active people of the test company. */
  readonly access: Partial<Record<Person, string>>
  tokenFor(who: Person, options?: { ttlMs?: number }): Promise<string>
  rpc(token: string | undefined, method: string, params?: Record<string, unknown>): Promise<LightMyRequestResponse>
  /**
   * tools/call as `who`; a protocol error throws, a tool error comes back with isError. The structuredContent is
   * checked against the published outputSchema like the MCP SDK client does (a mismatch throws).
   */
  tool(who: Person, name: string, args?: Record<string, unknown>): Promise<ToolResult>
  /** tools/list as `who`. */
  tools(who?: Person): Promise<{ name: string; description: string; annotations?: Record<string, unknown>; outputSchema?: unknown; inputSchema: any; _meta?: Record<string, unknown> }[]>
  /** Calls made as `who` over a ChatGPT connection (their token is made on first use). */
  readonly chatgpt: ChatGptCalls
}

const ajv = new AjvJsonSchemaValidator()

/** All the text parts of a tool answer. */
export const text = (result: ToolResult) => result.content.map((c) => c.text).join('\n')

/**
 * A fresh test database, the app and the test company (src/test/company.ts) with MCP tokens; call inside a
 * describe. The write limit is out of the way unless `env` sets MCP_WRITE_LIMIT_PER_MINUTE.
 */
export function useMcp(env: Record<string, string> = {}): McpHarness {
  let testDb: TestDb
  let app: FastifyInstance
  let company: Company
  const access: Partial<Record<Person, string>> = {}
  const chatgptAccess: Partial<Record<Person, string>> = {}
  let nextId = 1

  async function tokenFor(who: Person, options: { ttlMs?: number } = {}): Promise<string> {
    const client = await consoleClient(testDb.db)
    const issued = await issueTokens(
      testDb.db,
      { clientRowId: client.id, userId: company.ids[who], scope: null },
      { refresh: false, accessTtlMs: options.ttlMs },
    )
    return issued.accessToken
  }

  /** A token of a client named «ChatGPT»: assistantName() turns it into via = 'ChatGPT'. */
  async function chatgptToken(who: Person): Promise<string> {
    if (!chatgptAccess[who]) {
      await testDb.db.insert(oauthClients).values({ clientId: 'chatgpt-test', name: 'ChatGPT', redirectUris: [], metadata: {} }).onConflictDoNothing()
      const [client] = await testDb.db.select().from(oauthClients).where(eq(oauthClients.clientId, 'chatgpt-test'))
      const issued = await issueTokens(testDb.db, { clientRowId: client!.id, userId: company.ids[who], scope: null }, { refresh: false })
      chatgptAccess[who] = issued.accessToken
    }
    return chatgptAccess[who]!
  }

  const rpc = (token: string | undefined, method: string, params: Record<string, unknown> = {}) =>
    app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      payload: { jsonrpc: '2.0', id: nextId++, method, params },
    })

  // The MCP SDK client checks every structuredContent (error answers too) against the published outputSchema.
  const validators = new Map<string, JsonSchemaValidator<unknown> | null>()
  async function outputValidator(kind: string, list: () => Promise<{ name: string; outputSchema?: unknown }[]>, name: string) {
    if (!validators.has(`${kind}:${name}`)) {
      for (const listed of await list()) {
        validators.set(`${kind}:${listed.name}`, listed.outputSchema ? ajv.getValidator(listed.outputSchema as JsonSchemaType) : null)
      }
    }
    return validators.get(`${kind}:${name}`) ?? null
  }

  async function callTool(kind: string, token: string | undefined, list: () => Promise<{ name: string; outputSchema?: unknown }[]>, name: string, args: Record<string, unknown>) {
    const response = await rpc(token, 'tools/call', { name, arguments: args })
    expect(response.statusCode).toBe(200)
    const body = response.json()
    if (body.error) throw new Error(`protocol error: ${JSON.stringify(body.error)}`)
    const result = body.result as ToolResult
    const validator = result.structuredContent ? await outputValidator(kind, list, name) : null
    if (validator) {
      const verdict = validator(result.structuredContent)
      if (!verdict.valid) throw new Error(`${name}: structuredContent does not match outputSchema: ${verdict.errorMessage}`)
    }
    return result
  }

  async function tools(who: Person = 'e1') {
    const response = await rpc(access[who], 'tools/list')
    return response.json().result.tools
  }

  const tool = (who: Person, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> => callTool('default', access[who], () => tools(who), name, args)

  const chatgptTools = async (who: Person = 'e1') => (await rpc(await chatgptToken(who), 'tools/list')).json().result.tools
  const chatgpt: ChatGptCalls = {
    tools: chatgptTools,
    tool: async (who, name, args = {}) => callTool('chatgpt', await chatgptToken(who), () => chatgptTools(who), name, args),
  }

  beforeAll(async () => {
    testDb = await createTestDb()
    app = buildApp(
      loadConfig({ NODE_ENV: 'test', PUBLIC_URL: 'https://tasks.example.test', MCP_WRITE_LIMIT_PER_MINUTE: '10000', ...env }),
      { db: testDb.db },
    )
    await app.ready()
    company = await createCompany(testDb, app)
    for (const who of ['o', 'd1', 'd2', 'm1', 'e1', 'e2', 'e3', 'm2', 'l2', 'adm'] as const) access[who] = await tokenFor(who)
  }, 60_000)

  // Dropping the database waits for its connections; under the load of parallel test files it takes a while.
  afterAll(async () => {
    await app?.close()
    await testDb?.drop()
  }, 60_000)

  return {
    get testDb() {
      return testDb
    },
    get app() {
      return app
    },
    get company() {
      return company
    },
    access,
    tokenFor,
    rpc,
    tool,
    tools,
    chatgpt,
  }
}
