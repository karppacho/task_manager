import type { CreateUserResponse, UserDto, WorkspaceDto } from '@task-manager/shared/model'
import { ErrorNote, Sheet } from '../components/ui'
import { Avatar } from '../components/TaskParts'
import { InviteForm } from '../people/InviteForm'
import { InviteLinkCard } from '../people/InviteLinkCard'
import { fullName } from '../workspace'
import { ConfirmSheet } from './ConfirmSheet'
import { AdminFlagSheet } from './card/AdminFlagSheet'
import { PASSWORD_NOTE, RESET_WARNING } from './card/actions'
import { OwnershipSheet } from './OwnershipSheet'
import { ACCESS_LABELS, accessLevelLabel, type AccessAction } from './usersAccessModel'
import type { AccessDialog, UsersAccessFlow, UsersAccessState } from './usersAccessFlow'

function Effects({ action }: { action: AccessAction }) {
  switch (action) {
    case 'sessions': return <>
      <p>Сотрудник выйдет из приложения на всех устройствах. Открытые подключения и push-подписки будут отозваны.</p>
      <div className="ua-notice"><strong>Способы входа останутся</strong>Пароль, код из приложения и резервные коды не меняются. Telegram и подключённые нейросети (MCP) сохраняются.</div>
    </>
    case 'password': return <>
      <p>Будет создана одноразовая ссылка для смены пароля. Прежняя ссылка для нового пароля перестанет работать.</p>
      <p>{PASSWORD_NOTE}</p>
    </>
    case 'reset': return <>
      <div className="ua-notice ua-danger-notice"><strong>Прежний вход перестанет работать</strong>{RESET_WARNING} Все сессии закроются; резервные коды будут сброшены.</div>
      <p>Адрес email для восстановления и его подтверждение будут удалены. Прежние ссылки восстановления и подтверждения адреса перестанут работать.</p>
      <p>Адрес восстановления нужно будет указать и подтвердить заново. Новую ссылку-приглашение передайте лично: письмо автоматически не отправляется.</p>
    </>
    case 'disable': return <>
      <p>Сотрудник сразу выйдет на всех устройствах и больше не сможет войти. Telegram, уведомления и подключённые нейросети будут отключены.</p>
      <p>Учётная запись останется в списке отключённых. Вернуть её можно позже; пароль и второй фактор сохранятся.</p>
      <div className="ua-notice">Отключение невозможно, пока есть активные подчинённые или сотрудник возглавляет отдел.</div>
    </>
    case 'unblock': return <>
      <p>Учётная запись снова станет доступна. Пароль и код из приложения останутся прежними.</p>
      <p>Telegram и нейросети придётся подключить заново. Прежние сессии не восстановятся.</p>
      <div className="ua-notice">Если личный руководитель отключён, сначала нужно вернуть его или сменить сотруднику руководителя.</div>
    </>
    case 'revoke': return <>
      <p>Эта ссылка-приглашение перестанет работать. Начать регистрацию по ней больше не получится.</p>
      <p>Учётная запись сотрудника останется. При необходимости можно создать новую ссылку и передать её лично.</p>
      <div className="ua-notice">Отзывается только выбранное действующее приглашение. Уже завершённая регистрация этим действием не отменяется.</div>
    </>
    case 'reinvite': return <>
      <p>Прежняя ссылка-приглашение перестанет работать. Будет создана новая одноразовая ссылка для настройки входа.</p>
      <p>Передайте новую ссылку сотруднику лично. Это действие не отправляет письмо.</p>
    </>
    default: return null
  }
}
const COMPLETED: Partial<Record<AccessAction, string>> = {
  sessions: 'Сессии сброшены', password: 'Ссылка для нового пароля создана', reset: 'Вход сброшен',
  disable: 'Сотрудник отключён', unblock: 'Сотрудник возвращён', grant: 'Администратор назначен',
  'remove-admin': 'Права администратора сняты', revoke: 'Приглашение отозвано', reinvite: 'Новая ссылка создана', invite: 'Приглашение создано',
}
function Target({ user }: { user: UserDto }) {
  return <div className="ua-target"><Avatar user={user} /><div><strong>{fullName(user)}</strong><p>{user.jobTitle || 'Роль не указана'} · {accessLevelLabel(user)}</p></div></div>
}
export function UsersAccessDialog({ state, flow, workspace, viewer }: {
  state: UsersAccessState; flow: UsersAccessFlow; workspace: WorkspaceDto; viewer: UserDto
}) {
  const dialog = state.dialog
  if (!dialog) return null
  const { command, target, key } = dialog
  const close = () => flow.closeDialog(key)
  const action = command.action
  const execute = () => { void flow.execute(key).catch(() => {}) }
  if (dialog.phase === 'loading') return <Sheet title="Проверяем доступ" onClose={close}>
    <div className="ua-dialog" data-state="loading"><p role="status">Проверяем текущие полномочия и состояние учётной записи…</p></div>
  </Sheet>
  if (dialog.phase === 'blocked') return <Sheet title="Действие недоступно" onClose={close}>
    <div className="ua-dialog" data-state="blocked">
      <ErrorNote error={dialog.error} />
      <p>Не удалось подтвердить действие. Обновите реестр перед новой попыткой.</p>
      {['revoke', 'reinvite', 'reset'].includes(action) && <p>Приглашение могло истечь, быть отозвано или использовано; повторный запрос может иметь другой результат.</p>}
      <div className="form-actions"><button className="btn btn-primary" onClick={() => { close(); void flow.load() }}>Обновить реестр</button><button className="btn btn-secondary" onClick={close}>Закрыть</button></div>
    </div>
  </Sheet>
  if (dialog.phase === 'success') return <Success dialog={dialog} flow={flow} />
  if (action === 'ownership' && target) return <OwnershipSheet
    user={target.user} viewer={state.data?.viewer ?? viewer} onChanged={() => flow.changedExternally()} onClose={close}
  />
  if ((action === 'grant' || action === 'remove-admin') && target) return <AdminFlagSheet
    user={target.user}
    personal={null}
    save={async () => await flow.execute(key) as UserDto}
    onSaved={async () => {}}
    // Its original success close follows onSaved; the registry now shows the committed result instead.
    onClose={() => { if (flow.getSnapshot().dialog?.phase !== 'success') close() }}
  />
  if (action === 'invite' && state.data) return <Sheet title="Новый сотрудник" onClose={close}>
    <div className="ua-dialog ua-invite" data-state="invite">
      <p>Создайте учётную запись и получите ссылку для личной передачи. Письмо автоматически не отправляется.</p>
      <InviteForm
        workspace={{ ...workspace, me: state.data.viewer, users: state.data.rows.map(row => row.user) }}
        users={state.data.rows.map(row => row.user)}
        create={async input => await flow.execute(key, input) as CreateUserResponse}
        onCreated={async () => {}}
      />
    </div>
  </Sheet>
  return <ConfirmSheet
    title={action === 'password' ? 'Новый пароль?' : `${ACCESS_LABELS[action]}?`}
    confirmLabel={action === 'password' || action === 'reinvite' ? 'Создать ссылку' : ACCESS_LABELS[action]}
    danger={['sessions', 'reset', 'disable', 'revoke'].includes(action)}
    busy={dialog.busy}
    error={null}
    onConfirm={execute}
    onClose={close}
  >
    <div className="ua-dialog" data-state={action}>
      {target && <Target user={target.user} />}
      <Effects action={action} />
    </div>
  </ConfirmSheet>
}

