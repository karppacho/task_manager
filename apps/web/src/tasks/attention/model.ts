import type { TaskAttentionDto, TaskAttentionSummary } from '@task-manager/shared/model'

export type AttentionEntry = TaskAttentionSummary['tasks'][number]
export type AttentionMap = ReadonlyMap<string, AttentionEntry>
export const NO_ATTENTION: AttentionMap = new Map()

/** Partition only the already-filtered, already-sorted result. Never sort by the event timestamp. */
export function attentionFirst<T extends { task: { id: string } }>(rows: readonly T[], attention: AttentionMap): T[] {
  return [...rows.filter(row => attention.has(row.task.id)), ...rows.filter(row => !attention.has(row.task.id))]
}

/** Archive completion order remains for read rows; every unread row follows the user's selected sort. */
export function attentionInTaskOrder<T extends { task: { id: string } }>(shown: readonly T[], sorted: readonly T[], attention: AttentionMap, unreadOnly = false): T[] {
  const included = new Set(shown.map(row => row.task.id))
  const unseen = sorted.filter(row => included.has(row.task.id) && attention.has(row.task.id))
  return unreadOnly ? unseen : [...unseen, ...shown.filter(row => !attention.has(row.task.id))]
}

export function attentionListRows<T extends { task: { id: string; status: string } }>(rows: readonly T[], attention: AttentionMap, showFinished: boolean) {
  const eligible = rows.filter(row => showFinished || row.task.status !== 'done')
  return {
    unseen: eligible.filter(row => attention.has(row.task.id)),
    open: eligible.filter(row => !attention.has(row.task.id) && row.task.status !== 'done'),
    closed: eligible.filter(row => !attention.has(row.task.id) && row.task.status === 'done'),
  }
}

export function attentionReason(event: Pick<TaskAttentionDto, 'type'>): string {
  switch (event.type) {
    case 'task_started': return 'Принял в работу'
    case 'task_submitted': return 'Сдал на проверку'
    case 'task_completed': return 'Завершил задачу'
    case 'due_change_requested': return 'Запросил перенос срока'
    case 'task_declined': return 'Отказался от задачи'
    case 'task_returned': return 'Вернул в работу'
    case 'task_commented': return 'Добавил комментарий'
    default: return 'Обновил задачу'
  }
}

/** No discussion text/files or historical quote is copied from an attention payload. */
export function relativeAttentionTime(at: string, now = Date.now()): string {
  const minutes = Math.max(0, Math.floor((now - Date.parse(at)) / 60_000))
  if (!Number.isFinite(minutes)) return ''
  if (minutes < 1) return 'только что'
  if (minutes < 60) return `${minutes} мин назад`
  if (minutes < 1440) return `${Math.floor(minutes / 60)} ч назад`
  return `${Math.floor(minutes / 1440)} дн назад`
}

/** An immutable ID ledger: hidden rows, unseen pages and concurrent arrivals cannot enter an ack. */
export class AttentionSnapshot {
  readonly events = new Map<string, TaskAttentionDto>()
  readonly shown = new Set<string>()
  private readonly settled = new Set<string>()
  private readonly pending = new Set<string>()
  add(items: readonly TaskAttentionDto[]): void { for (const item of items) if (!this.events.has(item.id)) this.events.set(item.id, item) }
  show(id: string): void { if (this.events.has(id)) this.shown.add(id) }
  begin(): string[] {
    const ids = [...this.shown].filter(id => !this.settled.has(id) && !this.pending.has(id)).slice(0, 1000)
    ids.forEach(id => this.pending.add(id))
    return ids
  }
  finish(ids: readonly string[], succeeded: boolean): void {
    for (const id of ids) { this.pending.delete(id); if (succeeded) this.settled.add(id) }
  }
}
