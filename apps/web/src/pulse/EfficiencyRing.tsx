import { useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { EFFICIENCY_MIN_SAMPLE, efficiencyBand } from '@task-manager/shared/model'
import { Sheet } from '../components/ui'
import type { EfficiencyDetails } from './employeeEfficiency'
import './efficiency.css'

const periodDate = (date: string) => date.split('-').reverse().join('.')

function Ring({ percent, size }: { percent: number | null; size?: 'profile' | 'tree' | 'detail' }) {
  const label = percent === null ? 'нет данных' : `${percent}%`
  return <span aria-hidden={size !== 'detail' || undefined} role={size === 'detail' ? 'img' : undefined}
    aria-label={size === 'detail' ? label : undefined} className={`efficiency-ring${size ? ` efficiency-ring-${size}` : ''}`}
    data-band={efficiencyBand(percent)} style={{ '--efficiency-fill': `${percent ?? 0}%` } as CSSProperties}>
    {percent === null ? '—' : `${percent}%`}
  </span>
}

export function EfficiencyRing({ details, name, size }: { details?: EfficiencyDetails; name: string; size?: 'profile' | 'tree' }) {
  if (!details) return null
  return <AvailableRing details={details} name={name} size={size} />
}

function AvailableRing({ details, name, size }: { details: EfficiencyDetails; name: string; size?: 'profile' | 'tree' }) {
  const { person, from, to } = details
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const percentLabel = person.percent === null ? 'нет данных' : `${person.percent}%`
  const close = () => {
    setOpen(false)
    requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }))
  }
  return <>
    <button ref={trigger} type="button" className={`efficiency-trigger${size === 'tree' ? ' efficiency-trigger-tree' : ''}`}
      aria-label={`Эффективность за 30 дней: ${percentLabel} · ${name}. Открыть расчёт`}
      aria-haspopup="dialog" aria-expanded={open} onClick={event => { event.stopPropagation(); setOpen(true) }}>
      <Ring percent={person.percent} size={size} />
    </button>
    {open && createPortal(<div onClick={event => event.stopPropagation()}>
      <Sheet title="Эффективность" caption={name} onClose={close}>
      <div className="efficiency-details">
        <p className="muted">Последние 30 дней · {periodDate(from)} — {periodDate(to)} (МСК)</p>
        <p className="efficiency-result"><Ring percent={person.percent} size="detail" /></p>
        {person.accepted
          ? <p>{person.firstOnTime} из {person.accepted} принятых задач — в срок с первой сдачи{person.accepted < EFFICIENCY_MIN_SAMPLE && ' · мало данных'}</p>
          : <p>Пока нет принятых задач для расчёта.</p>}
        <dl className="efficiency-categories">
          <div><dt>В срок с первой сдачи</dt><dd>{person.firstOnTime}</dd></div>
          <div><dt>В срок после доработки</dt><dd>{person.reworkedOnTime}</dd></div>
          <div><dt>С опозданием</dt><dd>{person.late}</dd></div>
          <div className="efficiency-overdue"><dt>Сейчас просрочено</dt><dd>{person.overdue}</dd></div>
        </dl>
        <details>
          <summary>Как считаем</summary>
          <ul className="efficiency-scale" aria-label="Шкала эффективности">
            <li data-band="green">от 85%</li>
            <li data-band="yellow">65–84%</li>
            <li data-band="red">ниже 65%</li>
          </ul>
          <p>Из принятых задач других постановщиков берём те, что сотрудник сдал вовремя и с первого раза. Смотрим на дату сдачи принятого результата и согласованный на тот момент срок, а не на день проверки.</p>
          <p>Общую задачу учитываем у каждого ответственного на момент сдачи один раз. Задачи самому себе, отменённые и без истории сдачи не входят. Открытые просрочки показаны отдельно.</p>
        </details>
      </div>
      </Sheet>
    </div>, document.body)}
  </>
}
