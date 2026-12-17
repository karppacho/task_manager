import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import type { UserDto } from '@task-manager/shared/model'
import { eq } from 'drizzle-orm'
import type { Db } from '../../db/client'
import { users } from '../../db/schema'
import { apiError } from '../../http/errors'
import type { FileStorage } from '../../storage'
import { loadUserDto } from '../auth/service'

const AVATAR_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp'])

export const notAnImage = () => apiError(400, 'validation', { message: 'Нужна картинка: JPG, PNG или WebP' })

export const isAvatarMime = (mime: string) => AVATAR_MIMES.has(mime)

/** Stores the new photo, points the user at it and removes the previous file (a missing one is fine). */
export async function setAvatar(db: Db, storage: FileStorage, userId: string, body: Buffer, mime: string): Promise<UserDto> {
  const key = `avatars/${userId}/${randomUUID()}`
  await storage.put(key, Readable.from(body), { contentType: mime, size: body.length })
  const [previous] = await db.select({ key: users.avatarKey }).from(users).where(eq(users.id, userId))
  const [row] = await db
    .update(users)
    .set({ avatarKey: key, avatarUpdatedAt: new Date() })
    .where(eq(users.id, userId))
    .returning()
  if (!row) {
    await storage.delete(key).catch(() => undefined)
    throw apiError(404, 'not_found')
  }
  if (previous?.key) await storage.delete(previous.key).catch(() => undefined)
  return loadUserDto(db, row)
}

export async function removeAvatar(db: Db, storage: FileStorage, userId: string): Promise<UserDto> {
  const [previous] = await db.select({ key: users.avatarKey }).from(users).where(eq(users.id, userId))
  const [row] = await db.update(users).set({ avatarKey: null, avatarUpdatedAt: null }).where(eq(users.id, userId)).returning()
  if (!row) throw apiError(404, 'not_found')
  if (previous?.key) await storage.delete(previous.key).catch(() => undefined)
  return loadUserDto(db, row)
}

export async function findAvatarKey(db: Db, userId: string): Promise<string | null> {
  const [row] = await db.select({ key: users.avatarKey }).from(users).where(eq(users.id, userId))
  return row?.key ?? null
}
