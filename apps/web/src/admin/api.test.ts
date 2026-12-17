import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { adminApi, journalPath } from './api'
import { startSession } from '../pwa/session'
import { memoryCaches, originLocks } from '../pwa/authTestSupport'

describe('journalPath', () => {
  it('asks for the first page without a query', () => {
    expect(journalPath({})).toBe('/admin/journal')
  })

  it('sends only the filters that are set', () => {
    expect(journalPath({ limit: 20 })).toBe('/admin/journal?limit=20')
    expect(journalPath({ limit: 20, before: 41 })).toBe('/admin/journal?before=41&limit=20')
    expect(journalPath({ action: 'rights_changed', limit: 20 })).toBe('/admin/journal?limit=20&action=rights_changed')
    expect(journalPath({ before: null, action: '', actorId: undefined })).toBe('/admin/journal')
  })

  it('names the person and the target in the query', () => {
    const query = new URLSearchParams(journalPath({ actorId: 'a-1', targetId: 't-2', before: 7 }).split('?')[1])
    expect(Object.fromEntries(query)).toEqual({ before: '7', actorId: 'a-1', targetId: 't-2' })
  })
})

// Every route of the contract (packages/shared/src/model/admin.ts, ADMIN_ROUTES of the server): the method, the address and the body
// that leave the browser. The answers are canned; the demo build's own copy (demoStore) is not under test here.
describe('adminApi sends the requests of the contract', () => {
  const sent: { method: string; url: string; body: unknown }[] = []

  beforeEach(() => {
    sent.length = 0
    const items = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      get length() { return items.size },
      key: (index: number) => [...items.keys()][index] ?? null,
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => { items.set(key, value) },
      removeItem: (key: string) => { items.delete(key) },
      clear: () => { items.clear() },
    } satisfies Storage)
    // Exercise the shared native session owner, including its durable journal and cookie mutex.
    vi.stubGlobal('navigator', { locks: originLocks() })
    vi.stubGlobal('caches', memoryCaches().storage)
    vi.stubGlobal('location', { origin: 'https://tasks.test' })
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input, init) => {
        const request = new Request(input, init)
        const url = new URL(request.url)
        sent.push({ method: request.method, url: url.pathname + url.search, body: request.body === null ? undefined : await request.json() })
        // As the server answers: JSON with its type (anything else on a 200 is a tunnel's or proxy's page, api/http.ts).
        return request.method === 'DELETE'
          ? new Response(null, { status: 204 })
          : new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' } })
      }),
    )
    return startSession()
  })
  afterEach(() => vi.unstubAllGlobals())

  const last = () => sent.at(-1)

  it('rights of a person and of a department', async () => {
    await adminApi.personRights('u 1')
    expect(last()).toEqual({ method: 'GET', url: '/api/users/u%201/rights', body: undefined })
    await adminApi.setPersonRights('u1', { rights: { invite: true, block: null } })
    expect(last()).toEqual({ method: 'PUT', url: '/api/users/u1/rights', body: { rights: { invite: true, block: null } } })
    await adminApi.setUnitRights('d1', { rights: ['invite', 'see_pulse'] })
    expect(last()).toEqual({ method: 'PUT', url: '/api/units/d1/rights', body: { rights: ['invite', 'see_pulse'] } })
  })

  it('departments and offices: list, add, rename', async () => {
    await adminApi.places()
    expect(last()).toEqual({ method: 'GET', url: '/api/admin/places', body: undefined })
    await adminApi.createPlace('unit', 'Поддержка')
    expect(last()).toEqual({ method: 'POST', url: '/api/units', body: { name: 'Поддержка' } })
    await adminApi.createPlace('office', 'Склад')
    expect(last()).toEqual({ method: 'POST', url: '/api/offices', body: { name: 'Склад' } })
    await adminApi.renamePlace('unit', 'u9', 'Служба поддержки')
    expect(last()).toEqual({ method: 'PATCH', url: '/api/units/u9', body: { name: 'Служба поддержки' } })
    await adminApi.renamePlace('office', 'o9', 'Склад 2')
    expect(last()).toEqual({ method: 'PATCH', url: '/api/offices/o9', body: { name: 'Склад 2' } })
  })

  it('deleting a department or an office carries the number of people in the body', async () => {
    await adminApi.deletePlace('unit', 'u9', 5)
    expect(last()).toEqual({ method: 'DELETE', url: '/api/units/u9', body: { confirmPeople: 5 } })
    await adminApi.deletePlace('office', 'o9', 0)
    expect(last()).toEqual({ method: 'DELETE', url: '/api/offices/o9', body: { confirmPeople: 0 } })
  })

  it('filling the offices, returning an account, the journal', async () => {
    await adminApi.fillOffices()
    expect(last()).toEqual({ method: 'POST', url: '/api/admin/offices/fill-from-managers', body: undefined })
    await adminApi.unblock('u1')
    expect(last()).toEqual({ method: 'POST', url: '/api/users/u1/unblock', body: undefined })
    await adminApi.journal({ limit: 20, before: 30, action: 'user_blocked' })
    expect(last()).toEqual({ method: 'GET', url: '/api/admin/journal?before=30&limit=20&action=user_blocked', body: undefined })
  })

  it('groups: all, deleted ones through the chats’ own route, delete, restore', async () => {
    await adminApi.chats()
    expect(last()).toEqual({ method: 'GET', url: '/api/admin/chats', body: undefined })
    await adminApi.removeChat('c1')
    expect(last()).toEqual({ method: 'DELETE', url: '/api/admin/chats/c1', body: undefined })
    await adminApi.deletedChats()
    expect(last()).toEqual({ method: 'GET', url: '/api/chats/deleted', body: undefined })
    await adminApi.restoreChat('c1')
    expect(last()).toEqual({ method: 'POST', url: '/api/chats/c1/restore', body: undefined })
  })

  it('shows deleted groups as the admin list does (no member list, only how many)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify([{ id: 'c1', kind: 'group', title: 'Диспетчеры', createdBy: 'u1', createdAt: '2026-10-01T09:00:00.000Z', memberIds: ['u1', 'u2', 'u3'], closedAt: null, deletedAt: '2026-10-20T09:00:00.000Z' }]),
            { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' } },
          ),
      ),
    )
    expect(await adminApi.deletedChats()).toEqual([
      { id: 'c1', title: 'Диспетчеры', creatorId: 'u1', members: 3, deletedAt: '2026-10-20T09:00:00.000Z', createdAt: '2026-10-01T09:00:00.000Z' },
    ])
  })
})
