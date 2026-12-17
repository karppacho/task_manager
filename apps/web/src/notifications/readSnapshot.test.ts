import { describe, expect, it } from 'vitest'
import type { NotificationDto } from '@task-manager/shared/model'
import { NotificationReadSnapshot } from './readSnapshot'

const notice = (id: string): NotificationDto => ({ id, kind: 'assigned', taskId: 'task', chatId: null, title: 'Задача', body: '', createdAt: '2026-11-12T10:00:00Z', readAt: null })

describe('notification read receipt ownership', () => {
  it('ignores an old read-all receipt after a same-content WS refresh introduces a new unread notification', () => {
    let items = [notice('old')]
    const operation = new NotificationReadSnapshot(items.map(item => item.id), 7)
    let owner: NotificationReadSnapshot | null = operation
    // The server processed read-all, then created a new notification. Its WS/version refresh replaces the list/owner.
    items = [{ ...items[0], readAt: '2026-11-12T10:01:00Z' }, notice('new')]
    owner = null
    if (operation.owns(owner, 7)) items = operation.apply(items, '2026-11-12T10:02:00Z')!
    expect(items[1].readAt).toBeNull()
    expect(operation.owns(owner, 7)).toBe(false)
  })
  it('only marks the captured IDs even if a new row arrives before the reset effect replaces the owner', () => {
    const operation = new NotificationReadSnapshot(['old'], 7)
    const updated = operation.apply([notice('old'), notice('new')], '2026-11-12T10:01:00Z')!
    expect(updated[0].readAt).not.toBeNull()
    expect(updated[1].readAt).toBeNull()
  })
  it('rejects a stale success/error owner or a different content generation', () => {
    const old = new NotificationReadSnapshot(['old'], 7)
    const fresh = new NotificationReadSnapshot(['new'], 7)
    expect(old.owns(fresh, 7)).toBe(false)
    expect(old.owns(old, 8)).toBe(false)
    expect(fresh.owns(fresh, 7)).toBe(true)
  })
})
