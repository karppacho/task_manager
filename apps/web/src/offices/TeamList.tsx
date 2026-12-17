import { canAssign, type UserDto } from '@task-manager/shared/model'
import { useAppActions } from '../appActions'
import { Avatar, PersonActionRow } from '../components/TaskParts'
import { fullName, type Lookup } from '../workspace'
import { overdueText, tasksText, type TeamMember } from './model'
import { personTint, tintClass } from './palette'

interface Props {
  team: TeamMember[]
  viewer: UserDto
  lookup: Lookup
  /** A tap on the person: their page, or the plain card for those whose pulse the viewer does not see. */
  onOpenPerson: (userId: string) => void
}

/**
 * The people of a team, a card each in the colour of the person: photo or initials, name, role, «N задач», «K просрочена» or
 * «Без просрочек», «+ Задача» for those the viewer may give tasks to, «Открыть задачи →». The order comes from buildTeam. A phone
 * (a narrow list: container query in offices.css) lays each card out in a row.
 */
export function TeamList({ team, viewer, lookup, onOpenPerson }: Props) {
  const { newTask, openTasksFor } = useAppActions()
  return (
    <div className="office-team">
      <ul className="office-people">
        {team.map(({ user, tasks, overdue }) => (
          <li key={user.id} className={`office-person ${tintClass(personTint(user.id))}`}>
            <PersonActionRow className="office-person-main" label={`Открыть сотрудника: ${fullName(user)}`} onSelect={() => onOpenPerson(user.id)}>
              <Avatar user={user} className="office-avatar" />
              <span className="office-person-text">
                <span className="office-person-name">{fullName(user)}</span>
                <span className="office-person-role">{user.jobTitle || 'Роль не указана'}</span>
              </span>
            </PersonActionRow>
            <span className="office-person-stats">
              <span className="office-person-count">{tasksText(tasks)}</span>
              {overdue > 0 ? <span className="office-flag is-late">{overdueText(overdue)}</span> : <span className="office-flag">Без просрочек</span>}
            </span>
            <span className="office-person-actions">
              {canAssign(viewer, user.id, lookup.org) && (
                <button type="button" className="btn btn-primary btn-sm" onClick={() => newTask({ responsibleId: user.id })}>
                  + Задача
                </button>
              )}
              <button type="button" className="office-link" onClick={() => openTasksFor(user.id)}>
                Открыть задачи →
              </button>
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}
