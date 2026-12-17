import { describe, expect, it } from 'vitest'
import { PUBLIC_AUTH, SESSION_CHANGE, SESSION_START, isOfflineCacheable, isProtectedApi } from './shared'

const answer = (status: number, contentType?: string) =>
  new Response('{}', { status, headers: contentType ? { 'Content-Type': contentType } : undefined })

describe('what the offline copy keeps', () => {
  it('keeps a 200 with JSON, the server answering', () => {
    expect(isOfflineCacheable(answer(200, 'application/json; charset=utf-8'))).toBe(true)
    expect(isOfflineCacheable(answer(200, 'Application/JSON'))).toBe(true)
  })

  it('drops a check page of a tunnel or proxy (200 HTML), errors and answers of another type', () => {
    expect(isOfflineCacheable(answer(200, 'text/html; charset=utf-8'))).toBe(false)
    expect(isOfflineCacheable(answer(500, 'application/json; charset=utf-8'))).toBe(false)
    expect(isOfflineCacheable(answer(200, 'text/plain'))).toBe(false)
    // A string body without a type is text/plain; an empty one has no type at all.
    expect(isOfflineCacheable(answer(200))).toBe(false)
    const untyped = new Response(null, { status: 200 })
    expect(untyped.headers.get('Content-Type')).toBeNull()
    expect(isOfflineCacheable(untyped)).toBe(false)
  })
})

describe('which POSTs change who the cached data belongs to', () => {
  const TOKEN = 'a1B2-c3_D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8s9T0u'

  it('are the sign-in, the sign-out, the invitation and the new password — the cache is dropped after each', () => {
    for (const path of ['/api/auth/login', '/api/auth/verify', '/api/auth/logout', '/api/auth/logout-all', `/api/invites/${TOKEN}/accept`, `/api/auth/password/${TOKEN}`]) {
      expect(SESSION_CHANGE.test(path), path).toBe(true)
    }
  })

  it('start a session on the device where the push subscription is handed to the new person: verify, the invitation, the new password', () => {
    for (const path of ['/api/auth/verify', `/api/invites/${TOKEN}/accept`, `/api/auth/password/${TOKEN}`]) expect(SESSION_START.test(path), path).toBe(true)
    // Signing in or out alone starts nothing.
    for (const path of ['/api/auth/login', '/api/auth/logout', '/api/auth/logout-all']) expect(SESSION_START.test(path), path).toBe(false)
  })

  it('do not take other calls for a session change: the link itself (GET has its own route), a path below it, other users’ routes', () => {
    for (const path of ['/api/auth/password', '/api/auth/password/', `/api/auth/password/${TOKEN}/more`, '/api/users/u1/password-link', '/api/auth/me', '/api/workspace']) {
      expect(SESSION_CHANGE.test(path), path).toBe(false)
      expect(SESSION_START.test(path), path).toBe(false)
    }
  })

  it('keeps all password recovery endpoints public, while only confirmation creates new cookies and an epoch', () => {
    for (const action of ['request', 'inspect', 'confirm']) {
      const path = `/api/auth/password-recovery/${action}`
      expect(PUBLIC_AUTH.test(path), path).toBe(true)
      expect(isProtectedApi(path), path).toBe(false)
      expect(SESSION_CHANGE.test(path), path).toBe(action === 'confirm')
      expect(SESSION_START.test(path), path).toBe(action === 'confirm')
    }
    for (const path of ['/api/auth/password-recovery', '/api/auth/password-recovery/confirm/more', '/api/auth/password-recovery/request/']) {
      expect(PUBLIC_AUTH.test(path), path).toBe(false)
      expect(SESSION_CHANGE.test(path), path).toBe(false)
      expect(SESSION_START.test(path), path).toBe(false)
    }
  })
})
