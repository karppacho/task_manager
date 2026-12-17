import { useEffect, useState } from 'react'
import type { FeaturesDto } from '@task-manager/shared/model'
import { DEMO } from './api'
import { request } from './api/http'

// What this server has switched on (GET /api/features): asked once per session, then shared by every caller.
const OFF: FeaturesDto = { helpTours: false, telegram: null }
// The demo build has no server: the trial tour and Telegram (a stand-in bot, telegram/api.ts links at once) are on.
const DEMO_FEATURES: FeaturesDto = { helpTours: true, telegram: { botUsername: 'task_manager_demo_bot' } }

let known: FeaturesDto | null = DEMO ? DEMO_FEATURES : null
let asking: Promise<FeaturesDto> | null = null

/** The server's switches; everything is off until the answer comes, and stays off if the request fails. */
export function useFeatures(): FeaturesDto {
  const [features, setFeatures] = useState<FeaturesDto>(known ?? OFF)
  useEffect(() => {
    if (known) return
    let alive = true
    asking ??= request<FeaturesDto>('GET', '/features').then((answer) => (known = answer))
    asking.then(
      (answer) => alive && setFeatures(answer),
      // The next screen that needs them asks again.
      () => {
        asking = null
      },
    )
    return () => {
      alive = false
    }
  }, [])
  return features
}
