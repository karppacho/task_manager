import { OnboardingInput, type OnboardingDto } from '@task-manager/shared/model'
import type { FastifyPluginAsync } from 'fastify'
import { requireActor } from '../../http/session'
import type { ModuleOptions } from '../types'
import { changeOnboarding, readOnboarding } from './service'

/**
 * The first-entry overview of the person themself (wave D): GET /me/onboarding — where they are and whether the welcome is due at
 * this entry; PATCH /me/onboarding — one action of theirs. Nobody reads or writes another person's overview.
 */
export const onboardingRoutes: FastifyPluginAsync<ModuleOptions> = async (app, { db, config }) => {
  app.get('/me/onboarding', async (request): Promise<OnboardingDto> => {
    const actor = requireActor(request)
    return readOnboarding(db, actor.id, config.HELP_TOURS, new Date())
  })

  app.patch('/me/onboarding', async (request): Promise<OnboardingDto> => {
    const actor = requireActor(request)
    const input = OnboardingInput.parse(request.body)
    return changeOnboarding(db, actor.id, input.action, input.stepId ?? null, config.HELP_TOURS, new Date())
  })
}