function Success({ dialog, flow }: { dialog: AccessDialog; flow: UsersAccessFlow }) {
  const { result, target, command } = dialog
  const action = command.action
  const user = result && 'user' in result ? result.user : result && 'isAdmin' in result ? result : target?.user
  const link = result && 'inviteUrl' in result ? result : undefined
  return <Sheet title="Готово" onClose={() => flow.closeDialog(dialog.key)}>
    <div className="ua-dialog" data-state="success">
      <div className="ua-success-icon" aria-hidden="true">✓</div>
      <h3>{COMPLETED[action]}</h3>
      {user && <Target user={user} />}
      {action === 'sessions' && <p>Сотрудник сможет снова войти с прежними паролем и вторым фактором. Telegram и подключённые нейросети сохранены.</p>}
      {action === 'reset' && <p>Прежние способы входа и адрес восстановления сброшены. Сотруднику нужно заново настроить вход, указать и подтвердить адрес восстановления.</p>}
      {action === 'disable' && <p>Вход и подключения отозваны. Учётная запись сохранена; при необходимости её можно вернуть.</p>}
      {action === 'unblock' && <p>Можно войти с прежним паролем и вторым фактором. Telegram и нейросети нужно подключить заново.</p>}
      {action === 'revoke' && <p>Выбранная ссылка больше не работает. Учётная запись сотрудника сохранена.</p>}
      {(action === 'grant' || action === 'remove-admin') && <p>Уровень доступа обновлён. Должность и связи с руководителем сохранены. Административный статус сам по себе не даёт права принимать результат задачи.</p>}
      {link && user && <>
        <div className="ua-notice"><strong>Ссылка не отправлялась по почте</strong>Скопируйте её и передайте по согласованному каналу.</div>
        <InviteLinkCard invite={{ user, link, kind: action === 'password' ? 'password' : undefined }} onClose={() => flow.closeDialog(dialog.key)} />
      </>}
      {Boolean(flow.getSnapshot().refreshError) && <div className="ua-notice ua-warning">Изменение выполнено, но не удалось обновить данные. Повторите только обновление.<button className="text-button" onClick={() => void flow.changedExternally().catch(() => {})}>Обновить данные</button></div>}
      <div className="form-actions"><button className="btn btn-primary" onClick={() => flow.closeDialog(dialog.key)}>Закрыть</button></div>
    </div>
  </Sheet>
}
