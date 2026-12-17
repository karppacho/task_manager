import type { UserDto } from '@task-manager/shared/model'
import { describe, expect, it } from 'vitest'
import { directChatCandidates } from './groupChats'

const units = new Map([['service', { name: 'Кузовной сервис' }]])
const colleague = (id: string, firstName: string, attrs: Partial<UserDto> = {}): UserDto =>
  ({ id, firstName, lastName: 'Белов', disabled: false, unitId: null, jobTitle: '', ...attrs } as UserDto)
const people = [
  colleague('me', 'Яна'),
  colleague('old', 'Борис', { disabled: true, unitId: 'service' }),
  colleague('tech', 'Антон', { unitId: 'service', jobTitle: 'Мастер-приёмщик' }),
  colleague('owner', 'Алина', { role: 'owner' }),
]

describe('direct chat colleague search', () => {
  it('offers other active employees including the owner, in directory order', () => {
    expect(directChatCandidates(people, units, 'me', '').map(person => person.id)).toEqual(['owner', 'tech'])
    expect(directChatCandidates(people, units, 'me', 'Яна')).toEqual([])
    expect(directChatCandidates(people, units, 'me', 'Борис')).toEqual([])
  })

  it('combines partial words from name, job title and department, ignoring case and ё', () => {
    expect(directChatCandidates(people, units, 'me', 'СЕРВ  Бел  прием').map(person => person.id)).toEqual(['tech'])
    expect(directChatCandidates(people, units, 'me', 'Кузовной').map(person => person.id)).toEqual(['tech'])
    expect(directChatCandidates(people, units, 'me', 'Алина сервис')).toEqual([])
  })
})
