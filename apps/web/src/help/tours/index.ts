import type { TourDefinition } from '../engine/types'
import { basicsTour } from './basics'
import { otherTours } from './other'
import { peopleTours } from './people'
import { taskTours } from './task'
import { tasksTours } from './tasks'
import { testTour } from './test'

function byId(tours: readonly TourDefinition[]): Record<string, TourDefinition[]> {
  const byQuestion: Record<string, TourDefinition[]> = {}
  for (const tour of tours) (byQuestion[tour.id] ??= []).push(tour)
  return byQuestion
}

/**
 * The tours by the id «Показать» and `?tour=<id>` use: one per question of «Помощь» (its id in help.ts), the first-entry overview
 * (`basics`, also behind the question «Как пройти обзор приложения ещё раз?») and the trial one (`test`). A question may have
 * variants — over the open card (task.ts) and in the form of a new task (tasks.ts): the first one available here runs.
 */
export const TOURS: Readonly<Record<string, readonly TourDefinition[]>> = {
  ...byId([testTour, basicsTour, ...taskTours, ...tasksTours, ...peopleTours, ...otherTours]),
  'start-overview': [basicsTour],
}
