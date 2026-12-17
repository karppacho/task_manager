import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import type { Readable } from 'node:stream'
import { ATTACHMENT_MAX_BYTES, visibleAuthorId, canRemoveTask, canSee, canUploadTaskFiles, hasRight, type Actor, type AttachmentDto, type Task } from '@task-manager/shared/model'
import { and, desc, eq, isNull, or } from 'drizzle-orm'
import type { Db } from '../../db/client'
import { attachments, messages, type Attachment } from '../../db/schema'
import { apiError } from '../../http/errors'
import type { FileStorage } from '../../storage'
import { audienceOf, taskAudience } from '../chats/audience'
import { publishTaskChanged } from '../chats/service'
import { loadOrg } from '../org/org'
import { EventLog } from '../tasks/events'
import { contextFrom, isUuid, loadFamily, lockTask, type Conn } from '../tasks/repository'
import { detectMime, sanitizeFileName } from './files'
import { toAttachmentDto } from './message-files'
import { tooLarge, type Spooled } from './spool'
import { lockStructure } from '../org/locks'
import { currentActor } from '../admin/guards'
import { recordMcpExecution } from '../../mcp/execution'
import { drainFileCleanup, enqueueFileCleanup } from './cleanup'

export { toAttachmentDto }

const notFound = (message = 'Файл не найден') => apiError(404, 'not_found', { message })
const taskNotFound = () => apiError(404, 'not_found', { message: 'Задача не найдена' })
const DONE_MESSAGE = 'Задача завершена: сначала верните её в работу'
const uploadConflict = () => apiError(409, 'validation', { message: 'Этот ключ загрузки уже использован для другого файла' })

async function digest(stream: Readable): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of stream) hash.update(chunk)
  return hash.digest('hex')
}

export interface NewFile {
  storageKey: string
  fileName: string
  sizeBytes: number
  mime: string
}

/** The task when the actor can see it; 404 otherwise (missing and invisible look the same). */
async function visibleTask(conn: Conn, actor: Actor, taskId: string, manageFiles = false): Promise<Task> {
  if (!isUuid(taskId)) throw taskNotFound()
  const family = await loadFamily(conn, taskId)
  const task = family.find((t) => t.id === taskId)
  if (!task) throw taskNotFound()
  const ctx = contextFrom(task, new Map(family.map((t) => [t.id, t])), family.filter((t) => t.parentId === taskId), await loadOrg(conn))
  if (!canSee(actor, task, ctx)) throw taskNotFound()
  if (manageFiles) {
    if (task.status === 'done') throw apiError(403, 'forbidden', { message: DONE_MESSAGE })
    if (task.status === 'review') throw apiError(403, 'forbidden', { message: 'Документы задачи на проверке нельзя изменять: сначала верните её в работу' })
    if (!canUploadTaskFiles(actor, task, ctx)) throw apiError(403, 'forbidden', { message: 'Наблюдатель может читать файлы задачи и прикреплять файлы к обсуждению' })
  }
  return task
}

/** What the sender says about a file: the name and the type are only hints, the server checks both. */
export interface FileHints {
  fileName?: string | null
  claimedMime?: string | null
}

export class AttachmentService {
  constructor(
    private readonly db: Db,
    private readonly storage: FileStorage,
    /** Where a leftover object that could not be removed is reported. */
    private readonly logError: (error: unknown, message: string) => void = () => {},
    /** Where a live event that could not be sent is reported (the file is saved; nobody is told but the log). */
    private readonly logWarn: (error: unknown, message: string) => void = () => {},
  ) {}

  /**
   * The step every way of adding a file shares: checks the size, settles the type by the first bytes, puts the body into
   * the storage under `storageKey` and records it via `record`; an object whose record failed is removed again.
   * The caller removes the temp file.
   */
  private async store(
    storageKey: string,
    spooled: Spooled,
    hints: FileHints,
    record: (file: NewFile) => Promise<AttachmentDto>,
  ): Promise<AttachmentDto> {
    if (spooled.size > ATTACHMENT_MAX_BYTES) throw tooLarge()
    if (spooled.size === 0) throw apiError(400, 'validation', { message: 'Файл пустой' })
    const mime = detectMime(spooled.head, hints.claimedMime ?? undefined)
    await this.storage.put(storageKey, createReadStream(spooled.path), { contentType: mime, size: spooled.size })
    try {
      return await record({ storageKey, fileName: sanitizeFileName(hints.fileName), sizeBytes: spooled.size, mime })
    } catch (error) {
      await this.cleanup(storageKey).catch((cleanup) => this.logError(cleanup, 'orphaned upload cleanup pending'))
      throw error
    }
  }

