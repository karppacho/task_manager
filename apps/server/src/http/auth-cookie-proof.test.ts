import { AUTH_COOKIE_STATE_HEADER, AUTH_NOT_EXECUTED_HEADER } from '@task-manager/shared/model'
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, describe, expect, it } from 'vitest'
import { apiError, installErrorHandler } from './errors'
import { clearSessionCookie, installAuthCookieProof, setSessionCookie } from './session'

describe('authoritative SESSION_START cookie-state proof', () => {
  let app: FastifyInstance
  const credentials = { userId: 'synthetic', sessionId: 'family', webTokenId: 'generation', accessToken: 'access-fixture', refreshToken: 'refresh-fixture', accessExpiresAt: new Date(Date.now() + 60_000), expiresAt: new Date(Date.now() + 120_000) }
  async function setup() {
    app = Fastify()
    await app.register(cookie)
    installErrorHandler(app)
    installAuthCookieProof(app)
    return app
  }
  afterEach(async () => { await app?.close() })

  it.each([400, 410, 503])('proves an explicit%s before cookie issuance without marking a domain mutation retryable', async (status) => {
    await setup()
    app.post('/api/auth/password-recovery/confirm', async (_request, reply) => {
      reply.header(AUTH_COOKIE_STATE_HEADER, 'issued') // An ordinary reply header is not authority either.
      throw apiError(status, 'validation')
    })
    const response = await app.inject({ method: 'POST', url: '/api/auth/password-recovery/confirm', headers: { [AUTH_COOKIE_STATE_HEADER]: 'issued' } })
    expect(response.statusCode).toBe(status)
    expect(response.headers[AUTH_COOKIE_STATE_HEADER]).toBe('unchanged')
    expect(response.headers['set-cookie']).toBeUndefined()
    expect(response.headers[AUTH_NOT_EXECUTED_HEADER]).toBeUndefined()
  })

  it.each(['/api/auth/verify', '/api/auth/password/link', '/api/invites/token/accept', '/api/auth/password-recovery/confirm'])('marks the real500 plus HttpOnly cookies path as issued for%s', async (path) => {
    await setup()
    app.post(path, async (_request, reply) => {
      setSessionCookie(reply, credentials, false)
      reply.header(AUTH_COOKIE_STATE_HEADER, 'unchanged')
      throw new Error('post-issuance DTO failure')
    })
    const response = await app.inject({ method: 'POST', url: path, headers: { [AUTH_COOKIE_STATE_HEADER]: 'unchanged' } })
    expect(response.statusCode).toBe(500)
    expect(response.json()).toEqual({ error: 'internal' })
    expect(response.headers[AUTH_COOKIE_STATE_HEADER]).toBe('issued')
    expect(response.cookies.map((item) => [item.name, item.httpOnly, item.path])).toEqual([['tm_session', true, '/'], ['tm_refresh', true, '/api/auth']])
    expect(response.headers[AUTH_NOT_EXECUTED_HEADER]).toBeUndefined()
  })

  it('keeps issuance authoritative if a later onSend fails after cookie serialization', async () => {
    await setup()
    let failed = false
    app.addHook('onSend', async () => { if (!failed) { failed = true; throw new Error('onSend fixture') } })
    app.post('/api/auth/verify', async (_request, reply) => { setSessionCookie(reply, credentials, false); return { me: { id: credentials.userId } } })
    const response = await app.inject({ method: 'POST', url: '/api/auth/verify' })
    expect(response.statusCode).toBe(500)
    expect(response.headers[AUTH_COOKIE_STATE_HEADER]).toBe('issued')
    expect(response.cookies).toHaveLength(2)
  })

  it('a cookie clear is issuance too, and overwrites a previously unchanged proof', async () => {
    await setup()
    app.addHook('onSend', async (_request, reply) => { clearSessionCookie(reply) })
    app.post('/api/auth/verify', async () => ({ error: 'validation' }))
    const response = await app.inject({ method: 'POST', url: '/api/auth/verify' })
    expect(response.headers[AUTH_COOKIE_STATE_HEADER]).toBe('issued')
    expect(response.cookies.map((item) => item.maxAge)).toEqual([0, 0])
  })

  it.each(['/api/auth/password-recovery/request', '/api/auth/password-recovery/inspect', '/api/ordinary'])('does not assert SESSION_START cookie proof for%s', async (path) => {
    await setup()
    app.post(path, async () => ({ ok: true }))
    const response = await app.inject({ method: 'POST', url: path, headers: { [AUTH_COOKIE_STATE_HEADER]: 'unchanged' } })
    expect(response.headers[AUTH_COOKIE_STATE_HEADER]).toBeUndefined()
  })
})
