import { z } from 'zod'
import type { RightsMap } from './rights'
import type { Role } from './types'

/** Actual owner and a live web session only. Preview grants no permission to transfer. */
export const PreviewOwnershipInput = z.object({ targetUserId: z.uuid() }).strict()
export type PreviewOwnershipInput = z.infer<typeof PreviewOwnershipInput>

export const ConfirmOwnershipInput = z.object({
  targetUserId: z.uuid(),
  previewToken: z.string().min(1).max(1000),
  code: z.string().trim().regex(/^\d{6}$/).optional(),
  recoveryCode: z.string().trim().min(1).max(64).optional(),
}).strict().refine((input) => Boolean(input.code) !== Boolean(input.recoveryCode), {
  message: 'Нужен либо код из приложения, либо резервный код',
})
export type ConfirmOwnershipInput = z.infer<typeof ConfirmOwnershipInput>

export interface OwnershipPerson { id: string; name: string }

export interface OwnershipHeadConflict {
  unitId: string
  unitName: string
  headUserId: string
  userIds: string[]
  reason: 'inactive_head' | 'outside_head'
}

export interface OwnershipAccountChange {
  userId: string
  before: { role: Role; isAdmin: boolean; managerId: string | null; rights: RightsMap }
  after: { role: Role; isAdmin: boolean; managerId: string | null; rights: RightsMap }
}

export interface OwnershipTreeChange {
  userId: string
  name: string
  managerIdBefore: string | null
  managerIdAfter: string | null
  levelBefore: number
  levelAfter: number
}

/** Complete public tree from the same locked source as the approval token. No account secrets or rights. */
export interface OwnershipTreeSnapshotRow {
  userId: string
  name: string
  jobTitle: string
  disabled: boolean
  before: { managerId: string | null; level: number; role: Role; isAdmin: boolean }
  after: { managerId: string | null; level: number; role: Role; isAdmin: boolean }
}

/** POST /api/admin/ownership/preview. No credentials, codes or session identifiers. */
export interface OwnershipPreviewDto {
  previewToken: string
  oldOwner: OwnershipPerson
  newOwner: OwnershipPerson
  accountChanges: OwnershipAccountChange[]
  /** Effective tree changes, including people with a historical empty manager. Stored links stay unchanged. */
  treeChanges: OwnershipTreeChange[]
  /** Additive for older clients. Current servers always supply this; the tree UI requires it. */
  treeSnapshot?: OwnershipTreeSnapshotRow[]
  canConfirm: boolean
  conflicts: OwnershipHeadConflict[]
}
