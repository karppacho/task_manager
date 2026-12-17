import { checkAccountAction, checkRightsChange, type RightsHolder, type UserDto } from '@task-manager/shared/model'

// Which actions of «Действия администратора» the viewer gets on a person’s card. The rules are the shared ones (rights.ts) that the
// server applies. The screen does not know the rights of other people, only whether they are an administrator, so a button is
// shown by what is known; a refusal the server still gives (403) is shown with its own text.

/** The person as the screen knows them. `lastLoginAt` tells whether the account was signed into (the server: a password is set or someone has signed in). */
type Target = Pick<UserDto, 'id' | 'role' | 'isAdmin' | 'disabled' | 'lastLoginAt'>

export interface AdminActionSet {
  /** «Сделать администратором» / «Снять права администратора»: only the owner, never on oneself or the owner. */
  setAdmin: boolean
  /** «Сбросить вход» for an account that was signed into (an administrator or the owner), «Новая ссылка-приглашение» before the first sign-in (right 1). */
  access: 'reset' | 'invite' | null
  /** «Новый пароль»: the link for someone who forgot the password and still has the code from the app — an administrator or the owner, for an account that has both. */
  password: boolean
  /** «Отключить»: right 4. The active reports are the caller’s check. */
  disable: boolean
  /** «Вернуть» for a disabled person: right 4. */
  unblock: boolean
}

/**
 * `signInSet`: the account has a password and a code from the app (EmployeeCardDto.signInSet). Not `lastLoginAt`, which survives
 * «Сбросить вход»; unknown counts as no, so no «Новый пароль» is offered by guess (the server answers 409 all the same).
 */
export function adminActionsFor(viewer: RightsHolder & { id: string }, user: Target, signInSet = false, isReport = false): AdminActionSet {
  const inUse = user.lastLoginAt !== null
  const holder = { id: user.id, role: user.role, isAdmin: user.isAdmin }
  const allowed = (action: Parameters<typeof checkAccountAction>[2]) => checkAccountAction(viewer, { ...holder, inUse }, action, isReport) === null
  if (user.disabled) return { setAdmin: false, access: null, password: false, disable: false, unblock: allowed('unblock') }
  return {
    setAdmin: checkRightsChange(viewer, holder, { admin: !user.isAdmin }) === null,
    access: allowed('reissue') ? (inUse ? 'reset' : 'invite') : null,
    password: signInSet && allowed('password'),
    disable: allowed('block'),
    unblock: false,
  }
}

/** What the confirmation of «Новый пароль» adds: what stays, and when «Сбросить вход» is the one to press instead. */
export const PASSWORD_NOTE =
  'Код из приложения, резервные коды, Telegram и нейросети останутся, а на всех устройствах придётся войти заново, когда сотрудник сменит пароль. Потерян телефон или в учётку мог зайти чужой — нужен «Сбросить вход».'

/** What the confirmation of a reset says: the person loses their way in until they go through the invitation again. */
export const RESET_WARNING =
  'Прежние пароль и код из приложения перестанут работать, Telegram и подключённые нейросети отключатся. Сотруднику придётся заново пройти настройку по новой ссылке-приглашению.'
