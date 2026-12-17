import { and, eq } from 'drizzle-orm'
import { oauthTokens } from '../db/schema'
import { apiError } from '../http/errors'
import type { Conn } from '../modules/tasks/repository'

/** Server-resolved identifiers, never a tool argument or a bearer token. OAuth and CLI access rows share this shape. */
export interface McpCredential {
  kind: 'mcp'
  tokenId: string
  clientId: string
}

/** Caller holds the person/structure locks. SHARE serializes revocation with this sensitive operation. */
export async function assertLiveMcpCredential(conn: Conn, userId: string, credential: McpCredential): Promise<void> {
  if (credential.kind !== 'mcp') throw apiError(401, 'unauthorized')
  const [row] = await conn.select({ expiresAt: oauthTokens.expiresAt, revokedAt: oauthTokens.revokedAt })
    .from(oauthTokens).where(and(eq(oauthTokens.id, credential.tokenId), eq(oauthTokens.userId, userId),
      eq(oauthTokens.clientId, credential.clientId), eq(oauthTokens.kind, 'access'))).for('share')
  // Use the time after obtaining the credential lock too.
  if (!row || row.revokedAt || row.expiresAt.getTime() <= Date.now()) throw apiError(401, 'unauthorized')
}
