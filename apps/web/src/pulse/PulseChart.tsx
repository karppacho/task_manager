import type { PulseWeek } from '@task-manager/shared/model'
import { formatDayMonth, formatMinutes, formatMinutesShort } from './format'

// Eight weeks as plain SVG bars (no chart library). The size is a viewBox; the width follows the card.

const DEFAULT_W = 320
const DEFAULT_H = 112
const TOP = 16
const BOTTOM = 18

/** «Выполнено» (the whole bar) and «в срок» (the darker part of it) per week. */
export function DoneChart({ weeks, width: W = DEFAULT_W, height: H = DEFAULT_H }: { weeks: PulseWeek[]; width?: number; height?: number }) {
  const STEP = W / 8, BAR = STEP / 2
  const max = Math.max(1, ...weeks.map((w) => w.done))
  const unit = (H - TOP - BOTTOM) / max
  const summary = weeks.map((w) => `неделя с ${formatDayMonth(w.from)}: выполнено ${w.done}, в срок ${w.doneOnTime}`).join('; ')
  return (
    <svg className="pulse-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Выполнено по неделям. ${summary}`}>
      {weeks.map((week, i) => {
        const x = i * STEP + (STEP - BAR) / 2
        const done = week.done * unit
        const onTime = week.doneOnTime * unit
        return (
          <g key={week.from}>
            {week.done > 0 && <rect className="pulse-col" x={x} y={H - BOTTOM - done} width={BAR} height={done} rx={3} />}
            {week.doneOnTime > 0 && <rect className="pulse-col-strong" x={x} y={H - BOTTOM - onTime} width={BAR} height={onTime} rx={3} />}
            <text className="pulse-value-label" x={x + BAR / 2} y={H - BOTTOM - done - 4} textAnchor="middle">
              {week.done}
            </text>
            <text className="pulse-axis-label" x={x + BAR / 2} y={H - 4} textAnchor="middle">
              {formatDayMonth(week.from)}
            </text>
          </g>
        )
      })}
    </svg>
  )
}

/** The average reaction per week, in working time; a week nobody reacted in has no bar. */
export function ReactionChart({ weeks, width: W = DEFAULT_W, height: H = DEFAULT_H }: { weeks: PulseWeek[]; width?: number; height?: number }) {
  const STEP = W / 8, BAR = STEP / 2
  const max = Math.max(1, ...weeks.map((w) => w.avgReactionMinutes ?? 0))
  const unit = (H - TOP - BOTTOM) / max
  const summary = weeks.map((w) => `неделя с ${formatDayMonth(w.from)}: ${formatMinutes(w.avgReactionMinutes)}`).join('; ')
  return (
    <svg className="pulse-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Реакция по неделям. ${summary}`}>
      {weeks.map((week, i) => {
        const x = i * STEP + (STEP - BAR) / 2
        const value = week.avgReactionMinutes
        const height = (value ?? 0) * unit
        return (
          <g key={week.from}>
            {value !== null && <rect className="pulse-col-strong" x={x} y={H - BOTTOM - height} width={BAR} height={Math.max(height, 2)} rx={3} />}
            {value !== null && (
              <text className="pulse-value-label" x={x + BAR / 2} y={H - BOTTOM - Math.max(height, 2) - 4} textAnchor="middle">
                {formatMinutesShort(value)}
              </text>
            )}
            <text className="pulse-axis-label" x={x + BAR / 2} y={H - 4} textAnchor="middle">
              {formatDayMonth(week.from)}
            </text>
          </g>
        )
      })}
    </svg>
  )
}
