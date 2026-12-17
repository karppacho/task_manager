import { TELEGRAM_LINK_TTL_MINUTES } from '@task-manager/shared/model'
import { and, eq, gt, lt, or } from 'drizzle-orm'
import { generateToken, hashToken } from '../../auth/tokens'
import type { Db } from '../../db/client'
import { telegramLinkCodes, telegramLinks } from '../../db/schema'
import { apiError } from '../../http/errors'
import { lockActiveUser } from '../auth/service'

/** A code as the bot link carries it: 43 characters of base64url (Telegram allows A-Z a-z 0-9 _ - up to 64). */
const START_COMMAND = /^\/start(?:@\w+)?[ \t]+([A-Za-z0-9_-]{16,64})[ \t]*$/

/** The code inside `/start <code>`; any other text is not a link request. */
export function parseStart(text: string | undefined): string | null {
  return START_COMMAND.exec(text ?? '')?.[1] ?? null
}

/**
 * A fresh one-time code for this person: 256 random bits, stored only as a hash, valid for ten minutes. An earlier
 * unused code of theirs is dropped, so one live code per person and the table stays small. The person's row is locked
 * first (lockActiveUser): a block that lands meanwhile cuts the code or finds it never written; a blocked person gets 401,
 * as their session would say a moment later.
 */
export async function createLinkCode(db: Db, userId: string, now = new Date()): Promise<{ code: string; expiresAt: Date }> {
  const code = generateToken()
  const expiresAt = new Date(now.getTime() + TELEGRAM_LINK_TTL_MINUTES * 60_000)
  await db.transaction(async (tx) => {
    if (!(await lockActiveUser(tx, userId))) throw apiError(401, 'unauthorized')
    await tx.delete(telegramLinkCodes).where(or(eq(telegramLinkCodes.userId, userId), lt(telegramLinkCodes.expiresAt, now)))
    await tx.insert(telegramLinkCodes).values({ codeHash: hashToken(code), userId, expiresAt })
  })
  return { code, expiresAt }
}

/**
 * The chat that sent a code becomes the chat of the code's owner. The code is spent by the same statement that
 * reads it (DELETE ... RETURNING), so two chats cannot both use it. A chat that belonged to someone else moves
 * to the new owner; the owner's earlier chat is replaced. Gives the owner's name, which the bot says back.
 *
 * The owner's row is locked before any row of the code or the link is written (lockActiveUser): blocking holds every
 * user row and then deletes this person's codes and link, so a redeem that had spent the code first and then waited for the
 * person would deadlock with it. The code is only looked at until then — its owner is the only thing it says.
 */
export async function redeemCode(db: Db, code: string, chatId: number, now = new Date()): Promise<{ name: string } | null> {
  return db.transaction(async (tx) => {
    const live = and(eq(telegramLinkCodes.codeHash, hashToken(code)), gt(telegramLinkCodes.expiresAt, now))
    const [found] = await tx.select({ userId: telegramLinkCodes.userId }).from(telegramLinkCodes).where(live)
    if (!found) return null
    const owner = await lockActiveUser(tx, found.userId)
    if (!owner) return null
    const [spent] = await tx.delete(telegramLinkCodes).where(live).returning({ userId: telegramLinkCodes.userId })
    if (!spent) return null
    await tx.delete(telegramLinks).where(eq(telegramLinks.chatId, chatId))
    await tx
      .insert(telegramLinks)
      .values({ userId: owner.id, chatId, linkedAt: now })
      .onConflictDoUpdate({ target: telegramLinks.userId, set: { chatId, linkedAt: now } })
    return { name: `${owner.firstName} ${owner.lastName}` }
  })
}
