import { useState, type ReactNode } from 'react'
import { PULSE_PERIODS, pulseBounds, type PulsePeriod } from '@task-manager/shared/model'
import { formatMonth, formatRange } from '../components/ratingFormat'
import { moscowToday } from '../dates'
import { isCurrentPeriod, stepAt } from './format'

const LABELS: Record<PulsePeriod, string> = { week: 'Неделя', month: 'Месяц' }

export interface PulseRange {
  period: PulsePeriod
  /** A date inside the period; undefined means the current one. */
  at: string | undefined
}

export function usePulseRange(): [PulseRange, (range: PulseRange) => void] {
  return useState<PulseRange>({ period: 'week', at: undefined })
}

interface PeriodBarProps {
  range: PulseRange
  onChange: (range: PulseRange) => void
  /** The «?» at the end of the row (the page head is hidden on a phone): «Помощь» on how the numbers are counted. */
  help?: ReactNode
}

/** Week or month, with arrows to the earlier and later ones; the dates are in Moscow time. */
export function PeriodBar({ range, onChange, help }: PeriodBarProps) {
  const today = moscowToday()
  const at = range.at ?? today
  const { from, to } = pulseBounds(range.period, at)
  const current = isCurrentPeriod(range.period, at, today)
  const caption = range.period === 'week' ? formatRange(from, to) : formatMonth(from)
  const step = (direction: -1 | 1) => {
    const next = stepAt(range.period, at, direction)
    onChange({ period: range.period, at: isCurrentPeriod(range.period, next, today) && next >= today ? undefined : next })
  }
  return (
    <div className="pulse-bar" data-help="pulse.period">
      <div className="segmented" role="group" aria-label="Период">
        {PULSE_PERIODS.map((period) => (
          <button
            key={period}
            type="button"
            className={period === range.period ? 'is-active' : undefined}
            aria-pressed={period === range.period}
            onClick={() => onChange({ period, at: undefined })}
          >
            {LABELS[period]}
          </button>
        ))}
      </div>
      <div className="pulse-step">
        <button type="button" className="pulse-arrow" aria-label="Раньше" onClick={() => step(-1)}>
          ‹
        </button>
        <span className="pulse-caption">{caption}</span>
        <button type="button" className="pulse-arrow" aria-label="Позже" disabled={current} onClick={() => step(1)}>
          ›
        </button>
      </div>
      {help}
    </div>
  )
}
