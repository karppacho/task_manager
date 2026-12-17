import { useMemo } from 'react'
import type { Task, UserDto } from '@task-manager/shared/model'
import type { Lookup } from '../workspace'
import { activeTasksText, buildTeam, findPeople, peopleText, type PlaceCard } from './model'
import { TeamList } from './TeamList'

interface Props {
  /** Undefined when the card has gone since the screen was opened (people moved, the data was reloaded). */
  card: PlaceCard | undefined
  /** The tasks the viewer sees. */
  tasks: Task[]
  lookup: Lookup
  viewer: UserDto
  /** «Имя или роль»: the field is in the header of «Задачи», by «Создать задачу» (PlacesTab). */
  query: string
  onOpenPerson: (userId: string) => void
}

/**
 * «Команда офиса»: the people of one card, those with late tasks first. The card itself is named by the breadcrumbs on a
 * computer and by the bar on a phone (LevelHead), so the heading is the same on both.
 */
export function OfficeTeam({ card, tasks, lookup, viewer, query, onOpenPerson }: Props) {
  const team = useMemo(() => buildTeam(findPeople(card?.members ?? [], query), tasks, lookup.now), [card, query, tasks, lookup.now])
  if (!card) return <p className="card list-empty">В этой группе сейчас никого нет.</p>
  return (
    <>
      <header className="office-head">
        <div className="office-head-text">
          <h2 className="office-title">Команда офиса</h2>
          {card.address && <p className="muted">{card.address}</p>}
          {/* As in the concept: no late count here — each person's card shows theirs, the office card on level 1 the sum. */}
          <p className="office-summary">
            <span>
              {peopleText(card.members.length)} · {activeTasksText(card.tasks)}
            </span>
          </p>
        </div>
      </header>
      {team.length === 0 ? <p className="card list-empty">Никого не нашли.</p> : <TeamList team={team} viewer={viewer} lookup={lookup} onOpenPerson={onOpenPerson} />}
    </>
  )
}
