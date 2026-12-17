import { LOAD_LEVEL_LABELS, type PulseFigures } from '@task-manager/shared/model'
import { DoneChart, ReactionChart } from './PulseChart'
import { formatMinutes } from './format'

function Tile({ label, value, note, tone }: { label: string; value: string; note?: string; tone?: 'danger' }) {
  return (
    <div className="pulse-tile">
      <span className="pulse-label">{label}</span>
      <span className={`pulse-number${tone ? ` is-${tone}` : ''}`}>
        {value}
        {note && <span className="pulse-note"> {note}</span>}
      </span>
    </div>
  )
}

/** The load badge: «Загружен · 8». The words come from the scale in shared, the colour from the level. */
export function LoadBadge({ load }: { load: PulseFigures['load'] }) {
  return (
    <span className={`pulse-load is-${load.level}`}>
      {LOAD_LEVEL_LABELS[load.level]} · {load.score}
    </span>
  )
}

/**
 * One person's pulse: load, the state right now, the period's figures and the eight-week chart. How each figure is
 * counted is in «Помощь» (the «?» next to the period switch), so the numbers stand without captions; the charts
 * only say what their bars are.
 */
export function PulseFiguresView({ figures }: { figures: PulseFigures }) {
  const { now, period, load, weeks } = figures
  return (
    <div className="pulse-body">
      <div className="pulse-load-row">
        <LoadBadge load={load} />
        <span className="pulse-note">Открытых задач: {load.open}.</span>
      </div>

      <h4 className="pulse-group">Сейчас</h4>
      <div className="pulse-tiles">
        <Tile label="В работе" value={String(now.inWork)} />
        <Tile label="Ждут принятия" value={String(now.waiting)} />
        <Tile label="Просрочено сейчас" value={String(now.overdue)} tone={now.overdue > 0 ? 'danger' : undefined} />
      </div>

      <h4 className="pulse-group">За период</h4>
      <div className="pulse-tiles">
        <Tile label="Выполнено" value={String(period.done)} />
        <Tile label="Из них в срок" value={String(period.doneOnTime)} note={`из ${period.done}`} />
        <Tile label="До завершения" value={formatMinutes(period.avgCompletionMinutes)} />
        <Tile label="Реакция" value={formatMinutes(period.avgReactionMinutes)} />
        <Tile label="Возвраты на доработку" value={String(period.reopened)} />
        <Tile label="Переносы срока" value={String(period.dueMoved)} />
      </div>

      <h4 className="pulse-group">Восемь недель</h4>
      <p className="pulse-chart-legend">Светлый столбик — выполнено за неделю, тёмная часть — из них в срок. Пн–пт, события выходных — к прошедшей неделе.</p>
      <DoneChart weeks={weeks} />
      <p className="pulse-chart-legend">Средняя реакция за неделю, рабочее время.</p>
      <ReactionChart weeks={weeks} />
    </div>
  )
}
