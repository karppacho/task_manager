import type { DailyReportDay, DailyReportsResponse, DailyReportTaskRef, SaveDailyReportInput } from '@task-manager/shared/model'
import { request } from '../api/http'

/** Navigation key only: this private channel is not a group or direct chat. */
export const DAILY_REPORTS_CHAT = 'daily-reports'
export const DAILY_REPORTS_TITLE = 'Ежедневные отчёты'

export const dailyReportsApi = {
  latest: (signal: AbortSignal) =>
    request<DailyReportDay | null>('GET', '/daily-reports/latest', undefined, { signal }),
  candidates: (date: string, signal: AbortSignal) =>
    request<DailyReportTaskRef[]>('GET', `/daily-reports/candidates/${encodeURIComponent(date)}`, undefined, { signal }),
  list: (signal?: AbortSignal) =>
    request<DailyReportsResponse>('GET', '/daily-reports', undefined, { signal }),
  save: (date: string, input: SaveDailyReportInput) =>
    request<DailyReportDay>('PUT', `/daily-reports/${encodeURIComponent(date)}`, input),
  employeeHistory: (userId: string, signal?: AbortSignal) =>
    request<DailyReportDay[]>('GET', `/daily-reports/history/${encodeURIComponent(userId)}`, undefined, { signal }),
}
