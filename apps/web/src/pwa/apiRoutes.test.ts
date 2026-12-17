import { describe, expect, it } from 'vitest'
import { confirmsSessionStart, isProtectedApi } from './shared'

describe('the service worker API boundary', () => {
  it('leaves recovery navigation, health and public auth on the network even after a durable revocation', () => {
    for (const path of ['/api/reopen', '/api/health', '/api/auth/login', '/api/auth/verify', '/api/auth/password/link', '/api/invites/link', '/api/invites/link/accept', '/api/oauth/authorize', '/authorize']) {
      expect(isProtectedApi(path), path).toBe(false)
    }
  })

  it('treats identity and every authenticated module, including downloads, as protected', () => {
    for (const path of ['/api/auth/me', '/api/auth/logout', '/api/auth/logout-all', '/api/workspace', '/api/tasks/t1', '/api/attachments/file/download', '/api/push/public-key', '/api/diagnostics', '/api/telegram', '/api/oauth/requests/r1', '/api/oauth/requests/r1/decision', '/api/ai-connections', '/api/users/me', '/api/oauth/authorize/extra', '/api/oauth/authorize-extra']) {
      expect(isProtectedApi(path), path).toBe(true)
    }
  })

  it('does not let a proxy check page or an incomplete JSON success lift a durable logout block', async () => {
    expect(await confirmsSessionStart(new Response('<html>Confirm</html>', { headers: { 'Content-Type': 'text/html' } }))).toBe(false)
    expect(await confirmsSessionStart(new Response('{}', { headers: { 'Content-Type': 'application/json' } }))).toBe(false)
    expect(await confirmsSessionStart(new Response('{"me":{"id":"new-user"}}', { headers: { 'Content-Type': 'application/json' } }))).toBe(true)
  })
})
