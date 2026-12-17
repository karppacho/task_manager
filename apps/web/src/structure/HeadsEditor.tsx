import { useRef, useState } from 'react'
import type { HeadAssignmentsInput, HeadsPreviewDto } from '@task-manager/shared/model'
import { apiErrorBody } from '../api/errors'
import { ErrorNote, Sheet, useAction } from '../components/ui'
import { PeoplePicker } from '../components/PeoplePicker'
import { activeUsers, fullName, type Lookup } from '../workspace'
import { structureApi } from './api'

/** Keeps the exact request bound to the proof; response-normalized assignments are display data only. */
export function HeadsEditor({
  lookup,
  initial,
  onChanged,
  onClose
}: {
  lookup: Lookup
  initial: HeadAssignmentsInput['assignments']
  onChanged: () => Promise<void>
  onClose: () => void
}) {
  const [assignments, setAssignments] = useState(initial)
  const [explicit, setExplicit] = useState(false)
  const [transfers, setTransfers] = useState<NonNullable<HeadAssignmentsInput['transfers']>>([])
  const [proof, setProof] = useState<{
    plan: HeadAssignmentsInput
    preview: HeadsPreviewDto
  } | null>(null)
  const action = useAction()
  const revision = useRef(0)
  const people = activeUsers(lookup)
  const name = (id: string | null) => id ? lookup.users.get(id) ? fullName(lookup.users.get(id)!) : 'Сотрудник недоступен' : 'нет'
  const edit = (change: () => void) => {
    revision.current++
    setProof(null)
    action.clear()
    change()
  }
  async function confirm() {
    if (!proof) return
    await action.run(async () => {
      try {
        await structureApi.confirmHeads(proof.plan, proof.preview.previewToken)
        await onChanged()
        onClose()
      } catch (error) {
        if (['stale_preview', 'actor_changed'].includes(apiErrorBody(error)?.error ?? '')) {
          setProof(null)
          await onChanged()
        }
        throw error
      }
    })
  }
  async function preview() {
    await action.run(async () => {
      const mine = ++revision.current
      const plan: HeadAssignmentsInput = { assignments, ...(explicit ? { transfers } : {}) }
      const result = await structureApi.previewHeads(plan)
      if (mine === revision.current) setProof({ plan, preview: result })
    })
  }

  function setHead(index: number, headUserId: string | null) {
    edit(() => setAssignments(assignments.map((item, i) => i === index ? { ...item, headUserId } : item)))
  }

  function setTransfer(index: number, value: Partial<NonNullable<HeadAssignmentsInput['transfers']>[number]>) {
    edit(() => setTransfers(transfers.map((item, i) => i === index ? { ...item, ...value } : item)))
  }

  return (
    <Sheet title="Руководители отделов" onClose={onClose}>
      <div className="form">
        <p className="muted">Назначение главы не меняет основной отдел и права. Все необходимые переводы показаны до подтверждения.</p>
        {assignments.map((row, index) => (
          <div className="form" key={row.unitId}>
            <p>{lookup.units.get(row.unitId)?.name ?? 'Отдел'} · сейчас: {name(lookup.units.get(row.unitId)?.headUserId ?? null)}</p>
            <PeoplePicker
              mode="single"
              label="Новый руководитель отдела"
              options={people}
              value={row.headUserId ?? ''}
              onChange={id => setHead(index, id || null)}
              placeholder="Выберите руководителя"
            />
            <button type="button" className="link-button" onClick={() => setHead(index, null)}>Снять назначение</button>
          </div>
        ))}
        <label className="field">
          <span className="field-label">Добавить отдел в это назначение</span>
          <select className="input" value="" onChange={e => {
            const unitId = e.target.value
            if (unitId) edit(() => setAssignments([...assignments, { unitId, headUserId: assignments[0]?.headUserId ?? null }]))
          }}>
            <option value="">Выберите…</option>
            {[...lookup.units.values()].filter(unit => !assignments.some(row => row.unitId === unit.id)).map(unit => (
              <option key={unit.id} value={unit.id}>{unit.name}</option>
            ))}
          </select>
        </label>
        <label className="check-row">
          <input type="checkbox" checked={explicit} onChange={e => edit(() => setExplicit(e.target.checked))} />
          Задать переводы отдельных сотрудников
        </label>
        <p className="muted">Без галочки сервер предложит минимальные корни команд. С галочкой применяются только перечисленные переводы; пустой список означает «без переводов».</p>
        {explicit && (
          <>
            {transfers.map((row, index) => (
              <div className="form" key={index}>
                <PeoplePicker mode="single" label="Кого перевести" options={people.filter(person => person.role !== 'owner')} value={row.userId} onChange={userId => setTransfer(index, { userId })} />
                <PeoplePicker mode="single" label="К новому личному руководителю" options={people} value={row.managerId} onChange={managerId => setTransfer(index, { managerId })} />
                <button type="button" className="link-button" onClick={() => edit(() => setTransfers(transfers.filter((_, i) => i !== index)))}>Убрать перевод</button>
              </div>
            ))}
            <button type="button" className="chip" onClick={() => edit(() => setTransfers([...transfers, { userId: '', managerId: '' }]))}>Добавить перевод</button>
          </>
        )}
        <ErrorNote error={action.error} />
        {!proof ? (
          <button type="button" className="btn btn-primary" disabled={action.busy} onClick={() => void preview()}>Предварительный просмотр</button>
        ) : <>
          <h3 className="card-subtitle">Будет изменено после подтверждения</h3>
          {proof.preview.people.length === 0 && <p>Переводы и доступ не меняются. Сохраняются только назначения глав.</p>}
          <ul className="structure-impact">
            {proof.preview.people.map(person => (
              <li key={person.userId}>
                <b>{name(person.userId)}</b>{person.otherUnit && ' · сотрудник другого отдела'}
                <p>Руководитель: {name(person.managerBefore)} → {name(person.managerAfter)}</p>
                <p>Цепочка до: {person.ancestorsBefore.map(name).join(' → ') || 'нет'}</p>
                <p>Цепочка после: {person.ancestorsAfter.map(name).join(' → ') || 'нет'}</p>
                <p>Уровень: {person.levelBefore} → {person.levelAfter}; прямое подчинение собственнику: {person.directorBefore ? 'да' : 'нет'} → {person.directorAfter ? 'да' : 'нет'}</p>
                <p>Получает подчинённых: {person.gainedReportIds.map(name).join(', ') || 'нет'}; теряет: {person.lostReportIds.map(name).join(', ') || 'нет'}</p>
                <p>Вы можете ставить задачи: {person.canAssignBefore ? 'да' : 'нет'} → {person.canAssignAfter ? 'да' : 'нет'}</p>
              </li>
            ))}
          </ul>
          <p className="muted">Видимость задач, пульса и данных сотрудников следует новой цепочке руководителей. Изменение прямого подчинения собственнику влияет на уведомления собственнику.</p>
          <button type="button" className="btn btn-primary" disabled={action.busy} onClick={() => void confirm()}>Подтвердить назначения и переводы</button>
        </>}
        <button type="button" className="btn btn-secondary" onClick={onClose}>Отмена</button>
      </div>
    </Sheet>
  )
}
