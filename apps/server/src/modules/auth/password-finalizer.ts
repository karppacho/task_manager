import { eq } from 'drizzle-orm'
import { users, type User } from '../../db/schema'
import { record } from '../admin/journal'
import { offerAtFirstEntry } from '../onboarding/service'
import { createSession, type ClientMeta, type Tx } from './service'
import { invalidatePasswordRecovery } from './password-recovery-proofs'
import { closeWebSessions } from './web-sessions'

/** Caller has locked the account, checked and consumed its particular proof and existing second factor in this transaction. */
export async function finishPasswordChange(tx: Tx, user: User, args: {
  passwordHash: string; now: Date; meta: ClientMeta; webKey: Buffer; offerWelcome: boolean; basis: string
}) {
  if (args.offerWelcome) await offerAtFirstEntry(tx, user.id)
  const [row] = await tx.update(users).set({ passwordHash: args.passwordHash, lastLoginAt: args.now })
    .where(eq(users.id, user.id)).returning()
  await invalidatePasswordRecovery(tx, user.id, args.now)
  const removedSessionIds = await closeWebSessions(tx, user.id)
  const name = `${row!.firstName} ${row!.lastName}`
  await record(tx, {
    actor: { id: user.id, name }, action: 'password_changed_by_link',
    target: { kind: 'user', id: user.id, name }, basis: args.basis,
  })
  // createSession samples its clock after hashing, all lock waits and earlier writes.
  const sessionToken = await createSession(tx, user.id, args.meta, args.webKey)
  return { user: row!, sessionToken, removedSessionIds }
}
