import type { FastifyPluginAsync } from 'fastify'
import type { ModuleOptions } from '../modules/types'
import { aiApiRoutes } from './api-routes'
import { mcpEndpoint } from './endpoint'
import { oauthRoutes } from './oauth-routes'

/**
 * AI assistants on real data, registered at the root (not under /api): the MCP endpoint /mcp with
 * Bearer tokens, the OAuth 2.1 server for claude.ai and ChatGPT, and the /api/ai-connections and
 * /api/oauth/requests routes of the profile and the consent screen. Docs: docs/mcp.md.
 */
export const mcpPlugin: FastifyPluginAsync<ModuleOptions> = async (app, options) => {
  await app.register(mcpEndpoint, options)
  await app.register(oauthRoutes, options)
  await app.register(aiApiRoutes, { ...options, prefix: '/api' })
}
