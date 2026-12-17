import { useEffect, useRef, useState } from 'react'
import type { HelpTopic, UserDto } from '@task-manager/shared/model'
import type { Lookup } from '../workspace'
import { HelpSheet } from './HelpSheet'

export interface HelpButtonProps {
  /** The topic the window opens on; with `questionId`, it only stands in when this person does not see that question. */
  topic: HelpTopic
  /** An answer to open at once, in view («Как считается рейтинг?» in «Рейтинг»). */
  questionId?: string
  /** Who looks, and the company: the window lists the questions this person sees. */
  me: UserDto
  lookup: Lookup
  'aria-label': string
  /** Where it stands in its row (`panel-help`, `rating-info`, …): the look is the same everywhere. */
  className?: string
  /** The anchor a «Помощь» tour may point at (`task.help-button`, `rating.info`). */
  'data-help'?: string
}

/**
 * The round «?» of «Помощь» beside what it explains: the task card, «Рейтинг», «Пульс», «Администрирование» — one look everywhere
 * (the user's wish of 03.11; «Рейтинг» and «Пульс» had an «i»). It opens «Помощь» as a window over the screen, on a topic or on one
 * answer. The «?» of the phone's dark top bar is another thing: it opens the section «Помощь».
 */
export function HelpButton({ topic, questionId, me, lookup, className, 'aria-label': label, 'data-help': anchor }: HelpButtonProps) {
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  // Esc and Back close the window by taking it away, and the browser leaves the focus nowhere (the cross gives it back itself): it
  // comes back to this «?» (ТЗ §12), unless something has taken it meanwhile — a tour started by «Показать».
  const wasOpen = useRef(false)
  useEffect(() => {
    if (open) wasOpen.current = true
    else if (wasOpen.current) {
      wasOpen.current = false
      if (!document.activeElement || document.activeElement === document.body) button.current?.focus({ preventScroll: true })
    }
  }, [open])
  return (
    <>
      <button
        ref={button}
        type="button"
        className={className ? `help-button ${className}` : 'help-button'}
        aria-label={label}
        title={label}
        data-help={anchor}
        onClick={() => setOpen(true)}
      >
        ?
      </button>
      {open && <HelpSheet topic={topic} questionId={questionId} me={me} lookup={lookup} onClose={() => setOpen(false)} />}
    </>
  )
}
