import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react'
import { ATTACHMENT_MAX_BYTES, isOtherYear, type AttachmentDto } from '@task-manager/shared/model'
import { errorMessage } from '../api/errors'
import { attachmentApi } from '../api/server'
import { DOWNLOAD_HINT, useDownloadHint } from './useDownloadHint'
import './attachments.css'

interface Props {
  taskId: string
  /** Whoever sees the task while it is not done (the server checks again). */
  canUpload: boolean
  /** Uploader, task author or owner, task not done. */
  canDelete: (attachment: AttachmentDto) => boolean
  /** After an upload or delete: refresh what depends on attachmentCount («Нужен документ»). */
  onChanged?: () => void
  /** Display name for the uploader; without it the uploader is not shown. */
  userName?: (userId: string) => string
  /** Bumped when someone else changed the task: the list is refetched in place. */
  revision?: number
  /**
   * Opened by a link to the task's files (`?attach=1`, given by the AI assistant): scroll here and point at
   * «Прикрепить». Choosing the file still takes a tap — browsers open the file picker only on one.
   */
  focus?: boolean
  /** Result/submit only show task documents, which satisfy the independent document requirement. */
  context?: 'main' | 'result' | 'submit'
  onMessageSource?: (messageId: string) => void
}

const POINT_MS = 4000

/** The head of the block for a «Помощь» tour (help/tours/task.ts): where files are added, and — on a finished task — where they are only read. */
const FILES = { open: { anchor: 'task.files' }, read: { anchor: 'task.files-read' } } as const

interface Upload {
  key: number
  name: string
  loaded: number
  total: number
  error: string | null
  file?: File
  uploadId?: string
}

const PREVIEW_IMAGES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
const MAX_MB = Math.round(ATTACHMENT_MAX_BYTES / 1024 / 1024)

const dateOptions: Intl.DateTimeFormatOptions = {
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  timeZone: 'Europe/Moscow',
}
const dateFormat = new Intl.DateTimeFormat('ru-RU', dateOptions)
const dateFormatWithYear = new Intl.DateTimeFormat('ru-RU', { ...dateOptions, year: 'numeric' })

/** «12 окт., 14:05» in Moscow time; a file of another year than the current one has its year. */
export const formatUploaded = (at: Date, now: Date = new Date()): string => (isOtherYear(at, now) ? dateFormatWithYear : dateFormat).format(at)

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} Б`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} КБ`
  const mb = bytes / 1024 / 1024
  return `${mb < 10 ? mb.toFixed(1).replace('.', ',') : Math.round(mb)} МБ`
}

/** Short type badge: by MIME first, then by extension. */
function kindOf(a: AttachmentDto): { label: string; tone: string } {
  const ext = a.fileName.includes('.') ? a.fileName.split('.').pop()!.toLowerCase() : ''
  if (a.mime === 'application/pdf') return { label: 'PDF', tone: 'pdf' }
  if (a.mime.startsWith('image/')) return { label: 'IMG', tone: 'img' }
  if (['doc', 'docx', 'odt', 'rtf', 'txt'].includes(ext)) return { label: 'DOC', tone: 'doc' }
  if (['xls', 'xlsx', 'ods', 'csv'].includes(ext)) return { label: 'XLS', tone: 'xls' }
  if (['zip', 'rar', '7z', 'gz', 'tar'].includes(ext)) return { label: 'ZIP', tone: 'zip' }
  return { label: ext && ext.length <= 4 ? ext.toUpperCase() : 'FILE', tone: 'file' }
}

const isAbort = (error: unknown) => error instanceof DOMException && error.name === 'AbortError'

