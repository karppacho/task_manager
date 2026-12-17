import { useState } from 'react'

export const DOWNLOAD_HINT = 'Ищите файл в загрузках браузера'

/** A click only tells us that Android opened the link, not whether its browser completed the download. */
export function useDownloadHint() {
  const [hinted, setHinted] = useState<string | null>(null)
  const markDownload = (id: string) => {
    if (typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent)) setHinted(id)
  }
  return { hinted, markDownload }
}
