import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { AttachmentDto, MessageDto, MessagesPage, Task } from '@task-manager/shared/model'
import { eq, sql } from 'drizzle-orm'
import { afterAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../app'
import { loadConfig } from '../../config'
import { attachments, messages } from '../../db/schema'
import { text, TOMORROW, useMcp } from '../../mcp/test-helpers'
import type { Person } from '../../test/company'
import { TEST_DATABASE_URL } from '../../test/test-db'
import { linkMessageAttachments } from './message-files'

function multipart(name: string) {
  const boundary = `tm-order-${randomUUID()}`
  return {
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.7\n${name}\n%%EOF\n\r\n--${boundary}--\r\n`),
  }
}

describe.skipIf(!TEST_DATABASE_URL)('chat file selection order', { timeout: 30_000 }, () => {
  const storageDir = join(tmpdir(), `tm-message-order-${randomUUID()}`)
  const mcp = useMcp({ FILE_STORAGE_DIR: storageDir })
  const db = () => mcp.testDb.db
  afterAll(async () => {
    assert.equal(dirname(storageDir), tmpdir())
    await rm(storageDir, { recursive: true, force: true })
  })
  const call = (who: Person, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) => mcp.company.call(who, method, url, payload)
  const upload = async (chatKey: string, name: string, who: Person = 'm1'): Promise<AttachmentDto> => {
    const result = await mcp.app.inject({ method: 'POST', url: `/api/chats/${chatKey}/files`,
      cookies: { tm_session: mcp.company.tokens[who]! }, ...multipart(name) })
    expect(result.statusCode, result.body).toBe(201)
    return result.json<AttachmentDto>()
  }
  const task = async () => {
    const response = await call('m1', 'POST', '/api/tasks', { title: 'Порядок файлов', responsibleId: mcp.company.ids.e1, dueDate: TOMORROW })
    expect(response.statusCode, response.body).toBe(201)
    return response.json<Task>()
  }
  const keyFor = async (kind: string) => {
    if (kind === 'general') return 'general'
    if (kind === 'task') return (await task()).id
    const result = kind === 'group'
      ? await call('m1', 'POST', '/api/chats', { title: 'Порядок файлов', memberIds: [mcp.company.ids.e1] })
      : await call('m1', 'POST', '/api/chats/direct', { userId: mcp.company.ids.e1 })
    expect([200, 201]).toContain(result.statusCode)
    return result.json<{ id: string }>().id
  }
  const saved = async (id: string) => (await db().select().from(messages).where(eq(messages.id, id)))[0]!
  const seen = async (chatKey: string, messageId: string, who: Person = 'e1') => {
    const response = await call(who, 'GET', `/api/chats/${chatKey}/messages`)
    expect(response.statusCode, response.body).toBe(200)
    return response.json<MessagesPage>().messages.find((message) => message.id === messageId)!
  }
  const idsOf = (message: MessageDto) => message.attachments.map((file) => file.id)

  it.each(['general', 'task', 'direct', 'group'])('keeps sender order in %s chat for the recipient, reload, cold service and edits', async (kind) => {
    const chatKey = await keyFor(kind)
    // The user's selection is A,B,C; controlled HTTP upload completion is C,B,A, with real, unchanged timestamps.
    const completed: AttachmentDto[] = []
    for (const label of ['C.pdf', 'B.pdf', 'A.pdf']) {
      completed.push(await upload(chatKey, label))
      await new Promise((done) => setTimeout(done, 20))
    }
    expect(completed[0]!.createdAt < completed[1]!.createdAt && completed[1]!.createdAt < completed[2]!.createdAt).toBe(true)
    const order = completed.map((file) => file.id).reverse()
    const response = await call('m1', 'POST', `/api/chats/${chatKey}/messages`, { body: 'По порядку', attachmentIds: order })
    expect(response.statusCode, response.body).toBe(201)
    const message = response.json<MessageDto>()
    expect(idsOf(message)).toEqual(order)
    expect(message.payload).toBeNull()
    expect((await saved(message.id)).payload).toEqual({ attachment_order: order })
    expect(idsOf(await seen(chatKey, message.id))).toEqual(order)
    expect(idsOf(await seen(chatKey, message.id))).toEqual(order) // independent HTTP reload

    const cold = buildApp(loadConfig({ NODE_ENV: 'test', FILE_STORAGE_DIR: storageDir }), { db: db() })
    try {
      await cold.ready()
      const page = await cold.inject({ method: 'GET', url: `/api/chats/${chatKey}/messages`, cookies: { tm_session: mcp.company.tokens.e1! } })
      expect(page.statusCode, page.body).toBe(200)
      expect(idsOf(page.json<MessagesPage>().messages.find((row) => row.id === message.id)!)).toEqual(order)
    } finally { await cold.close() }

    const edited = await call('m1', 'PATCH', `/api/messages/${message.id}`, { body: 'Текст изменён' })
    expect(edited.statusCode, edited.body).toBe(200)
    expect(idsOf(edited.json<MessageDto>())).toEqual(order)
    expect(edited.json<MessageDto>().payload).toBeNull()
    expect((await saved(message.id)).payload).toEqual({ attachment_order: order })
    const stored = await db().select().from(attachments).where(eq(attachments.messageId, message.id))
    for (const file of completed) expect(stored.find((row) => row.id === file.id)!.createdAt.toISOString()).toBe(file.createdAt)

    if (kind === 'task') {
      const changed = await mcp.tool('m1', 'edit_comment', { comment_id: message.id, text: 'Правка через MCP' })
      expect(changed.isError, text(changed)).toBeUndefined()
      const comments = await mcp.tool('e1', 'list_comments', { task_id: chatKey })
      expect(comments.isError, text(comments)).toBeUndefined()
      const card = await mcp.tool('e1', 'get_task', { task_id: chatKey })
      expect(card.isError, text(card)).toBeUndefined()
      expect(idsOf(await seen(chatKey, message.id))).toEqual(order)
      expect((await saved(message.id)).payload).toEqual({ attachment_order: order })
    }
  })

  it('deduplicates ids in first selection order and keeps old messages in createdAt/id order', async () => {
    const b = await upload('general', 'B.pdf')
    const a = await upload('general', 'A.pdf')
    const response = await call('m1', 'POST', '/api/chats/general/messages', { body: '', attachmentIds: [a.id, b.id, a.id] })
    expect(response.statusCode, response.body).toBe(201)
    const message = response.json<MessageDto>()
    expect(idsOf(message)).toEqual([a.id, b.id])
    expect((await saved(message.id)).payload).toEqual({ attachment_order: [a.id, b.id] })
    // A legacy message has no saved order; timestamps are not changed to emulate it.
    await db().update(messages).set({ payload: null }).where(eq(messages.id, message.id))
    const fallback = [a, b].sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id)).map((file) => file.id)
    expect(idsOf(await seen('general', message.id))).toEqual(fallback)
  })

  it('merges other internal payload fields and preserves system poll/top-five payloads', async () => {
    const top = { from: '2026-11-02', to: '2026-11-06', rows: [{ userId: mcp.company.ids.e1, place: 1, points: 10 }] }
    const poll = { pollId: randomUUID(), weekFrom: '2026-11-02' }
    const systems = await db().insert(messages).values([
      { kind: 'top_five', authorId: null, body: 'Пятёрка', payload: top },
      { kind: 'colleague_poll', authorId: null, body: 'Опрос', payload: poll },
    ]).returning()
    const file = await upload('general', 'A.pdf')
    const [ordinary] = await db().insert(messages).values({ authorId: mcp.company.ids.m1, body: 'Файлы', payload: { retained: 'yes' } }).returning()
    await db().transaction((tx) => linkMessageAttachments(tx, { actorId: mcp.company.ids.m1, chatKey: 'general', messageId: ordinary!.id, attachmentIds: [file.id] }))
    expect((await saved(ordinary!.id)).payload).toEqual({ retained: 'yes', attachment_order: [file.id] })
    expect((await seen('general', ordinary!.id)).payload).toBeNull()
    expect((await seen('general', systems[0]!.id)).payload).toEqual(top)
    expect((await seen('general', systems[1]!.id)).payload).toEqual(poll)
    expect((await saved(systems[0]!.id)).payload).toEqual(top)
    expect((await saved(systems[1]!.id)).payload).toEqual(poll)
  })

  it('keeps foreign/other-chat/already-sent files forbidden and leaves failed sends unlinked', async () => {
    const foreign = await upload('general', 'Чужой.pdf', 'e1')
    const elsewhere = await upload((await task()).id, 'Другой-чат.pdf')
    const before = (await db().select({ id: messages.id }).from(messages)).length
    for (const id of [foreign.id, elsewhere.id, randomUUID()]) {
      expect((await call('m1', 'POST', '/api/chats/general/messages', { body: 'Не отправлять', attachmentIds: [id] })).statusCode).toBe(400)
    }
    expect((await db().select({ id: messages.id }).from(messages)).length).toBe(before)
    expect((await db().select().from(attachments).where(eq(attachments.id, elsewhere.id)))[0]!.messageId).toBeNull()
    const mine = await upload('general', 'Мой.pdf')
    expect((await call('m1', 'POST', '/api/chats/general/messages', { body: '', attachmentIds: [mine.id] })).statusCode).toBe(201)
    expect((await call('m1', 'POST', '/api/chats/general/messages', { body: '', attachmentIds: [mine.id] })).statusCode).toBe(400)
  })

  it('rolls the new message and links back if saving order fails in Postgres', async () => {
    const file = await upload('general', 'Откат.pdf')
    const before = (await db().select({ id: messages.id }).from(messages)).length
    await db().execute(sql`create function reject_test_attachment_order() returns trigger language plpgsql as $$
      begin raise exception 'test attachment order failure'; end; $$`)
    await db().execute(sql`create trigger reject_test_attachment_order before update on messages
      for each row when (new.payload ? 'attachment_order') execute function reject_test_attachment_order()`)
    try {
      expect((await call('m1', 'POST', '/api/chats/general/messages', { body: 'Откат', attachmentIds: [file.id] })).statusCode).toBe(500)
    } finally {
      await db().execute(sql`drop trigger reject_test_attachment_order on messages`)
      await db().execute(sql`drop function reject_test_attachment_order()`)
    }
    expect((await db().select({ id: messages.id }).from(messages)).length).toBe(before)
    expect((await db().select().from(attachments).where(eq(attachments.id, file.id)))[0]!.messageId).toBeNull()
  })
})
