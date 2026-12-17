// How the results of load:run and load:measure are shown: a text table for the console and a JSON file. Pure apart from the file.
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BUSY_BEFORE_WARNING_PERCENT, type MachineLoad } from './cpu'
import type { AddressStats, ReloadStats, RunReport } from './runner'
import type { MeasureReport } from './measurer'
import { formatBytes, formatMs, formatTable } from './stats'

const LEVEL_NAMES = ['собственник', 'директоров', 'руководителей', 'рядовых']
const levelName = (level: number) => LEVEL_NAMES[level] ?? `уровня ${level}`

/** Where a report goes: the file asked for, else the system's temporary folder (the name carries the time). */
export function reportPath(out: string | null, kind: 'run' | 'measure', now = new Date()): string {
  return out ?? join(tmpdir(), `tm-load-${kind}-${now.toISOString().replace(/[:.]/g, '-')}.json`)
}

export function writeReport(path: string, report: unknown): void {
  writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
}

const dash = (value: number | null, digits = 0): string => (value === null ? '—' : value.toFixed(digits))

function addressRows(stats: readonly AddressStats[], withRate: boolean): string[][] {
  return stats.map((s) => [
    s.label,
    String(s.requests),
    ...(withRate ? [String(s.perMinute)] : []),
    formatBytes(s.avgBytes),
    formatMs(s.ms.p50),
    formatMs(s.ms.p95),
    formatMs(s.ms.max),
    String(s.errors),
    String(s.unfinished),
    s.unfinished > 0 ? formatMs(s.longestWaitMs) : '—',
  ])
}

const RELOAD_NAMES = {
  list: 'Список (GET /api/workspace)',
  unread: 'Непрочитанное в чатах (GET /api/chats/unread)',
  bell: 'Колокольчик (GET /api/notifications/unread)',
} as const

function reloadRow(name: string, s: ReloadStats): string[] {
  return [
    name,
    String(s.triggerEvents),
    String(s.reloads),
    dash(s.perTriggerEvent, 2),
    dash(s.perAction, 2),
    `${formatMs(s.eventToScreenMs.p50)} / ${formatMs(s.eventToScreenMs.p95)}`,
  ]
}

/** One line about the machine; a warning when it was busy before the first request. */
function machineLines(machine: MachineLoad): string[] {
  const lines = [`Машина: логических ядер ${machine.cores}; занята до замера ${dash(machine.busyBeforePercent)} %, во время замера ${dash(machine.busyDuringPercent)} % (всё на машине, не только сервер).`]
  if (machine.busyBeforePercent !== null && machine.busyBeforePercent > BUSY_BEFORE_WARNING_PERCENT) {
    lines.push(`ВНИМАНИЕ: машина занята другими задачами ещё до замера (больше ${BUSY_BEFORE_WARNING_PERCENT} %) — числа завышены; для сравнения «до» и «после» повторите на тихой машине.`)
  }
  return lines
}

