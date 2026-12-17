import { useEffect, useId, useState } from 'react'
import { canAssign, hasRight, normalizeSearch, responsibleIdsOf, type Task, type UserDto } from '@task-manager/shared/model'
import { serverApi } from '../api'
import { apiErrorBody } from '../api/errors'
import { activeUsers, findUser, fullName, type Lookup } from '../workspace'
import { PeoplePicker } from './PeoplePicker'
import { Avatar, PersonStatus } from './TaskParts'
import { useRefreshWorkloads } from './personBadges'
import { canReplaceHot, ErrorNote, useAction } from './ui'
import './responsible-editor.css'

interface EditorProps {
  task: Task
  declinedById?: string | null
  openResponsibleCandidateIds?: string[]
  viewer: UserDto
  lookup: Lookup
  refresh?: () => Promise<void>
  onOpenTask: (id: string) => void
  onCancel: () => void
}

interface ChecklistProps {
  users: UserDto[]
  label: string
  selected: string[]
  onChange: (ids: string[]) => void
  disabled: boolean
}

function ResponsibleChecklist({ users, label, selected, onChange, disabled }: ChecklistProps) {
  const inputId = useId()
  const [query, setQuery] = useState('')
  const words = normalizeSearch(query).split(/\s+/).filter(Boolean)
  const shown = users.filter(user => {
    const text = normalizeSearch(`${fullName(user)} ${user.jobTitle ?? ''}`)
    return words.every(word => text.includes(word))
  })
  const checked = new Set(selected)
  return (
    <div className="field">
      <div className="team-label">
        <label className="field-label" htmlFor={inputId}>{label}</label>
        <span aria-live="polite">Выбрано {selected.length}</span>
      </div>
      <input type="search" className="input" placeholder="Имя или должность" id={inputId} autoComplete="off"
        value={query} disabled={disabled} onChange={event => setQuery(event.target.value)}
        onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.preventDefault() }} />
      <div className="team-list" role="group" aria-label="Сотрудники">
        {shown.map(user => (
          <label key={user.id} className="check-row team-row">
            <input type="checkbox" checked={checked.has(user.id)} disabled={disabled} onChange={event =>
              onChange(event.target.checked ? [...selected, user.id] : selected.filter(id => id !== user.id))} />
            <span className="team-row-copy">
              <span className="team-name">{fullName(user)} <PersonStatus userId={user.id} /></span>
              {user.jobTitle && <span className="picker-job">{user.jobTitle}</span>}
            </span>
          </label>
        ))}
        {!shown.length && <div className="picker-empty">{users.length ? 'Никого не нашли' : 'Нет доступных сотрудников'}</div>}
      </div>
    </div>
  )
}

function TeamMembershipEditor({ task, original, lookup, onBack, onCancel, refresh }: Pick<EditorProps, 'task' | 'lookup' | 'onCancel' | 'refresh'> & {
  original: Task
  onBack: () => void
}) {
  const action = useAction()
  const ids = responsibleIdsOf(original)
  const [remaining, setRemaining] = useState(ids)
  const removed = ids.filter(id => !remaining.includes(id))
  const stale = task.updatedAt !== original.updatedAt || !!task.declinedAt
  const canSave = !action.busy && !stale && remaining.length > 0 && removed.length > 0

  function save() {
    if (!canSave) return
    void action.run(async () => {
      await serverApi.removeResponsibles(task.id, { responsibleIds: removed, expectedUpdatedAt: original.updatedAt })
      await refresh?.()
      onCancel()
    })
  }

  return (
    <form className="form inline-edit team-editor" onSubmit={event => { event.preventDefault(); save() }}
      onKeyDown={event => {
        if (event.key !== 'Escape') return
        event.preventDefault()
        event.stopPropagation()
        if (!action.busy) onBack()
      }}>
      <ResponsibleChecklist label={task.visibility === 'open' ? 'Ответственные руководители' : 'Ответственные'}
        users={ids.map(id => findUser(lookup, id))} selected={remaining} disabled={action.busy || stale}
        onChange={next => { action.clear(); setRemaining(next) }} />
      <div className="team-hint">
        {stale ? 'Данные изменились. Откройте окно заново и проверьте выбор.' :
          'Снимите отметки с тех, кого нужно убрать. Оставьте хотя бы одного ответственного.'}
      </div>
      <ErrorNote error={action.error} />
      <div className="form-actions">
        <button className="btn btn-primary btn-sm" type="submit" disabled={!canSave}>{action.busy ? 'Сохраняем…' : 'Сохранить'}</button>
        <button className="btn btn-secondary btn-sm" type="button" disabled={action.busy} onClick={onBack}>Назад</button>
      </div>
    </form>
  )
}

