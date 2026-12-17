import type { AdminGroupDto, ChatDto, MessagesPage } from '@task-manager/shared/model'
import { asc, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../app'
import { loadConfig } from '../../config'
import { adminJournal, chats, messages } from '../../db/schema'
import { createCompany, type Company, type Person } from '../../test/company'
import { grantPerson } from '../../test/rights'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'

/**
 * Right 8 («Управлять чужими группами») on the server: deleting and restoring a group without being in it, and
 * never reading it. The messages, the members and the direct chats stay shut to the one who holds the right.
 * `l2` holds it; `e1` makes the groups, `e2` is in them.
 */
describe.skipIf(!TEST_DATABASE_URL)('others’ groups: right 8', { timeout: 60_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  let company: Company

  beforeAll(async () => {
    testDb = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test' }), { db: testDb.db })
    await app.ready()
    company = await createCompany(testDb, app)
    await grantPerson(testDb.db, company.ids.l2, { manage_groups: true })
  }, 60_000)

  afterAll(async () => {
    await app?.close()
    testDb?.pool.on('error', () => {})
    await testDb?.drop()
  }, 60_000)

  const ids = () => company.ids
  const SECRET = 'секретная переписка группы'
  const entries = () => testDb.db.select().from(adminJournal).orderBy(asc(adminJournal.id))

  async function journaled<T>(act: () => Promise<T>): Promise<{ result: T; written: Awaited<ReturnType<typeof entries>> }> {
    const before = (await entries()).length
    const result = await act()
    return { result, written: (await entries()).slice(before) }
  }

  /** A group of e1 with e2 in it and something said in it. */
  async function group(title: string, who: Person = 'e1', members: Person[] = ['e2']): Promise<ChatDto> {
    const made = await company.call(who, 'POST', '/api/chats', { title, memberIds: members.map((m) => ids()[m]) })
    expect(made.statusCode, made.body).toBe(201)
    const chat = made.json<ChatDto>()
    expect((await company.call(who, 'POST', `/api/chats/${chat.id}/messages`, { body: SECRET })).statusCode).toBe(201)
    return chat
  }

  it('does not open a group to the one with the right: no chat, no messages, no writing, no managing', async () => {
    const chat = await group('Закрытая')
    const url = `/api/chats/${chat.id}`
    for (const [method, target, payload] of [
      ['GET', url],
      ['GET', `${url}/messages`],
      ['POST', `${url}/messages`, { body: 'я тут' }],
      ['PATCH', url, { title: 'Моя' }],
      ['POST', `${url}/members`, { userIds: [ids().l2] }],
      ['POST', `${url}/close`],
      ['DELETE', url],
    ] as const) {
      expect((await company.call('l2', method, target, payload)).statusCode, `${method} ${target}`).toBe(404)
    }
    expect((await company.call('l2', 'GET', '/api/chats')).json<ChatDto[]>().map((c) => c.id)).not.toContain(chat.id)
    // Not an administrator either, not even the owner: the membership is what opens a group.
    for (const who of ['adm', 'o'] as const) expect((await company.call(who, 'GET', `${url}/messages`)).statusCode, who).toBe(404)
  })

  it('lists the groups with the right 8 and nothing but their names, creators and sizes — direct chats never', async () => {
    const chat = await group('В списке', 'e1', ['e2', 'e3'])
    expect((await company.call('e1', 'POST', '/api/chats/direct', { userId: ids().e2 })).statusCode).toBe(200)
    expect((await company.call('e3', 'GET', '/api/admin/chats')).statusCode).toBe(403)

    const list = await company.call('l2', 'GET', '/api/admin/chats')
    expect(list.statusCode, list.body).toBe(200)
    const found = list.json<AdminGroupDto[]>().find((item) => item.id === chat.id)!
    expect(found).toEqual({ id: chat.id, title: 'В списке', creatorId: ids().e1, members: 3, deletedAt: null, createdAt: expect.any(String) })
    expect(list.json<AdminGroupDto[]>().every((item) => item.title !== '')).toBe(true)
    expect(list.body).not.toContain(SECRET)
    expect(list.body).not.toContain('memberIds')
    // The direct chat of e1 and e2 is not among them.
    const direct = await testDb.db.select().from(chats).where(eq(chats.kind, 'direct'))
    for (const row of direct) expect(list.json<AdminGroupDto[]>().map((item) => item.id)).not.toContain(row.id)
    expect((await company.call('l2', 'DELETE', `/api/admin/chats/${direct[0]!.id}`)).statusCode, 'a direct chat is not deleted this way').toBe(404)
  })

  it('deletes a group without reading it, writes one entry, and the people of the group lose it', async () => {
    const chat = await group('На удаление')
    const deleted = await journaled(() => company.call('l2', 'DELETE', `/api/admin/chats/${chat.id}`))
    expect(deleted.result.statusCode, deleted.result.body).toBe(204)
    expect(deleted.written).toHaveLength(1)
    expect(deleted.written[0]).toMatchObject({
      action: 'group_deleted',
      actorId: ids().l2,
      actorName: 'L2 Тестов',
      targetKind: 'chat',
      targetId: chat.id,
      targetName: 'На удаление',
      before: { title: 'На удаление' },
      basis: 'право 8',
    })
    for (const who of ['e1', 'e2'] as const) expect((await company.call(who, 'GET', `/api/chats/${chat.id}`)).statusCode, who).toBe(404)
    // The history stays for a restore.
    expect(await testDb.db.select().from(messages).where(eq(messages.chatId, chat.id))).toHaveLength(1)

    const list = (await company.call('l2', 'GET', '/api/admin/chats')).json<AdminGroupDto[]>().find((item) => item.id === chat.id)!
    expect(list.deletedAt).not.toBeNull()
    const again = await journaled(() => company.call('l2', 'DELETE', `/api/admin/chats/${chat.id}`))
    expect(again.result.statusCode, 'already deleted').toBe(404)
    expect(again.written).toHaveLength(0)
    expect((await company.call('l2', 'DELETE', '/api/admin/chats/not-a-uuid')).statusCode).toBe(404)
    expect((await company.call('e3', 'DELETE', `/api/admin/chats/${chat.id}`)).statusCode, 'without the right').toBe(403)
  })

  it('shows the deleted ones and brings one back without the messages or the members, and writes one entry', async () => {
    const chat = await group('Вернуть')
    expect((await company.call('l2', 'DELETE', `/api/admin/chats/${chat.id}`)).statusCode).toBe(204)

    expect((await company.call('e3', 'GET', '/api/chats/deleted')).statusCode).toBe(403)
    const deletedList = await company.call('l2', 'GET', '/api/chats/deleted')
    expect(deletedList.statusCode).toBe(200)
    const shown = deletedList.json<ChatDto[]>().find((item) => item.id === chat.id)!
    expect(shown).toMatchObject({ title: 'Вернуть', memberIds: [], lastMessage: null, allowed: { restore: true, write: false, manage: false } })
    expect(deletedList.body).not.toContain(SECRET)

    expect((await company.call('e3', 'POST', `/api/chats/${chat.id}/restore`)).statusCode).toBe(403)
    const restored = await journaled(() => company.call('l2', 'POST', `/api/chats/${chat.id}/restore`))
    expect(restored.result.statusCode, restored.result.body).toBe(200)
    expect(restored.result.json<ChatDto>()).toMatchObject({ id: chat.id, memberIds: [], lastMessage: null, deletedAt: null, allowed: { write: false, manage: false, leave: false, restore: false } })
    expect(restored.result.body).not.toContain(SECRET)
    expect(restored.written).toHaveLength(1)
    expect(restored.written[0]).toMatchObject({ action: 'group_restored', targetKind: 'chat', targetId: chat.id, targetName: 'Вернуть', after: { title: 'Вернуть' }, basis: 'право 8' })

    // The group is back for its people, history and all; the one who restored it still reads nothing.
    const page = (await company.call('e2', 'GET', `/api/chats/${chat.id}/messages`)).json<MessagesPage>()
    expect(page.messages.map((message) => message.body)).toEqual([SECRET])
    expect((await company.call('l2', 'GET', `/api/chats/${chat.id}/messages`)).statusCode).toBe(404)
    const again = await journaled(() => company.call('l2', 'POST', `/api/chats/${chat.id}/restore`))
    expect(again.result.statusCode, 'not deleted any more').toBe(404)
    expect(again.written).toHaveLength(0)
  })

  it('lets a member with the right manage a group they did not make — and journals deleting it; a plain member and the creator’s own deletion are different', async () => {
    const chat = await group('Совместная', 'e1', ['e2', 'l2'])
    const url = `/api/chats/${chat.id}`
    expect((await company.call('e2', 'PATCH', url, { title: 'Не моя' })).statusCode, 'a plain member').toBe(403)
    const renamed = await journaled(() => company.call('l2', 'PATCH', url, { title: 'Переименована' }))
    expect(renamed.result.statusCode, renamed.result.body).toBe(200)
    expect(renamed.result.json<ChatDto>().allowed.manage).toBe(true)
    expect(renamed.written, 'renaming is not in the journal').toHaveLength(0)
    const deleted = await journaled(() => company.call('l2', 'DELETE', url))
    expect(deleted.result.statusCode).toBe(204)
    expect(deleted.written).toHaveLength(1)
    expect(deleted.written[0]).toMatchObject({ action: 'group_deleted', targetName: 'Переименована', basis: 'право 8' })

    // The creator deletes their own group: theirs to delete, not the journal’s business.
    const own = await group('Своя группа')
    const ownDeleted = await journaled(() => company.call('e1', 'DELETE', `/api/chats/${own.id}`))
    expect(ownDeleted.result.statusCode).toBe(204)
    expect(ownDeleted.written).toHaveLength(0)
    // The owner deletes someone else’s group in their own words.
    const other = await group('Для собственника')
    const byOwner = await journaled(() => company.call('o', 'DELETE', `/api/admin/chats/${other.id}`))
    expect(byOwner.result.statusCode).toBe(204)
    expect(byOwner.written[0]).toMatchObject({ action: 'group_deleted', basis: 'собственник' })
  })

  it('takes the power away with the right: the very next request is refused', async () => {
    await grantPerson(testDb.db, ids().l2, {})
    for (const [method, url] of [['GET', '/api/admin/chats'], ['GET', '/api/chats/deleted'], ['DELETE', `/api/admin/chats/${ids().e1}`], ['POST', `/api/chats/${ids().e1}/restore`]] as const) {
      expect((await company.call('l2', method, url)).statusCode, `${method} ${url}`).toBe(403)
    }
  })
})
