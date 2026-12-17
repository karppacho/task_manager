import { useState } from 'react'
import { buildOrg, type DirectionSettingsPerson } from '@task-manager/shared/model'
import { DEMO } from '../api'
import { request } from '../api/http'
import { peopleApi } from '../api/server'
import { ErrorNote, Sheet, useAction } from '../components/ui'
import { fullName } from '../workspace'
import type { TabProps } from './tabs'
import { useLoaded } from './useLoaded'
import './directions.css'

/** The preview shows the selected person's structural audience. No action runs as the selected employee. */
export function DirectionsTab({ lookup, onChanged }: TabProps) {
  const [demoPeople, setDemoPeople] = useState(() => [...lookup.users.values()])
  const source = useLoaded(() => DEMO ? Promise.resolve([]) : request<DirectionSettingsPerson[]>('GET', '/admin/directions'))
  const people = DEMO ? demoPeople : source.data ?? []
  const org = buildOrg(people)
  const byId = new Map(people.map(person => [person.id, person]))
  const [targetId, setTargetId] = useState('')
  const [viewerId, setViewerId] = useState('')
  const [preview, setPreview] = useState<'tree' | 'poll' | null>(null)
  const action = useAction()
  const target = byId.get(targetId) ?? people.find(person => person.isDirectionRoot) ?? people[0]
  const reports = target ? people.filter(person => !person.disabled && org.isBelow(person.id, target.id)) : []
  const viewer = reports.find(person => person.id === viewerId) ?? reports[0]
  const rootId = viewer ? org.directionRootOf(viewer.id) : null
  const scope = viewer ? org.viewerScopeOf(viewer.id) : new Set<string>()
  const audience = rootId ? `Направление: ${fullName(byId.get(rootId)!)}` : 'Вся компания'
  const active = people.filter(person => !person.disabled && scope.has(person.id))
  async function toggle() {
    if (!target) return
    const enabled = !target.isDirectionRoot
    await action.run(async () => {
      if (DEMO) setDemoPeople(rows => rows.map(row => row.id === target.id ? { ...row, isDirectionRoot: enabled } : row))
      else {
        await peopleApi.update(target.id, { isDirectionRoot: enabled })
        await Promise.all([source.reload(), onChanged()])
      }
    })
  }
  return <section className="card admin-block direction-settings">
    <h2 className="admin-title">Настройки направлений</h2>
    {!DEMO && <ErrorNote error={source.error} />}
    <ErrorNote error={action.error} />
    {target ? <div className="direction-settings-grid">
      <section className="direction-settings-panel">
        <h3>Руководитель направления</h3>
        <label>Сотрудник<select value={target.id} disabled={action.busy} onChange={event => { setTargetId(event.target.value); setViewerId(''); setPreview(null) }}>
          {[true, false].map(withReports => <optgroup key={String(withReports)} label={withReports ? 'Есть подчинённые' : 'Пока без подчинённых'}>
            {people.filter(person => Boolean(org.reportsOf(person.id).length) === withReports).map(person =>
              <option key={person.id} value={person.id}>{fullName(person)}{person.isDirectionRoot ? ' · включено' : ''}{person.disabled ? ' · отключён' : ''}</option>)}
          </optgroup>)}
        </select></label>
        <label className="direction-setting-switch"><span><strong>Отдельное направление</strong><small>{target.isDirectionRoot ? 'Включено' : 'Выключено'}</small></span>
          <input type="checkbox" role="switch" aria-label="Отдельное направление" aria-describedby="direction-effect"
            checked={!!target.isDirectionRoot} disabled={action.busy} onChange={() => void toggle()} />
        </label>
        <p id="direction-effect" className="muted">Настройка задаёт, какое дерево, опрос и недельные итоги увидят подчинённые. В поручении сверху они увидят руководителя направления в поле «Постановщик».</p>
      </section>
      <section className="direction-settings-panel">
        <h3>Что видит подчинённый</h3>
        {viewer ? <><label>Посмотреть глазами сотрудника<select value={viewer.id} onChange={event => setViewerId(event.target.value)}>
          {reports.map(person => <option key={person.id} value={person.id}>{fullName(person)}</option>)}
        </select></label><p aria-live="polite">{audience}</p>
          <div className="direction-actions"><button className="btn btn-primary" onClick={() => setPreview('tree')}>Открыть дерево</button>
            <button className="btn" onClick={() => setPreview('poll')}>Открыть опрос</button></div></>
          : <p className="muted">У сотрудника пока нет подчинённых. Настройку можно включить заранее.</p>}
      </section>
    </div> : <p className="muted">{source.data ? 'Нет сотрудников.' : source.error ? 'Не удалось загрузить сотрудников.' : 'Загружаем сотрудников…'}</p>}
    {preview && viewer && <Sheet title={preview === 'tree' ? 'Дерево подчинения' : 'Кандидаты опроса'} caption={`${fullName(viewer)} · ${audience}`} onClose={() => setPreview(null)}>
      {preview === 'poll' ? <ul>{active.filter(person => person.id !== viewer.id).map(person => <li key={person.id}>{fullName(person)}</li>)}</ul>
        : <DirectionTree people={people.filter(person => scope.has(person.id))} />}
    </Sheet>}
  </section>
}

function DirectionTree({ people }: { people: DirectionSettingsPerson[] }) {
  const org = buildOrg(people)
  const byId = new Map(people.map(person => [person.id, person]))
  function branch(person: DirectionSettingsPerson): React.ReactNode {
    const reports = org.reportsOf(person.id)
    return <li key={person.id}>{fullName(person)}{reports.length > 0 && <ul>{reports.map(id => branch(byId.get(id)!))}</ul>}</li>
  }
  return <ul>{people.filter(person => org.managerOf(person.id) === null).map(branch)}</ul>
}
