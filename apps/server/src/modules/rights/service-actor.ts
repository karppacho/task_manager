import type { AdminRight, Role, TaskVisibilityScope } from '@task-manager/shared/model'

/** Trusted transport identity. A browser keeps its real session; MCP never invents one. */
export interface ServiceActor {
  id: string
  role: Role
  isAdmin: boolean
  rights: readonly AdminRight[]
  taskVisibilityScope?: TaskVisibilityScope
  sessionId?: string
  webTokenId?: string
  via?: string
}
