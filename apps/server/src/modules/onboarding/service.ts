import {
  applyOnboarding,
  isBasicsStepId,
  isOfferDue,
  type BasicsStepId,
  type OnboardingAction,
  type OnboardingDto,
  type OnboardingState,
} from '@task-manager/shared/model'
import { eq, isNull, sql } from 'drizzle-orm'
import type { Db } from '../../db/client'
import { userOnboarding, users } from '../../db/schema'
import type { Tx } from '../auth/service'

type Row = typeof userOnboarding.$inferSelect

/** The first key of the per-person advisory lock (the two-key space: it never meets the one-key locks of the scheduler). */
const ONBOARDING_LOCK = 7_305_012

function toState(row: Row | undefined): OnboardingState | null {
  if (!row) return null
  return { status: row.status, stepId: isBasicsStepId(row.stepId) ? row.stepId : null, offerAfter: row.offerAfter }
}

function toDto(state: OnboardingState | null, helpTours: boolean, now: Date): OnboardingDto {
  return { status: state?.status ?? 'none', stepId: state?.stepId ?? null, offer: helpTours && isOfferDue(state, now) }
}

/**
 * The person's very first entry while the tours are on: the welcome is due at their next look at the app. Called in the same
 * transaction as the entry; an existing row (a second device, a repeat) is left as it is.
 */
export async function offerAtFirstEntry(db: Db | Tx, userId: string): Promise<void> {
  await db.insert(userOnboarding).values({ userId, status: 'offered' }).onConflictDoNothing()
}

/** Offered again, as at the first entry (`npm run onboarding:offer`): for checking the welcome with an account that has worked. */
export async function offerAgain(db: Db, userId: string): Promise<void> {
  const reset = { status: 'offered' as const, stepId: null, offerAfter: null, updatedAt: new Date() }
  await db.insert(userOnboarding).values({ userId, ...reset }).onConflictDoUpdate({ target: userOnboarding.userId, set: reset })
}

/**
 * The welcome for every active employee who has not had the overview (`npm run onboarding:offer -- --all`; PM, 03.11: before the
 * tours were switched on nobody but the developer worked in the app, so it goes to everyone). Whoever has a row — offered, put off,
 * on the way, through or skipped — is left as they are; the disabled get nothing. `kept`: the active ones left as they were.
 */
export async function offerToAll(db: Db): Promise<{ offered: number; kept: number }> {
  const active = await db
    .select({ id: users.id, row: userOnboarding.userId })
    .from(users)
    .leftJoin(userOnboarding, eq(userOnboarding.userId, users.id))
    .where(isNull(users.disabledAt))
  const missing = active.filter((person) => person.row === null).map((person) => ({ userId: person.id, status: 'offered' as const }))
  const added = missing.length === 0 ? [] : await db.insert(userOnboarding).values(missing).onConflictDoNothing().returning({ id: userOnboarding.userId })
  return { offered: added.length, kept: active.length - added.length }
}

export async function readOnboarding(db: Db, userId: string, helpTours: boolean, now: Date): Promise<OnboardingDto> {
  const [row] = await db.select().from(userOnboarding).where(eq(userOnboarding.userId, userId))
  return toDto(toState(row), helpTours, now)
}

/** One action of the person on their own overview; an action that changes nothing writes nothing (onboarding.ts). */
export async function changeOnboarding(
  db: Db,
  userId: string,
  action: OnboardingAction,
  stepId: BasicsStepId | null,
  helpTours: boolean,
  now: Date,
): Promise<OnboardingDto> {
  const state = await db.transaction(async (tx) => {
    // Two devices at once: one person's changes go one after another, so a late pause cannot land on top of the end. A lock of the
    // person, not of the row: someone who never had the overview offered has no row to lock yet.
    await tx.execute(sql`select pg_advisory_xact_lock(${ONBOARDING_LOCK}, hashtext(${userId}))`)
    const [row] = await tx.select().from(userOnboarding).where(eq(userOnboarding.userId, userId))
    const before = toState(row)
    const next = applyOnboarding(before, action, stepId, now)
    if (!next) return before
    const values = { status: next.status, stepId: next.stepId, offerAfter: next.offerAfter, updatedAt: now }
    await tx.insert(userOnboarding).values({ userId, ...values }).onConflictDoUpdate({ target: userOnboarding.userId, set: values })
    return next
  })
  return toDto(state, helpTours, now)
}
