import { useState, type FormEvent, type ReactNode } from 'react'
import { PlaceName, type FillOfficesResultDto, type PlaceDto } from '@task-manager/shared/model'
import { FormError } from '../api/errors'
import { ErrorNote, useAction } from '../components/ui'
import { adminApi } from './api'
import { ConfirmSheet } from './ConfirmSheet'
import { confirmPeopleFrom, deleteQuestion, fillResultText, leftWithout, peopleText, sortedPlaces, type PlaceKind } from './places'
import { grantedLabels, grantedText } from './rightsModel'
import type { TabProps } from './tabs'
import { useLoaded } from './useLoaded'
import './admin.css'
import { DivisionAdmin, OfficeEditor, UnitScopeEditor } from '../structure/StructureEditors'
import { ActionDisclosure } from '../structure/ActionDisclosure'
import { HeadsEditor } from '../structure/HeadsEditor'
import { fullName } from '../workspace'
import { SavedValues } from '../structure/SavedValues'

/** «Структура компании» (right 6): divisions, departments and shared physical offices. */
export function PlacesAdminTab({ onChanged, lookup }: TabProps) {
  const [tab, setTab] = useState<'division' | 'unit' | 'office'>('division')
  const [office, setOffice] = useState<string | null>(null)
  const [scope, setScope] = useState<string | null>(null)
  const [head, setHead] = useState<string | null>(null)
  const places = useLoaded(adminApi.places)
  // Names in the directory and the people counts change with every step: ask the list and the workspace again.
  const changed = async () => {
    await Promise.all([places.reload(), onChanged()])
  }

  function unitDetails(id: string) {
    const unit = lookup.units.get(id)
    const head = unit?.headUserId ? lookup.users.get(unit.headUserId) : null
    return (
      <dl className="structure-saved-facts">
        <div>
          <dt className="field-label">Руководитель</dt>
          <dd>{head ? fullName(head) : <span className="muted">Не назначен</span>}</dd>
        </div>
        <div>
          <dt className="field-label">Охват</dt>
          <dd><SavedValues
            values={unit?.divisionScope === 'all' ? ['Все подразделения'] : unit?.divisionIds.map(id => lookup.divisions.get(id)?.name ?? 'Недоступное подразделение') ?? []}
            empty="Не указано"
          /></dd>
        </div>
      </dl>
    )
  }

  function officeDetails(id: string) {
    const office = lookup.offices.get(id)
    return (
      <dl className="structure-saved-facts">
        <div>
          <dt className="field-label">Адрес</dt>
          <dd>{office?.address || <span className="muted">Не указан</span>}</dd>
        </div>
        <div>
          <dt className="field-label">Подразделения</dt>
          <dd><SavedValues values={office?.divisionIds.map(id => lookup.divisions.get(id)?.name ?? 'Недоступное подразделение') ?? []} empty="Без привязки к подразделению" /></dd>
        </div>
      </dl>
    )
  }

  return (
    <div className="structure-admin">
      <div className="toolbar">
        <div className="segmented" role="group" aria-label="Структура компании" data-help="admin.structure-tabs">
          {([['division', 'Подразделения'], ['unit', 'Отделы'], ['office', 'Офисы']] as const).map(([id, label]) => (
            <button key={id} className={tab === id ? 'is-active' : undefined} onClick={() => setTab(id)}>{label}</button>
          ))}
        </div>
      </div>
      <ErrorNote error={places.error} />
      {tab === 'division' && <DivisionAdmin lookup={lookup} onChanged={changed} />}
      {tab === 'unit' && (
        <PlaceSection kind="unit" title="Отделы" list={places.data?.units ?? null} loading={places.error == null} onChanged={changed} details={unitDetails} actions={id => <>
          <button type="button" onClick={() => setScope(id)}>Охват отдела</button>
          <button type="button" onClick={() => setHead(id)}>Назначить руководителя</button>
        </>} />
      )}
      {tab === 'office' && (
        <PlaceSection kind="office" title="Офисы" list={places.data?.offices ?? null} loading={places.error == null} onChanged={changed} details={officeDetails} actions={id => <button type="button" onClick={() => setOffice(id)}>Адрес и подразделения</button>}>
          <FillOffices onChanged={changed} />
        </PlaceSection>
      )}
      {office && <OfficeEditor id={office} lookup={lookup} onChanged={changed} onClose={() => setOffice(null)} />}
      {scope && <UnitScopeEditor id={scope} lookup={lookup} onChanged={changed} onClose={() => setScope(null)} />}
      {head && <HeadsEditor lookup={lookup} initial={[{ unitId: head, headUserId: lookup.units.get(head)?.headUserId ?? null }]} onChanged={changed} onClose={() => setHead(null)} />}
    </div>
  )
}

