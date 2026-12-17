import { useEffect, useId, useLayoutEffect, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react'
import { ATTACHMENT_MAX_BYTES, MESSAGE_FILES_MAX, type AttachmentDto, type ChatKey, type UserDto } from '@task-manager/shared/model'
import { errorMessage, FormError } from '../api/errors'
import { attachmentApi, chatFileApi } from '../api/server'
import { ErrorNote } from '../components/ui'
import { useDraft } from '../drafts'
import { Avatar, PersonActionRow } from '../components/TaskParts'
import { fullName } from '../workspace'
import { FileIcon, fileSizeLabel } from './MessageFiles'
import { isIos } from '../pwa/usePush'
import { mentionQueryAt, suggestPeople } from './text'
import { AttachmentMenu } from './AttachmentMenu'
import './files.css'

const MAX_LENGTH = 4000
const MAX_HEIGHT = 160

/** One file in the tray above the field: uploading, ready to send, or failed. */
interface Pending {
  key: number
  name: string
  size: number
  /** Object URL of an image, for the thumbnail. */
  preview: string | null
  progress: number
  status: 'uploading' | 'done' | 'failed'
  attachment?: AttachmentDto
  error?: string
  /** Kept only for a valid upload: retry uses the original File and the same tray row. */
  file?: File
}

let nextPendingKey = 1

interface Props {
  /** The chat a new message goes to: files are uploaded there. Absent when editing a message. */
  chatKey?: ChatKey
  /** People offered after `@`. */
  people: UserDto[]
  initial?: string
  placeholder?: string
  submitLabel: string
  /** Resolves when sent; on a rejection the text stays and the error is shown. Files: ids from POST /chats/:chatKey/files. */
  onSubmit: (body: string, attachmentIds: string[]) => Promise<void>
  /** Inline editing: Esc and the extra button cancel. */
  onCancel?: () => void
  autoFocus?: boolean
  /** Keeps the unsent text as a draft under this key (new messages only, not edits). */
  draftKey?: string
  /** The anchor a «Помощь» tour points at, if one does (the composer of a task card, help/tours/task.ts). */
  'data-help'?: string
}

/** Enter sends, Shift+Enter starts a new line; `@` opens the people list. */
export function Composer({ chatKey, people, initial = '', placeholder, submitLabel, onSubmit, onCancel, autoFocus, draftKey, 'data-help': help }: Props) {
  // With a key the unsent text survives reloads; it is dropped when empty again, i.e. after a send.
  // A new key needs a new Composer (the caller sets `key`).
  const { value: text, set: setText } = useDraft<string>(draftKey ?? null, initial, (value) => value.trim() === '')
  const [caret, setCaret] = useState(text.length)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [active, setActive] = useState(0)
  const [dismissedAt, setDismissedAt] = useState<number | null>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const pendingCaret = useRef<number | null>(null)
  const listId = useId()
  const [files, setFiles] = useState<Pending[]>([])
  const [menuOpen, setMenuOpen] = useState(false)
  const [menuKeyboard, setMenuKeyboard] = useState(false)
  const filesRef = useRef(files)
  filesRef.current = files
  const photoInput = useRef<HTMLInputElement>(null)
  const cameraInput = useRef<HTMLInputElement>(null)
  const anyInput = useRef<HTMLInputElement>(null)
  const attachButton = useRef<HTMLButtonElement>(null)
  const uploadingFiles = useRef(new Map<number, AbortController>())
  // Phones and tablets get a «Сделать фото» entry (the camera); on a desktop it would just open a file dialog.
  const [touch] = useState(() => typeof window !== 'undefined' && !!window.matchMedia?.('(pointer: coarse)').matches)
  // iOS answers every file input with its own «Снять фото / Медиатека / Выбрать файл» sheet: no menu of ours there.
  const [ios] = useState(isIos)
  const directPicker = !touch || ios

  // Leaving the chat drops the thumbnails and stops uploads in flight; unsent files are swept by the server.
  useEffect(
    () => () => {
      for (const controller of uploadingFiles.current.values()) controller.abort()
      for (const file of filesRef.current) {
        if (file.preview) URL.revokeObjectURL(file.preview)
      }
    },
    [],
  )

  const patchFile = (key: number, patch: Partial<Pending>) =>
    setFiles((list) => list.map((file) => (file.key === key ? { ...file, ...patch } : file)))

  function uploadFile(item: Pending) {
    if (!chatKey || !item.file || uploadingFiles.current.has(item.key)) return
    const controller = new AbortController()
    uploadingFiles.current.set(item.key, controller)
    patchFile(item.key, { status: 'uploading', progress: 0, error: undefined })
    chatFileApi.upload(chatKey, item.file, {
      signal: controller.signal,
      onProgress: (loaded, total) => patchFile(item.key, { progress: total > 0 ? loaded / total : 0 }),
    }).then((attachment) => patchFile(item.key, { status: 'done', progress: 1, attachment }))
      .catch((caught) => {
        if (caught instanceof DOMException && caught.name === 'AbortError') return
        patchFile(item.key, { status: 'failed', error: errorMessage(caught) })
      }).finally(() => uploadingFiles.current.delete(item.key))
  }

  function addFiles(event: ChangeEvent<HTMLInputElement>) {
    const picked = Array.from(event.target.files ?? [])
    event.target.value = ''
    setMenuOpen(false)
    if (!chatKey || picked.length === 0) return
    const room = MESSAGE_FILES_MAX - filesRef.current.length
    if (picked.length > room) setError(new FormError(`В одном сообщении не больше ${MESSAGE_FILES_MAX} файлов.`))
    else if (error) setError(null)
    for (const file of picked.slice(0, Math.max(room, 0))) {
      const key = nextPendingKey++
      const item: Pending = {
        key,
        name: file.name || 'файл',
        size: file.size,
        preview: /^image\/(png|jpeg|gif|webp)$/.test(file.type) ? URL.createObjectURL(file) : null,
        progress: 0,
        status: 'uploading',
      }
      if (file.size > ATTACHMENT_MAX_BYTES) {
        setFiles((list) => [...list, { ...item, status: 'failed', error: 'Файл больше 25 МБ' }])
        continue
      }
      if (file.size === 0) {
        setFiles((list) => [...list, { ...item, status: 'failed', error: 'Файл пустой' }])
        continue
      }
      const valid = { ...item, file }
      setFiles((list) => [...list, valid])
      uploadFile(valid)
    }
  }

  function removeFile(file: Pending) {
    uploadingFiles.current.get(file.key)?.abort()
    if (file.preview) URL.revokeObjectURL(file.preview)
    setFiles((list) => list.filter((f) => f.key !== file.key))
    // A stored but unsent file is cancelled on the server; if that fails the sweep takes it later.
    if (file.attachment) void attachmentApi.remove(file.attachment.id).catch(() => {})
  }

  const uploading = files.some((file) => file.status === 'uploading')
  const failed = files.some((file) => file.status === 'failed')
  const readyIds = files.flatMap((file) => (file.attachment ? [file.attachment.id] : []))

  const mention = mentionQueryAt(text, caret)
  const options = mention && mention.start !== dismissedAt ? suggestPeople(mention.query, people) : []
  const open = options.length > 0
  const current = Math.min(active, options.length - 1)

  // Grow with the text up to a limit, then scroll.
  useLayoutEffect(() => {
    const el = input.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, MAX_HEIGHT)}px`
    if (pendingCaret.current !== null) {
      el.setSelectionRange(pendingCaret.current, pendingCaret.current)
      pendingCaret.current = null
    }
  }, [text])

  useLayoutEffect(() => {
    if (!autoFocus) return
    const el = input.current
    el?.focus()
    el?.setSelectionRange(el.value.length, el.value.length)
  }, [autoFocus])

  function change(value: string, position: number) {
    setText(value)
    setCaret(position)
    setActive(0)
    if (error) setError(null)
  }

  function pick(user: UserDto) {
    if (!mention) return
    const insert = `@${user.login} `
    const next = text.slice(0, mention.start) + insert + text.slice(caret)
    const position = mention.start + insert.length
    pendingCaret.current = position
    change(next, position)
    input.current?.focus()
  }

  async function submit() {
    const body = text.trim()
    if ((!body && readyIds.length === 0) || busy || uploading) return
    if (failed) {
      setError(new FormError('Повторите загрузку файлов с ошибкой или уберите их крестиком.'))
      return
    }
    setBusy(true)
    setError(null)
    try {
      if (body.length > MAX_LENGTH) throw new FormError(`Слишком длинное сообщение: не больше ${MAX_LENGTH} символов.`)
      await onSubmit(body, readyIds)
      if (!onCancel) {
        change('', 0)
        for (const file of files) if (file.preview) URL.revokeObjectURL(file.preview)
        setFiles([])
      }
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
      input.current?.focus()
    }
  }

  function keyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing) return
    if (open) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        const step = e.key === 'ArrowDown' ? 1 : -1
        setActive((current + step + options.length) % options.length)
        return
      }
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
        e.preventDefault()
        pick(options[current]!)
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        setDismissedAt(mention!.start)
        return
      }
    }
    if (e.key === 'Escape' && onCancel) {
      e.preventDefault()
      onCancel()
      return
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      void submit()
    }
  }

  const syncCaret = () => setCaret(input.current?.selectionStart ?? text.length)

  return (
    <form
      className={`chat-composer${onCancel ? ' is-inline' : ''}`}
      data-help={help}
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
    >
      {open && (
        <ul className="chat-suggest" id={listId} aria-label="Упомянуть">
          {options.map((user, index) => (
            <li key={user.id} aria-current={index === current ? 'true' : undefined}>
              <PersonActionRow className={`mention-person${index === current ? ' is-active' : ''}`} keepInputFocus
                label={`Упомянуть: ${fullName(user)}`} onSelect={() => pick(user)}>
                <Avatar user={user} small />
                <span className="chat-suggest-name">{fullName(user)}</span>
                <span className="chat-suggest-login">@{user.login}</span>
              </PersonActionRow>
            </li>
          ))}
        </ul>
      )}
      {files.length > 0 && (
        <ul className="chat-tray" aria-label="Прикреплённые файлы">
          {files.map((file) => (
            <li key={file.key} className={`chat-tray-item${file.status === 'failed' ? ' is-failed' : ''}`}>
              {file.preview ? <img className="chat-tray-thumb" src={file.preview} alt="" /> : <FileIcon />}
              <span className="chat-tray-text">
                <span className="chat-tray-name">{file.name}</span>
                <span className="chat-tray-state">
                  {file.status === 'failed' ? file.error : file.status === 'uploading' ? `Загрузка ${Math.round(file.progress * 100)}%` : fileSizeLabel(file.size)}
                </span>
                {file.status === 'uploading' && (
                  <span className="chat-tray-bar" aria-hidden="true">
                    <span style={{ width: `${Math.round(file.progress * 100)}%` }} />
                  </span>
                )}
              </span>
              {file.status === 'failed' && file.file && (
                <button type="button" className="chat-action" onClick={() => uploadFile(file)}>Повторить</button>
              )}
              <button type="button" className="chat-tray-remove" aria-label={`Убрать файл ${file.name}`} onClick={() => removeFile(file)}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                  <path d="M6 6l12 12M18 6L6 18" />
                </svg>
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="chat-composer-row">
        {chatKey && !onCancel && (
          <div className="chat-attach-wrap">
            <button
              ref={attachButton}
              type="button"
              className="chat-attach"
              aria-label="Прикрепить файл"
              title="Прикрепить файл"
              aria-haspopup={directPicker ? undefined : 'menu'}
              aria-expanded={directPicker ? undefined : menuOpen}
              disabled={busy || files.length >= MESSAGE_FILES_MAX}
              // Keep focus in the textarea: a closing keyboard moves the composer down, while the iPhone file
              // menu stays where the button was when tapped — in the middle of the screen.
              onMouseDown={(e) => e.preventDefault()}
              onClick={(event) => {
                if (directPicker) anyInput.current?.click()
                else { setMenuKeyboard(event.detail === 0); setMenuOpen((open) => !open) }
              }}
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M21 11.5l-8.6 8.6a5.5 5.5 0 0 1-7.8-7.8l9-9a3.7 3.7 0 0 1 5.2 5.2l-9 9a1.8 1.8 0 0 1-2.6-2.6l8.3-8.3" />
              </svg>
            </button>
            <AttachmentMenu open={menuOpen} keyboard={menuKeyboard} anchor={attachButton} onClose={() => setMenuOpen(false)}
              onPick={(source) => (source === 'camera' ? cameraInput : source === 'photos' ? photoInput : anyInput).current?.click()} />
            {/* Three plain inputs: accept=image/* opens the gallery (iOS also offers the camera); capture goes straight to the camera. */}
            <input ref={cameraInput} className="chat-attach-input" type="file" accept="image/*" capture="environment" tabIndex={-1} aria-hidden="true" onChange={addFiles} />
            <input ref={photoInput} className="chat-attach-input" type="file" accept="image/*" multiple tabIndex={-1} aria-hidden="true" onChange={addFiles} />
            <input ref={anyInput} className="chat-attach-input" type="file" multiple tabIndex={-1} aria-hidden="true" onChange={addFiles} />
          </div>
        )}
        <textarea
          ref={input}
          className="chat-input"
          rows={1}
          value={text}
          placeholder={placeholder}
          aria-label={placeholder ?? submitLabel}
          aria-autocomplete="list"
          aria-controls={open ? listId : undefined}
          aria-expanded={open}
          readOnly={busy}
          onChange={(e) => change(e.target.value, e.target.selectionStart)}
          onKeyDown={keyDown}
          onSelect={syncCaret}
          onClick={syncCaret}
        />
        {onCancel && (
          <button type="button" className="chat-action" onClick={onCancel}>
            Отмена
          </button>
        )}
        <button type="submit" className="chat-send" disabled={busy || uploading || (!text.trim() && readyIds.length === 0)} aria-label={submitLabel} title={submitLabel}>
          {onCancel ? (
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M5 12.5l4.5 4.5L19 7.5" />
            </svg>
          ) : (
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 19V5M5.5 11.5L12 5l6.5 6.5" />
            </svg>
          )}
        </button>
      </div>
      {!onCancel && <p className="chat-hint">Enter — отправить, Shift+Enter — новая строка, @ — упомянуть</p>}
      <ErrorNote error={error} />
    </form>
  )
}
