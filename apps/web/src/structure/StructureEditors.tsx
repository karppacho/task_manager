import { ActionDisclosure } from './ActionDisclosure'
import { useRef, useState } from 'react'
import { DepartmentDivisions, DivisionInput, OfficeStructureInput, type DepartmentDivisionsPreviewDto, type DivisionDto } from '@task-manager/shared/model'
import { FormError, errorCode } from '../api/errors'
import { ErrorNote, Field, Sheet, useAction } from '../components/ui'
import { ConfirmSheet } from '../admin/ConfirmSheet'
import { fullName, type Lookup } from '../workspace'
import { structureApi } from './api'
import { IdChoices, MembershipField } from './DivisionFields'
import { SavedValues } from './SavedValues'
function checked<T>(result: {
  success: true
  data: T
} | {
  success: false
  error: {
    issues: {
      message: string
    }[]
  }
}): T {
  if (!result.success) throw new FormError(result.error.issues[0]?.message ?? 'Проверьте поля.')
  return result.data
}
export function OfficeEditor({
  id,
  lookup,
  onChanged,
  onClose
}: {
  id: string
  lookup: Lookup
  onChanged: () => Promise<void>
  onClose: () => void
}) {
  const office = lookup.offices.get(id)
  const [address, setAddress] = useState(office?.address ?? '')
  const [divisionIds, setDivisionIds] = useState(office?.divisionIds ?? [])
  const action = useAction()
  async function save() {
    await action.run(async () => {
      await structureApi.office(id, checked(OfficeStructureInput.safeParse({ address: address.trim() || null, divisionIds })))
      await onChanged()
      onClose()
    })
  }
  return (
    <Sheet title={`Офис «${office?.name ?? ''}»`} onClose={onClose}>
      <form className="form structure-editor" onSubmit={event => { event.preventDefault(); void save() }}>
        <Field label="Адрес" hint="Отдельно от названия офиса. Старое название не разбирается автоматически.">
          <input className="input" maxLength={300} value={address} onChange={e => setAddress(e.target.value)} />
        </Field>
        <IdChoices admin label="Подразделения в этом офисе" items={[...lookup.divisions.values()]} value={divisionIds} onChange={setDivisionIds} />
        <p className="muted">Один физический офис может обслуживать несколько подразделений. Связь не меняет людей и их права; офис можно назначать независимо от неё.</p>
        <ErrorNote error={action.error} />
        <div className="form-actions">
          <button className="btn btn-primary" disabled={action.busy}>Сохранить</button>
          <button type="button" className="btn btn-secondary" onClick={onClose}>Отмена</button>
        </div>
      </form>
    </Sheet>
  )
}
export function UnitScopeEditor({
  id,
  lookup,
  onChanged,
  onClose
}: {
  id: string
  lookup: Lookup
  onChanged: () => Promise<void>
  onClose: () => void
}) {
  const unit = lookup.units.get(id)
  const [value, setValue] = useState<DepartmentDivisions>({
    divisionScope: unit?.divisionScope ?? 'all',
    divisionIds: unit?.divisionIds ?? []
  } as DepartmentDivisions)
  const [proof, setProof] = useState<{
    placement: DepartmentDivisions
    preview: DepartmentDivisionsPreviewDto
  } | null>(null)
  const revision = useRef(0)
  const action = useAction()
  const names = (ids: string[]) => ids.map(item => lookup.divisions.get(item)?.name ?? 'Недоступное подразделение').join(', ')
  async function preview() {
    await action.run(async () => {
      const mine = ++revision.current
      const placement = checked(DepartmentDivisions.safeParse(value))
      const preview = await structureApi.previewScope(id, placement)
      if (mine === revision.current) setProof({ placement, preview })
    })
  }
  async function confirm() {
    if (!proof) return
    await action.run(async () => {
      try {
        await structureApi.confirmScope(id, proof.placement, proof.preview.previewToken)
        await onChanged()
        onClose()
      } catch (error) {
        if (['stale_preview', 'actor_changed'].includes(errorCode(error) ?? '')) {
          setProof(null)
          await onChanged()
        }
        throw error
      }
    })
  }
  if (!unit) return <Sheet title="Отдел недоступен" onClose={onClose}><p>Отдел удалён. Закройте окно и выберите существующий отдел.</p></Sheet>
  return (
    <Sheet title={`Охват отдела «${unit.name}»`} onClose={onClose}>
      <div className="form structure-editor">
        <MembershipField admin department divisions={[...lookup.divisions.values()]} value={value} onChange={next => {
          revision.current++
          setValue(next as DepartmentDivisions)
          setProof(null)
          action.clear()
        }} />
        <p className="muted">Изменится только охват отдела в обзоре. Принадлежность сотрудников, их руководители и права сохранятся.</p>
        <ErrorNote error={action.error} />
        {proof && (
          <>
            <h3 className="card-subtitle">Расхождения с принадлежностью сотрудников</h3>
            {proof.preview.discrepancies.length === 0 ? <p>Расхождений нет.</p> : (
              <ul>
                {proof.preview.discrepancies.map(row => (
                  <li key={row.userId}>
                    {lookup.users.get(row.userId) ? fullName(lookup.users.get(row.userId)!) : 'Сотрудник'}:{' '}
                    {row.reason === 'unspecified' ? 'подразделения не указаны' : row.reason === 'all' ? 'работает во всех подразделениях' : `работает также в: ${names(row.outsideDivisionIds)}`}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
        <div className="structure-scope-actions">
          {!proof ? <button className="btn btn-primary" disabled={action.busy} onClick={() => void preview()}>Предварительный просмотр</button>
            : <button className="btn btn-primary" disabled={action.busy} onClick={() => void confirm()}>Подтвердить охват отдела</button>}
          <button type="button" className="btn btn-secondary" onClick={onClose}>Отмена</button>
        </div>
      </div>
    </Sheet>
  )
}
export function DivisionAdmin({
  lookup,
  onChanged
}: {
  lookup: Lookup
  onChanged: () => Promise<void>
}) {
  const [name, setName] = useState('')
  const [editing, setEditing] = useState<DivisionDto | null>(null)
  type Operation = {
    item: DivisionDto
    dependencies: Awaited<ReturnType<typeof structureApi.dependencies>>
    kind: 'archive' | 'delete'
  }
  const [operation, setOperation] = useState<Operation | null>(null)
  const action = useAction()
  const used = operation && Object.values(operation.dependencies).some(value => Array.isArray(value) ? value.length > 0 : value > 0)
  const archived = operation?.item.archivedAt
  const canDelete = operation?.kind === 'delete' && !used
  async function prepare(item: DivisionDto, kind: Operation['kind']) {
    await action.run(async () => setOperation({
      item,
      kind,
      dependencies: await structureApi.dependencies(item.id)
    }))
  }
  async function confirm() {
    if (!operation) return
    await action.run(async () => {
      if (canDelete) await structureApi.deleteDivision(operation.item.id)
      else await structureApi.archiveDivision(operation.item.id, operation.kind === 'delete' || !archived)
      await onChanged()
      setOperation(null)
    })
  }
  async function create() {
    await action.run(async () => {
      await structureApi.createDivision(checked(DivisionInput.safeParse({
        name,
        officeIds: []
      })))
      setName('')
      await onChanged()
    })
  }
  return <section className="card admin-block">
      <h2 className="admin-title">Подразделения · {lookup.divisions.size}</h2>
      <form className="admin-add" data-help="admin.place-add" onSubmit={event => {
      event.preventDefault()
      void create()
    }}>
        <input className="input" aria-label="Название подразделения" placeholder="Новое подразделение" maxLength={80} value={name} onChange={event => setName(event.target.value)} />
        <button className="btn btn-primary btn-sm" disabled={action.busy || !name.trim()}>Добавить</button>
      </form>
      <ErrorNote error={action.error} />
      <ul className="admin-list" data-help="admin.place-row">
        {[...lookup.divisions.values()].map(item => <li key={item.id} className="admin-row">
            <div className="admin-row-main">
              <div className="structure-row-heading">
                <div className="structure-row-name-line">
                  <span className="admin-row-name">{item.name}</span>
                  {item.archivedAt && <span className="muted">Архив</span>}
                </div>
              </div>
              <dl className="structure-saved-facts">
                <div>
                  <dt className="field-label">Офисы</dt>
                  <dd><SavedValues values={item.officeIds.map(id => lookup.offices.get(id)?.name ?? 'Недоступный офис')} empty="Не привязаны" /></dd>
                </div>
              </dl>
            </div>
            <ActionDisclosure label={'Действия: ' + item.name}>
              <button type="button" onClick={() => setEditing(item)}>Редактировать</button>
              <button type="button" disabled={action.busy} onClick={() => void prepare(item, 'archive')}>{item.archivedAt ? 'Вернуть' : 'В архив'}</button>
              <button type="button" className="record-danger" disabled={action.busy} onClick={() => void prepare(item, 'delete')}>Удалить</button>
            </ActionDisclosure>
          </li>)}
      </ul>
      {editing && <DivisionEditor item={editing} lookup={lookup} onChanged={onChanged} onClose={() => setEditing(null)} />}
      {operation && <ConfirmSheet
        title={canDelete ? 'Удалить пустое подразделение?' : operation.kind === 'delete' ? 'Подразделение используется' : archived ? 'Вернуть подразделение?' : 'Архивировать подразделение?'}
        confirmLabel={canDelete ? 'Удалить' : operation.kind === 'archive' && archived ? 'Вернуть' : 'В архив'}
        danger={Boolean(canDelete)}
        busy={action.busy}
        error={action.error}
        onClose={() => setOperation(null)}
        onConfirm={() => void confirm()}
      >
          <p>Подразделение: {operation.item.name}.</p>
          <p>Явных связей: сотрудники — {operation.dependencies.userIds.length}, отделы — {operation.dependencies.unitIds.length}, офисы — {operation.dependencies.officeIds.length}, задачи — {operation.dependencies.taskCount}.</p>
          {operation.kind === 'delete' && used && <p>Удаление запрещено, пока есть связи. Можно перенести их явно или архивировать подразделение.</p>}
          {!canDelete && <p>История и существующие связи сохранятся. Архивное подразделение нельзя выбрать для новых назначений.</p>}
        </ConfirmSheet>}
    </section>
}
function DivisionEditor({
  item,
  lookup,
  onChanged,
  onClose
}: {
  item: DivisionDto
  lookup: Lookup
  onChanged: () => Promise<void>
  onClose: () => void
}) {
  const [name, setName] = useState(item.name)
  const [officeIds, setOfficeIds] = useState(item.officeIds)
  const action = useAction()
  async function save() {
    await action.run(async () => {
      await structureApi.updateDivision(item.id, checked(DivisionInput.safeParse({ name, officeIds })))
      await onChanged()
      onClose()
    })
  }
  return (
    <Sheet title={`Подразделение «${item.name}»`} onClose={onClose}>
      <form className="form structure-editor" onSubmit={event => { event.preventDefault(); void save() }}>
        <Field label="Название">
          <input className="input" value={name} maxLength={80} onChange={e => setName(e.target.value)} />
        </Field>
        <IdChoices admin label="Офисы подразделения" items={[...lookup.offices.values()]} value={officeIds} onChange={setOfficeIds} />
        <p className="muted">Выбирайте существующий физический офис, если он общий с другим подразделением.</p>
        <ErrorNote error={action.error} />
        <div className="form-actions">
          <button className="btn btn-primary" disabled={action.busy}>Сохранить</button>
          <button type="button" className="btn btn-secondary" onClick={onClose}>Отмена</button>
        </div>
      </form>
    </Sheet>
  )
}
