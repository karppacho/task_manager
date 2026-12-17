import { rm } from 'node:fs/promises'
import fastifyMultipart from '@fastify/multipart'
import { ATTACHMENT_MAX_BYTES, type AttachmentDto } from '@task-manager/shared/model'
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'
import type { Attachment } from '../../db/schema'
import { apiError } from '../../http/errors'
import { requireActor } from '../../http/session'
import { createStorage, StorageNotFoundError } from '../../storage'
import type { ModuleOptions } from '../types'
import { isUuid } from '../tasks/repository'
import { contentDisposition, etagOf, INLINE_TYPES, matchesEtag, PREVIEW_TYPES } from './files'
import { deleteStored, PREVIEW_TYPE, PreviewMaker, previewKeyOf, UnreadableBefore } from './preview'
import { AttachmentService, type FileHints } from './service'
import { spool, tooLarge, type Spooled } from './spool'
import { enqueueFileCleanup } from './cleanup'

type WithId = { Params: { id: string } }

// The file is kept by the browser but shown only after it asked (304); a preview never changes under its address.
const ORIGINAL_CACHE = 'private, no-cache'
const PREVIEW_CACHE = 'private, max-age=31536000, immutable'

const noFile = () => apiError(400, 'validation', { message: 'Выберите файл (поле file)' })

const isFileTooLarge = (error: unknown) => {
  const code = (error as { code?: string }).code
  return code === 'FST_REQ_FILE_TOO_LARGE' || code === 'FST_FILES_LIMIT' || code === 'FST_PARTS_LIMIT'
}

