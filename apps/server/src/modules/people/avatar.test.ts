import { randomBytes } from 'node:crypto'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AVATAR_MAX_BYTES, type UserDto, type WorkSchedule } from '@task-manager/shared/model'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../app'
import { loadConfig } from '../../config'
import { createCompany, type Company, type Person } from '../../test/company'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { liveHub } from '../chats/hub'

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(64)])
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(64)])

function multipart(content: Buffer, name = 'avatar.png', type = 'image/png') {
  const boundary = `----tm${randomBytes(8).toString('hex')}`
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`),
    content,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ])
  return { payload, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } }
}

const schedule: WorkSchedule = { days: [1, 2, 3, 4, 5], from: '09:00', to: '18:00', format: 'office' }

describe.skipIf(!TEST_DATABASE_URL)('people: photo and work schedule', { timeout: 30_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  let company: Company
  let storageDir: string
  const broadcast = vi.spyOn(liveHub, 'broadcast')

  beforeAll(async () => {
    storageDir = await mkdtemp(join(tmpdir(), 'tm-avatars-test-'))
    testDb = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test', FILE_STORAGE_DIR: storageDir }), { db: testDb.db })
    await app.ready()
    company = await createCompany(testDb, app)
  }, 60_000)
  afterAll(async () => {
    await app?.close()
    await testDb?.drop()
    if (storageDir) await rm(storageDir, { recursive: true, force: true })
  })

  const upload = (who: Person, content: Buffer, name?: string, type?: string) =>
    app.inject({ method: 'PUT', url: '/api/users/me/avatar', cookies: { tm_session: company.tokens[who]! }, ...multipart(content, name, type) })
  // Stored photo files: avatars/<userId>/<uuid>.
  const files = async () => {
    try {
      return (await readdir(join(storageDir, 'avatars'), { recursive: true })).filter((f) => f.split(/[\\/]/).length === 2)
    } catch {
      return []
    }
  }

  it('uploads a photo, serves it with a long cache and tells clients to refetch', async () => {
    broadcast.mockClear()
    const response = await upload('e1', PNG)
    expect(response.statusCode).toBe(200)
    const user = response.json() as UserDto
    expect(user.avatarVersion).toMatch(/^\d+$/)
    expect(broadcast).toHaveBeenCalledWith({ type: 'directory.changed' })

    const card = await company.call('e2', 'GET', `/api/users/${company.ids.e1}`)
    expect((card.json() as { user: UserDto }).user.avatarVersion).toBe(user.avatarVersion)

    const image = await company.call('e2', 'GET', `/api/users/${company.ids.e1}/avatar?v=${user.avatarVersion}`)
    expect(image.statusCode).toBe(200)
    expect(image.rawPayload.equals(PNG)).toBe(true)
    expect(image.headers['content-type']).toBe('image/png')
    expect(image.headers['cache-control']).toBe('private, max-age=31536000, immutable')
    expect(image.headers['x-content-type-options']).toBe('nosniff')
  })

  it('replaces the photo and removes the previous file', async () => {
    expect(await files()).toHaveLength(1)
    const response = await upload('e1', JPEG, 'a.jpg', 'image/jpeg')
    expect(response.statusCode).toBe(200)
    expect(await files()).toHaveLength(1)
    const image = await company.call('e2', 'GET', `/api/users/${company.ids.e1}/avatar`)
    expect(image.headers['content-type']).toBe('image/jpeg')
  })

  it('refuses text, an empty file and anything over 5 MB; the photo stays', async () => {
    const text = await upload('e1', Buffer.from('hello, not an image'), 'a.png', 'image/png')
    expect(text.statusCode).toBe(400)
    expect(text.json()).toMatchObject({ message: 'Нужна картинка: JPG, PNG или WebP' })
    expect((await upload('e1', Buffer.alloc(0))).statusCode).toBe(400)
    const big = await upload('e1', Buffer.concat([PNG, Buffer.alloc(AVATAR_MAX_BYTES)]))
    expect(big.statusCode).toBe(413)
    expect((await company.call('e1', 'GET', `/api/users/${company.ids.e1}/avatar`)).statusCode).toBe(200)
  })

  it('needs a session; 404 when there is no photo', async () => {
    expect((await company.call('x', 'GET', `/api/users/${company.ids.e1}/avatar`)).statusCode).toBe(401)
    expect((await company.call('e1', 'GET', `/api/users/${company.ids.e2}/avatar`)).statusCode).toBe(404)
    expect((await company.call('e1', 'GET', '/api/users/not-a-uuid/avatar')).statusCode).toBe(404)
    expect((await app.inject({ method: 'PUT', url: '/api/users/me/avatar', ...multipart(PNG) })).statusCode).toBe(401)
    expect((await company.call('e1', 'PUT', '/api/users/me/avatar', { a: 1 })).statusCode).toBe(400)
  })

  it('removes the photo', async () => {
    broadcast.mockClear()
    const response = await company.call('e1', 'DELETE', '/api/users/me/avatar')
    expect(response.statusCode).toBe(200)
    expect((response.json() as UserDto).avatarVersion).toBeNull()
    expect(broadcast).toHaveBeenCalledWith({ type: 'directory.changed' })
    expect(await files()).toHaveLength(0)
    expect((await company.call('e2', 'GET', `/api/users/${company.ids.e1}/avatar`)).statusCode).toBe(404)
  })

  it('saves the own schedule, normalises days and clears it with null', async () => {
    const saved = await company.call('e1', 'PATCH', '/api/users/me', { workSchedule: { ...schedule, days: [5, 1, 3, 3] } })
    expect(saved.statusCode).toBe(200)
    expect((saved.json() as UserDto).workSchedule).toEqual({ ...schedule, days: [1, 3, 5] })
    const card = await company.call('e2', 'GET', `/api/users/${company.ids.e1}`)
    expect((card.json() as { user: UserDto }).user.workSchedule).toMatchObject({ from: '09:00' })
    const cleared = await company.call('e1', 'PATCH', '/api/users/me', { workSchedule: null })
    expect((cleared.json() as UserDto).workSchedule).toBeNull()
  })

  it('rejects an invalid schedule', async () => {
    for (const bad of [
      { ...schedule, days: [] },
      { ...schedule, from: '18:00', to: '09:00' },
      { ...schedule, from: '09:00', to: '09:00' },
      { ...schedule, days: [8] },
      { ...schedule, format: 'moon' },
    ]) {
      expect((await company.call('e1', 'PATCH', '/api/users/me', { workSchedule: bad })).statusCode).toBe(400)
    }
  })

  it('lets someone above or an admin set it, but not a peer or a subordinate', async () => {
    const url = `/api/users/${company.ids.e1}`
    expect((await company.call('m1', 'PATCH', url, { workSchedule: schedule })).statusCode).toBe(200)
    expect((await company.call('d1', 'PATCH', url, { workSchedule: null })).statusCode).toBe(200)
    expect((await company.call('adm', 'PATCH', url, { workSchedule: schedule })).statusCode).toBe(200)
    expect((await company.call('e2', 'PATCH', url, { workSchedule: schedule })).statusCode).toBe(403)
    expect((await company.call('e1', 'PATCH', `/api/users/${company.ids.m1}`, { workSchedule: schedule })).statusCode).toBe(403)
  })
})