export function renderRun(report: RunReport): string {
  const out: string[] = []
  const { options } = report
  const byLevel = new Map<number, number>()
  for (const seat of report.clients) byLevel.set(seat.level, (byLevel.get(seat.level) ?? 0) + 1)
  out.push(`Нагрузка на ${report.base}: ${options.clients} клиентов, ${options.seconds} с, действий в секунду — ${options.actionsPerSecond}.`)
  out.push(`Клиенты: ${[...byLevel].sort(([a], [b]) => a - b).map(([level, n]) => `${levelName(level)} ${n}`).join(', ')}.`)
  out.push('')

  out.push('Запросы за время нагрузки (без первой загрузки; p50 и p95 — по тем, на которые ответили):')
  out.push(formatTable(['Адрес', 'Запросов', 'В минуту', 'Ответ, ср.', 'p50, мс', 'p95, мс', 'Макс, мс', 'Ошибок', 'Не дождались', 'Ждут уже, мс'], addressRows(report.addresses, true)))
  out.push('')
  out.push('Первая загрузка клиентов:')
  out.push(formatTable(['Адрес', 'Запросов', 'Ответ, ср.', 'p50, мс', 'p95, мс', 'Макс, мс', 'Ошибок', 'Не дождались', 'Ждут уже, мс'], addressRows(report.start, false)))
  out.push('')

  const { actions } = report
  const kinds = [
    ['message', 'сообщений'],
    ['edit', 'правок'],
    ['create', 'новых задач'],
    ['complete', 'завершений'],
  ] as const
  out.push(
    `Действия: отправлено ${actions.sent}, удалось ${actions.ok}${actions.unanswered > 0 ? `, без ответа ${actions.unanswered}` : ''} (${kinds.map(([kind, name]) => `${name} ${actions.byKind[kind].ok}/${actions.byKind[kind].sent}`).join(', ')}); ` +
      `не из чего выбрать — ${actions.skipped}.` +
      (Object.keys(actions.failures).length > 0 ? ` Отказы по кодам: ${Object.entries(actions.failures).map(([code, n]) => `${code} — ${n}`).join(', ')}.` : ''),
  )
  out.push(`События получены клиентами: ${report.events.total} (${Object.entries(report.events.byType).map(([type, n]) => `${type} ${n}`).join(', ') || 'нет'}).`)
  out.push('')

  out.push('Перезагрузки на событие (как делает веб: 300 мс тишины, потом запрос):')
  out.push(
    formatTable(
      ['', 'Событий-причин', 'Перезагрузок', 'На событие', 'На действие', 'Событие → экран p50 / p95, мс'],
      (Object.keys(RELOAD_NAMES) as (keyof typeof RELOAD_NAMES)[]).map((key) => reloadRow(RELOAD_NAMES[key], report.reloads[key])),
      ['l', 'r', 'r', 'r', 'r', 'r'],
    ),
  )
  out.push('')

  const delay = report.actionToEvent
  out.push(
    `Задержка «действие → событие у клиента»: ${delay.pairs} доставок, получателей на действие ${dash(delay.recipientsPerAction, 1)}; ` +
      `p50 ${formatMs(delay.ms.p50)} мс, p95 ${formatMs(delay.ms.p95)} мс, макс ${formatMs(delay.ms.max)} мс; действий без единого события — ${delay.actionsWithoutEvent}.`,
  )

  const { server } = report
  if ('skipped' in server) out.push(`Сервер: нагрузка на процессор не измерена — ${server.skipped}.`)
  else {
    out.push(
      `Сервер (PID ${server.pid}): процессор ${server.cpuSeconds} с за ${server.wallSeconds} с — ${server.cpuPercentOfOneCore} % одного ядра (логических ядер на машине ${server.logicalCores}). База данных не считается.`,
    )
  }
  out.push(...machineLines(report.machine))
  out.push(`Время: нагрузка ${report.seconds.window} с, вместе с ожиданием ответов ${report.seconds.total} с.`)
  if (report.unfinished > 0) out.push(`ВНИМАНИЕ: к концу отведённого времени не закончилось запросов и перезагрузок: ${report.unfinished}. Сервер не успевает, числа занижены.`)
  if (report.socketsLost > 0) out.push(`ВНИМАНИЕ: сокетов оборвалось во время работы: ${report.socketsLost}.`)
  return out.join('\n')
}

export function renderMeasure(report: MeasureReport): string {
  const rows: string[][] = []
  for (const person of report.people) {
    for (const endpoint of person.endpoints) {
      rows.push([
        `${person.login}${person.role ? ` (${person.role})` : ''}`,
        endpoint.path,
        endpoint.facts ?? '—',
        formatBytes(endpoint.bytes),
        formatBytes(endpoint.gzipBytes),
        formatMs(endpoint.ms.p50),
        formatMs(endpoint.ms.p95),
        formatMs(endpoint.ms.min),
        formatMs(endpoint.ms.max),
        String(endpoint.errors),
      ])
    }
  }
  return [
    `Замер по одному запросу на ${report.base}: ${report.runs} запросов подряд на адрес (перед ними один прогревочный, в счёт не идёт).`,
    ...machineLines(report.machine),
    formatTable(['Кто', 'Адрес', 'В ответе', 'Размер', 'Сжатый (gzip)', 'p50, мс', 'p95, мс', 'Мин, мс', 'Макс, мс', 'Ошибок'], rows, [
      'l',
      'l',
      'l',
      'r',
      'r',
      'r',
      'r',
      'r',
      'r',
      'r',
    ]),
  ].join('\n')
}
