import { randomBytes } from 'node:crypto'
import type { FeaturesDto } from '@task-manager/shared/model'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../app'
import { hashToken } from '../../auth'
import { loadConfig } from '../../config'
import { sessions, users } from '../../db/schema'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'

describe.skipIf(!TEST_DATABASE_URL)('GET /api/features', { timeout: 30_000 }, () => {
  let testDb: TestDb
  let plain: FastifyInstance
  let full: FastifyInstance
  let token: string

  beforeAll(async () => {
    testDb = await createTestDb()
    plain = buildApp(loadConfig({ NODE_ENV: 'test' }), { db: testDb.db })
    full = buildApp(
      loadConfig({ NODE_ENV: 'test', HELP_TOURS: '1', TELEGRAM_BOT_TOKEN: '123:abc', TELEGRAM_BOT_USERNAME: 'taskmanager_bot' }),
      { db: testDb.db },
    )
    await Promise.all([plain.ready(), full.ready()])
    const [user] = await testDb.db
      .insert(users)
      .values({ login: 'beta', firstName: 'Бета', lastName: 'Борисов', passwordHash: 'x' })
      .returning()
    token = randomBytes(32).toString('base64url')
    await testDb.db.insert(sessions).values({ userId: user!.id, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 86_400_000) })
  }, 60_000)

  afterAll(async () => {
    await Promise.all([plain?.close(), full?.close()])
    testDb?.pool.on('error', () => {})
    await testDb?.drop()
  }, 60_000)

  const get = (app: FastifyInstance, signedIn = true) =>
    app.inject({ method: 'GET', url: '/api/features', cookies: signedIn ? { tm_session: token } : {} })

  it('needs a session', async () => {
    expect((await get(plain, false)).statusCode).toBe(401)
  })

  it('reports what the server has on, from its config', async () => {
    expect((await get(plain)).json<FeaturesDto>()).toEqual({ helpTours: false, telegram: null })
    expect((await get(full)).json<FeaturesDto>()).toEqual({ helpTours: true, telegram: { botUsername: 'taskmanager_bot' } })
  })
})
