import { describe, expect, it } from 'vitest'
import { newTaskValues, toCreateInput, toUpdateInput } from './TaskForm'
import { visibilityChange } from './taskAudienceChoices'

const reports = [{ id: 'first' }, { id: 'second' }]
const open = {
  ...newTaskValues('first'), visibility: 'open' as const, responsibleIds: ['first', 'second'],
  audienceOfficeIds: ['office'], audienceUnitIds: ['unit'],
}

describe('task audience across visibility changes', () => {
  it('remembers the open audience in a creation draft without sending it for a private task', () => {
    const hidden = { ...open, ...visibilityChange('private', open.responsibleIds, reports, false) }
    expect(hidden.responsibleIds).toEqual(['first'])
    expect(toCreateInput(hidden)).not.toHaveProperty('audienceUnitIds')
    expect(toCreateInput(hidden)).not.toHaveProperty('audienceOfficeIds')
    const restored = { ...hidden, ...visibilityChange('open', hidden.responsibleIds!, reports, false) }
    expect(toCreateInput(restored)).toMatchObject({
      visibility: 'open', responsibleIds: ['first'], audienceOfficeIds: ['office'], audienceUnitIds: ['unit'],
    })
  })

  it('continues to clear the saved audience when updating an existing task to private', () => {
    const hidden = { ...open, ...visibilityChange('private', open.responsibleIds, reports, true) }
    expect(toUpdateInput(open, hidden)).toMatchObject({ visibility: 'private', audienceOfficeIds: [], audienceUnitIds: [] })
  })
})
