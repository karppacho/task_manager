import type { HelpTopic, UserDto } from '@task-manager/shared/model'
import type { Lookup } from '../workspace'
import { HelpList, useVisibleQuestions } from './HelpList'
import { OverviewCard } from './onboarding/OverviewCard'

export interface HelpPageProps {
  /** The section the person came from («?» in the phone bar, the menu item): the questions open on it. */
  topic: HelpTopic
  onTopic: (topic: HelpTopic) => void
  me: UserDto
  lookup: Lookup
}

/** «Помощь»: questions by section with text answers (5.2а). */
export function HelpPage({ topic, onTopic, me, lookup }: HelpPageProps) {
  const questions = useVisibleQuestions(me, lookup)
  return (
    <>
      <header className="page-head help-page-heading">
        <div className="page-head-title">
          <h1>
            <span className="marker">Помощь</span>
          </h1>
        </div>
      </header>
      <HelpList questions={questions} topic={topic} onTopic={onTopic} quick linkable />
      <OverviewCard meId={me.id} />
    </>
  )
}
