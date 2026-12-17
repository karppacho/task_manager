import { useEffect, useState } from 'react'
import type { PulsePersonDto, UserDto } from '@task-manager/shared/model'
import { Fold } from '../components/Fold'
import { ErrorNote } from '../components/ui'
import { HelpButton } from '../help/HelpButton'
import type { Lookup } from '../workspace'
import { pulseApi } from './api'
import { PeriodBar, usePulseRange } from './PeriodBar'
import { LoadBadge, PulseFiguresView } from './PulseFiguresView'
import './pulse.css'
import { useContentGeneration } from '../personalData'

/**
 * What a «Помощь» tour points at: the block, once its figures are in. Lit before that it would be a heading and «Считаем…», and
 * grow past the edge of the screen under the frame (the tour scrolls to it once).
 */
const BLOCK = { anchor: 'pulse.block' }

export interface PulseBlockProps {
  userId: string
  /** Who looks, and the company: «Помощь» (the «?» of the block) needs them to list the questions this person sees. */
  viewer: UserDto
  lookup: Lookup
}

/**
 * The «Пульс» block of an employee card, shown to whoever canSeePulse; the server checks it again. It starts folded
 * (decision 30.10): folded, it says the load and the open tasks — the same answer, the load does not depend on the period.
 */
export function PulseBlock({ userId, viewer, lookup }: PulseBlockProps) {
  const content = useContentGeneration()
  const [range, setRange] = usePulseRange()
  const [data, setData] = useState<PulsePersonDto | null>(null)
  const [error, setError] = useState<unknown>(null)

  useEffect(() => {
    let current = true
    setData(null)
    setError(null)
    pulseApi
      .person(userId, range.period, range.at)
      .then((next) => current && setData(next))
      .catch((e: unknown) => current && setError(e))
    return () => {
      current = false
    }
  }, [userId, range.period, range.at, content])

  // While another period loads, the old figures stay out of sight rather than pass for the new ones.
  const shown = data && data.period === range.period ? data : null
  const summary = shown ? (
    <span className="pulse-load-row">
      <LoadBadge load={shown.person.load} />
      <span className="pulse-note">Открытых задач: {shown.person.load.open}.</span>
    </span>
  ) : (
    <span className="muted">{error ? 'Не удалось посчитать — разверните блок.' : 'Считаем…'}</span>
  )
  return (
    <section className="panel-section pulse-block" aria-label="Пульс" data-help={shown || error ? BLOCK.anchor : undefined}>
      {/* Another person's card starts folded again. */}
      <Fold key={userId} title="Пульс и загрузка" summary={summary}>
        <PeriodBar
          range={range}
          onChange={setRange}
          // A window over the employee card, like «?» over a task card.
          help={<HelpButton className="pulse-info" topic="pulse" questionId="pulse-how" me={viewer} lookup={lookup} aria-label="Как считается пульс" />}
        />
        <ErrorNote error={error} />
        {!shown && !error && <p className="muted">Считаем…</p>}
        {shown && <PulseFiguresView figures={shown.person} />}
      </Fold>
    </section>
  )
}