  /**
   * A file for a task from a temp file, however it arrived (the app's upload, `attach_file` of ChatGPT): the same rights,
   * storage, event (with `via` of the assistant) and file count as every task file. Check `assertCanUpload` before reading the body.
   */
  attachTaskFile(actor: Actor, taskId: string, spooled: Spooled, hints: FileHints, uploadId?: string): Promise<AttachmentDto> {
    taskId = taskId.toLowerCase()
    if (uploadId !== undefined) {
      if (!isUuid(uploadId)) throw apiError(400, 'validation', { message: 'Некорректный X-Upload-Id' })
      return this.attachTaskFileOnce(actor, taskId, spooled, hints, uploadId.toLowerCase())
    }
    return this.store(`tasks/${taskId}/${randomUUID()}`, spooled, hints, (file) => this.create(actor, taskId, file))
  }

  /** A retry is one operation, even if its first committed response never reached the browser. */
  private async attachTaskFileOnce(actor: Actor, taskId: string, spooled: Spooled, hints: FileHints, uploadId: string): Promise<AttachmentDto> {
    if (spooled.size > ATTACHMENT_MAX_BYTES) throw tooLarge()
    if (spooled.size === 0) throw apiError(400, 'validation', { message: 'Файл пустой' })
    // Never share an object key between attempts: a losing concurrent upload must not overwrite or delete the winner.
    const file: NewFile = { storageKey: `tasks/${taskId}/${randomUUID()}`, fileName: sanitizeFileName(hints.fileName),
      sizeBytes: spooled.size, mime: detectMime(spooled.head, hints.claimedMime ?? undefined) }
    try {
      await this.storage.put(file.storageKey, createReadStream(spooled.path), { contentType: file.mime, size: file.sizeBytes })
      const receivedHash = await digest(createReadStream(spooled.path))
      let comparison: Attachment | undefined
      let verifiedKey: string | undefined
      for (let attempt = 0; attempt < 5; attempt++) {
        if (comparison) {
          // Both authorization and ownership before object IO, then repeat them under the lifecycle lock below.
          const current = await visibleTask(this.db, await currentActor(this.db, actor), taskId, true)
          if (current.status === 'done') throw apiError(403, 'forbidden', { message: DONE_MESSAGE })
          if (comparison.taskId !== taskId || comparison.uploadedBy !== actor.id || comparison.messageId !== null || comparison.chatKey !== null) throw notFound()
          if (comparison.fileName !== file.fileName || comparison.sizeBytes !== file.sizeBytes || comparison.mime !== file.mime) throw uploadConflict()
          const original = await this.storage.get(comparison.storageKey)
          if (original.size !== file.sizeBytes) { original.stream.destroy(); throw uploadConflict() }
          if (receivedHash !== await digest(original.stream)) throw uploadConflict()
          verifiedKey = comparison.storageKey
        }
        const result = await this.db.transaction(async (tx) => {
          await lockStructure(tx, 'read')
          actor = await currentActor(tx, actor)
          await lockTask(tx, taskId)
          // Replay is still a POST by the current caller, not an authorization bypass via a remembered UUID.
          const task = await visibleTask(tx, actor, taskId, true)
          if (task.status === 'done') throw apiError(403, 'forbidden', { message: DONE_MESSAGE })
          const [created] = await tx.insert(attachments).values({ id: uploadId, taskId, uploadedBy: actor.id, ...file })
            .onConflictDoNothing({ target: attachments.id }).returning()
          if (created) {
            await new EventLog(tx, actor).record(task, 'attachment_added', { attachmentId: created.id, fileName: created.fileName, sizeBytes: created.sizeBytes })
            return { row: created, created: true, retry: false }
          }
          // This separate query sees a concurrent winner after ON CONFLICT has waited for its commit.
          const [existing] = await tx.select().from(attachments).where(eq(attachments.id, uploadId))
          if (!existing || existing.taskId !== taskId || existing.uploadedBy !== actor.id || existing.messageId !== null || existing.chatKey !== null) throw notFound()
          if (existing.fileName !== file.fileName || existing.sizeBytes !== file.sizeBytes || existing.mime !== file.mime) throw uploadConflict()
          // A different concurrent winner needs comparison outside this transaction, never storage.get under SQL locks.
          if (existing.storageKey !== verifiedKey) return { row: existing, created: false, retry: true }
          await recordMcpExecution(tx, [taskId])
          return { row: existing, created: false, retry: false }
        })
        if (result.retry) { comparison = result.row; continue }
        if (result.created) await this.announce(taskId)
        else await this.cleanup(file.storageKey).catch((error) => this.logError(error, 'replayed upload cleanup pending'))
        return toAttachmentDto(result.row)
      }
      throw uploadConflict()
    } catch (error) {
      // COMMIT can succeed before its connection fails. Verify ownership before deleting this attempt's object.
      try {
        const [recorded] = await this.db.select({ storageKey: attachments.storageKey }).from(attachments).where(eq(attachments.id, uploadId))
        if (recorded?.storageKey !== file.storageKey) {
          await this.cleanup(file.storageKey).catch((cleanup) => this.logError(cleanup, 'orphaned upload cleanup pending'))
        }
      } catch (lookup) {
        this.logError(lookup, 'upload commit outcome unknown; object retained')
      }
      throw error
    }
  }

