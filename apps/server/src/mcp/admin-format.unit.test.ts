import type { JournalEntryDto, OwnershipPreviewDto } from '@task-manager/shared/model'
import { describe, expect, it } from 'vitest'
import { journalText, ownershipPreviewText, personRightsText } from './tools/admin-format'

describe('administrative text-only answer contract', () => {
  const owner = '11111111-1111-4111-8111-111111111111', target = '22222222-2222-4222-8222-222222222222'
  it('makes every account delta and unchanged flag explicit, with parseable confirmation arguments and no invented factor', () => {
    const before = { role: 'owner' as const, isAdmin: true, managerId: null, rights: {} }
    const after = { role: 'member' as const, isAdmin: true, managerId: target, rights: {} }
    const plan: OwnershipPreviewDto = { previewToken: '1795000000000.' + 'a'.repeat(64), oldOwner: { id: owner, name: 'Старый' },
      newOwner: { id: target, name: 'Новый' }, accountChanges: [{ userId: owner, before, after }], treeChanges: [], canConfirm: true, conflicts: [] }
    const body = ownershipPreviewText(plan)
    expect(body).toContain(`Старый (id ${owner}) → Новый (id ${target})`)
    expect(body).toContain('роль собственник (role=owner), администратор да (is_admin=true), руководитель ID нет')
    expect(body).toContain(`→ роль сотрудник (role=member), администратор да (is_admin=true), руководитель ID ${target}`)
    expect(body).toContain('личные права: нет личных настроек; все права по статусу администратора')
    expect(body).toContain('Изменений дерева нет')
    expect(body.match(/^person=(.+)$/m)?.[1]).toBe(target)
    expect(body.match(/^preview_token=(.+)$/m)?.[1]).toBe(plan.previewToken)
    expect(body).not.toMatch(/(?:recovery_code|code)=/)
  })

  it('includes nested rights deltas and a terminal cursor without printing credential fields from historical objects', () => {
    const entry: JournalEntryDto = { id: 12, at: '2026-11-11T09:00:00Z', actor: { id: owner, name: 'Иван' }, via: 'Claude',
      action: 'rights_changed', target: { kind: 'user', id: target, name: 'Пётр' }, basis: 'право 10',
      before: { rights: { invite: true }, firstName: 'До' },
      after: { rights: { invite: false, secret: 'never-print-secret', tokenHash: 'never-print-hash' }, firstName: 'После' } }
    const body = journalText([entry], null)
    expect(body).toContain('Изменены личные права (action=rights_changed)')
    expect(body).toContain('Приглашать сотрудников (invite): да')
    expect(body).toContain('Приглашать сотрудников (invite): нет')
    expect(body).toContain('Имя (firstName): «До» → «После»')
    expect(body).toContain('через Claude')
    expect(body).toContain('next_before=null. Это последняя страница')
    expect(body).not.toMatch(/never-print|tokenHash|secret:/)
    expect(journalText([], null)).toContain('Записей журнала: 0')
  })

  it('distinguishes a personal denial, departmental grant and effective absence rather than implying administrator status', () => {
    const body = personRightsText({ userId: target, isAdmin: false, personal: { invite: false }, fromUnit: ['invite'], effective: [] })
    expect(body).toContain('is_admin=false')
    expect(body).toContain('Личные настройки: 1. Приглашать сотрудников (invite): нет')
    expect(body).toContain('От отдела: 1. Приглашать сотрудников (invite)')
    expect(body).toContain('Действующие права: нет')
  })
})
