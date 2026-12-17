import { NOTIFICATION_KIND_INFO, NOTIFICATION_KINDS, STARTER_POSITIONS, STARTER_UNITS } from '@task-manager/shared/model'
import type { Db } from './client'
import {
  notificationDefaults,
  positions,
  units,
  users,
  type NotificationChannel,
  type NotificationMode,
} from './schema'

// Single source of the starter lists lives in the shared package.
export { STARTER_POSITIONS, STARTER_UNITS }

/** Per notification kind: the feed always, push as NOTIFICATION_KIND_INFO says, Telegram opt-in. */
export function defaultNotificationRows() {
  const rows: { event: string; channel: NotificationChannel; mode: NotificationMode }[] = []
  for (const kind of NOTIFICATION_KINDS) {
    rows.push({ event: kind, channel: 'in_app', mode: 'instant' })
    rows.push({ event: kind, channel: 'push', mode: NOTIFICATION_KIND_INFO[kind].defaultPush })
    rows.push({ event: kind, channel: 'telegram', mode: 'off' })
  }
  return rows
}

/**
 * Idempotent: inserts missing rows only, never overwrites what admins changed
 * in settings (renamed/reordered entries or edited defaults stay as they are).
 * The starter positions and departments go only into a fresh database (nobody signed up yet): after that the lists are
 * the admins' (wave C), and the Dockerfile runs this on every start — a renamed or deleted department must not return.
 * Notification defaults are filled in every time: new kinds come with the code.
 */
export async function seedReferenceData(db: Db) {
  return db.transaction(async (tx) => {
    const [someone] = await tx.select({ id: users.id }).from(users).limit(1)
    const fresh = someone === undefined
    const p = fresh
      ? await tx
          .insert(positions)
          .values(STARTER_POSITIONS.map((name, i) => ({ name, sort: (i + 1) * 10 })))
          .onConflictDoNothing({ target: positions.name })
          .returning({ id: positions.id })
      : []
    const u = fresh
      ? await tx
          .insert(units)
          .values(STARTER_UNITS.map((name, i) => ({ name, sort: (i + 1) * 10 })))
          .onConflictDoNothing()
          .returning({ id: units.id })
      : []
    const n = await tx
      .insert(notificationDefaults)
      .values(defaultNotificationRows())
      .onConflictDoNothing()
      .returning({ event: notificationDefaults.event })
    return { positions: p.length, units: u.length, notificationDefaults: n.length }
  })
}