  /** A file for a chat from a temp file (not yet in a message). */
  attachChatFile(actor: Actor, chatKey: string, spooled: Spooled, hints: FileHints, options: { taskOnly?: boolean } = {}): Promise<AttachmentDto> {
    return this.store(`chats/${chatKey}/${randomUUID()}`, spooled, hints, (file) => this.createChatFile(actor, chatKey, file, options))
  }

  async list(actor: Actor, taskId: string): Promise<AttachmentDto[]> {
    const task = await visibleTask(this.db, actor, taskId)
    const rows = await this.db
      .select({ file: attachments })
      .from(attachments)
      .leftJoin(messages, eq(messages.id, attachments.messageId))
      .where(or(eq(attachments.taskId, task.id), and(
        eq(messages.taskId, task.id), eq(attachments.chatKey, task.id), isNull(messages.deletedAt),
      )))
      .orderBy(desc(attachments.createdAt), desc(attachments.id))
    const author = visibleAuthorId(task, actor.id, await loadOrg(this.db))
    return rows.map(({ file }) => ({ ...toAttachmentDto(file), uploadedBy: file.uploadedBy === task.authorId ? author : file.uploadedBy }))
  }

  /** Cheap check before the body is read: existing task viewers may add files; direct observation adds reading only. */
  async assertCanUpload(actor: Actor, taskId: string): Promise<Task> {
    const task = await visibleTask(this.db, actor, taskId, true)
    if (task.status === 'done') throw apiError(403, 'forbidden', { message: DONE_MESSAGE })
    return task
  }

  /** Records a stored file; re-checks under the task lock since the upload took a while. */
  async create(actor: Actor, taskId: string, file: NewFile): Promise<AttachmentDto> {
    const dto = await this.db.transaction(async (tx) => {
      await lockStructure(tx, 'read')
      actor = await currentActor(tx, actor)
      await lockTask(tx, taskId)
      const task = await visibleTask(tx, actor, taskId, true)
      if (task.status === 'done') throw apiError(403, 'forbidden', { message: DONE_MESSAGE })
      const [row] = await tx
        .insert(attachments)
        .values({ taskId: task.id, uploadedBy: actor.id, ...file })
        .returning()
      // History only, nobody is notified; the log adds `via` when an assistant attached the file.
      await new EventLog(tx, actor).record(task, 'attachment_added', { attachmentId: row!.id, fileName: row!.fileName, sizeBytes: row!.sizeBytes })
      return toAttachmentDto(row!)
    })
    await this.announce(taskId)
    return dto
  }

  /** Cheap check before the body is read: whoever sees the chat and may write in it can add files. Returns the chat key. */
  async assertCanUploadToChat(actor: Actor, chatKey: string, conn: Conn = this.db, options: { taskOnly?: boolean } = {}): Promise<string> {
    const audience = options.taskOnly ? await taskAudience(conn, chatKey) : await audienceOf(conn, chatKey)
    if (!audience || !audience.sees(actor)) throw apiError(404, 'not_found', { message: 'Чат не найден' })
    if (!audience.writes(actor)) throw apiError(403, 'forbidden', { message: 'В этот чат нельзя писать' })
    return audience.key
  }

  /** Records a stored chat file (in no message yet); re-checks rights since the upload took a while. */
  async createChatFile(actor: Actor, chatKey: string, file: NewFile, options: { taskOnly?: boolean } = {}): Promise<AttachmentDto> {
    return this.db.transaction(async (tx) => {
      await lockStructure(tx, 'read')
      actor = await currentActor(tx, actor)
      if (options.taskOnly && isUuid(chatKey)) await lockTask(tx, chatKey)
      const key = await this.assertCanUploadToChat(actor, chatKey, tx, options)
      const [row] = await tx.insert(attachments).values({ taskId: null, messageId: null, chatKey: key, uploadedBy: actor.id, ...file }).returning()
      if (options.taskOnly) await recordMcpExecution(tx, [key])
      return toAttachmentDto(row!)
    })
  }

