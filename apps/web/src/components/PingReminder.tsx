import { useEffect, useState } from 'react'
import { PING_COOLDOWN_MINUTES, moscowParts, type TaskDetailsDto } from '@task-manager/shared/model'
import { taskExtrasApi } from '../api/server'
import { ErrorNote, useAction } from './ui'

const hhmm = (at: Date) => moscowParts(at).time.slice(0, 5)

/** «Напомнить»: nudges the responsible; disabled while the last reminder is younger than the cooldown. */
export function PingReminder({ details, refresh }: { details: TaskDetailsDto; refresh: () => Promise<void> }) {
  const { task, allowedActions: allowed } = details
  const action = useAction()
  const [now, setNow] = useState(() => Date.now())
  const lastAt = details.events.reduce<string | null>(
    (latest, e) => (e.type === 'task_pinged' && (!latest || e.at > latest) ? e.at : latest),
    null,
  )
  const last = lastAt ? new Date(lastAt) : null
  const until = last ? last.getTime() + PING_COOLDOWN_MINUTES * 60_000 : 0
  const cooling = until > now

  // Re-enable the button when the cooldown ends.
  useEffect(() => {
    if (until <= Date.now()) return
    const timer = setTimeout(() => setNow(Date.now()), until - Date.now() + 500)
    return () => clearTimeout(timer)
  }, [until])

  if (!allowed.ping) return null
  const ping = () =>
    action.run(async () => {
      await taskExtrasApi.ping(task.id)
      setNow(Date.now())
      await refresh()
    })

  return (
    <section className="panel-section">
      <div className="ping-row" data-help="task.ping">
        <button type="button" className="chip" disabled={action.busy || cooling} onClick={() => void ping()}>
          Напомнить
        </button>
        {last && (
          <span className="muted">
            Напомнили · {hhmm(last)}
            {cooling && `. Можно снова в ${hhmm(new Date(until))}`}
          </span>
        )}
      </div>
      <ErrorNote error={action.error} />
    </section>
  )
}
