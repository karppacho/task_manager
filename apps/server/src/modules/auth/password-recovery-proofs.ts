import { and, eq, isNull, or } from 'drizzle-orm'
import { hashToken } from '../../auth'
import type { Db } from '../../db/client'
import { passwordRecoveryRequests, recoveryEmails } from '../../db/schema'
import type { Tx } from './service'

/** Caller holds the user UPDATE lock. Include unstarted public jobs, which do not have a userId yet. */
export async function invalidatePasswordRecovery(tx: Db | Tx, userId: string, now = new Date(), additionalEmail?: string): Promise<void> {
  const [contact] = await tx.select().from(recoveryEmails).where(eq(recoveryEmails.userId, userId))
  await tx.update(passwordRecoveryRequests).set({ invalidatedAt: now }).where(and(
    or(eq(passwordRecoveryRequests.userId, userId),
      contact ? eq(passwordRecoveryRequests.emailHash, hashToken(contact.email)) : undefined,
      additionalEmail ? eq(passwordRecoveryRequests.emailHash, hashToken(additionalEmail)) : undefined),
    isNull(passwordRecoveryRequests.usedAt), isNull(passwordRecoveryRequests.invalidatedAt),
  ))
}
