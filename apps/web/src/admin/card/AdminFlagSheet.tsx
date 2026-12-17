import { useState } from 'react'
import type { UserDto } from '@task-manager/shared/model'
import { peopleApi } from '../../api/server'
import { useAction } from '../../components/ui'
import type { Changed } from '../../people/EmployeeCard'
import { fullName } from '../../workspace'
import { ConfirmSheet } from '../ConfirmSheet'

export interface AdminFlagSheetProps {
  user: UserDto
  /**
   * How many personal rights settings the person has (the card’s rights block knows); null when the asker does not know.
   * Turning «Администратор» on clears them: an administrator holds every right and keeps none of their own.
   */
  personal: number | null
  onSaved: Changed
  onClose: () => void
  /** The users registry supplies its fresh-access and mutation guard; the employee card keeps the existing path. */
  save?: (isAdmin: boolean) => Promise<UserDto>
}

/** «Сделать администратором?» / «Снять права администратора?»: the question before the switch, from both places that have it. */
export function AdminFlagSheet({ user, personal, onSaved, onClose, save }: AdminFlagSheetProps) {
  // Fixed when the window opens: the card shows the saved person at once, and the question must not turn into its opposite meanwhile.
  const [turningOn] = useState(!user.isAdmin)
  const name = fullName(user)
  const action = useAction()

  async function confirm() {
    const done = await action.run(async () => {
      await onSaved(await (save ? save(turningOn) : peopleApi.update(user.id, { isAdmin: turningOn })))
    })
    if (done) onClose()
  }

  return (
    <ConfirmSheet
      title={turningOn ? 'Сделать администратором?' : 'Снять права администратора?'}
      confirmLabel={turningOn ? 'Сделать администратором' : 'Снять права'}
      busy={action.busy}
      error={action.error}
      onConfirm={() => void confirm()}
      onClose={onClose}
    >
      {turningOn ? (
        <>
          <p>{name} получит все права: видеть задачи всей компании, вести отделы и офисы, отключать учётки, раздавать права.</p>
          <p>
            {personal === null
              ? 'Личные галочки прав, если они есть, будут сняты: у администратора все права включены сразу.'
              : personal > 0
                ? `Личные галочки прав (${personal}) будут сняты: у администратора все права включены сразу.`
                : 'Личных галочек у сотрудника нет, снимать нечего.'}
          </p>
        </>
      ) : (
        <p>
          {name} перестанет быть администратором. Останутся только права, которые выдаёт его отдел; личные галочки, если нужны, выдайте заново в блоке
          «Права администратора».
        </p>
      )}
    </ConfirmSheet>
  )
}
