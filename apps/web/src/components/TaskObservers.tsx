import { responsibleIdsOf } from '@task-manager/shared/model'
import { useState, type FormEvent } from 'react'
import { canAssign, canManageObservers, type Task, type UserDto } from '@task-manager/shared/model'
import { DEMO, serverApi } from '../api'
import { findUser, fullName, byName, type Lookup } from '../workspace'
import { PersonLink } from '../people/PersonLink'
import { Avatar } from './TaskParts'
import { PeoplePicker } from './PeoplePicker'
import { TaskCardDialog } from './TaskCardDialog'
import { ErrorNote, useAction } from './ui'

export function TaskObservers({ task, viewer, lookup, refresh }: { task: Task; viewer: UserDto; lookup: Lookup; refresh?: () => Promise<void> }) {
  const [open, setOpen] = useState(false)
  const [ids, setIds] = useState(task.observerIds)
  const action = useAction()
  const participants = new Set([task.authorId, ...responsibleIdsOf(task), ...task.coexecutorIds])
  const options = [...lookup.users.values()].filter(user => task.observerIds.includes(user.id) || (!participants.has(user.id) && !user.disabled && canAssign(viewer, user.id, lookup.org))).sort(byName)
  function save(event: FormEvent) {
    event.preventDefault()
    if (ids.length > 20 || !canManageObservers(viewer, task)) return
    void action.run(async () => {
      await serverApi.setObservers(task.id, { userIds: ids })
      await refresh?.()
      setOpen(false)
    })
  }
  return <div className="task-card-property is-wide">
    <div className="task-card-property-label"><span>Наблюдатели {task.observerIds.length}</span>{!DEMO && canManageObservers(viewer, task) && <button type="button" className="link-button" onClick={() => { setIds(task.observerIds); action.clear(); setOpen(true) }}>Изменить</button>}</div>
    <div className="task-card-property-value">{task.observerIds.length ? task.observerIds.map(id => <div className="task-card-person" key={id}><Avatar user={findUser(lookup, id)} /><PersonLink user={findUser(lookup, id)} /></div>) : <span className="muted">Не добавлены</span>}</div>
    {open && <TaskCardDialog title="Наблюдатели" onClose={() => setOpen(false)}><form className="form" onSubmit={save}>
      <p>Читают задачу и файлы, участвуют в обсуждении и получают уведомления. Не сдают и не принимают результат.</p>
      <PeoplePicker mode="multi" label="Найти сотрудника" options={options} value={ids} onChange={setIds} placeholder="Имя сотрудника" autoFocus />
      <p className="muted">Выбрано {ids.length} из 20. Ответственный, постановщик и соисполнители показаны отдельно.</p>
      {ids.length > 20 && <p role="alert">Можно добавить не более 20 наблюдателей.</p>}
      {ids.filter(id => !lookup.users.has(id)).map(id => <p key={id}>{fullName(findUser(lookup, id))} <button type="button" className="link-button" onClick={() => setIds(ids.filter(value => value !== id))}>Убрать</button></p>)}
      <ErrorNote error={action.error} />
      <div className="form-actions"><button type="submit" className="btn btn-primary" disabled={action.busy || ids.length > 20}>Сохранить</button><button type="button" className="btn btn-secondary" onClick={() => setOpen(false)}>Отмена</button></div>
    </form></TaskCardDialog>}
  </div>
}
