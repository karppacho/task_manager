import type { NotificationDto } from '@task-manager/shared/model'

/** A read receipt belongs to the rows and content shown when its request began, never later arrivals. */
export class NotificationReadSnapshot {
  private readonly ids: ReadonlySet<string>
  constructor(ids: readonly string[], private readonly content: number) { this.ids = new Set(ids) }
  owns(owner: NotificationReadSnapshot | null, content: number): boolean { return owner === this && content === this.content }
  apply(items: NotificationDto[] | null, at: string): NotificationDto[] | null {
    return items?.map(item => this.ids.has(item.id) ? { ...item, readAt: item.readAt ?? at } : item) ?? null
  }
}
