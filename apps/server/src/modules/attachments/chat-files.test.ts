import { randomBytes } from 'node:crypto'
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AttachmentDto, MessageDto, Task } from '@task-manager/shared/model'
import { eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import sharp from 'sharp'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../app'
import { hashToken } from '../../auth'
import { loadConfig } from '../../config'
import { attachments, sessions, users } from '../../db/schema'
import { LocalStorage } from '../../storage/local'
import { jpegImage } from '../../test/images'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { sweepUnsentChatFiles, UNSENT_FILE_TTL_HOURS } from './message-files'

type Who = 'alpha' | 'beta' | 'delta'
type Method = 'GET' | 'POST' | 'DELETE'

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(64)])
const PDF = Buffer.from('%PDF-1.7\n1 0 obj << >> endobj\n%%EOF\n')

function multipart(name: string, type: string, content: Buffer) {
  const boundary = `----tm${randomBytes(8).toString('hex')}`
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`),
    content,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ])
  return { payload, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } }
}

describe.skipIf(!TEST_DATABASE_URL)('chat files', { timeout: 30_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  let storageDir: string
  const ids = {} as Record<Who, string>
  const tokens = {} as Record<Who, string>

  beforeAll(async () => {
    storageDir = await mkdtemp(join(tmpdir(), 'tm-chat-files-test-'))
    testDb = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test', FILE_STORAGE_DIR: storageDir }), { db: testDb.db })
    await app.ready()
    for (const who of ['alpha', 'beta', 'delta'] as Who[]) {
      const [user] = await testDb.db
        .insert(users)
        .values({ login: who, firstName: who, lastName: 'Тестов', role: 'member', passwordHash: 'x' })
        .returning()
      const token = randomBytes(32).toString('base64url')
      await testDb.db
        .insert(sessions)
        .values({ userId: user!.id, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 86_400_000) })
      ids[who] = user!.id
      tokens[who] = token
    }
  }, 60_000)

  afterAll(async () => {
    await app?.close()
    testDb?.pool.on('error', () => {})
    await testDb?.drop()
    if (storageDir) await rm(storageDir, { recursive: true, force: true })
  }, 60_000)

  const call = (who: Who, method: Method, url: string, payload?: object) =>
    app.inject({ method, url, payload, cookies: { tm_session: tokens[who] } })
  const upload = (who: Who, chatKey: string, name = 'фото.png', type = 'image/png', content: Buffer = PNG) =>
    app.inject({ method: 'POST', url: `/api/chats/${chatKey}/files`, cookies: { tm_session: tokens[who] }, ...multipart(name, type, content) })
  const send = (who: Who, chatKey: string, body: string, attachmentIds?: string[]) =>
    call(who, 'POST', `/api/chats/${chatKey}/messages`, { body, attachmentIds })

  const present = (path: string) => stat(path).then(() => true, () => false)
  /** Where the file and its preview lie in the storage folder. */
  async function paths(file: AttachmentDto): Promise<{ original: string; copy: string }> {
    const [row] = await testDb.db.select().from(attachments).where(eq(attachments.id, file.id))
    return { original: join(storageDir, row!.storageKey), copy: join(storageDir, `${row!.storageKey}-w320`) }
  }
  const picture = async (who: Who, chatKey: string) => uploaded(who, chatKey, 'фото.jpg', 'image/jpeg', await jpegImage(900, 600))

  async function uploaded(who: Who, chatKey: string, ...rest: [string?, string?, Buffer?]): Promise<AttachmentDto> {
    const response = await upload(who, chatKey, ...rest)
    expect(response.statusCode, response.body).toBe(201)
    return response.json<AttachmentDto>()
  }

  async function newTask(): Promise<Task> {
    // alpha creates and is responsible for himself; beta is a stranger to it unless it is public.
    const response = await call('alpha', 'POST', '/api/tasks', { title: 'Задача', dueDate: '2026-11-20', responsibleId: ids.alpha })
    expect(response.statusCode, response.body).toBe(201)
    return response.json<Task>()
  }

  // Finds out which of beta/delta cannot see a fresh private task (visibility depends on the org).
  async function privateTaskFor(): Promise<{ task: Task; stranger: Who }> {
    const task = await newTask()
    for (const stranger of ['delta', 'beta'] as Who[]) {
      if ((await call(stranger, 'GET', `/api/tasks/${task.id}`)).statusCode === 404) return { task, stranger }
    }
    throw new Error('no stranger without access to the task')
  }

  describe.each(['general', 'task'])('%s chat', (kind) => {
    let chatKey: string
    let outsider: Who | null = null
    beforeAll(async () => {
      if (kind === 'general') chatKey = 'general'
      else {
        const found = await privateTaskFor()
        chatKey = found.task.id
        outsider = found.stranger
      }
    })

    it('uploads, sends with text and shows the files on the message', async () => {
      const a = await uploaded('alpha', chatKey)
      expect(a).toMatchObject({ taskId: null, messageId: null, fileName: 'фото.png', mime: 'image/png', uploadedBy: ids.alpha })
      const [row] = await testDb.db.select().from(attachments).where(eq(attachments.id, a.id))
      expect(row!.chatKey).toBe(chatKey)
      expect(row!.storageKey).toMatch(new RegExp(`^chats/${chatKey}/[0-9a-f-]{36}$`))
      const b = await uploaded('alpha', chatKey, 'акт.pdf', 'application/pdf', PDF)

      const sent = await send('alpha', chatKey, 'вот файлы', [a.id, b.id])
      expect(sent.statusCode, sent.body).toBe(201)
      const message = sent.json<MessageDto>()
      expect(message.attachments.map((f) => f.id)).toEqual([a.id, b.id])
      expect(message.attachments[0]!.messageId).toBe(message.id)

      const page = await call('alpha', 'GET', `/api/chats/${chatKey}/messages`)
      expect(page.json<{ messages: MessageDto[] }>().messages.find((m) => m.id === message.id)!.attachments).toHaveLength(2)
      const download = await call('alpha', 'GET', a.url)
      expect(download.statusCode).toBe(200)
      expect(download.rawPayload.equals(PNG)).toBe(true)
    })

    it('sends files without text', async () => {
      const a = await uploaded('alpha', chatKey)
      const sent = await send('alpha', chatKey, '', [a.id])
      expect(sent.statusCode, sent.body).toBe(201)
      expect(sent.json<MessageDto>()).toMatchObject({ body: '' })
    })

    it('refuses foreign, other-chat, already sent and too many files', async () => {
      const mine = await uploaded('alpha', chatKey)
      const otherChat = kind === 'general' ? (await newTask()).id : 'general'
      const elsewhere = await uploaded('alpha', otherChat)

      const foreign = await send('beta', chatKey, 'x', [mine.id])
      expect([400, 404]).toContain(foreign.statusCode)
      expect((await send('alpha', chatKey, 'x', [elsewhere.id])).statusCode).toBe(400)
      expect((await send('alpha', chatKey, 'x', ['00000000-0000-4000-8000-000000000000'])).statusCode).toBe(400)

      const ok = await send('alpha', chatKey, 'x', [mine.id, mine.id])
      expect(ok.statusCode, ok.body).toBe(201)
      expect(ok.json<MessageDto>().attachments).toHaveLength(1)
      const again = await send('alpha', chatKey, 'y', [mine.id])
      expect(again.statusCode).toBe(400)
      expect(again.json<{ message: string }>().message).toBe('Файл не найден или уже отправлен')

      const many: string[] = []
      for (let i = 0; i < 11; i++) many.push((await uploaded('alpha', chatKey)).id)
      expect((await send('alpha', chatKey, 'z', many)).statusCode).toBe(400)
      // The failed sends left the files unsent and reusable.
      expect((await send('alpha', chatKey, 'z', many.slice(0, 10))).statusCode).toBe(201)
    })

    it('opens an unsent file only for its uploader, and lets only him cancel it', async () => {
      const a = await uploaded('alpha', chatKey)
      expect((await call('alpha', 'GET', a.url)).statusCode).toBe(200)
      expect((await call('beta', 'GET', a.url)).statusCode).toBe(404)
      expect((await call('beta', 'DELETE', a.url)).statusCode).toBe(404)
      expect((await call('alpha', 'DELETE', a.url)).statusCode).toBe(204)
      expect((await call('alpha', 'GET', a.url)).statusCode).toBe(404)
      const [row] = await testDb.db.select().from(attachments).where(eq(attachments.id, a.id))
      expect(row).toBeUndefined()
    })

    it('keeps a sent file from being deleted on its own and hides it with a deleted message', async () => {
      const a = await uploaded('alpha', chatKey)
      const message = (await send('alpha', chatKey, 'с файлом', [a.id])).json<MessageDto>()
      expect((await call('alpha', 'DELETE', a.url)).statusCode).toBe(403)
      if (kind === 'general') expect((await call('delta', 'GET', a.url)).statusCode).toBe(200)
      expect((await call('alpha', 'DELETE', `/api/messages/${message.id}`)).statusCode).toBe(204)
      expect((await call('alpha', 'GET', a.url)).statusCode).toBe(404)
    })

    it('previews a picture for whoever may open it: its uploader while unsent, the chat once sent', async () => {
      const file = await picture('alpha', chatKey)
      expect(file.previewUrl).toBe(`${file.url}/preview`)
      const own = await call('alpha', 'GET', file.previewUrl!)
      expect(own.statusCode, own.body).toBe(200)
      expect(own.headers['content-type']).toBe('image/webp')
      expect(await sharp(own.rawPayload).metadata()).toMatchObject({ format: 'webp', width: 320, height: 213 })
      // Unsent, the file is its uploader's alone, and so is its preview, also once the preview exists.
      expect((await call('beta', 'GET', file.previewUrl!)).statusCode).toBe(404)

      const message = (await send('alpha', chatKey, 'вот фото', [file.id])).json<MessageDto>()
      expect(message.attachments).toEqual([expect.objectContaining({ id: file.id, previewUrl: file.previewUrl })])
      const page = await call('alpha', 'GET', `/api/chats/${chatKey}/messages`)
      expect(page.json<{ messages: MessageDto[] }>().messages.find((m) => m.id === message.id)!.attachments[0]!.previewUrl).toBe(file.previewUrl)
      if (kind === 'general') expect((await call('delta', 'GET', file.previewUrl!)).statusCode).toBe(200)
      else expect((await call(outsider!, 'GET', file.previewUrl!)).statusCode).toBe(404)

      // A deleted message hides its files, and their previews with them.
      expect((await call('alpha', 'DELETE', `/api/messages/${message.id}`)).statusCode).toBe(204)
      expect((await call('alpha', 'GET', file.previewUrl!)).statusCode).toBe(404)
    })

    it('removes the preview of an unsent picture together with it when it is cancelled', async () => {
      const file = await picture('alpha', chatKey)
      const { original, copy } = await paths(file)
      expect((await call('alpha', 'GET', file.previewUrl!)).statusCode).toBe(200)
      expect([await present(original), await present(copy)]).toEqual([true, true])
      expect((await call('beta', 'DELETE', file.url)).statusCode).toBe(404)
      expect([await present(original), await present(copy)]).toEqual([true, true])
      expect((await call('alpha', 'DELETE', file.url)).statusCode).toBe(204)
      expect([await present(original), await present(copy)]).toEqual([false, false])
    })

    if (kind === 'task') {
      it('hides an invisible task: upload and download are 404', async () => {
        const hidden = outsider!
        expect((await upload(hidden, chatKey)).statusCode).toBe(404)
        const a = await uploaded('alpha', chatKey)
        await send('alpha', chatKey, 'секрет', [a.id])
        expect((await call(hidden, 'GET', a.url)).statusCode).toBe(404)
        expect((await call(hidden, 'GET', `${a.url}/preview`)).statusCode).toBe(404)
      })

      it('refuses uploads (403) to a finished task but keeps its files readable', async () => {
        const task = await newTask()
        const a = await uploaded('alpha', task.id)
        await send('alpha', task.id, 'до конца', [a.id])
        const done = await call('alpha', 'POST', `/api/tasks/${task.id}/transition`, { to: 'done' })
        expect(done.statusCode, done.body).toBe(200)
        expect((await upload('alpha', task.id)).statusCode).toBe(403)
        expect((await call('alpha', 'GET', a.url)).statusCode).toBe(200)
      })
    } else {
      it('lets any colleague open a sent file of the general chat', async () => {
        const a = await uploaded('alpha', 'general')
        await send('alpha', 'general', 'всем', [a.id])
        expect((await call('beta', 'GET', a.url)).statusCode).toBe(200)
      })
    }
  })

  it('keeps a group file to its members: a removed member loses it, a closed group takes no uploads', async () => {
    const created = await call('alpha', 'POST', '/api/chats', { title: 'Склад', memberIds: [ids.beta] })
    expect(created.statusCode, created.body).toBe(201)
    const groupId = created.json<{ id: string }>().id
    expect((await upload('delta', groupId)).statusCode).toBe(404)

    const a = await uploaded('beta', groupId)
    const sent = await send('beta', groupId, '', [a.id])
    expect(sent.statusCode, sent.body).toBe(201)
    expect(sent.json<MessageDto>().attachments.map((file) => file.id)).toEqual([a.id])
    expect((await call('alpha', 'GET', a.url)).statusCode).toBe(200)
    expect((await call('delta', 'GET', a.url)).statusCode).toBe(404)

    expect((await call('alpha', 'DELETE', `/api/chats/${groupId}/members/${ids.beta}`)).statusCode).toBe(204)
    expect((await call('beta', 'GET', a.url)).statusCode).toBe(404)

    expect((await call('alpha', 'POST', `/api/chats/${groupId}/close`)).statusCode).toBe(200)
    expect((await upload('alpha', groupId)).statusCode).toBe(403)
    expect((await call('alpha', 'GET', a.url)).statusCode).toBe(200)
  })

  it('keeps the preview of a group picture to the group, as the picture itself', async () => {
    const group = (await call('alpha', 'POST', '/api/chats', { title: 'Фото', memberIds: [ids.beta] })).json<{ id: string }>().id
    const file = await picture('beta', group)
    expect((await send('beta', group, '', [file.id])).statusCode).toBe(201)
    expect((await call('alpha', 'GET', file.previewUrl!)).statusCode).toBe(200)
    expect((await call('delta', 'GET', file.previewUrl!)).statusCode).toBe(404)
    expect((await call('delta', 'GET', file.url)).statusCode).toBe(404)

    expect((await call('alpha', 'DELETE', `/api/chats/${group}/members/${ids.beta}`)).statusCode).toBe(204)
    expect((await call('beta', 'GET', file.previewUrl!)).statusCode).toBe(404)
    // A deleted group is gone for everyone, its pictures' previews included (the files stay in the storage for a restore).
    expect((await call('alpha', 'DELETE', `/api/chats/${group}`)).statusCode).toBe(204)
    expect((await call('alpha', 'GET', file.previewUrl!)).statusCode).toBe(404)
  })

  it('rejects an unknown chat with 404 before reading the body', async () => {
    expect((await upload('alpha', 'nope')).statusCode).toBe(404)
    expect((await upload('alpha', '00000000-0000-4000-8000-000000000000')).statusCode).toBe(404)
  })

  it('sweeps old unsent files (row and object) and leaves sent and fresh ones', async () => {
    const storage = new LocalStorage(storageDir)
    const old = await uploaded('alpha', 'general')
    const fresh = await uploaded('alpha', 'general')
    const sentOld = await uploaded('alpha', 'general')
    expect((await send('alpha', 'general', 'отправлен', [sentOld.id])).statusCode).toBe(201)
    const longAgo = new Date(Date.now() - (UNSENT_FILE_TTL_HOURS + 1) * 3_600_000)
    for (const file of [old, sentOld]) {
      await testDb.db.update(attachments).set({ createdAt: longAgo }).where(eq(attachments.id, file.id))
    }
    const [oldRow] = await testDb.db.select().from(attachments).where(eq(attachments.id, old.id))

    const removed = await sweepUnsentChatFiles(testDb.db, storage, new Date())
    expect(removed).toBeGreaterThanOrEqual(1)
    const left = await testDb.db.select({ id: attachments.id }).from(attachments)
    const leftIds = left.map((r) => r.id)
    expect(leftIds).not.toContain(old.id)
    expect(leftIds).toContain(fresh.id)
    expect(leftIds).toContain(sentOld.id)
    const files = await readdir(join(storageDir, 'chats', 'general'))
    expect(files).not.toContain(oldRow!.storageKey.split('/').pop())
    expect(await sweepUnsentChatFiles(testDb.db, storage, new Date())).toBe(0)
  })

  it('sweeps the preview of an old unsent picture with it, and keeps the preview of a sent one', async () => {
    const storage = new LocalStorage(storageDir)
    const old = await picture('alpha', 'general')
    const sent = await picture('alpha', 'general')
    expect((await send('alpha', 'general', 'отправлено', [sent.id])).statusCode).toBe(201)
    for (const file of [old, sent]) expect((await call('alpha', 'GET', file.previewUrl!)).statusCode).toBe(200)
    const [oldPaths, sentPaths] = [await paths(old), await paths(sent)]
    const longAgo = new Date(Date.now() - (UNSENT_FILE_TTL_HOURS + 1) * 3_600_000)
    for (const file of [old, sent]) await testDb.db.update(attachments).set({ createdAt: longAgo }).where(eq(attachments.id, file.id))

    expect(await sweepUnsentChatFiles(testDb.db, storage, new Date())).toBeGreaterThanOrEqual(1)
    expect([await present(oldPaths.original), await present(oldPaths.copy)]).toEqual([false, false])
    expect([await present(sentPaths.original), await present(sentPaths.copy)]).toEqual([true, true])
  })
})
