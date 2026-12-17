import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { ATTACHMENT_MAX_BYTES, type AttachmentDto, type Task, type TaskDetailsDto } from '@task-manager/shared/model'
import { and, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import sharp from 'sharp'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../app'
import { hashToken } from '../../auth'
import { loadConfig } from '../../config'
import { attachments, messages, sessions, taskEvents, users } from '../../db/schema'
import { LocalStorage } from '../../storage/local'
import { animatedGif, jpegImage, pngImage, webpImage } from '../../test/images'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { PreviewMaker } from './preview'

type Who = 'owner' | 'alpha' | 'beta' | 'gamma' | 'delta'
type Method = 'GET' | 'POST' | 'DELETE'

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(64)])
const PDF = Buffer.from('%PDF-1.7\n1 0 obj << >> endobj\n%%EOF\n')
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
const HTML = Buffer.from('<!doctype html><script>alert(document.cookie)</script>')

interface FilePart {
  field?: string
  name: string
  type: string
  content: Buffer
}

/** A multipart/form-data body built by hand, as a browser would send it (UTF-8 file names). */
function multipart(parts: FilePart[]) {
  const boundary = `----tm${randomBytes(8).toString('hex')}`
  const chunks: Buffer[] = []
  for (const part of parts) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${part.field ?? 'file'}"; filename="${part.name}"\r\n` +
          `Content-Type: ${part.type}\r\n\r\n`,
      ),
      part.content,
      Buffer.from('\r\n'),
    )
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`))
  return { payload: Buffer.concat(chunks), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } }
}

describe.skipIf(!TEST_DATABASE_URL)('attachments API', { timeout: 30_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  let storageDir: string
  const ids = {} as Record<Who, string>
  const tokens = {} as Record<Who, string>

  beforeAll(async () => {
    storageDir = await mkdtemp(join(tmpdir(), 'tm-files-test-'))
    testDb = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test', FILE_STORAGE_DIR: storageDir }), { db: testDb.db })
    await app.ready()
    const people: [Who, 'owner' | 'member'][] = [
      ['owner', 'owner'],
      ['alpha', 'member'],
      ['beta', 'member'],
      ['gamma', 'member'],
      ['delta', 'member'],
    ]
    for (const [who, role] of people) {
      const [user] = await testDb.db
        .insert(users)
        .values({ login: who, firstName: who, lastName: 'Тестов', role, isAdmin: role === 'owner', passwordHash: 'x' })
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

  const cookies = (who: Who | null): Record<string, string> => (who ? { tm_session: tokens[who] } : {})
  const call = (who: Who | null, method: Method, url: string, payload?: object) =>
    app.inject({ method, url, payload, cookies: cookies(who) })
  const upload = (who: Who | null, taskId: string, ...parts: FilePart[]) =>
    app.inject({ method: 'POST', url: `/api/tasks/${taskId}/attachments`, cookies: cookies(who), ...multipart(parts) })

  async function uploaded(who: Who, taskId: string, part: FilePart): Promise<AttachmentDto> {
    const response = await upload(who, taskId, part)
    expect(response.statusCode, response.body).toBe(201)
    return response.json<AttachmentDto>()
  }

  async function create(who: Who, body: Record<string, unknown>): Promise<Task> {
    const response = await call(who, 'POST', '/api/tasks', { title: 'Задача', dueDate: '2026-11-20', ...body })
    expect(response.statusCode, response.body).toBe(201)
    return response.json<Task>()
  }

  const list = async (who: Who, taskId: string) => {
    const response = await call(who, 'GET', `/api/tasks/${taskId}/attachments`)
    expect(response.statusCode, response.body).toBe(200)
    return response.json<AttachmentDto[]>()
  }

  const storedFiles = async (taskId: string) => readdir(join(storageDir, 'tasks', taskId)).catch(() => [] as string[])
  // Other test files upload in parallel and share tmpdir: only a spool file that outlives a pause is a leftover.
  const spoolNow = async () => (await readdir(tmpdir())).filter((name) => name.startsWith('tm-upload-'))
  const spoolLeftovers = async () => {
    const before = await spoolNow()
    await new Promise((resolve) => setTimeout(resolve, 400))
    const after = new Set(await spoolNow())
    return before.filter((name) => after.has(name))
  }

  // alpha sets, beta is responsible, gamma helps; delta is a stranger.
  let task: Task
  beforeAll(async () => {
    task = await create('alpha', { responsibleId: ids.beta, coexecutorIds: [ids.gamma] })
  })

  it('uploads a file, stores it under a server key and lists it newest first', async () => {
    const first = await uploaded('gamma', task.id, { name: 'фото склада.png', type: 'image/png', content: PNG })
    expect(first).toMatchObject({
      taskId: task.id,
      messageId: null,
      fileName: 'фото склада.png',
      sizeBytes: PNG.length,
      mime: 'image/png',
      uploadedBy: ids.gamma,
      url: `/api/attachments/${first.id}`,
    })
    const [row] = await testDb.db.select().from(attachments).where(eq(attachments.id, first.id))
    expect(row!.storageKey).toMatch(new RegExp(`^tasks/${task.id}/[0-9a-f-]{36}$`))
    expect(await storedFiles(task.id)).toHaveLength(1)

    const second = await uploaded('alpha', task.id, { name: 'акт.pdf', type: 'application/pdf', content: PDF })
    const seen = await list('beta', task.id)
    expect(seen.map((a) => a.id)).toEqual([second.id, first.id])
    expect(await list('owner', task.id)).toHaveLength(2)
    expect(await spoolLeftovers()).toEqual([])

    // The history gets a line for each file (nobody is notified); an upload from the app has no assistant, so no `via`.
    const events = await testDb.db
      .select()
      .from(taskEvents)
      .where(and(eq(taskEvents.taskId, task.id), eq(taskEvents.type, 'attachment_added')))
    const byFile = (id: string) => events.find((event) => event.payload.attachmentId === id)
    expect(byFile(first.id)).toMatchObject({ actorId: ids.gamma, payload: { attachmentId: first.id, fileName: 'фото склада.png', sizeBytes: PNG.length } })
    expect(byFile(first.id)!.payload).not.toHaveProperty('via')
    expect(byFile(second.id)).toMatchObject({ actorId: ids.alpha })
  })

  it('serves previewable types inline and the rest as downloads, never sniffed', async () => {
    const png = await uploaded('beta', task.id, { name: 'схема.png', type: 'image/png', content: PNG })
    const pdf = await uploaded('beta', task.id, { name: 'договор.pdf', type: 'application/octet-stream', content: PDF })
    const svg = await uploaded('beta', task.id, { name: 'logo.svg', type: 'image/svg+xml', content: SVG })
    const html = await uploaded('beta', task.id, { name: 'page.html', type: 'text/html', content: HTML })
    // An HTML page claiming to be an image is stored as an opaque binary.
    const fake = await uploaded('beta', task.id, { name: 'cat.png', type: 'image/png', content: HTML })
    expect(pdf.mime).toBe('application/pdf')
    expect(fake.mime).toBe('application/octet-stream')

    const download = (a: AttachmentDto) => call('gamma', 'GET', a.url)

    const pngResponse = await download(png)
    expect(pngResponse.statusCode).toBe(200)
    expect(pngResponse.rawPayload.equals(PNG)).toBe(true)
    expect(pngResponse.headers).toMatchObject({
      'content-type': 'image/png',
      'content-length': String(PNG.length),
      'x-content-type-options': 'nosniff',
      // The browser keeps the file but asks before showing it again (the answer is a 304): see 'tells a browser...' below.
      'cache-control': 'private, no-cache',
      etag: `"${png.id}-${PNG.length}"`,
    })
    expect(pngResponse.headers['content-disposition']).toBe(
      `inline; filename="_____.png"; filename*=UTF-8''${encodeURIComponent('схема.png')}`,
    )
    // Previews keep the app-wide policy; only downloads get the sandbox.
    expect(pngResponse.headers['content-security-policy'] ?? '').not.toContain('sandbox')

    const pdfResponse = await download(pdf)
    expect(pdfResponse.headers['content-type']).toBe('application/pdf')
    expect(pdfResponse.headers['content-disposition']).toMatch(/^inline;/)

    for (const [a, type] of [
      [svg, 'image/svg+xml'],
      [html, 'text/html'],
      [fake, 'application/octet-stream'],
    ] as const) {
      const response = await download(a)
      expect(response.statusCode).toBe(200)
      expect(response.headers['content-type']).toContain(type)
      expect(response.headers['content-disposition']).toMatch(/^attachment; filename="[^"]+"; filename\*=UTF-8''/)
      expect(response.headers['x-content-type-options']).toBe('nosniff')
      expect(response.headers['content-security-policy']).toContain('sandbox')
    }
  })

  it('cleans file names for display', async () => {
    const odd = await uploaded('beta', task.id, { name: '..\\..\\секрет‮gnp.exe', type: 'application/x-msdownload', content: PDF })
    expect(odd.fileName).toBe('секретgnp.exe')
    const long = await uploaded('beta', task.id, { name: `${'я'.repeat(300)}.docx`, type: 'application/msword', content: HTML })
    expect(Array.from(long.fileName)).toHaveLength(200)
    expect(long.fileName.endsWith('.docx')).toBe(true)
  })

  it('rejects files over 25 MB with 413 and keeps nothing', async () => {
    const before = (await list('alpha', task.id)).length
    const filesBefore = (await storedFiles(task.id)).length
    const response = await upload('alpha', task.id, {
      name: 'big.bin',
      type: 'application/octet-stream',
      content: Buffer.alloc(ATTACHMENT_MAX_BYTES + 1),
    })
    expect(response.statusCode).toBe(413)
    expect(response.json()).toMatchObject({ error: 'validation', message: 'Файл больше 25 МБ' })
    expect(await list('alpha', task.id)).toHaveLength(before)
    expect(await storedFiles(task.id)).toHaveLength(filesBefore)
    expect(await spoolLeftovers()).toEqual([])

    const exact = await upload('alpha', task.id, {
      name: 'ровно.bin',
      type: 'application/octet-stream',
      content: Buffer.alloc(ATTACHMENT_MAX_BYTES, 1),
    })
    expect(exact.statusCode, exact.body).toBe(201)
  })

  it('refuses bodies without a file', async () => {
    const wrongField = await upload('alpha', task.id, { field: 'doc', name: 'a.pdf', type: 'application/pdf', content: PDF })
    expect(wrongField.statusCode).toBe(400)
    const empty = await upload('alpha', task.id, { name: 'пусто.txt', type: 'text/plain', content: Buffer.alloc(0) })
    expect(empty.statusCode).toBe(400)
    const json = await call('alpha', 'POST', `/api/tasks/${task.id}/attachments`, { file: 'x' })
    expect(json.statusCode).toBe(400)
    expect(json.json()).toMatchObject({ error: 'validation' })
  })

  it('answers 404 to people who cannot see the task, 401 without a session', async () => {
    const [a] = await list('alpha', task.id)
    for (const response of [
      await call('delta', 'GET', `/api/tasks/${task.id}/attachments`),
      await upload('delta', task.id, { name: 'x.pdf', type: 'application/pdf', content: PDF }),
      await call('delta', 'GET', a!.url),
      await call('delta', 'DELETE', a!.url),
      await call('alpha', 'GET', '/api/attachments/not-a-uuid'),
      await call('alpha', 'GET', `/api/attachments/${task.id}`),
      await call('alpha', 'GET', '/api/tasks/not-a-uuid/attachments'),
    ]) {
      expect(response.statusCode, response.body).toBe(404)
      expect(response.json()).toMatchObject({ error: 'not_found' })
    }
    expect((await call(null, 'GET', a!.url)).statusCode).toBe(401)
    expect((await upload(null, task.id, { name: 'x.pdf', type: 'application/pdf', content: PDF })).statusCode).toBe(401)
  })

  it('lets subtask participants see the parent task files', async () => {
    const sub = await create('beta', { responsibleId: ids.delta, parentId: task.id })
    const [a] = await list('delta', task.id)
    expect((await call('delta', 'GET', a!.url)).statusCode).toBe(200)
    await uploaded('delta', sub.id, { name: 'отчёт.pdf', type: 'application/pdf', content: PDF })
  })

  it('lets the uploader, the task author and the owner delete files', async () => {
    const t = await create('alpha', { responsibleId: ids.beta, coexecutorIds: [ids.gamma] })
    const byGamma = await uploaded('gamma', t.id, { name: '1.pdf', type: 'application/pdf', content: PDF })
    const byBeta = await uploaded('beta', t.id, { name: '2.pdf', type: 'application/pdf', content: PDF })
    const byBeta2 = await uploaded('beta', t.id, { name: '3.pdf', type: 'application/pdf', content: PDF })
    const byGamma2 = await uploaded('gamma', t.id, { name: '4.pdf', type: 'application/pdf', content: PDF })
    expect(await storedFiles(t.id)).toHaveLength(4)

    // The responsible is neither uploader nor author.
    const denied = await call('beta', 'DELETE', byGamma.url)
    expect(denied.statusCode).toBe(403)
    expect(denied.json()).toMatchObject({ error: 'forbidden' })

    expect((await call('gamma', 'DELETE', byGamma.url)).statusCode).toBe(204)
    expect((await call('alpha', 'DELETE', byBeta.url)).statusCode).toBe(204)
    expect((await call('owner', 'DELETE', byBeta2.url)).statusCode).toBe(204)
    expect((await call('gamma', 'DELETE', byGamma.url)).statusCode).toBe(404)
    expect((await list('alpha', t.id)).map((a) => a.id)).toEqual([byGamma2.id])
    expect(await storedFiles(t.id)).toHaveLength(1)

    // A missing object: download is a 404, deleting the row still works.
    await rm(join(storageDir, 'tasks', t.id), { recursive: true, force: true })
    expect((await call('alpha', 'GET', byGamma2.url)).statusCode).toBe(404)
    expect((await call('gamma', 'DELETE', byGamma2.url)).statusCode).toBe(204)
  })

  it('needs the document to complete a task, then freezes files once it is done', async () => {
    const t = await create('alpha', { responsibleId: ids.beta, requiresDocument: true })
    expect((await call('beta', 'POST', `/api/tasks/${t.id}/transition`, { to: 'in_progress' })).statusCode).toBe(200)

    const early = await call('beta', 'POST', `/api/tasks/${t.id}/transition`, { to: 'done' })
    expect(early.statusCode).toBe(400)
    expect(early.json()).toMatchObject({ error: 'document_required' })

    const doc = await uploaded('beta', t.id, { name: 'акт выполненных работ.pdf', type: 'application/pdf', content: PDF })
    const submitted = await call('beta', 'POST', `/api/tasks/${t.id}/transition`, { to: 'done' })
    expect(submitted.statusCode, submitted.body).toBe(200)
    expect(submitted.json<Task>()).toMatchObject({ status: 'review', attachmentCount: 1 })
    const details = await call('alpha', 'GET', `/api/tasks/${t.id}`)
    expect(details.statusCode, details.body).toBe(200)
    const submission = details.json<TaskDetailsDto>().currentSubmission
    expect(submission).toBeTruthy()
    const done = await call('alpha', 'POST', `/api/tasks/${t.id}/review`, { action: 'accept', submissionEventId: submission!.eventId })
    expect(done.statusCode, done.body).toBe(200)
    expect(done.json<Task>()).toMatchObject({ status: 'done', attachmentCount: 1 })

    const late = await upload('beta', t.id, { name: 'ещё.pdf', type: 'application/pdf', content: PDF })
    expect(late.statusCode).toBe(403)
    expect(late.json()).toMatchObject({ error: 'forbidden' })
    expect((await call('alpha', 'DELETE', doc.url)).statusCode).toBe(403)
    expect((await call('owner', 'DELETE', doc.url)).statusCode).toBe(403)
    // Still readable.
    expect(await list('beta', t.id)).toHaveLength(1)
    expect((await call('beta', 'GET', doc.url)).statusCode).toBe(200)
  })

  it('opens chat files by the chat: general for everyone, task chats by task visibility', async () => {
    const files = new LocalStorage(storageDir)
    const put = async (taskId: string | null, deleted = false) => {
      const [message] = await testDb.db
        .insert(messages)
        .values({ taskId, authorId: ids.alpha, body: 'файл', deletedAt: deleted ? new Date() : null })
        .returning()
      const [row] = await testDb.db
        .insert(attachments)
        .values({
          messageId: message!.id,
          storageKey: `chats/${message!.id}`,
          fileName: 'чат.pdf',
          sizeBytes: PDF.length,
          mime: 'application/pdf',
          uploadedBy: ids.alpha,
        })
        .returning()
      await files.put(row!.storageKey, Readable.from([PDF]), { contentType: 'application/pdf', size: PDF.length })
      return `/api/attachments/${row!.id}`
    }
    const general = await put(null)
    const inTask = await put(task.id)
    const gone = await put(null, true)
    const privateTask = await create('alpha', { responsibleId: ids.alpha })
    const hidden = await put(privateTask.id)

    expect((await call('delta', 'GET', general)).statusCode).toBe(200)
    expect((await call('gamma', 'GET', inTask)).statusCode).toBe(200)
    expect((await call('gamma', 'GET', hidden)).statusCode).toBe(404)
    expect((await call('alpha', 'GET', gone)).statusCode).toBe(404)
    // Chat files go with their message, not through this route.
    expect((await call('alpha', 'DELETE', general)).statusCode).toBe(403)
    // Task lists show task files only.
    expect((await list('alpha', task.id)).every((a) => a.taskId === task.id)).toBe(true)
  })

  describe('previews and the browser cache', () => {
    // alpha sets, beta is responsible, gamma helps; delta is a stranger. A task of its own: the subtask test above lets delta into `task`.
    let t: Task
    beforeAll(async () => {
      t = await create('alpha', { responsibleId: ids.beta, coexecutorIds: [ids.gamma] })
    })

    const get = (who: Who | null, url: string, headers: Record<string, string> = {}) =>
      app.inject({ method: 'GET', url, cookies: cookies(who), headers })
    const previewOf = (a: AttachmentDto) => `${a.url}/preview`
    const etagOf = (a: AttachmentDto) => `"${a.id}-${a.sizeBytes}"`
    const originalPath = async (a: AttachmentDto) => {
      const [row] = await testDb.db.select().from(attachments).where(eq(attachments.id, a.id))
      return join(storageDir, row!.storageKey)
    }
    const copyPath = async (a: AttachmentDto) => `${await originalPath(a)}-w320`
    const present = (path: string) => stat(path).then(() => true, () => false)
    const hasCopy = async (a: AttachmentDto) => present(await copyPath(a))
    const photo = async (content?: Buffer, name = 'фото.jpg') =>
      uploaded('gamma', t.id, { name, type: 'image/jpeg', content: content ?? (await jpegImage(1000, 600)) })
    const NOBODY = { error: 'not_found', message: 'Файл не найден' }

    it('lists a preview address for pictures and none for other files', async () => {
      const png = await uploaded('gamma', t.id, { name: 'a.png', type: 'image/png', content: await pngImage(100, 50) })
      const jpeg = await photo()
      const webp = await uploaded('gamma', t.id, { name: 'a.webp', type: 'image/webp', content: await webpImage(100, 50) })
      const gif = await uploaded('gamma', t.id, { name: 'a.gif', type: 'image/gif', content: await animatedGif(100, 50) })
      const pdf = await uploaded('gamma', t.id, { name: 'акт.pdf', type: 'application/pdf', content: PDF })
      const svg = await uploaded('gamma', t.id, { name: 'logo.svg', type: 'image/svg+xml', content: SVG })
      // A page claiming to be an image is stored as an opaque binary, which has no preview either.
      const fake = await uploaded('gamma', t.id, { name: 'cat.png', type: 'image/png', content: HTML })
      for (const picture of [png, jpeg, webp, gif]) expect(picture.previewUrl).toBe(`/api/attachments/${picture.id}/preview`)
      for (const other of [pdf, svg, fake]) expect(other.previewUrl).toBeNull()
      const listed = Object.fromEntries((await list('beta', t.id)).map((a) => [a.id, a.previewUrl]))
      expect(listed[jpeg.id]).toBe(previewOf(jpeg))
      expect(listed[pdf.id]).toBeNull()
    })

    it('serves a 320 px webp, keeps it in the storage and answers the next request from there', async () => {
      const file = await photo()
      expect(await hasCopy(file)).toBe(false)
      const first = await get('beta', previewOf(file))
      expect(first.statusCode, first.body).toBe(200)
      expect(first.headers).toMatchObject({
        'content-type': 'image/webp',
        'content-length': String(first.rawPayload.length),
        'content-disposition': 'inline',
        'x-content-type-options': 'nosniff',
        'cache-control': 'private, max-age=31536000, immutable',
      })
      expect(await sharp(first.rawPayload).metadata()).toMatchObject({ format: 'webp', width: 320, height: 192 })
      expect(await readFile(await copyPath(file))).toEqual(first.rawPayload)

      // The next answer is the stored copy, not a new one: swap the stored bytes for others and ask again.
      const marker = await webpImage(50, 30)
      await writeFile(await copyPath(file), marker)
      const second = await get('gamma', previewOf(file))
      expect(second.statusCode).toBe(200)
      expect(second.rawPayload.equals(marker)).toBe(true)
      expect(second.headers['cache-control']).toBe('private, max-age=31536000, immutable')
      // The file itself is untouched.
      expect((await get('gamma', file.url)).rawPayload.equals(await readFile(await originalPath(file)))).toBe(true)
    })

    it('makes a preview of each picture type, small ones as they are', async () => {
      const cases: [string, string, Buffer, number, number][] = [
        ['a.png', 'image/png', await pngImage(200, 100), 200, 100],
        ['a.webp', 'image/webp', await webpImage(800, 400), 320, 160],
        ['a.gif', 'image/gif', await animatedGif(400, 40), 320, 32],
        ['a.jpg', 'image/jpeg', await jpegImage(400, 200, { orientation: 6 }), 200, 400],
      ]
      for (const [name, type, content, width, height] of cases) {
        const file = await uploaded('gamma', t.id, { name, type, content })
        const response = await get('beta', previewOf(file))
        expect(response.statusCode, `${name}: ${response.body}`).toBe(200)
        expect(response.headers['content-type']).toBe('image/webp')
        expect(await sharp(response.rawPayload).metadata(), name).toMatchObject({ format: 'webp', width, height })
      }
    })

    it('serves the file itself and keeps no copy when the picture cannot be read', async () => {
      const jpeg = await jpegImage(1200, 900)
      const truncated = await photo(jpeg.subarray(0, Math.floor(jpeg.length / 2)), 'обрезано.jpg')
      const noise = await uploaded('gamma', t.id, { name: 'шум.png', type: 'image/png', content: PNG })
      expect(noise.previewUrl).toBe(previewOf(noise))
      for (const [file, bytes, type] of [
        [truncated, jpeg.subarray(0, Math.floor(jpeg.length / 2)), 'image/jpeg'],
        [noise, PNG, 'image/png'],
      ] as const) {
        const response = await get('beta', previewOf(file))
        expect(response.statusCode, response.body).toBe(200)
        expect(response.rawPayload.equals(bytes)).toBe(true)
        // The headers of the file, so the browser asks again each time instead of keeping this for a year.
        expect(response.headers).toMatchObject({ 'content-type': type, 'cache-control': 'private, no-cache', etag: etagOf(file) })
        expect(response.headers['content-disposition']).toMatch(/^inline;/)
        expect(await hasCopy(file)).toBe(false)
      }
    })

    it('tells a browser that holds the file in place of a picture it could not shrink that it is unchanged, while it still cannot', async () => {
      const noise = await uploaded('gamma', t.id, { name: 'шум.png', type: 'image/png', content: PNG })
      const make = vi.spyOn(PreviewMaker.prototype, 'make')
      try {
        const again = await get('beta', previewOf(noise), { 'if-none-match': etagOf(noise) })
        expect(again.statusCode).toBe(304)
        expect(again.rawPayload.length).toBe(0)
        expect(again.headers).toMatchObject({ etag: etagOf(noise), 'cache-control': 'private, no-cache' })
        expect(await hasCopy(noise)).toBe(false)
        // The picture is tried each time (so that one the library could not read once is shrunk when it can), then the file's 304.
        expect(make).toHaveBeenCalledTimes(1)
      } finally {
        make.mockRestore()
      }
    })

    it('does not read and try a picture the library could not read at every view', async () => {
      const noise = await uploaded('gamma', t.id, { name: 'шум.png', type: 'image/png', content: PNG })
      const reads = vi.spyOn(LocalStorage.prototype, 'get')
      try {
        // First view: the copy is looked for, the original is read to make it, then read again to be served.
        const first = await get('beta', previewOf(noise))
        expect([first.statusCode, first.rawPayload.equals(PNG)]).toEqual([200, true])
        const readsOfFirst = reads.mock.calls.length
        expect(readsOfFirst).toBe(3)
        // Another view a moment later (by someone else): the copy is looked for and the file served, no attempt at the picture.
        const second = await get('gamma', previewOf(noise))
        expect([second.statusCode, second.rawPayload.equals(PNG)]).toEqual([200, true])
        expect(reads.mock.calls.length - readsOfFirst).toBe(2)
        expect(await hasCopy(noise)).toBe(false)
      } finally {
        reads.mockRestore()
      }
    })

    it('replaces the file a browser kept in place of the preview by the preview once it can be made', async () => {
      const file = await photo()
      // What a browser holds after the picture could not be shrunk once (a library that was not there yet, say): the file, with its tag.
      const response = await get('beta', previewOf(file), { 'if-none-match': etagOf(file) })
      expect(response.statusCode).toBe(200)
      expect(response.headers).toMatchObject({ 'content-type': 'image/webp', 'cache-control': 'private, max-age=31536000, immutable' })
      expect(response.headers).not.toHaveProperty('etag')
      expect(await sharp(response.rawPayload).metadata()).toMatchObject({ format: 'webp', width: 320 })
      expect(await hasCopy(file)).toBe(true)
    })

    it('has no preview for what is not a picture', async () => {
      const pdf = await uploaded('gamma', t.id, { name: 'акт.pdf', type: 'application/pdf', content: PDF })
      const fake = await uploaded('gamma', t.id, { name: 'cat.png', type: 'image/png', content: HTML })
      for (const file of [pdf, fake]) {
        const response = await get('beta', `${file.url}/preview`)
        expect(response.statusCode).toBe(404)
        expect(response.json()).toEqual({ error: 'not_found', message: 'У этого файла нет превью' })
        expect(await hasCopy(file)).toBe(false)
      }
    })

    it('gives the preview to whoever may open the file, and to nobody else, whether or not it exists yet', async () => {
      const file = await photo()
      const tag = { 'if-none-match': etagOf(file) }
      const nothing = `/api/attachments/${randomUUID()}`

      // The stranger is refused before the copy exists…
      const before = await get('delta', previewOf(file))
      expect(before.statusCode).toBe(404)
      expect(await hasCopy(file)).toBe(false)
      // …and after it does, with the same answer as for a file that is not there at all or the file itself.
      expect((await get('beta', previewOf(file))).statusCode).toBe(200)
      expect(await hasCopy(file)).toBe(true)
      const refused = await get('delta', previewOf(file))
      expect(refused.statusCode).toBe(404)
      expect(refused.json()).toEqual(NOBODY)
      expect(refused.json()).toEqual((await get('delta', `${nothing}/preview`)).json())
      expect(refused.json()).toEqual((await get('delta', file.url)).json())
      expect(refused.headers).not.toHaveProperty('etag')
      expect(refused.headers).not.toHaveProperty('cache-control')
      expect(refused.headers['content-type']).not.toContain('image')

      // A tag the stranger got hold of changes nothing: 404, never 304. The same for the file itself.
      for (const header of [tag['if-none-match'], `W/${tag['if-none-match']}`, '*']) {
        for (const url of [previewOf(file), file.url]) {
          const response = await get('delta', url, { 'if-none-match': header })
          expect(response.statusCode, `${url} ${header}`).toBe(404)
          expect(response.json()).toEqual(NOBODY)
        }
      }
      // No session: 401 before anything is looked at, a tag or not.
      for (const headers of [{}, tag]) {
        expect((await get(null, previewOf(file), headers)).statusCode).toBe(401)
        expect((await get(null, file.url, headers)).statusCode).toBe(401)
      }
      // An id that is no id, and one that is nobody's.
      for (const url of ['/api/attachments/not-a-uuid/preview', `${nothing}/preview`, `/api/attachments/${t.id}/preview`]) {
        const response = await get('beta', url)
        expect(response.statusCode, url).toBe(404)
        expect(response.json()).toEqual(NOBODY)
      }
    })

    it('opens the preview exactly when the file opens: the same for everyone, before and after rights change', async () => {
      const own = await create('alpha', { responsibleId: ids.beta, coexecutorIds: [ids.gamma] })
      const file = await uploaded('gamma', own.id, { name: 'фото.jpg', type: 'image/jpeg', content: await jpegImage(1000, 600) })
      const people: Who[] = ['owner', 'alpha', 'beta', 'gamma', 'delta']
      const agree = async () => {
        const seen: Record<string, number> = {}
        for (const who of people) {
          const [original, preview] = [await get(who, file.url), await get(who, previewOf(file))]
          expect(preview.statusCode, who).toBe(original.statusCode)
          seen[who] = original.statusCode
        }
        return seen
      }
      expect(await agree()).toEqual({ owner: 200, alpha: 200, beta: 200, gamma: 200, delta: 404 })
      // A subtask for delta lets him see the parent's files (the rule of the file itself); the preview follows.
      await create('beta', { responsibleId: ids.delta, parentId: own.id })
      expect(await agree()).toEqual({ owner: 200, alpha: 200, beta: 200, gamma: 200, delta: 200 })
    })

    it('tells a browser that has the file it is unchanged, after checking access, without reading the file', async () => {
      const pdf = await uploaded('gamma', t.id, { name: 'акт.pdf', type: 'application/pdf', content: PDF })
      const png = await uploaded('gamma', t.id, { name: 'схема.png', type: 'image/png', content: PNG })
      for (const file of [pdf, png]) {
        const tag = etagOf(file)
        const full = await get('beta', file.url)
        expect(full.statusCode).toBe(200)
        expect(full.headers).toMatchObject({ etag: tag, 'cache-control': 'private, no-cache' })
        // Everything else about the download stays what it was.
        expect(full.headers['content-disposition']).toMatch(/^inline;/)
        expect(full.headers['x-content-type-options']).toBe('nosniff')

        const reads = vi.spyOn(LocalStorage.prototype, 'get')
        try {
          for (const header of [tag, `W/${tag}`, `"other", ${tag}`, '*']) {
            const unchanged = await get('gamma', file.url, { 'if-none-match': header })
            expect(unchanged.statusCode, header).toBe(304)
            expect(unchanged.rawPayload.length).toBe(0)
            expect(unchanged.headers).toMatchObject({ etag: tag, 'cache-control': 'private, no-cache' })
          }
          expect(reads).not.toHaveBeenCalled()
        } finally {
          reads.mockRestore()
        }
        // Another tag (or the same size under another id) is a different file: the whole answer.
        for (const header of ['"other"', `"${file.id}-${file.sizeBytes + 1}"`, tag.replace('"', '"x')]) {
          const changed = await get('gamma', file.url, { 'if-none-match': header })
          expect(changed.statusCode, header).toBe(200)
          expect(changed.rawPayload.length).toBe(file.sizeBytes)
        }
      }
    })

    it('keeps the download headers on a file that is not shown in the page', async () => {
      const html = await uploaded('gamma', t.id, { name: 'page.html', type: 'text/html', content: HTML })
      const response = await get('beta', html.url)
      expect(response.headers).toMatchObject({ etag: etagOf(html), 'cache-control': 'private, no-cache', 'x-content-type-options': 'nosniff' })
      expect(response.headers['content-disposition']).toMatch(/^attachment;/)
      expect(response.headers['content-security-policy']).toContain('sandbox')
      const unchanged = await get('beta', html.url, { 'if-none-match': etagOf(html) })
      expect(unchanged.statusCode).toBe(304)
    })

    it('removes the preview with the file', async () => {
      const file = await photo()
      const withCopy = await photo()
      expect((await get('beta', previewOf(withCopy))).statusCode).toBe(200)
      const [original, copy] = [await originalPath(withCopy), await copyPath(withCopy)]
      expect([await present(original), await present(copy)]).toEqual([true, true])

      expect((await call('gamma', 'DELETE', withCopy.url)).statusCode).toBe(204)
      expect([await present(original), await present(copy)]).toEqual([false, false])
      expect((await get('beta', previewOf(withCopy))).statusCode).toBe(404)
      // A file that never had one deletes as before.
      expect((await call('gamma', 'DELETE', file.url)).statusCode).toBe(204)
    })

    it('makes one preview of simultaneous first requests, and every one of them gets it', async () => {
      const file = await photo(await jpegImage(1600, 1000))
      const put = vi.spyOn(LocalStorage.prototype, 'put')
      try {
        const answers = await Promise.all(Array.from({ length: 6 }, (_, i) => get(i % 2 ? 'beta' : 'gamma', previewOf(file))))
        expect(answers.map((response) => response.statusCode)).toEqual(Array(6).fill(200))
        for (const response of answers) expect(response.rawPayload.equals(answers[0]!.rawPayload)).toBe(true)
        expect(put.mock.calls.filter(([key]) => String(key).endsWith('-w320'))).toHaveLength(1)
        expect(await readFile(await copyPath(file))).toEqual(answers[0]!.rawPayload)
      } finally {
        put.mockRestore()
      }
    })

    it('leaves no preview behind when the file is deleted while the preview is being made', async () => {
      const file = await photo()
      const copy = await copyPath(file)
      const put = LocalStorage.prototype.put
      // The delete lands after the picture was read and before its copy is stored: the owner's cleanup finds nothing to remove.
      const racing = vi.spyOn(LocalStorage.prototype, 'put').mockImplementation(async function (this: LocalStorage, key, body, meta) {
        if (key.endsWith('-w320')) await testDb.db.delete(attachments).where(eq(attachments.id, file.id))
        return put.call(this, key, body, meta)
      })
      try {
        expect((await get('beta', previewOf(file))).statusCode).toBe(200)
      } finally {
        racing.mockRestore()
      }
      expect(await present(copy)).toBe(false)
      expect((await get('beta', previewOf(file))).statusCode).toBe(404)
    })
  })
})
