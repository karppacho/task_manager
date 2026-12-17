import type { DailyReportDay } from '@task-manager/shared/model'

const dateFormat = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })
const timeFormat = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow' })

export const reportDate = (date: string) => dateFormat.format(new Date(`${date}T00:00:00Z`))
export const reportTime = (timestamp: string) => timeFormat.format(new Date(timestamp))

export function ReportIcon({ name = 'note', size = 18 }: { name?: 'note' | 'reply' | 'send' | 'check' | 'edit' | 'plus' | 'close' | 'clock' | 'next'; size?: number }) {
  const paths = {
    note: 'M8 3h8a3 3 0 0 1 3 3v12a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3V6a3 3 0 0 1 3-3zM9 8h6m-6 4h6m-6 4h4',
    reply: 'm9 10-5 5 5 5m-5-5h10a5 5 0 0 0 0-10h-3',
    send: 'M12 19V5M5.5 11.5L12 5l6.5 6.5',
    next: 'm9 6 6 6-6 6',
    check: 'm5 12 4 4L19 6',
    edit: 'm14 6 4 4M4 20l5-.9L20 8l-4-4L4.9 15z',
    plus: 'M12 5v14M5 12h14',
    close: 'm6 6 12 12M18 6 6 18',
    clock: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zm0 4v5l3 2',
  }
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]} /></svg>
}

export function ReportAvatar() {
  return <span className="daily-report-avatar"><ReportIcon /></span>
}

export function DailyReportContent({ report, onOpenOwnTask }: {
  report: NonNullable<DailyReportDay['report']>
  onOpenOwnTask?: (id: string) => void
}) {
  return <ul className="daily-report-items">
    {report.workedTasks.map(task => <li key={task.id}>
      <ReportIcon name="check" size={15} /><span>{task.title}</span>
    </li>)}
    {report.ownItems.map(item => <li key={item.id}>
      <span className="daily-report-dot" aria-hidden="true" />
      <span>
        {onOpenOwnTask
          ? <button className="link-button" type="button" onClick={() => onOpenOwnTask(item.taskId)}>{item.title}</button>
          : item.title}
        <small>{item.status === 'completed' ? 'Завершена' : 'Активна'} · Срок: <time dateTime={item.dueDate}>{reportDate(item.dueDate)}</time></small>
      </span>
    </li>)}
  </ul>
}
