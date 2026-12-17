import type { UserDto } from '@task-manager/shared/model'
import type { Lookup } from '../workspace'
import { canSeePlaces as rule } from './model'

/**
 * Whether the viewer gets the view «Отделы» in «Задачи», the screen «Отделы и офисы»: the owner and holders of right 5 always (the whole company), anyone else when the people below them in the branch sit in
 * two or more different offices. The rule is in model.ts; MainScreen asks here.
 */
export function canSeePlaces(viewer: UserDto, lookup: Lookup): boolean {
  return rule(viewer, lookup)
}
