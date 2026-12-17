import type { UserDto } from '@task-manager/shared/model'
import { fullName } from '../workspace'
import { useOpenEmployee } from './EmployeeCardHost'
import './people.css'

/** A person's name that opens their employee card; usable anywhere inside MainScreen. */
export function PersonLink({ user, className = '' }: { user: UserDto; className?: string }) {
  const open = useOpenEmployee()
  return (
    <button type="button" className={`person-link ${className}`} onClick={() => open(user.id)}>
      {fullName(user)}
    </button>
  )
}
