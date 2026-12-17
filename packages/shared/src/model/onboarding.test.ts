import { describe, expect, it } from 'vitest'
import { applyOnboarding, BASICS_STEP_IDS, DEFER_MS, isBasicsStepId, isOfferDue, type OnboardingState } from './onboarding'

const NOW = new Date('2026-11-03T09:00:00Z')
const state = (status: OnboardingState['status'], stepId: OnboardingState['stepId'] = null, offerAfter: Date | null = null): OnboardingState => ({
  status,
  stepId,
  offerAfter,
})

describe('the first-entry overview', () => {
  it('starts and goes step by step, from the welcome, from a pause, after a skip and for someone never offered it', () => {
    for (const from of [state('offered'), state('deferred', null, NOW), state('paused', 'search'), state('skipped'), null]) {
      expect(applyOnboarding(from, 'start', 'tasks-overview', NOW)).toEqual(state('in_progress', 'tasks-overview'))
    }
    expect(applyOnboarding(state('in_progress', 'tasks-overview'), 'step', 'my-tasks', NOW)).toEqual(state('in_progress', 'my-tasks'))
    // The same step again writes nothing.
    expect(applyOnboarding(state('in_progress', 'my-tasks'), 'step', 'my-tasks', NOW)).toBeNull()
  })

  it('pauses only on the way, at the step where the person left', () => {
    expect(applyOnboarding(state('in_progress', 'search'), 'pause', 'search', NOW)).toEqual(state('paused', 'search'))
    expect(applyOnboarding(state('in_progress', 'search'), 'pause', null, NOW)).toEqual(state('paused', 'search'))
    for (const from of [state('offered'), state('completed'), state('skipped'), null]) {
      expect(applyOnboarding(from, 'pause', 'search', NOW)).toBeNull()
    }
  })

  it('does not let a «переход» take the place of the step a paused overview goes on from', () => {
    // «Продолжить обзор» shows the way back to «Задачи» first: reaching it, or leaving on it, keeps the step saved before.
    expect(applyOnboarding(state('paused', 'filters'), 'step', 'to-tasks', NOW)).toEqual(state('in_progress', 'filters'))
    expect(applyOnboarding(state('in_progress', 'filters'), 'step', 'menu', NOW)).toBeNull()
    expect(applyOnboarding(state('in_progress', 'filters'), 'pause', 'to-board', NOW)).toEqual(state('paused', 'filters'))
    // With nothing of the overview proper saved yet, the way is where the person is.
    expect(applyOnboarding(state('offered'), 'step', 'menu', NOW)).toEqual(state('in_progress', 'menu'))
    expect(applyOnboarding(state('in_progress', 'menu'), 'step', 'to-tasks', NOW)).toEqual(state('in_progress', 'to-tasks'))
    expect(applyOnboarding(state('in_progress', 'to-tasks'), 'pause', 'to-tasks', NOW)).toEqual(state('paused', 'to-tasks'))
  })

  it('keeps the way into a later chapter as that chapter’s step: the overview goes on with it', () => {
    expect(applyOnboarding(state('in_progress', 'sample-close'), 'step', 'people-menu', NOW)).toEqual(state('in_progress', 'people-menu'))
    expect(applyOnboarding(state('in_progress', 'filters'), 'pause', 'create-open', NOW)).toEqual(state('paused', 'create-open'))
  })

  it('keeps a finished overview finished: a replay or a late pause from another device changes nothing', () => {
    const done = state('completed')
    for (const action of ['start', 'step', 'pause', 'defer', 'skip', 'complete'] as const) {
      expect(applyOnboarding(done, action, 'help', NOW)).toBeNull()
    }
    expect(applyOnboarding(state('in_progress', 'help'), 'complete', null, NOW)).toEqual(state('completed'))
    expect(applyOnboarding(null, 'complete', null, NOW)).toEqual(state('completed'))
  })

  it('takes «Позже» and «Пропустить знакомство» only while the welcome is due', () => {
    expect(applyOnboarding(state('offered'), 'defer', null, NOW)).toEqual(state('deferred', null, new Date(NOW.getTime() + DEFER_MS)))
    expect(applyOnboarding(state('deferred', null, NOW), 'skip', null, NOW)).toEqual(state('skipped'))
    for (const from of [state('in_progress', 'search'), state('paused', 'search'), state('skipped'), null]) {
      expect(applyOnboarding(from, 'defer', null, NOW)).toBeNull()
      expect(applyOnboarding(from, 'skip', null, NOW)).toBeNull()
    }
  })

  it('offers the welcome once offered, and after «Позже» only when the day has passed', () => {
    expect(isOfferDue(state('offered'), NOW)).toBe(true)
    expect(isOfferDue(state('deferred', null, new Date(NOW.getTime() + 1)), NOW)).toBe(false)
    expect(isOfferDue(state('deferred', null, NOW), NOW)).toBe(true)
    for (const status of ['in_progress', 'paused', 'completed', 'skipped'] as const) expect(isOfferDue(state(status), NOW)).toBe(false)
    expect(isOfferDue(null, NOW)).toBe(false)
  })

  it('knows its steps', () => {
    expect(new Set(BASICS_STEP_IDS).size).toBe(BASICS_STEP_IDS.length)
    expect(isBasicsStepId('search')).toBe(true)
    expect(isBasicsStepId('made-up')).toBe(false)
    expect(isBasicsStepId(null)).toBe(false)
  })
})