/** Task and chat files: upload, list, download, preview, delete. Routes: packages/shared/src/model/api.ts. */
export const attachmentRoutes: FastifyPluginAsync<ModuleOptions> = async (app, { db, config }) => {
  const storage = createStorage(config)
  const service = new AttachmentService(
    db,
    storage,
    (error, message) => app.log.error(error, message),
    (error, message) => app.log.warn(error, message),
  )
  const previews = new PreviewMaker(storage, { stillThere: (id) => service.exists(id),
    orphaned: (key) => enqueueFileCleanup(db, [key]), log: app.log })

  // Scoped to this plugin: only these routes accept multipart bodies.
  await app.register(fastifyMultipart, {
    limits: { fileSize: ATTACHMENT_MAX_BYTES, files: 1, fields: 5, parts: 6 },
  })

  app.get<WithId>('/tasks/:id/attachments', async (request) => service.list(requireActor(request), request.params.id))

  /** Reads the single `file` part into a temp file and hands it to `store` (the service: type, storage, record). */
  async function receive(
    request: FastifyRequest,
    reply: FastifyReply,
    store: (spooled: Spooled, hints: FileHints) => Promise<AttachmentDto>,
  ) {
    if (!request.isMultipart()) throw noFile()
    let spooled: Spooled | undefined
    try {
      const part = await request.file()
      if (!part) throw noFile()
      if (part.fieldname !== 'file') {
        part.file.resume()
        throw noFile()
      }
      spooled = await spool(part.file)
      // Busboy stops the stream at the limit and marks it truncated instead of failing.
      if (part.file.truncated || spooled.size > ATTACHMENT_MAX_BYTES) throw tooLarge()

      const dto = await store(spooled, { fileName: part.filename, claimedMime: part.mimetype })
      reply.code(201)
      return dto
    } catch (error) {
      if (isFileTooLarge(error)) throw tooLarge()
      throw error
    } finally {
      if (spooled) await rm(spooled.path, { force: true })
    }
  }

  app.post<WithId>('/tasks/:id/attachments', async (request, reply) => {
    const actor = requireActor(request)
    // Permission first, so a forbidden upload is refused before its body is read.
    const task = await service.assertCanUpload(actor, request.params.id)
    const uploadId = request.headers['x-upload-id']
    if (uploadId !== undefined && (typeof uploadId !== 'string' || !isUuid(uploadId))) {
      throw apiError(400, 'validation', { message: 'Некорректный X-Upload-Id' })
    }
    return receive(request, reply, (spooled, hints) => service.attachTaskFile(actor, task.id, spooled, hints, uploadId))
  })

  app.post<{ Params: { chatKey: string } }>('/chats/:chatKey/files', async (request, reply) => {
    const actor = requireActor(request)
    const chatKey = await service.assertCanUploadToChat(actor, request.params.chatKey)
    return receive(request, reply, (spooled, hints) => service.attachChatFile(actor, chatKey, spooled, hints))
  })

  /** The stored original; the 404 of a missing object is the same wherever the file is read. */
  async function openOriginal(request: FastifyRequest, row: Attachment) {
    try {
      return await storage.get(row.storageKey)
    } catch (error) {
      if (error instanceof StorageNotFoundError) {
        request.log.error({ attachmentId: row.id, storageKey: row.storageKey }, 'attachment object missing')
        throw apiError(404, 'not_found', { message: 'Файл не найден в хранилище' })
      }
      throw error
    }
  }

  /**
   * The file itself. The caller has checked access, and only now is the browser's `If-None-Match` looked at: a file it
   * holds already gets a bodyless 304 (the bytes never change), and nobody who may not open it gets that far.
   */
  async function sendOriginal(request: FastifyRequest, reply: FastifyReply, row: Attachment) {
    const etag = etagOf(row)
    if (matchesEtag(request.headers['if-none-match'], etag)) {
      return reply.code(304).header('ETag', etag).header('Cache-Control', ORIGINAL_CACHE).send()
    }
    const object = await openOriginal(request, row)
    const inline = INLINE_TYPES.has(row.mime)
    reply
      .type(row.mime)
      .header('Content-Length', object.size)
      .header('Content-Disposition', contentDisposition(inline ? 'inline' : 'attachment', row.fileName))
      .header('X-Content-Type-Options', 'nosniff')
      .header('ETag', etag)
      .header('Cache-Control', ORIGINAL_CACHE)
    // Downloads never render, but if one is opened directly it gets no scripts or origin.
    if (!inline) reply.header('Content-Security-Policy', "default-src 'none'; sandbox")
    return reply.send(object.stream)
  }

  app.get<WithId>('/attachments/:id', async (request, reply) => {
    const row = await service.findVisible(requireActor(request), request.params.id)
    return sendOriginal(request, reply, row)
  })

  /** A small copy of a picture for thumbnails. Whoever may open the file may open this, by the same check and the same 404. */
  app.get<WithId>('/attachments/:id/preview', async (request, reply) => {
    const row = await service.findVisible(requireActor(request), request.params.id)
    if (!PREVIEW_TYPES.has(row.mime)) throw apiError(404, 'not_found', { message: 'У этого файла нет превью' })
    const key = previewKeyOf(row.storageKey)
    const stored = await storage.get(key).catch((error) => {
      if (error instanceof StorageNotFoundError) return null
      throw error
    })
    // A few kilobytes: read whole, so the length sent is the length of what is sent.
    if (stored) return sendPreview(reply, Buffer.concat(await stored.stream.toArray()))

    let made: Buffer
    try {
      made = await previews.make(row)
    } catch (error) {
      // Not a picture the server can shrink (damaged, too big, no library, no object): the file itself, as before. Nothing is stored.
      // Said once when it fails; for the next while the picture is not tried again (UnreadableBefore) and nothing is said.
      if (!(error instanceof UnreadableBefore)) request.log.warn({ attachmentId: row.id, err: error }, 'preview not made, the file is served')
      return sendOriginal(request, reply, row)
    }
    return sendPreview(reply, made)
  })

  function sendPreview(reply: FastifyReply, body: Buffer) {
    return reply
      .type(PREVIEW_TYPE)
      .header('Content-Length', body.length)
      .header('Content-Disposition', 'inline')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', PREVIEW_CACHE)
      .send(body)
  }

  app.delete<WithId>('/attachments/:id', async (request, reply) => {
    const storageKey = await service.remove(requireActor(request), request.params.id)
    // The row is gone, so the file is unreachable either way; a leftover object is only logged.
    await deleteStored(storage, storageKey).catch((error) => request.log.warn({ err: error, storageKey }, 'attachment object not deleted'))
    return reply.code(204).send()
  })
}
