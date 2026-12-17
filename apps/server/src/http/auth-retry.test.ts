import { AUTH_NOT_EXECUTED_HEADER } from '@task-manager/shared/model'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, describe, expect, it } from 'vitest'
import { apiError, installErrorHandler } from './errors'
import { requireActor, requireRight, type RequestActor } from './session'

describe('proof that a missing-session request did not run its operation', () => {
  let app: FastifyInstance
  let writes: number

  function setup(actor: RequestActor | null = null) {
    app = Fastify()
    app.decorateRequest('actor', null)
    app.addHook('onRequest', async (request) => { request.actor = actor })
    installErrorHandler(app)
    writes = 0
    app.post('/guarded', async (request) => {
      requireActor(request)
      writes++
      return { ok: true }
    })
    app.post('/domain-401', async () => {
      writes++
      throw apiError(401, 'unauthorized')
    })
    app.post('/caught-guard', async (request) => {
      try { requireActor(request) } catch { /* Another operation may still run after a caught guard. */ }
      writes++
      throw apiError(401, 'unauthorized')
    })
    app.post('/forbidden', async (request) => {
      requireRight(request, 'grant_rights')
      writes++
      return { ok: true }
    })
    return app
  }

  afterEach(async () => { await app?.close() })

  it('marks only a rejected guard, before the mutation is reached', async () => {
    const response = await setup().inject({ method: 'POST', url: '/guarded' })
    expect(response.statusCode).toBe(401)
    expect(response.json()).toEqual({ error: 'unauthorized' })
    expect(response.headers[AUTH_NOT_EXECUTED_HEADER]).toBe('1')
    expect(writes).toBe(0)
  })

  it('does not mark an ordinary domain 401 after an operation', async () => {
    const response = await setup().inject({ method: 'POST', url: '/domain-401' })
    expect(response.statusCode).toBe(401)
    expect(response.headers[AUTH_NOT_EXECUTED_HEADER]).toBeUndefined()
    expect(writes).toBe(1)
  })

  it('does not carry the marker from a caught guard to another error', async () => {
    const response = await setup().inject({ method: 'POST', url: '/caught-guard' })
    expect(response.statusCode).toBe(401)
    expect(response.headers[AUTH_NOT_EXECUTED_HEADER]).toBeUndefined()
    expect(writes).toBe(1)
  })

  const member: RequestActor = { id: 'reader', role: 'member', isAdmin: false, rights: [], sessionId: 'family' }

  it('does not mark successful mutations', async () => {
    const response = await setup(member).inject({ method: 'POST', url: '/guarded' })
    expect(response.statusCode).toBe(200)
    expect(response.headers[AUTH_NOT_EXECUTED_HEADER]).toBeUndefined()
    expect(writes).toBe(1)
  })

  it('does not mark forbidden actions as refreshable missing-session failures', async () => {
    const response = await setup(member).inject({ method: 'POST', url: '/forbidden' })
    expect(response.statusCode).toBe(403)
    expect(response.headers[AUTH_NOT_EXECUTED_HEADER]).toBeUndefined()
    expect(writes).toBe(0)
  })
})
