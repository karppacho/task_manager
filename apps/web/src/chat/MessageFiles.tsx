import type { AttachmentDto } from '@task-manager/shared/model'
import { DOWNLOAD_HINT, useDownloadHint } from '../attachments/useDownloadHint'
import './files.css'

export function fileSizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} Б`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} КБ`
  const mb = bytes / 1024 / 1024
  return `${mb < 10 ? mb.toFixed(1).replace('.', ',') : Math.round(mb)} МБ`
}

export function FileIcon() {
  return (
    <span className="chat-tray-icon" aria-hidden="true">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
        <path d="M14 3v5h5" />
      </svg>
    </span>
  )
}

/** Types the server serves inline, so an <img> can show them. */
const PREVIEWABLE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

/**
 * The files of one chat message: images as lazy previews (the small copy; an older server sends no `previewUrl`, then the file
 * itself), the rest as links; each opens the file itself in a new tab.
 */
export function MessageFiles({ files }: { files: AttachmentDto[] }) {
  const { hinted, markDownload } = useDownloadHint()
  if (files.length === 0) return null
  return (
    <ul className="chat-files">
      {files.map((file) => (
        <li key={file.id} style={{ maxWidth: '100%' }}>
          {PREVIEWABLE.has(file.mime) ? (
            <a className="chat-file-image" href={file.url} target="_blank" rel="noopener" title={file.fileName}>
              <img src={file.previewUrl ?? file.url} alt={file.fileName} loading="lazy" decoding="async" />
            </a>
          ) : (
            <a className="chat-file-link" href={file.url} target="_blank" rel="noopener" onClick={() => markDownload(file.id)}>
              <FileIcon />
              <span className="chat-file-text">
                <span className="chat-file-name">{file.fileName}</span>
                <span className="chat-file-size">{fileSizeLabel(file.sizeBytes)}</span>
              </span>
            </a>
          )}
          {hinted === file.id && <p className="chat-download-hint" role="status">{DOWNLOAD_HINT}</p>}
        </li>
      ))}
    </ul>
  )
}
