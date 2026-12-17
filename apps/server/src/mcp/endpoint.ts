import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'
import { AttachmentService } from '../modules/attachments/service'
import { ChatService } from '../modules/chats/service'
import { NotificationService } from '../modules/notifications/service'
import { TaskService } from '../modules/tasks/service'
import type { ModuleOptions } from '../modules/types'
import { createStorage } from '../storage'
import { parseEncryptionKey } from '../auth'
import { OwnershipService } from '../modules/ownership/service'
import { WriteLimiter } from './common'
import { parseFileHosts } from './file-download'
import { authenticateAccessToken, type McpActor } from './oauth-store'
import { createMcpServer } from './server'

declare module 'fastify' {
  interface FastifyRequest {
    mcpActor: McpActor | null
  }
}

// Request headers that describe the original body/connection and must not be copied
// onto a body-less web Request (the body is handed over already parsed).
const SKIP_HEADERS = new Set(['content-length', 'transfer-encoding', 'connection', 'keep-alive', 'upgrade'])

function bearerToken(header: string | undefined): string | undefined {
  return header?.match(/^Bearer\s+(\S+)\s*$/i)?.[1]
}

function toWebRequest(request: FastifyRequest): Request {
  const headers = new Headers()
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined || SKIP_HEADERS.has(name)) continue
    for (const v of Array.isArray(value) ? value : [value]) headers.append(name, v)
  }
  return new Request(new URL(request.url, 'http://localhost'), { method: request.method, headers })
}

async function methodNotAllowed(_request: FastifyRequest, reply: FastifyReply) {
  return reply
    .code(405)
    .header('Allow', 'POST')
    .send({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed: this server is stateless, use POST.' }, id: null })
}

/**
 * Remote MCP endpoint (Streamable HTTP, stateless JSON mode) at POST /mcp. Every call is made as the person
 * behind the Bearer token, through the same services as the web app, so permissions are exactly theirs.
 */
export const mcpEndpoint: FastifyPluginAsync<ModuleOptions> = async (app, { db, config, notifier }) => {
  const services = {
    ownership: new OwnershipService(db, config.TOTP_ENCRYPTION_KEY ? parseEncryptionKey(config.TOTP_ENCRYPTION_KEY) : null),
    tasks: new TaskService(db, notifier),
    chats: new ChatService(db, notifier),
    notifications: new NotificationService(db),
    attachments: new AttachmentService(
      db,
      createStorage(config),
      (error, message) => app.log.error(error, message),
      (error, message) => app.log.warn(error, message),
    ),
  }
  const fileHosts = parseFileHosts(config.MCP_FILE_HOSTS)
  const publicUrl = config.PUBLIC_URL.replace(/\/+$/, '')
  const metadataUrl = `${publicUrl}/.well-known/oauth-protected-resource`
  // One per process: the limit is per person across all of their assistant connections.
  const limiter = new WriteLimiter(config.MCP_WRITE_LIMIT_PER_MINUTE)
  app.decorateRequest('mcpActor', null)

  // onRequest runs before body parsing, so unauthenticated bodies are never parsed.
  app.addHook('onRequest', async (request, reply) => {
    if (request.url !== '/mcp' && !request.url.startsWith('/mcp?')) return
    const token = bearerToken(request.headers.authorization)
    const actor = token ? await authenticateAccessToken(db, token) : null
    if (actor) {
      request.mcpActor = actor
      return
    }
    const error = token ? ', error="invalid_token"' : ''
    return reply
      .code(401)
      .header('WWW-Authenticate', `Bearer resource_metadata="${metadataUrl}"${error}`)
      .send({ error: 'unauthorized', message: 'Подключите нейросеть заново или передайте заголовок Authorization: Bearer <токен>' })
  })

  app.post('/mcp', async (request, reply) => {
    const server = createMcpServer({
      actor: request.mcpActor!,
      credential: request.mcpActor!.credential,
      ip: request.ip || null,
      services,
      db,
      limiter,
      publicUrl,
      now: () => new Date(),
      logError: (error) => request.log.error(error, 'MCP tool failed'),
      logInfo: (data, message) => request.log.info(data, message),
      fileHosts,
    })
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    try {
      await server.connect(transport)
      // In JSON mode the Response is complete once this resolves, so closing afterwards is safe.
      return await transport.handleRequest(toWebRequest(request), { parsedBody: request.body })
    } catch (error) {
      request.log.error(error, 'MCP request failed')
      return reply.code(500).send({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null })
    } finally {
      await server.close()
    }
  })

  // Stateless mode has no standalone SSE stream and no sessions to delete.
  app.get('/mcp', methodNotAllowed)
  app.delete('/mcp', methodNotAllowed)
}