/** Task files: list with previews (the small copy, `previewUrl`; opening is the file itself), upload (button or drag-and-drop) with progress, delete. */
export function Attachments({ taskId, canUpload, canDelete, onChanged, userName, revision = 0, focus = false, context, onMessageSource }: Props) {
  const section = useRef<HTMLElement>(null)
  const attachButton = useRef<HTMLButtonElement>(null)
  const [pointing, setPointing] = useState(false)
  const [items, setItems] = useState<AttachmentDto[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [uploads, setUploads] = useState<Upload[]>([])
  const [dragging, setDragging] = useState(false)
  const [deleting, setDeleting] = useState<string | null>(null)
  const { hinted, markDownload } = useDownloadHint()
  const input = useRef<HTMLInputElement>(null)
  const controllers = useRef(new Set<AbortController>())
  const inFlight = useRef(new Set<number>())
  const generation = useRef(0)
  const nextKey = useRef(0)
  const dragDepth = useRef(0)

  const load = useCallback(async () => {
    const current = generation.current
    setLoadError(null)
    try {
      const received = await attachmentApi.list(taskId)
      if (current === generation.current) setItems(received)
    } catch (error) {
      if (current === generation.current) setLoadError(errorMessage(error))
    }
  }, [taskId])

  useEffect(() => {
    setItems(null)
    setUploads([])
    setActionError(null)
    void load()
  }, [load])

  useEffect(() => {
    if (revision > 0) void load()
  }, [revision, load])

  useEffect(() => {
    if (!focus) return
    section.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    attachButton.current?.focus({ preventScroll: true })
    setPointing(true)
    const timer = setTimeout(() => setPointing(false), POINT_MS)
    return () => clearTimeout(timer)
  }, [focus, taskId])

  // Leaving the task cancels uploads still in flight.
  useEffect(() => {
    const active = controllers.current
    return () => {
      generation.current += 1
      for (const controller of active) controller.abort()
      active.clear()
    }
  }, [taskId])

  const patchUpload = (key: number, patch: Partial<Upload>) =>
    setUploads((list) => list.map((u) => (u.key === key ? { ...u, ...patch } : u)))

  async function uploadOne(file: File, retry?: Upload) {
    const key = retry?.key ?? nextKey.current++
    if (inFlight.current.has(key)) return
    const current = generation.current
    const tooBig = file.size > ATTACHMENT_MAX_BYTES
    const empty = file.size === 0
    const error = tooBig ? `Больше ${MAX_MB} МБ — такой файл не загрузить` : empty ? 'Файл пустой' : null
    // A retry may follow a committed upload whose response was lost; reuse its idempotency key.
    const uploadId = error ? undefined : retry?.uploadId ?? crypto.randomUUID()
    if (!retry) setUploads((list) => [...list, { key, name: file.name, loaded: 0, total: file.size, error, file: error ? undefined : file, uploadId }])
    else patchUpload(key, { loaded: 0, error: null })
    if (error) return

    const controller = new AbortController()
    inFlight.current.add(key)
    controllers.current.add(controller)
    try {
      const options = {
        uploadId,
        signal: controller.signal,
        onProgress: (loaded: number, total: number) => patchUpload(key, { loaded, total }),
      }
      const created = await attachmentApi.upload(taskId, file, options)
      if (current !== generation.current) return
      setUploads((list) => list.filter((u) => u.key !== key))
      setItems((list) => [created, ...(list ?? []).filter((a) => a.id !== created.id)])
      onChanged?.()
    } catch (failure) {
      if (current !== generation.current) return
      if (isAbort(failure)) setUploads((list) => list.filter((u) => u.key !== key))
      else patchUpload(key, { error: errorMessage(failure) })
    } finally {
      controllers.current.delete(controller)
      inFlight.current.delete(key)
    }
  }

  async function uploadAll(files: FileList | File[]) {
    setActionError(null)
    const current = generation.current
    // One request per file, one after another: the server takes a single file per upload.
    for (const file of Array.from(files)) {
      if (current !== generation.current) return
      await uploadOne(file)
    }
  }

  async function remove(a: AttachmentDto) {
    if (!window.confirm(`Удалить файл «${a.fileName}»?`)) return
    setActionError(null)
    setDeleting(a.id)
    try {
      await attachmentApi.remove(a.id)
      setItems((list) => (list ?? []).filter((x) => x.id !== a.id))
      onChanged?.()
    } catch (error) {
      setActionError(errorMessage(error))
    } finally {
      setDeleting(null)
    }
  }

  const dragProps = canUpload
    ? {
        onDragEnter: (e: DragEvent) => {
          if (!e.dataTransfer.types.includes('Files')) return
          e.preventDefault()
          dragDepth.current += 1
          setDragging(true)
        },
        onDragOver: (e: DragEvent) => {
          if (!e.dataTransfer.types.includes('Files')) return
          e.preventDefault()
          e.dataTransfer.dropEffect = 'copy'
        },
        onDragLeave: () => {
          dragDepth.current = Math.max(0, dragDepth.current - 1)
          if (dragDepth.current === 0) setDragging(false)
        },
        onDrop: (e: DragEvent) => {
          e.preventDefault()
          dragDepth.current = 0
          setDragging(false)
          if (e.dataTransfer.files.length > 0) void uploadAll(e.dataTransfer.files)
        },
      }
    : {}

  const shownItems = context === 'result' || context === 'submit' ? items?.filter(file => file.taskId === taskId && file.messageId === null) : items
  return (
    <section ref={section} className={`panel-section att${context ? ` att-context-${context}` : ''}${dragging ? ' is-dragging' : ''}`} aria-label="Файлы задачи" {...dragProps}>
      {context !== 'result' && <div className="att-head" data-help={canUpload ? FILES.open.anchor : FILES.read.anchor}>
        <h3 className="mono-label">Файлы{shownItems && shownItems.length > 0 ? ` · ${shownItems.length}` : ''}</h3>
        {canUpload && (
          <>
            <button
              ref={attachButton}
              type="button"
              className={`btn btn-secondary btn-sm${pointing ? ' att-pointed' : ''}`}
              data-help="task.attach"
              onClick={() => input.current?.click()}
            >
              Прикрепить
            </button>
            <input
              ref={input}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                const files = e.currentTarget.files
                if (files && files.length > 0) void uploadAll(Array.from(files))
                e.currentTarget.value = ''
              }}
            />
          </>
        )}
      </div>}

      {canUpload && (
        <p className="att-drop" aria-hidden="true">
          {dragging ? 'Отпустите, чтобы загрузить' : `Перетащите файлы сюда · до ${MAX_MB} МБ каждый`}
        </p>
      )}

      {uploads.length > 0 && (
        <ul className="att-uploads">
          {uploads.map((u) => {
            const percent = u.total > 0 ? Math.min(100, Math.round((u.loaded / u.total) * 100)) : 0
            return (
              <li key={u.key} className={`att-upload${u.error ? ' is-failed' : ''}`}>
                <div className="att-upload-row">
                  <span className="att-name">{u.name}</span>
                  {u.error ? (
                    <span className="att-upload-actions">
                      {u.file && <button type="button" className="link-button" onClick={() => void uploadOne(u.file!, u)}>Повторить</button>}
                      <button
                        type="button"
                        className="att-icon-button"
                        aria-label="Скрыть"
                        onClick={() => setUploads((list) => list.filter((x) => x.key !== u.key))}
                      >
                        ✕
                      </button>
                    </span>
                  ) : (
                    <span className="att-meta mono">{percent}%</span>
                  )}
                </div>
                {u.error ? (
                  <p className="att-error" role="alert">
                    {u.error}
                  </p>
                ) : (
                  <progress className="att-progress" max={100} value={percent} aria-label={`Загрузка ${u.name}`} />
                )}
              </li>
            )
          })}
        </ul>
      )}

      {loadError ? (
        <p className="att-error" role="alert">
          {loadError}{' '}
          <button type="button" className="link-button" onClick={() => void load()}>
            Повторить
          </button>
        </p>
      ) : shownItems == null ? (
        <p className="muted">Загружаем файлы…</p>
      ) : shownItems.length === 0 ? (
        context !== 'result' && uploads.length === 0 && <p className="muted">{context ? 'Файлов пока нет.' : 'Файлов пока нет. Файлы из обсуждения — в чате задачи.'}</p>
      ) : (
        <ul className="att-list">
          {shownItems.map((a) => {
            const kind = kindOf(a)
            const image = PREVIEW_IMAGES.has(a.mime)
            const opens = image || a.mime === 'application/pdf'
            const linkProps = opens
              ? { href: a.url, target: '_blank', rel: 'noopener noreferrer' }
              : { href: a.url, download: a.fileName }
            const uploader = userName?.(a.uploadedBy)
            return (
              <li key={a.id} className="att-item">
                <a className="att-thumb" {...linkProps} aria-label={`Открыть ${a.fileName}`} tabIndex={-1} onClick={() => { if (!image) markDownload(a.id) }}>
                  {image ? (
                    <img src={a.previewUrl ?? a.url} alt="" loading="lazy" decoding="async" />
                  ) : (
                    <span className={`att-badge att-badge-${kind.tone}`}>{kind.label}</span>
                  )}
                </a>
                <div className="att-body">
                  <a className="att-name" {...linkProps} title={a.fileName} onClick={() => { if (!image) markDownload(a.id) }}>
                    {a.fileName}
                  </a>
                  <span className="att-meta">
                    {context && `${a.messageId ? 'Из обсуждения' : 'Файл задачи'} · `}
                    {formatBytes(a.sizeBytes)}
                    {uploader ? ` · ${uploader}` : ''} · {formatUploaded(new Date(a.createdAt))}
                  </span>
                  {hinted === a.id && <p className="att-download-hint" role="status">{DOWNLOAD_HINT}</p>}
                  {context === 'main' && a.messageId && onMessageSource && <button type="button" className="link-button att-message-source" onClick={() => onMessageSource(a.messageId!)}>К сообщению{uploader ? ` · ${uploader}` : ''} · {formatUploaded(new Date(a.createdAt))}</button>}
                </div>
                {(!context || !a.messageId) && canDelete(a) && (
                  <button
                    type="button"
                    className="att-icon-button"
                    aria-label={`Удалить ${a.fileName}`}
                    title="Удалить"
                    disabled={deleting === a.id}
                    onClick={() => void remove(a)}
                  >
                    ✕
                  </button>
                )}
              </li>
            )
          })}
        </ul>
      )}

      {actionError && (
        <p className="att-error" role="alert">
          {actionError}
        </p>
      )}
    </section>
  )
}
