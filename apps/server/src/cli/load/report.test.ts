import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { busyPercent, type CpuTimes } from './cpu'
import type { MeasureReport } from './measurer'
import { renderMeasure, renderRun, reportPath, writeReport } from './report'
import type { AddressStats, ReloadStats, RunReport } from './runner'
import { summarize } from './stats'

const address = (label: string, requests: number): AddressStats => ({
  label,
  requests,
  perMinute: requests * 6,
  errors: 0,
  avgBytes: 207_509,
  ms: summarize([100, 200, 300]),
  unfinished: 0,
  longestWaitMs: null,
})
const reload = (triggers: number, reloads: number): ReloadStats => ({
  triggerEvents: triggers,
  reloads,
  perTriggerEvent: triggers > 0 ? reloads / triggers : null,
  perAction: 3.47,
  eventToScreenMs: summarize([600, 900]),
})
const run = (extra: Partial<RunReport> = {}): RunReport => ({
  base: 'http://127.0.0.1:3312',
  startedAt: '2026-11-03T19:46:01.152Z',
  options: { clients: 10, seconds: 60, actionsPerSecond: 1, owner: 'owner' },
  clients: [
    { login: 'owner', level: 0 },
    { login: 'dir01', level: 1 },
    { login: 'emp001', level: 3 },
  ],
  actions: { sent: 60, ok: 58, unanswered: 0, skipped: 1, failures: { '409': 2 }, byKind: { message: { sent: 30, ok: 30 }, edit: { sent: 12, ok: 11 }, create: { sent: 9, ok: 9 }, complete: { sent: 9, ok: 8 } } },
  events: { total: 400, byType: { 'task.changed': 250, 'message.created': 150 } },
  addresses: [address('GET /api/workspace', 360), address('GET /api/chats/unread', 380)],
  start: [address('GET /api/workspace', 10)],
  reloads: { list: reload(400, 380), unread: reload(400, 390), bell: reload(0, 0) },
  actionToEvent: { pairs: 300, recipientsPerAction: 5.2, actionsWithoutEvent: 0, ms: summarize([100, 150, 400]) },
  server: { pid: 4242, cpuSeconds: 52.3, wallSeconds: 63.1, cpuPercentOfOneCore: 82.9, logicalCores: 4 },
  machine: { cores: 4, busyBeforePercent: 12, busyDuringPercent: 85 },
  seconds: { window: 60, total: 63.1 },
  unfinished: 0,
  socketsLost: 0,
  ...extra,
})

describe('the text of a run', () => {
  it('shows who ran, the addresses, the reloads per event, the delay and the server', () => {
    const text = renderRun(run())
    expect(text).toContain('10 клиентов, 60 с')
    expect(text).toContain('собственник 1, директоров 1, рядовых 1')
    expect(text).toContain('GET /api/workspace')
    expect(text).toContain('202.6 КБ') // 207509 bytes
    expect(text).toMatch(/Список \(GET \/api\/workspace\)\s+400\s+380\s+0\.95\s+3\.47/)
    expect(text).toContain('Колокольчик')
    expect(text).toContain('получателей на действие 5.2')
    expect(text).toContain('Отказы по кодам: 409 — 2')
    expect(text).toContain('сообщений 30/30, правок 11/12, новых задач 9/9, завершений 8/9')
    expect(text).toContain('PID 4242')
    expect(text).toContain('82.9 % одного ядра')
    expect(text).not.toContain('ВНИМАНИЕ')
  })

  it('shows what the server did not answer: per address, and among the actions', () => {
    const stuck = { ...address('GET /api/chats/unread', 12), unfinished: 40, longestWaitMs: 58_000 }
    const text = renderRun(run({ addresses: [stuck], actions: { ...run().actions, unanswered: 4 } }))
    expect(text).toMatch(/GET \/api\/chats\/unread\s+12\s+72\s+202\.6 КБ\s+200\s+300\s+300\s+0\s+40\s+58000/)
    expect(text).toContain('удалось 58, без ответа 4')
    expect(renderRun(run())).not.toContain('без ответа')
  })

  it('says the CPU was not measured, and why', () => {
    expect(renderRun(run({ server: { pid: null, skipped: 'не задан --server-pid' } }))).toContain('нагрузка на процессор не измерена — не задан --server-pid')
  })

  it('warns when the machine was busy before the first request, when requests were left, and when sockets dropped', () => {
    const text = renderRun(run({ machine: { cores: 4, busyBeforePercent: 97, busyDuringPercent: 100 }, unfinished: 3, socketsLost: 1 }))
    expect(text).toContain('занята до замера 97 %')
    expect(text).toContain('машина занята другими задачами ещё до замера')
    expect(text).toContain('не закончилось запросов и перезагрузок: 3')
    expect(text).toContain('сокетов оборвалось во время работы: 1')
  })
})

describe('the text of a measurement', () => {
  const report: MeasureReport = {
    base: 'http://127.0.0.1:3312',
    startedAt: '2026-11-03T19:46:01.152Z',
    runs: 20,
    machine: { cores: 4, busyBeforePercent: 5, busyDuringPercent: 30 },
    people: [
      {
        login: 'owner',
        role: 'owner',
        tasks: 10_000,
        endpoints: [
          { path: '/api/workspace', status: 200, bytes: 7_864_320, gzipBytes: 786_432, coldMs: 2400, ms: summarize([1800, 2000]), facts: '10000 задач, 101 человек', errors: 0 },
          { path: '/api/notifications/unread', status: 401, bytes: null, gzipBytes: null, coldMs: 3, ms: summarize([]), facts: null, errors: 1 },
        ],
      },
    ],
  }

  it('shows the size, the gzipped size, and p50 / p95 per address', () => {
    const text = renderMeasure(report)
    expect(text).toContain('20 запросов подряд')
    expect(text).toMatch(/owner \(owner\)\s+\/api\/workspace\s+10000 задач, 101 человек\s+7\.50 МБ\s+768\.0 КБ\s+1800\s+2000/)
    expect(text).not.toContain('ВНИМАНИЕ')
  })

  it('shows a refusal as an error and dashes, not as zeros', () => {
    expect(renderMeasure(report)).toMatch(/\/api\/notifications\/unread\s+—\s+—\s+—\s+—\s+—\s+—\s+—\s+1/)
  })
})

describe('the file of a report', () => {
  it('goes where it is told, else into the temporary folder under a name with the time', () => {
    expect(reportPath('out.json', 'run')).toBe('out.json')
    const path = reportPath(null, 'measure', new Date('2026-11-03T19:46:20.931Z'))
    expect(path.startsWith(tmpdir())).toBe(true)
    expect(path).toMatch(/tm-load-measure-2026-11-03T19-46-20-931Z\.json$/)
  })

  it('is JSON that reads back as it was written', () => {
    const folder = mkdtempSync(join(tmpdir(), 'tm-load-test-'))
    try {
      const file = join(folder, 'run.json')
      writeReport(file, run())
      expect(existsSync(file)).toBe(true)
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(JSON.parse(JSON.stringify(run())))
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })
})

describe('how busy the machine was', () => {
  const sample = (idle: number, total: number): CpuTimes => ({ idle, total })

  it('is the share of the time that was not idle', () => {
    expect(busyPercent(sample(0, 0), sample(250, 1000))).toBe(75)
    expect(busyPercent(sample(100, 400), sample(500, 800))).toBe(0)
    expect(busyPercent(sample(0, 0), sample(0, 1000))).toBe(100)
  })

  it('is unknown when no time passed', () => {
    expect(busyPercent(sample(10, 10), sample(10, 10))).toBeNull()
  })
})
