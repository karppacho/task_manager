import { useSyncExternalStore } from 'react'
import { applyOnboarding, isOfferDue, type BasicsStepId, type OnboardingAction, type OnboardingDto, type OnboardingState } from '@task-manager/shared/model'
import { DEMO } from '../../api'
import { request } from '../../api/http'
import { readParam } from '../../urlState'

// The person's first-entry overview (GET/PATCH /api/me/onboarding), one copy for the page: the welcome, the card on top of
// «Помощь» and the progress of the overview read and move the same state. A write that fails stops nothing and shows nothing:
// the next one (or the next entry) brings the server's state. Asked only while the server has the tours on.

// Kept for one person: another one signing in on this page (after «Выйти») starts with nothing — no progress or offer of the
// one before is carried over.
let knownFor: string | null = null
let known: OnboardingDto | null = null
let asking: Promise<OnboardingDto | null> | null = null
const listeners = new Set<() => void>()

function publish(next: OnboardingDto | null): void {
  known = next
  for (const listener of [...listeners]) listener()
}

// The demo build has no server: the overview lives in memory, and the welcome comes only with `?welcome=1` in the address (the
// checks of the other screens open the demo without it).
let demo: OnboardingState | null = DEMO && readParam('welcome') === '1' ? { status: 'offered', stepId: null, offerAfter: null } : null
const demoDto = (): OnboardingDto => ({ status: demo?.status ?? 'none', stepId: demo?.stepId ?? null, offer: isOfferDue(demo, new Date()) })

/** The state of this person, asked once per page load; null when the server did not answer. */
export function loadOnboarding(userId: string): Promise<OnboardingDto | null> {
  if (knownFor !== userId) {
    knownFor = userId
    asking = null
    publish(null)
  }
  if (known) return Promise.resolve(known)
  if (DEMO) {
    publish(demoDto())
    return Promise.resolve(known)
  }
  if (!asking) {
    const ask: Promise<OnboardingDto | null> = request<OnboardingDto>('GET', '/me/onboarding').then(
      (answer) => {
        if (knownFor === userId) publish(answer)
        return answer
      },
      () => {
        // The next screen that needs it asks again.
        if (asking === ask) asking = null
        return null
      },
    )
    asking = ask
  }
  return asking
}

/** One action of the person (onboarding.ts in the shared model). */
export async function changeOnboarding(action: OnboardingAction, stepId: BasicsStepId | null = null): Promise<void> {
  if (DEMO) {
    demo = applyOnboarding(demo, action, stepId, new Date()) ?? demo
    publish(demoDto())
    return
  }
  try {
    publish(await request<OnboardingDto>('PATCH', '/me/onboarding', { action, stepId }))
  } catch {
    // Not saved: the overview goes on all the same.
  }
}

/** The state as it is known now (null until the first answer). */
export function useOnboarding(): OnboardingDto | null {
  return useSyncExternalStore(
    (onChange) => {
      listeners.add(onChange)
      return () => listeners.delete(onChange)
    },
    () => known,
  )
}
