import { hasRight, type AdminRight } from '@task-manager/shared/model'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { apiError } from '../../http/errors'
import { currentActor } from '../../modules/admin/guards'
import { liveHub } from '../../modules/chats/hub'
import { refreshLive } from '../../modules/chats/service'
import { lockStructure } from '../../modules/org/locks'
import type { ServiceActor } from '../../modules/rights/service-actor'
import type { Tx } from '../../modules/auth/service'
import { once, type Kit } from '../common'
export { peopleSignInState } from '../../modules/people/registry'

/** Read guards live next to the read, under the same structure lock as changes to permissions. */
export async function adminRead<T>(kit: Kit, right: AdminRight | undefined, read: (tx: Tx, actor: ServiceActor) => Promise<T>): Promise<T> {
  return kit.ctx.db.transaction(async (tx) => {
    await lockStructure(tx, 'read')
    const actor = await currentActor(tx, kit.ctx.actor)
    if (right && !hasRight(actor, right)) throw apiError(403, 'forbidden')
    return read(tx, actor)
  })
}
export function canReadDisabled(actor: ServiceActor): boolean {
  return hasRight(actor, 'block') || hasRight(actor, 'grant_rights')
}

/** Every new administrative write persists a content-free receipt, including writes that hand out a secret URL. */
export const adminOnce = (kit: Kit, tool: string, requestId: string | undefined, run: () => Promise<CallToolResult>) =>
  once(kit, tool, requestId, run, { receiptOnly: true })

export function directoryChanged(): void { liveHub.broadcast({ type: 'directory.changed' }) }
export async function resyncPeople(kit: Kit, ids: string[], tasksMayChange = false): Promise<void> {
  await refreshLive(kit.ctx.db, ids, tasksMayChange).catch(() => kit.ctx.logInfo({ operation: 'admin_live_refresh' }, 'Live channels require resync'))
}
export async function closePeople(kit: Kit, ids: string[]): Promise<void> {
  await liveHub.refresh(ids, async () => new Map()).catch(() => kit.ctx.logInfo({ operation: 'admin_live_close' }, 'Live channels require reconnect'))
}
