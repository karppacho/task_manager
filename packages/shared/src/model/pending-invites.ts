/**
 * Session required. GET /api/invites lists only links awaiting registration for targets the actor may reissue.
 * DELETE /api/invites/:id revokes that exact link (204; 410 when no longer pending), under the same target rules.
 * POST /api/users/:id/invite remains the way to obtain a new link; it replaces the old one.
 * No operation in this contract sends email. A generated link must be passed to the person separately.
 */
export interface PendingInviteDto {
  id: string
  userId: string
  login: string
  firstName: string
  lastName: string
  /** ISO timestamps. */
  createdAt: string
  expiresAt: string
  createdBy: string | null
  /** Describes link handoff, not a claim of email delivery. */
  linkDelivery: 'manual'
}
