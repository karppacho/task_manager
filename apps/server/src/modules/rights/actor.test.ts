import { EventEmitter } from 'node:events'
import { ADMIN_RIGHT_KEYS, type DirectoryResponse, type WorkspaceDto } from '@task-manager/shared/model'
import { eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../app'
import { loadConfig } from '../../config'
import { sessions } from '../../db/schema'
import { authenticateAccessToken, consoleClient, issueTokens } from '../../mcp/oauth-store'
import { createCompany, type Company } from '../../test/company'
import { grantPerson, grantUnit, makeUnit, place } from '../../test/rights'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { LiveHub } from '../chats/hub'
import { sessionActor } from '../chats/service'
import { loadActors } from './actor'

describe.skipIf(!TEST_DATABASE_URL)('admin rights in every actor', { timeout: 30_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  let company: Company
  let unitId: string

  beforeAll(async () => {
    testDb = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test' }), { db: testDb.db })
    await app.ready()
    company = await createCompany(testDb, app)
    unitId = await makeUnit(testDb.db, 'Кадры')
    await grantUnit(testDb.db, unitId, ['invite', 'see_all_tasks'])
    await place(testDb.db, company.ids.e1, { unitId })
  }, 60_000)

  afterAll(async () => {
    await app?.close()
    testDb?.pool.on('error', () => {})
    await testDb?.drop()
  }, 60_000)

  const myRights = async (who: 'e1' | 'o' | 'adm' | 'e2') => (await company.call(who, 'GET', '/api/workspace')).json<WorkspaceDto>().me.rights

  it('the session, an AI assistant and the live channel read the same rights: the person over the department', async () => {
    await grantPerson(testDb.db, company.ids.e1, { invite: false, see_pulse: true })
    const expected = ['see_all_tasks', 'see_pulse']
    expect(await myRights('e1')).toEqual(expected)
    const client = await consoleClient(testDb.db)
    const { accessToken } = await issueTokens(testDb.db, { clientRowId: client.id, userId: company.ids.e1, scope: null }, { refresh: false })
    expect((await authenticateAccessToken(testDb.db, accessToken))?.rights).toEqual(expected)
    const [session] = await testDb.db.select({ id: sessions.id }).from(sessions).where(eq(sessions.userId, company.ids.e1))
    expect((await sessionActor(testDb.db, session!.id))?.rights).toEqual(expected)
  })

  it('takes a change at the very next request', async () => {
    await grantPerson(testDb.db, company.ids.e1, {})
    expect(await myRights('e1')).toEqual(['invite', 'see_all_tasks'])
    await grantUnit(testDb.db, unitId, [])
    expect(await myRights('e1')).toEqual([])
  })

  it('gives the owner and administrators every right, and keeps everyone’s rights out of the directory', async () => {
    expect(await myRights('o')).toEqual([...ADMIN_RIGHT_KEYS])
    expect(await myRights('adm')).toEqual([...ADMIN_RIGHT_KEYS])
    expect(await myRights('e2')).toEqual([])
    const directory = (await company.call('e2', 'GET', '/api/directory')).json<DirectoryResponse>()
    expect(directory.users.some((user) => 'rights' in user)).toBe(false)
    const workspace = (await company.call('e2', 'GET', '/api/workspace')).json<WorkspaceDto>()
    expect(workspace.users.some((user) => 'rights' in user)).toBe(false)
  })

  it('lets the live channel take new rights at once and drops a person who is gone', async () => {
    const hub = new LiveHub(60_000)
    const socket = Object.assign(new EventEmitter(), { readyState: 1, closed: 0, send() {}, ping() {}, terminate() {}, close() {
      socket.closed += 1
    } })
    hub.add(socket as never, { id: company.ids.e2, role: 'member', isAdmin: false, rights: [] })
    await grantPerson(testDb.db, company.ids.e2, { see_all_tasks: true })
    await hub.refresh([company.ids.e2], (ids) => loadActors(testDb.db, ids))
    expect(hub.connected().find((actor) => actor.id === company.ids.e2)?.rights).toEqual(['see_all_tasks'])
    await hub.refresh([company.ids.e2], async () => new Map())
    expect(socket.closed).toBe(1)
  })
})
