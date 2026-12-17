import { z } from 'zod'

const placeIds = z.array(z.string().uuid()).transform(ids => [...new Set(ids.map(id => id.toLowerCase()))].sort())

/** Personal read access to open tasks addressed to these places. */
export const TaskVisibilityScope = z.strictObject({ unitIds: placeIds, officeIds: placeIds })
export type TaskVisibilityScope = z.infer<typeof TaskVisibilityScope>

export const TaskVisibilitySetting = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('inherit') }),
  z.strictObject({ mode: z.literal('default') }),
  z.strictObject({ mode: z.literal('selected'), scope: TaskVisibilityScope }),
  z.strictObject({ mode: z.literal('all') }),
])
export type TaskVisibilitySetting = z.infer<typeof TaskVisibilitySetting>

export function parseTaskVisibilityScope(value: unknown): TaskVisibilityScope | null {
  return value == null ? null : TaskVisibilityScope.safeParse(value).data ?? null
}

/** Scope IDs are normalized by the schema, so they compare in a stable order. */
export function sameTaskVisibilityScope(left?: TaskVisibilityScope | null, right?: TaskVisibilityScope | null): boolean {
  if (!left || !right) return !left && !right
  return left.unitIds.join() === right.unitIds.join() && left.officeIds.join() === right.officeIds.join()
}