interface SectionProps {
  details?: (id: string) => ReactNode
  actions?: (id: string) => ReactNode
  kind: PlaceKind
  title: string
  list: PlaceDto[] | null
  loading: boolean
  onChanged: () => Promise<void>
  /** Under the list: what only this list has. */
  children?: ReactNode
}

const NOUN: Record<PlaceKind, { add: string; label: string; empty: string }> = {
  unit: { add: 'Новый отдел', label: 'Название отдела', empty: 'Отделов пока нет.' },
  office: { add: 'Новый офис', label: 'Название офиса', empty: 'Офисов пока нет.' },
}

function PlaceSection({ kind, title, list, loading, onChanged, children, details, actions }: SectionProps) {
  const [name, setName] = useState('')
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null)
  const [deleting, setDeleting] = useState<PlaceDto | null>(null)
  const adding = useAction()
  const renamer = useAction()
  const words = NOUN[kind]
  const sorted = list ? sortedPlaces(list) : null

  function add(event: FormEvent) {
    event.preventDefault()
    void adding.run(async () => {
      const parsed = PlaceName.safeParse(name)
      if (!parsed.success) throw new FormError(parsed.error.issues[0].message)
      await adminApi.createPlace(kind, parsed.data)
      setName('')
      await onChanged()
    })
  }

  function rename(event: FormEvent) {
    event.preventDefault()
    if (!renaming) return
    const place = sorted?.find((item) => item.id === renaming.id)
    void renamer.run(async () => {
      const parsed = PlaceName.safeParse(renaming.name)
      if (!parsed.success) throw new FormError(parsed.error.issues[0].message)
      if (parsed.data !== place?.name) {
        await adminApi.renamePlace(kind, renaming.id, parsed.data)
        await onChanged()
      }
      setRenaming(null)
    })
  }

  return (
    <section className="card admin-block" aria-label={title}>
      <h2 className="admin-title">
        {title}
        {sorted && <span className="muted"> · {sorted.length}</span>}
      </h2>

      <form className="admin-add" onSubmit={add} noValidate data-help="admin.place-add">
        <input className="input" maxLength={80} value={name} placeholder={words.add} aria-label={words.label} onChange={(e) => setName(e.target.value)} />
        <button type="submit" className="btn btn-primary btn-sm" disabled={adding.busy || name.trim() === ''}>
          Добавить
        </button>
      </form>
      <ErrorNote error={adding.error} />

      {sorted === null && loading && <p className="muted">Загружаем…</p>}
      {sorted?.length === 0 && <p className="muted">{words.empty}</p>}
      {sorted && sorted.length > 0 && (
        <ul className="admin-list">
          {sorted.map((place) =>
            renaming?.id === place.id ? (
              <li key={place.id} className="admin-row">
                <form className="admin-rename" onSubmit={rename} noValidate>
                  <input
                    className="input"
                    maxLength={80}
                    value={renaming.name}
                    aria-label={words.label}
                    autoFocus
                    onChange={(e) => setRenaming({ id: place.id, name: e.target.value })}
                  />
                  <div className="admin-row-actions">
                    <button type="submit" className="btn btn-primary btn-sm" disabled={renamer.busy}>
                      Сохранить
                    </button>
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => setRenaming(null)}>
                      Отмена
                    </button>
                  </div>
                  <ErrorNote error={renamer.error} />
                </form>
              </li>
            ) : (
              // Every row has the anchor: a tour lights the first one on the screen and only explains «Переименовать» and «Удалить».
              <li key={place.id} className="admin-row" data-help="admin.place-row">
                <div className="admin-row-main">
                  <div className="structure-row-heading">
                    <span className="admin-row-name">{place.name}</span>
                    <span className="muted">
                      {peopleText(place.people)}
                      {kind === 'unit' && place.rights && place.rights.length > 0 && ` · ${grantedText(place.rights)}`}
                    </span>
                  </div>
                  {details?.(place.id)}
                </div>
                <ActionDisclosure label={'Действия: ' + place.name}>
                  {actions?.(place.id)}
                  <button
                    type="button"
                    onClick={() => {
                      renamer.clear()
                      setRenaming({ id: place.id, name: place.name })
                    }}
                  >
                    Переименовать
                  </button>
                  <button type="button" className="record-danger" onClick={() => setDeleting(place)}>
                    Удалить
                  </button>
                </ActionDisclosure>
              </li>
            ),
          )}
        </ul>
      )}

      {children}

      {deleting && <DeletePlace kind={kind} place={deleting} onDeleted={onChanged} onClose={() => setDeleting(null)} />}
    </section>
  )
}

