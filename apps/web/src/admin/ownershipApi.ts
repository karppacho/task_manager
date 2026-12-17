import { ConfirmOwnershipInput, PreviewOwnershipInput, type OwnershipPreviewDto } from '@task-manager/shared/model'
import { DEMO } from '../api'
import { request } from '../api/http'
import { peopleApi, serverApi } from '../api/server'
import type { OwnershipClient } from './ownershipFlow'

function realOnly() {
  if (DEMO) throw new Error('Передача роли недоступна в демонстрации')
}

export const ownershipApi: OwnershipClient = {
  async context() {
    realOnly()
    const [{ me: viewer }, { users }] = await Promise.all([serverApi.me(), serverApi.directory()])
    const { signInSet } = await peopleApi.card(viewer.id)
    return { viewer, users, signInSet }
  },
  preview(targetUserId) {
    realOnly()
    return request<OwnershipPreviewDto>('POST', '/admin/ownership/preview', PreviewOwnershipInput.parse({ targetUserId }))
  },
  confirm(input) {
    realOnly()
    return request<void>('POST', '/admin/ownership/confirm', ConfirmOwnershipInput.parse(input))
  },
}
