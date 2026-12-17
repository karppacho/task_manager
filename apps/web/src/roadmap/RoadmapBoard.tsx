import { memo, useRef, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react'
import { formatDay, formatDue, plural } from '../dates'
import type { DueChange } from './drag'
import {
  DAY_WIDTH,
  placeBarWithDue,
  type BarTone,
  type Roadmap,
  type RoadmapGrouping,
  type RoadmapRow,
  type RoadmapScale,
  type TimeRange,
} from './layout'
import { useDueDrag } from './useDueDrag'
import { useTimelineScroll } from './useTimelineScroll'

export interface RoadmapBoardProps {
  roadmap: Roadmap
  scale: RoadmapScale
  grouping: RoadmapGrouping
  /** Moscow date, YYYY-MM-DD. */
  today: string
  /** Tasks whose due day the viewer may change by dragging an edge (none on a phone and in the demo). */
  draggable: ReadonlySet<string>
  /** Tasks being saved, with the due day they were dragged to: the bar stays there until the answer is in. */
  saving: ReadonlyMap<string, string>
  onOpen: (taskId: string) => void
  onSaveDue: (change: DueChange) => void
  onToday?: () => void
}

const TONE_LEGEND: Record<BarTone, string> = {
  new: 'Ожидает принятия',
  in_progress: 'В работе',
  done: 'Завершена',
  cancelled: 'Отменена',
}

/** The class a tone gives a bar or a legend swatch (`in_progress` -> `is-in-progress`). */
const toneClass = (tone: BarTone) => `is-${tone.replace('_', '-')}`

/**
 * The timeline: names on the left, the days to the right, one bar per task. It scrolls sideways as one
 * piece; the day scale and the names stay in view while it scrolls (positions are sticky, see roadmap.css).
 */
export function RoadmapBoard({ roadmap, scale, grouping, today, draggable, saving, onOpen, onSaveDue, onToday }: RoadmapBoardProps) {
  const { range, axis, groups } = roadmap
  const todayInRange = roadmap.todayIndex >= 0 && roadmap.todayIndex < range.days
  const dayWidth = DAY_WIDTH[scale]
  const scroller = useRef<HTMLDivElement>(null)
  const grid = useRef<HTMLDivElement>(null)
  const { toToday, step } = useTimelineScroll(scroller, grid, range, dayWidth, roadmap.todayIndex)
  const { preview, begin } = useDueDrag(scroller, onSaveDue)

  const canvasStyle = { '--day-w': `${dayWidth}px`, '--days': range.days } as CSSProperties
  const place = (cell: { start: number; days: number }): CSSProperties => ({ left: cell.start * dayWidth, width: cell.days * dayWidth })

  const hot = groups.reduce((sum, group) => sum + group.hot, 0)
  const overdue = groups.reduce((sum, group) => sum + group.overdue, 0)
  const tones = new Set(groups.flatMap((group) => group.rows.map((row) => row.tone)))

  return (
    <section className="card roadmap-board" aria-label="Роадмап">
      <div className="roadmap-strip">
        <p className="roadmap-summary">
          <span className="mono">
            {roadmap.rowCount} {plural(roadmap.rowCount, ['задача', 'задачи', 'задач'])}
          </span>
          {hot > 0 && <span className="tag tag-hot">Горит · {hot}</span>}
          {overdue > 0 && <span className="tag tag-overdue">Просрочено · {overdue}</span>}
        </p>
        <div className="roadmap-nav" role="group" aria-label="Положение на шкале" data-help="roadmap.nav">
          <button type="button" className="chip" aria-label="Раньше" title="Раньше" onClick={() => step(-1)}>
            ‹
          </button>
          <button type="button" className="chip" onClick={() => !todayInRange && onToday ? onToday() : toToday(true)}>
            Сегодня
          </button>
          <button type="button" className="chip" aria-label="Позже" title="Позже" onClick={() => step(1)}>
            ›
          </button>
        </div>
      </div>

      <div className="roadmap-scroll" ref={scroller} tabIndex={0} role="region" aria-label="Календарь задач, горизонтальная прокрутка">
        <div className={`roadmap-canvas is-${scale}`} style={canvasStyle} data-from={range.from}>
          <div className="roadmap-axis" aria-hidden="true">
            <div className="roadmap-corner">Задача</div>
            <div className="roadmap-ticks">
              <div className="roadmap-ticks-row">
                {axis.upper.map((cell) => (
                  <span key={cell.start} className="roadmap-tick" style={place(cell)}>
                    {/* The name of the period keeps to the left edge while some of the period is in view. */}
                    <span className="roadmap-tick-text">{cell.label}</span>
                  </span>
                ))}
              </div>
              <div className="roadmap-ticks-row">
                {axis.lower.map((cell) => (
                  <span
                    key={cell.start}
                    className={`roadmap-tick${cell.weekend ? ' is-weekend' : ''}${cell.days === 1 && cell.start === roadmap.todayIndex ? ' is-today' : ''}`}
                    style={place(cell)}
                  >
                    {cell.label}
                  </span>
                ))}
              </div>
            </div>
          </div>

          <div className="roadmap-grid" ref={grid} aria-hidden="true">
            {axis.weekends.map((stretch) => (
              <i key={stretch.start} className="roadmap-weekend" style={place(stretch)} />
            ))}
            {axis.rules.map((rule) => (
              <i key={rule.at} className={`roadmap-rule${rule.strong ? ' is-strong' : ''}`} style={{ left: rule.at * dayWidth }} />
            ))}
            {todayInRange && <><i className="roadmap-today-column" style={place({ start: roadmap.todayIndex, days: 1 })} />
            <i className="roadmap-today" style={{ left: roadmap.nowAt * dayWidth }} /></>}
          </div>

          {groups.map((group) => {
            // Grouped by responsible, the head already says whose the tasks are: only a subtask of someone else needs the name.
            const implied = grouping === 'responsible' ? group.key.slice(2) : null
            return (
              <section key={group.key} className="roadmap-group" aria-label={group.title}>
                <header className="roadmap-group-head">
                  <div className="roadmap-group-text">
                    <h2 className="roadmap-group-title">{group.title}</h2>
                    {group.subtitle && <span className="roadmap-group-sub">{group.subtitle}</span>}
                    <span className="mono roadmap-group-count">{group.rows.length}</span>
                    {group.hot > 0 && <span className="tag tag-hot">Горит · {group.hot}</span>}
                    {group.overdue > 0 && <span className="tag tag-overdue">Просрочено · {group.overdue}</span>}
                  </div>
                </header>
                <ul className="roadmap-rows">
                  {group.rows.map((row) => {
                    const id = row.task.id
                    const dragged = preview?.taskId === id ? preview.dueDay : null
                    // A due day beyond the timeline (a mistyped year) leaves no edge to take hold of: the bar is cut at the end.
                    const canDrag = draggable.has(id) && !saving.has(id) && !row.bar.clippedEnd
                    return (
                      <RowView
                        key={id}
                        row={row}
                        range={range}
                        dayWidth={dayWidth}
                        today={today}
                        showResponsible={row.responsible.id !== implied}
                        canDrag={canDrag}
                        liveDue={dragged ?? saving.get(id) ?? null}
                        dragging={dragged !== null}
                        saving={saving.has(id)}
                        onOpen={onOpen}
                        onBegin={begin}
                      />
                    )
                  })}
                </ul>
              </section>
            )
          })}
        </div>
      </div>

      <ul className="roadmap-legend" aria-label="Обозначения">
        {(['new', 'in_progress'] as const).map((tone) => (
          <li key={tone}>
            <i className={`roadmap-swatch ${toneClass(tone)}`} /> {TONE_LEGEND[tone]}
          </li>
        ))}
        <li>
          <i className="roadmap-swatch is-overdue" /> Просрочено
        </li>
        <li>
          <i className="roadmap-swatch is-hot" /> Горит
        </li>
        {(['done', 'cancelled'] as const)
          .filter((tone) => tones.has(tone))
          .map((tone) => (
            <li key={tone}>
              <i className={`roadmap-swatch ${toneClass(tone)}`} /> {TONE_LEGEND[tone]}
            </li>
          ))}
      </ul>
    </section>
  )
}

interface RowProps {
  row: RoadmapRow
  range: TimeRange
  dayWidth: number
  today: string
  /** Names the responsible in the row, because the group does not. */
  showResponsible: boolean
  canDrag: boolean
  /** The due day the bar stands at while it is dragged or saved; null: where the task says. */
  liveDue: string | null
  dragging: boolean
  saving: boolean
  onOpen: (taskId: string) => void
  onBegin: (event: ReactPointerEvent<HTMLElement>, row: RoadmapRow, range: TimeRange, dayWidth: number) => void
}

// Memoized: a drag changes one row, and the rest (hundreds) must not be drawn again for every step of the pointer.
const RowView = memo(function RowView({ row, range, dayWidth, today, showResponsible, canDrag, liveDue, dragging, saving, onOpen, onBegin }: RowProps) {
  const { task } = row
  const bar = liveDue ? placeBarWithDue(row.span, liveDue, range) : row.bar
  const dueDay = liveDue ?? task.dueDate
  const barClass = [
    'roadmap-bar',
    toneClass(row.tone),
    row.overdue && 'is-overdue',
    row.hot && 'is-hot',
    bar.clippedStart && 'is-clipped-start',
    bar.clippedEnd && 'is-clipped-end',
    dragging && 'is-dragging',
    saving && 'is-saving',
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <li className={`roadmap-row${row.subtask ? ' is-subtask' : ''}`}>
      {/* Every row has the anchor: a «Помощь» tour lights the first one on the screen, never taps it (it opens the task). The names stick to the
          left of the scroller, so one is always where it can be lit; a bar may be scrolled under them. */}
      <button type="button" className="roadmap-label" data-help="roadmap.label" title={task.title} onClick={() => onOpen(task.id)}>
        <span className={`roadmap-title${task.status === 'done' ? ' is-finished' : ''}`}>
          {row.subtask && <span className="roadmap-sr">Подзадача: </span>}
          {task.title}
        </span>
        <span className="roadmap-meta">
          {row.hot && <span className="tag tag-hot">Горит</span>}
          {row.overdue && <span className="tag tag-overdue">Просрочено</span>}
          {row.tone === 'cancelled' && <span className="tag tag-cancelled">Отменена</span>}
          <span className="roadmap-meta-text">
            {showResponsible && <span>{row.responsible.name} · </span>}
            <span className={`roadmap-due${row.overdue ? ' is-overdue' : ''}`}>Срок: {formatDue(task, today, row.overdue)}</span>
          </span>
        </span>
      </button>
      {/* The bars repeat what the names say, for those who see: a screen reader reads the names. */}
      <div className="roadmap-track" aria-hidden="true">
        <div
          className={barClass}
          style={{ left: bar.start * dayWidth, width: (bar.end - bar.start + 1) * dayWidth }}
          title={`Поставлена ${formatDay(row.span.startDay)}, срок ${formatDay(dueDay)}`}
          onClick={() => onOpen(task.id)}
        >
          {/* A click on the grip is not a click on the bar (the end of a drag is swallowed in useDueDrag; this is for a plain click). */}
          {canDrag && <span className="roadmap-handle" onPointerDown={(event) => onBegin(event, row, range, dayWidth)} onClick={(event) => event.stopPropagation()} />}
          <span className="roadmap-note">до {formatDay(dueDay)}</span>
        </div>
      </div>
    </li>
  )
})
