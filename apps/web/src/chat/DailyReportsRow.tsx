import { useCallback, useEffect, useRef, useState } from 'react'
import type { DailyReportDay } from '@task-manager/shared/model'
import { PersonActionRow } from '../components/TaskParts'
import { ReportAvatar, reportDate } from './DailyReportContent'
import { DAILY_REPORTS_TITLE, dailyReportsApi } from './dailyReportsApi'
import { useLive } from './useLive'
import './dailyReports.css'

export function DailyReportsRow({ onOpen }: { onOpen: () => void }) {
  const [latest, setLatest] = useState<DailyReportDay>()
  const request = useRef<AbortController | null>(null)
  const load = useCallback(async () => {
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    try {
      const day = await dailyReportsApi.latest(controller.signal)
      if (!controller.signal.aborted) setLatest(day ?? undefined)
    } catch {
      // The chat remains accessible and shows its own retry/error state.
    }
  }, [])
  useEffect(() => {
    const refreshVisible = () => { if (document.visibilityState === 'visible') void load() }
    void load()
    document.addEventListener('visibilitychange', refreshVisible)
    return () => {
      request.current?.abort()
      document.removeEventListener('visibilitychange', refreshVisible)
    }
  }, [load])
  useLive(event => { if (event.type === 'daily.reports.changed') void load() }, { onReconnect: () => void load() })

  const pending = Boolean(latest?.reminder && !latest.report)
  const preview = latest
    ? latest.report ? `Отчёт за ${reportDate(latest.date)}` : `Напоминание за ${reportDate(latest.date)}`
    : 'Личный чат'

  return <li>
    <PersonActionRow className={`chats-row${pending ? ' is-unread' : ''}`}
      label={`Открыть чат: ${DAILY_REPORTS_TITLE}${pending ? ', есть напоминание' : ''}`} onSelect={onOpen}>
      <ReportAvatar />
      <span className="chats-row-text">
        <span className="chats-row-title">{DAILY_REPORTS_TITLE}</span>
        <span className="chats-row-preview">{preview}</span>
      </span>
    </PersonActionRow>
  </li>
}