  /**
   * The attachment if the actor may open it. Task files follow task visibility; a sent chat file
   * follows its message's chat (deleted message = gone); an unsent chat file is its uploader's alone.
   */
  async findVisible(actor: Actor, attachmentId: string, conn: Conn = this.db): Promise<Attachment> {
    if (!isUuid(attachmentId)) throw notFound()
    const [row] = await conn.select().from(attachments).where(eq(attachments.id, attachmentId))
    if (!row) throw notFound()
    if (row.taskId !== null) {
      await visibleTask(conn, actor, row.taskId).catch(() => Promise.reject(notFound()))
      return row
    }
    if (row.messageId === null) {
      if (row.uploadedBy !== actor.id) throw notFound()
      return row
    }
    const [message] = await conn
      .select({ taskId: messages.taskId, chatId: messages.chatId, deletedAt: messages.deletedAt })
      .from(messages)
      .where(eq(messages.id, row.messageId))
    if (!message || message.deletedAt) throw notFound()
    const audience = await audienceOf(conn, message.taskId ?? message.chatId ?? 'general')
    if (!audience || !audience.sees(actor)) throw notFound()
    return row
  }

  /** Whether the record is still there (no rights asked): a preview made while the file was being deleted must not stay behind. */
  async exists(attachmentId: string): Promise<boolean> {
    const [row] = await this.db.select({ id: attachments.id }).from(attachments).where(eq(attachments.id, attachmentId))
    return row !== undefined
  }

  /** Deletes the row and returns its storage key; the caller removes the object (and its preview, `deleteStored`) afterwards. */
  async remove(actor: Actor, attachmentId: string): Promise<string> {
    const found = await this.findVisible(actor, attachmentId)
    if (found.taskId === null) {
      return this.db.transaction(async (tx) => {
        await lockStructure(tx, 'read')
        actor = await currentActor(tx, actor)
        await this.findVisible(actor, attachmentId, tx)
        if (found.messageId !== null) throw apiError(403, 'forbidden', { message: 'Файл из чата удаляется вместе с сообщением' })
        // Unsent chat file: findVisible limited it to the uploader; this is cancelling before sending.
        const [gone] = await tx
          .delete(attachments)
          .where(and(eq(attachments.id, found.id), isNull(attachments.messageId)))
          .returning({ storageKey: attachments.storageKey })
        if (!gone) throw apiError(403, 'forbidden', { message: 'Файл уже отправлен в сообщении' })
        await enqueueFileCleanup(tx, [gone.storageKey])
        return gone.storageKey
      })
    }
    const taskId = found.taskId
    const storageKey = await this.db.transaction(async (tx) => {
      await lockStructure(tx, 'read')
      actor = await currentActor(tx, actor)
      await lockTask(tx, taskId)
      const task = await visibleTask(tx, actor, taskId).catch(() => Promise.reject(notFound()))
      const [row] = await tx.select().from(attachments).where(eq(attachments.id, attachmentId))
      if (!row) throw notFound()
      // Right 11 changes others' tasks as the owner does (the owner holds it); the task is visible to the actor here.
      const allowed = row.uploadedBy === actor.id || canRemoveTask(actor, task, await loadOrg(tx)) || hasRight(actor, 'edit_tasks')
      if (!allowed) {
        throw apiError(403, 'forbidden', { message: 'Удалить файл может загрузивший, постановщик, собственник или сотрудник с правом менять чужие задачи' })
      }
      await visibleTask(tx, actor, taskId, true)
      if (task.status === 'done') throw apiError(403, 'forbidden', { message: DONE_MESSAGE })
      await tx.delete(attachments).where(eq(attachments.id, row.id))
      await enqueueFileCleanup(tx, [row.storageKey])
      // The deletion and its history commit together; cancelling an unsent chat file stays outside this path.
      await new EventLog(tx, actor).record(task, 'attachment_removed', { attachmentId: row.id, fileName: row.fileName })
      return row.storageKey
    })
    await this.announce(taskId)
    return storageKey
  }

  /** The file count is part of the task (a «нужен документ» task can be completed), so its viewers get the task as it is now. */
  private async announce(taskId: string): Promise<void> {
    try {
      await publishTaskChanged(this.db, taskId)
    } catch (error) {
      // The change is committed; clients catch up on their next load or reconnect. The line has no address in it.
      this.logWarn(error, 'live update not sent')
    }
  }

  private async cleanup(storageKey: string): Promise<void> {
    await enqueueFileCleanup(this.db, [storageKey])
    await drainFileCleanup(this.db, this.storage)
  }
}
