import { UpdateCompanySettingsInput, type CompanySettingsDto } from '@task-manager/shared/model'
import { eq } from 'drizzle-orm'
import type { Db } from '../../db/client'
import { companySettings } from '../../db/schema'
import { apiError } from '../../http/errors'
import { currentActor } from '../admin/guards'
import { lockStructure } from '../org/locks'
import type { ServiceActor } from '../rights/service-actor'

export async function readCompanySettings(db: Db, actor: ServiceActor): Promise<CompanySettingsDto> {
  return db.transaction(async tx => {
    await lockStructure(tx, 'read')
    await currentActor(tx, actor)
    const [row] = await tx.select({ displayName: companySettings.displayName }).from(companySettings).where(eq(companySettings.id, 1))
    if (!row) throw apiError(500, 'internal')
    return row
  })
}

export async function updateCompanySettings(db: Db, actor: ServiceActor, input: UpdateCompanySettingsInput): Promise<CompanySettingsDto> {
  // Services also validate direct callers; routes and a future adapter must share this contract.
  const { displayName } = UpdateCompanySettingsInput.parse(input)
  return db.transaction(async tx => {
    await lockStructure(tx, 'read')
    const fresh = await currentActor(tx, actor)
    if (fresh.role !== 'owner' && !fresh.isAdmin) throw apiError(403, 'forbidden')
    const [before] = await tx.select().from(companySettings).where(eq(companySettings.id, 1)).for('update')
    if (!before) throw apiError(500, 'internal')
    if (before.displayName !== displayName) await tx.update(companySettings).set({
      displayName, updatedAt: new Date(), updatedBy: fresh.id,
    }).where(eq(companySettings.id, 1))
    return { displayName }
  })
}
