import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { AttachmentDto, ChatKey } from '@task-manager/shared/model'
import { Composer } from '../../src/chat/Composer'
import { MessageFiles } from '../../src/chat/MessageFiles'
import { Attachments } from '../../src/attachments/Attachments'
import { attachmentApi, chatFileApi } from '../../src/api/server'
import { Sheet } from '../../src/components/ui'
import '../../src/styles.css'
import '../../src/chat/chat.css'

type Kind = 'task' | 'general' | 'direct' | 'group'
type UploadOptions = { signal?: AbortSignal; uploadId?: string }
type Upload = { area: string; file: File; options?: UploadOptions; resolve: (file: AttachmentDto) => void; reject: (error: unknown) => void }
let sequence = 0
const originals = new Map<string, File>()
const pending: Upload[] = []
const uploads: { area: string; name: string; sameFile: boolean; uploadId?: string }[] = []
const sends: { text: string; ids: string[] }[] = []
const fileClicks: { accept: string; multiple: boolean; immediate: boolean }[] = []
let taskFiles: AttachmentDto[] = []
const attachment = (id: string, name = 'document.pdf'): AttachmentDto => ({ id, fileName: name, sizeBytes: 1234, mime: name.endsWith('.jpg') ? 'image/jpeg' : 'application/pdf',
  uploadedBy: 'fixture', createdAt: '2026-11-05T12:00:00Z', taskId: 'task', messageId: null, url: `/api/attachments/${id}`, previewUrl: null })
const samples = [attachment('pdf'), attachment('picture', 'picture.jpg')]

function upload(area: string, file: File, options?: UploadOptions): Promise<AttachmentDto> {
  const key = `${area}:${file.name}`
  uploads.push({ area, name: file.name, sameFile: !originals.has(key) || originals.get(key) === file, uploadId: options?.uploadId })
  originals.set(key, file)
  return new Promise((resolve, reject) => {
    const item = { area, file, options, resolve, reject }
    pending.push(item)
    options?.signal?.addEventListener('abort', () => {
      const index = pending.indexOf(item)
      if (index >= 0) pending.splice(index, 1)
      reject(new DOMException('aborted', 'AbortError'))
    })
  })
}
chatFileApi.upload = (_chat, file, options) => upload('chat', file, options)
attachmentApi.upload = async (_task, file, options) => {
  const created = await upload('task', file, options)
  taskFiles = [created, ...taskFiles]
  return created
}
attachmentApi.list = async () => [...samples, ...taskFiles]
attachmentApi.remove = async () => {}

document.addEventListener('click', (event) => {
  if ((event.target as Element).closest('a[href^="/api/attachments/"]')) event.preventDefault()
}, true)
const nativeClick = HTMLInputElement.prototype.click
HTMLInputElement.prototype.click = function () {
  const trigger = window.event
  if (this.type === 'file') fileClicks.push({ accept: this.accept, multiple: this.multiple,
    immediate: !!trigger?.isTrusted && trigger.type === 'click' && !!(trigger.target as Element)?.closest('.chat-attach') })
  nativeClick.call(this)
}

const fixture = window as typeof window & {
  configureFiles: (kind: Kind, count: number) => void
  selectFixtureFiles: (area: 'chat' | 'task', files: { name: string; size?: number; reuse?: boolean }[]) => void
  settleFixtureUpload: (name: string, fail?: boolean) => void
  fixtureFilesState: () => unknown
}
fixture.selectFixtureFiles = (area, files) => {
  const transfer = new DataTransfer()
  for (const file of files) {
    const original = file.reuse ? originals.get(`${area}:${file.name}`) : undefined
    if (file.reuse && !original) throw new Error(`No original File ${file.name}`)
    transfer.items.add(original ?? new File([new Uint8Array(file.size ?? 12)], file.name))
  }
  const input = document.querySelector<HTMLInputElement>(area === 'chat' ? '.chat-attach-input:not([accept])' : '.att input[type=file]')!
  input.files = transfer.files
  input.dispatchEvent(new Event('change', { bubbles: true }))
}
fixture.settleFixtureUpload = (name, fail = false) => {
  const index = pending.findIndex((item) => item.file.name === name)
  if (index < 0) throw new Error(`No pending upload ${name}`)
  const [item] = pending.splice(index, 1)
  if (fail) item.reject(new TypeError('Network unavailable'))
  else item.resolve(attachment(`uploaded-${++sequence}`, name))
}
fixture.fixtureFilesState = () => ({ uploads, sends, fileClicks, pending: pending.map((item) => item.file.name),
  menu: !!document.querySelector('.chat-attach-menu'), dialog: !!document.querySelector('dialog[open]'),
  text: document.querySelector<HTMLTextAreaElement>('.chat-input')?.value,
  tray: [...document.querySelectorAll('.chat-tray-item')].map((row) => ({ name: row.querySelector('.chat-tray-name')?.textContent, failed: row.classList.contains('is-failed'), retry: !!row.querySelector('.chat-action') })),
})

function App() {
  const [config, setConfig] = useState({ kind: 'task' as Kind, count: 0, key: 0 })
  fixture.configureFiles = (kind, count) => {
    originals.clear(); uploads.length = 0; sends.length = 0; fileClicks.length = 0; taskFiles = []
    setConfig((current) => ({ kind, count, key: current.key + 1 }))
  }
  return <Scene key={config.key} kind={config.kind} count={config.count} />
}
function Scene({ kind, count }: { kind: Kind; count: number }) {
  const [open, setOpen] = useState(true)
  const chatKey = kind === 'general' ? 'general' : `${kind}-fixture` as ChatKey
  const content = <>
    <h2>{kind} · {count} сообщений</h2>
    <div className={kind === 'task' ? '' : 'chat-page chats-view'}>
      <div className="chat">
        <div className="chat-list">
          {count === 0 ? <p className="chat-empty">Сообщений пока нет</p> : Array.from({ length: count }, (_, index) => <p key={index} className="chat-msg-body">Сообщение {index + 1}</p>)}
        </div>
        <Composer chatKey={chatKey} people={[]} placeholder="Сообщение" submitLabel="Отправить"
          onSubmit={async (text, ids) => { sends.push({ text, ids }) }} />
      </div>
    </div>
    <MessageFiles files={samples} />
    <Attachments taskId="task" canUpload canDelete={() => false} />
  </>
  return <>
    <style>{`body { margin:0; padding:16px; } #root { max-width:700px; margin:auto; }
      .chat-page { height:min(500px,60vh); } .chat-list p { flex:none; }
      .panel-body { min-height:100%; } .att { margin-top:24px; }`}</style>
    <div className="mobile-bar">Task manager · Чаты</div>
    {kind === 'task' ? open ? <Sheet title="Задача" onClose={() => setOpen(false)}>{content}</Sheet> : <p id="closed">Закрыто</p> : content}
  </>
}
createRoot(document.getElementById('root')!).render(<App />)
