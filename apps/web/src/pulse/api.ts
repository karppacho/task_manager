import { analyticsQueryOf, type PeriodSelection, type PulseDto, type PulsePeriod, type PulsePersonDto, type PulseRangeDto, type PulsePersonRangeDto } from '@task-manager/shared/model'
import { DEMO } from '../api'
import { request } from '../api/http'
import { demoPulsePerson, demoPulseTable, demoPulseForPeriod, demoPulsePersonForPeriod } from './demo'

const query = (period: PulsePeriod, at: string | undefined) => `?period=${period}${at ? `&at=${at}` : ''}`

/** The pulse. The server decides whose pulse the viewer sees; the demo counts a made-up history. */
export const pulseApi = {
  tableForPeriod: (selection: PeriodSelection, demoIds: string[] = [], signal?: AbortSignal): Promise<PulseRangeDto> => {
    signal?.throwIfAborted()
    const params = new URLSearchParams(analyticsQueryOf(selection))
    return DEMO ? Promise.resolve(demoPulseForPeriod(demoIds, selection, new Date())) : request<PulseRangeDto>('GET', `/pulse?${params}`, undefined, { signal })
  },
  personForPeriod: (userId: string, selection: PeriodSelection, signal?: AbortSignal): Promise<PulsePersonRangeDto> => {
    signal?.throwIfAborted()
    const params = new URLSearchParams(analyticsQueryOf(selection))
    return DEMO ? Promise.resolve(demoPulsePersonForPeriod(userId, selection, new Date())) : request<PulsePersonRangeDto>('GET', `/pulse/${encodeURIComponent(userId)}?${params}`, undefined, { signal })
  },
  /** `demoIds`: who the demo build lists (the page works that out from the company tree). */
  table: (period: PulsePeriod, at: string | undefined, demoIds: string[] = []): Promise<PulseDto> =>
    DEMO ? Promise.resolve(demoPulseTable(demoIds, period, at, new Date())) : request<PulseDto>('GET', `/pulse${query(period, at)}`),
  person: (userId: string, period: PulsePeriod, at: string | undefined): Promise<PulsePersonDto> =>
    DEMO
      ? Promise.resolve(demoPulsePerson(userId, period, at, new Date()))
      : request<PulsePersonDto>('GET', `/pulse/${encodeURIComponent(userId)}${query(period, at)}`),
}