export function ResponsibleEditor({ task, declinedById, openResponsibleCandidateIds, viewer, lookup, refresh, onOpenTask, onCancel }: EditorProps) {
  const action = useAction()
  const replaceLabel = useId()
  const refreshWorkloads = useRefreshWorkloads()
  useEffect(() => { refreshWorkloads() }, [refreshWorkloads])

  // Keep the version the person actually opened, even if a live update arrives while editing.
  const [original] = useState(task)
  const [mode, setMode] = useState<'add' | 'replace' | 'members'>(task.declinedAt ? 'replace' : 'add')
  const [selected, setSelected] = useState<string[]>([])
  const [replacement, setReplacement] = useState('')
  const [selectedMember, setSelectedMember] = useState('')
  const currentIds = responsibleIdsOf(task)
  const originalIds = responsibleIdsOf(original)
  const adding = mode === 'add' && !task.declinedAt
  const team = originalIds.length > 1
  const fromId = task.declinedAt ? declinedById ?? task.responsibleId : team ? selectedMember : original.responsibleId
  const canEditAcrossBranches = viewer.id === task.authorId || hasRight(viewer, 'edit_tasks')
  const candidates = activeUsers(lookup).filter(user =>
    !currentIds.includes(user.id) && !task.observerIds.includes(user.id) &&
    (canEditAcrossBranches || lookup.org.isBelow(user.id, viewer.id)) &&
    (task.visibility !== 'open' || (openResponsibleCandidateIds?.includes(user.id) ?? user.managerId === task.authorId)) &&
    (lookup.assignableUserIds?.has(user.id) ?? canAssign(viewer, user.id, lookup.org)))
  const additions = selected.filter(id => !currentIds.includes(id))
  const targetIds = adding ? additions : replacement ? [replacement] : []
  const unavailable = targetIds.some(id => !candidates.some(user => user.id === id)) ||
    (!adding && original.updatedAt !== task.updatedAt)
  const canSave = !unavailable && targetIds.length > 0 && (adding || !!fromId)
  const label = adding ? (additions.length ? `Добавить (${additions.length})` : 'Добавить') : 'Заменить'
  const conflictId = apiErrorBody(action.error)?.conflictingTaskId

  if (mode === 'members') {
    return <TeamMembershipEditor task={task} original={original} lookup={lookup} refresh={refresh}
      onBack={() => setMode('replace')} onCancel={onCancel} />
  }

  function save(replaceHot = false) {
    if (action.busy || !canSave) return
    void action.run(async () => {
      if (adding) {
        await serverApi.addResponsibles(task.id, {
          responsibleIds: additions,
          ...(replaceHot && conflictId ? { replaceHotTaskId: conflictId } : {}),
        })
      } else {
        await serverApi.replaceResponsible(task.id, {
          fromResponsibleId: fromId,
          toResponsibleId: replacement,
          expectedUpdatedAt: original.updatedAt,
          ...(replaceHot && conflictId ? { replaceHotTaskId: conflictId } : {}),
        })
      }
      await refresh?.()
      onCancel()
    })
  }

  return (
    <form className="form inline-edit team-editor" onSubmit={event => { event.preventDefault(); save() }}
      onKeyDown={event => {
        if (event.key !== 'Escape') return
        event.preventDefault()
        event.stopPropagation()
        if (!action.busy) onCancel()
      }}>
      <div className="segmented" role="group" aria-label="Действие">
        <button type="button" className={adding ? 'is-active' : ''} aria-pressed={adding} disabled={action.busy || !!task.declinedAt}
          onClick={() => { action.clear(); setMode('add') }}>Добавить</button>
        <button type="button" className={!adding ? 'is-active' : ''} aria-pressed={!adding} disabled={action.busy}
          onClick={() => { action.clear(); setMode('replace') }}>Заменить</button>
      </div>
      {!adding && team && !task.declinedAt ? (
        <div className="field">
          <div className="team-label">
            <span className="field-label" id={replaceLabel}>Кого заменить</span>
            <button type="button" className="link-button" disabled={action.busy}
              onClick={() => { action.clear(); setMode('members') }}>Изменить состав</button>
          </div>
          <div className="team-list replace-list" role="radiogroup" aria-labelledby={replaceLabel}>
            {originalIds.map(id => {
              const user = findUser(lookup, id)
              return (
                <label key={id} className="check-row team-row">
                  <input type="radio" name={replaceLabel} checked={fromId === id} disabled={action.busy}
                    onChange={() => { action.clear(); setSelectedMember(id) }} />
                  <span className="team-row-copy">
                    <span className="team-name">{fullName(user)}</span>
                    {user.jobTitle && <span className="picker-job">{user.jobTitle}</span>}
                  </span>
                </label>
              )
            })}
          </div>
        </div>
      ) : <div className="field">
        <span className="field-label">{adding ? 'Уже назначены' : 'Кого заменяем'}</span>
        <div>{(adding ? currentIds : [fromId]).map(id => {
          const user = findUser(lookup, id)
          return <div key={id} className="task-card-person"><Avatar user={user} /><span>{fullName(user)}</span></div>
        })}</div>
      </div>}
      {adding ? (
        <ResponsibleChecklist label="Кого добавить" users={candidates} selected={additions} disabled={action.busy}
          onChange={ids => { action.clear(); setSelected(ids) }} />
      ) : (
        <PeoplePicker mode="single" label="Новый ответственный" options={candidates} value={replacement}
          onChange={id => { action.clear(); setReplacement(id) }} placeholder="Имя или должность" />
      )}
      <div className="team-hint">
        {unavailable ? 'Данные изменились. Откройте окно заново и проверьте выбор.' :
          task.declinedAt ? 'После отказа сначала замените ответственного или измените срок.' :
          adding ? 'Статус и прогресс сохранятся. Новые ответственные увидят подзадачи, обсуждение и файлы.' :
          team ? 'Остальные продолжат работу. Статус и прогресс задачи сохранятся.' :
          'Задача вернётся в статус «Новая». Новому ответственному нужно будет взять её в работу.'}
      </div>
      <ErrorNote error={action.error} lookup={lookup} onOpenTask={onOpenTask} busy={action.busy}
        onReplaceHot={conflictId && canReplaceHot(action.error, viewer, lookup, task.authorId) ? () => save(true) : undefined} />
      <div className="form-actions">
        <button className="btn btn-primary btn-sm" type="submit" disabled={!canSave || action.busy}>{action.busy ? 'Сохраняем…' : label}</button>
        <button className="btn btn-secondary btn-sm" type="button" disabled={action.busy} onClick={onCancel}>Отмена</button>
      </div>
    </form>
  )
}
