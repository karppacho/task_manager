import { useState, type SyntheticEvent } from 'react'
import type { HelpTopic, UserDto } from '@task-manager/shared/model'
import { Sheet } from '../components/ui'
import type { Lookup } from '../workspace'
import { useTours } from './engine/TourHost'
import { HelpList, useVisibleQuestions } from './HelpList'

// React hands the `close` and `cancel` of a dialog up to the dialogs around it in the component tree, though the browser
// does not: a window opened inside another one (the employee card, the task card) would close its parent together with
// itself, and one Esc or Back would close both. An element without a box at the window's border keeps them inside.
const keepInside = (event: SyntheticEvent) => event.stopPropagation()
const dialogEvents = { onClose: keepInside, onCancel: keepInside }

export interface HelpSheetProps {
  topic: HelpTopic
  /**
   * An answer to open at once (the «?» of «Рейтинг» and «Пульс»): the window starts on that answer's topic with the
   * answer open and in view. `topic` then only stands in if this person does not see the question.
   */
  questionId?: string
  me: UserDto
  lookup: Lookup
  onClose: () => void
}

/**
 * «Помощь» as a window over the page or over a modal one (the open task card, where a section would stay underneath):
 * the same questions as the section, opened on one topic or on one answer. The topic is local: the address belongs
 * to whatever is underneath.
 */
export function HelpSheet({ topic: first, questionId, me, lookup, onClose }: HelpSheetProps) {
  const questions = useVisibleQuestions(me, lookup)
  // The topic of the asked answer from the first frame: the window must not show another topic for a moment.
  const [topic, setTopic] = useState(() => questions.find((item) => item.id === questionId)?.topic ?? first)
  const tours = useTours()
  // «Показать»: the window closes and the tour starts in the same handler, so the tour takes the window's place in the history
  // (the registry sees the same number of layers) and points at the card underneath.
  const show = (id: string) => {
    onClose()
    tours?.start(id)
  }
  return (
    <div style={{ display: 'contents' }} {...dialogEvents}>
      <Sheet title="Помощь" onClose={onClose}>
        <HelpList compact questions={questions} topic={topic} onTopic={setTopic} initialOpenId={questionId} onShow={show} />
      </Sheet>
    </div>
  )
}
