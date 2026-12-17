import { useEffect } from 'react'
import './pwa.css'

export type LinkNoticeKind = 'opening' | 'missing' | 'failed'

/** «Задача недоступна» and «Не удалось открыть» go by themselves after this long. */
const MISSING_MS = 8000

const TEXT: Record<Exclude<LinkNoticeKind, 'opening'>, string> = {
  missing: 'Задача недоступна: её удалили или у вас нет к ней доступа.',
  failed: 'Не удалось открыть задачу: нет связи с сервером. Нажмите на ссылку ещё раз.',
}

/**
 * A strip at the top of the page about a link from a push, the address or the feed: its task is being loaded (it is not in the list:
 * an old done one, or made while the app slept), or it is gone, or the question did not get through. Windows are closed by then
 * (following a link closes them), so nothing covers the strip.
 */
export function LinkNotice({ kind, onClose }: { kind: LinkNoticeKind; onClose: () => void }) {
  useEffect(() => {
    if (kind === 'opening') return
    const timer = window.setTimeout(onClose, MISSING_MS)
    return () => window.clearTimeout(timer)
  }, [kind, onClose])

  if (kind === 'opening') {
    return (
      <div className="pwa-link" role="status">
        Открываем задачу…
      </div>
    )
  }
  return (
    <div className="pwa-link is-missing" role="alert">
      <span>{TEXT[kind]}</span>
      <button type="button" className="pwa-link-close" aria-label="Закрыть" onClick={onClose}>
        ✕
      </button>
    </div>
  )
}
