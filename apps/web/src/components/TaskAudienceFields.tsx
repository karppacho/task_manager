import { useId, useRef, useState } from 'react'
import { PHONE_QUERY, useMedia } from '../useMedia'
import { canSee, visibleAuthorId, type Task, type UserDto } from '@task-manager/shared/model'
import { fullName, type Lookup } from '../workspace'
import { useRefreshWorkloads } from './personBadges'
import { PersonStatus } from './TaskParts'
import type { TaskFormValues } from './TaskForm'
import { officeAudienceChoices, toggleAudienceIds, visibilityChange } from './taskAudienceChoices'
import './task-audience.css'

export function TaskAudienceFields({ values, lookup, people, viewer, parent, editing, change }: {
  values: TaskFormValues; lookup: Lookup; people: UserDto[]; viewer?: UserDto; parent?: Task; editing: boolean; change: (patch: Partial<TaskFormValues>) => void
}) {
  const refreshWorkloads = useRefreshWorkloads()
  const [previewId, setPreviewId] = useState(viewer?.id ?? '')
  const open = values.visibility === 'open'
  const offices = open ? values.audienceOfficeIds ?? [] : [], units = open ? values.audienceUnitIds ?? [] : []
  const ids = values.responsibleIds ?? (values.responsibleId ? [values.responsibleId] : [])
  const { divisions, standaloneOfficeIds } = officeAudienceChoices(lookup)
  const office = (id: string) => lookup.offices.has(id) && <label className="task-audience-child" key={id}>
    <input type="checkbox" checked={offices.includes(id)} onChange={e => change({ audienceOfficeIds: toggleAudienceIds(offices, [id], e.target.checked) })} />{lookup.offices.get(id)!.name}
  </label>
  const names = [...offices.map(id => lookup.offices.get(id)?.name), ...units.map(id => lookup.units.get(id)?.name)].filter(Boolean)
  const previewer = lookup.users.get(previewId)
  const draft = { authorId: viewer?.id ?? '', responsibleId: values.responsibleId, responsibleIds: ids,
    parentId: parent?.id ?? null, observerIds: [], coexecutorIds: values.coexecutorIds, visibility: values.visibility ?? 'private',
    audienceOfficeIds: offices, audienceUnitIds: units }
  const visible = previewer && canSee(previewer, draft, { org: lookup.org, parent })
  const previewAuthor = previewer && lookup.users.get(visibleAuthorId(draft, previewer.id, lookup.org))
  const creator = previewer?.id === viewer?.id
  const mobile = useMedia(PHONE_QUERY)
  const previewRegion = useId()
  const [previewExpanded, setPreviewExpanded] = useState<boolean | null>(null)
  const assigneeKey = ids.join(',')
  const initialAssignees = useRef(assigneeKey)
  const previewOpen = previewExpanded ?? (!mobile || editing || (ids.length > 0 && assigneeKey !== initialAssignees.current))
  return <div className="task-audience-layout"><div className="task-audience-fields">
    <div className="field"><span className="field-label">Видимость задачи</span>
      <div className="task-visibility" role="group" aria-label="Видимость задачи">{(['private', 'open'] as const).map(mode =>
        <button type="button" key={mode} aria-pressed={(open ? 'open' : 'private') === mode} onClick={() => {
          if (mode === values.visibility) return
          change(visibilityChange(mode, ids, people, editing))
        }}>{mode === 'open' ? 'Открытая' : 'Приватная'}</button>)}</div></div>
    {open && <>
      <div className="field"><span className="field-label">Отделы и офисы</span><details><summary>Выбрать отделы и офисы</summary><div className="task-audience-menu">
        {divisions.map(d => <div key={d.id}><label><input type="checkbox" checked={d.officeIds.every(id => offices.includes(id))} onChange={e => change({ audienceOfficeIds: toggleAudienceIds(offices, d.officeIds, e.target.checked) })} />{d.name} · все офисы</label>{d.officeIds.map(office)}</div>)}
        {standaloneOfficeIds.map(office)}
        {[...lookup.units.values()].map(unit => <label key={unit.id}><input type="checkbox" checked={units.includes(unit.id)} onChange={e => change({ audienceUnitIds: toggleAudienceIds(units, [unit.id], e.target.checked) })} />{unit.name}</label>)}
      </div></details><div className="task-audience-tags">{names.map((name, i) => <span key={i}>{name}</span>)}</div></div>
      <div className="field"><span className="field-label">Ответственные руководители</span><details onToggle={event => { if (event.currentTarget.open) refreshWorkloads() }}><summary>{ids.map(id => lookup.users.get(id)).filter((u): u is UserDto => !!u).map(u => <span key={u.id}>{fullName(u)} <PersonStatus userId={u.id} /></span>)}{!ids.length && 'Выбрать ответственных'}</summary>
        <div className="task-audience-menu">{people.map(u => <label key={u.id}><input type="checkbox" checked={ids.includes(u.id)} onChange={e => {
          const next = toggleAudienceIds(ids, [u.id], e.target.checked)
          change({ responsibleIds: next, responsibleId: next[0] ?? '', coexecutorIds: values.coexecutorIds.filter(id => !next.includes(id)) })
        }} />{fullName(u)} <PersonStatus userId={u.id} /></label>)}
        {!people.length && <span className="muted">Нет активных прямых подчинённых</span>}</div></details></div>
    </>}
  </div>{viewer && <aside className="task-audience-preview" aria-label="Предпросмотр задачи">
    <button className="task-audience-preview-trigger" type="button" aria-expanded={previewOpen} aria-controls={previewRegion} onClick={() => setPreviewExpanded(!previewOpen)}>
      <span aria-hidden="true">{previewOpen ? '▾' : '▸'}</span> Предпросмотр задачи
    </button>
    <div id={previewRegion} hidden={!previewOpen}>
    <label>Посмотреть от имени<select className="input" value={previewId} onChange={e => setPreviewId(e.target.value)}>
      <option value={viewer.id}>Постановщик</option>
      {[...lookup.users.values()].filter(u => !u.disabled && u.id !== viewer.id && (!lookup.treeUserIds || lookup.treeUserIds.has(u.id))).map(u => <option key={u.id} value={u.id}>{fullName(u)}</option>)}
    </select></label>
    {visible ? <><h3>{values.title || 'Новая задача'}</h3><dl>
      {creator && <><dt>Видимость</dt><dd>{open ? 'Открытая' : 'Приватная'}</dd>
        {open && <><dt>Кому открыта</dt><dd>{names.join(', ') || 'Аудитория не выбрана'}</dd></>}</>}
      {!creator && previewAuthor && <><dt>Постановщик</dt><dd>{fullName(previewAuthor)}</dd></>}
      <dt>{open ? 'Ответственные руководители' : 'Ответственный'}</dt><dd>{ids.flatMap(id => { const u = lookup.users.get(id); return u ? [fullName(u)] : [] }).join(', ') || 'Не выбран'}</dd>
      {creator && <><dt>Принимает результат</dt><dd>{fullName(viewer)}</dd></>}
    </dl></> : <p role="status">Задача недоступна</p>}
  </div></aside>}</div>
}