interface DeleteProps {
  kind: PlaceKind
  place: PlaceDto
  onDeleted: () => Promise<void>
  onClose: () => void
}

/**
 * «Удалить «…»?»: with the number of people who will be left without it. The server compares that number with the real one;
 * when somebody moved in meanwhile it answers 409 with the real number, the window shows it and asks again.
 */
function DeletePlace({ kind, place, onDeleted, onClose }: DeleteProps) {
  const [people, setPeople] = useState(place.people)
  const action = useAction()
  const left = leftWithout(kind, people)

  async function confirm() {
    const deleted = await action.run(async () => {
      try {
        await adminApi.deletePlace(kind, place.id, people)
      } catch (error) {
        const real = confirmPeopleFrom(error)
        if (real !== null) setPeople(real)
        throw error
      }
      await onDeleted()
    })
    if (deleted) onClose()
  }

  return (
    <ConfirmSheet title={deleteQuestion(place.name)} confirmLabel="Удалить" danger busy={action.busy} error={action.error} onConfirm={() => void confirm()} onClose={onClose}>
      {left && <p>{left}.</p>}
      {kind === 'unit' && place.rights && place.rights.length > 0 && (
        <p>Отдел выдаёт права — {grantedLabels(place.rights)}. После удаления его сотрудники их потеряют.</p>
      )}
      <p className="muted">Удаление нельзя отменить.</p>
    </ConfirmSheet>
  )
}

/** «Заполнить пустые офисы по руководителям»: one pass, with the question first and the result after. */
function FillOffices({ onChanged }: { onChanged: () => Promise<void> }) {
  const [asking, setAsking] = useState(false)
  const [result, setResult] = useState<FillOfficesResultDto | null>(null)
  const action = useAction()

  async function fill() {
    const done = await action.run(async () => {
      setResult(await adminApi.fillOffices())
      await onChanged()
    })
    if (done) setAsking(false)
  }

  return (
    <div className="admin-fill">
      <button
        type="button"
        className="chip"
        data-help="admin.fill-offices"
        onClick={() => {
          action.clear()
          setAsking(true)
        }}
      >
        Заполнить пустые офисы по руководителям
      </button>
      {result && (
        <p className="form-notice" role="status">
          {fillResultText(result)}
        </p>
      )}
      {asking && (
        <ConfirmSheet title="Заполнить пустые офисы?" confirmLabel="Заполнить" busy={action.busy} error={action.error} onConfirm={() => void fill()} onClose={() => setAsking(false)}>
          <p>Каждому, у кого офис не указан, будет поставлен офис его руководителя. У кого офис уже есть — не меняется; если офиса нет и у руководителя, человек пропускается.</p>
          <p className="muted">
            За одно нажатие заполняется один уровень структуры: подчинённые тех, кому офис только что подставили, получат его при следующем нажатии.
          </p>
        </ConfirmSheet>
      )}
    </div>
  )
}
