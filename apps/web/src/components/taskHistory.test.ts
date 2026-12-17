import type { TaskEventDto } from '@task-manager/shared/model'
import { describe, expect, it } from 'vitest'
import { eventLabel } from './LiveTask'

const event = (payload: Record<string, unknown>, type = 'checklist_item_updated'): TaskEventDto => ({
  id: 'event', actorId: 'author', at: '2026-11-05T15:00:00Z', type, payload,
})

describe('checklist history labels', () => {
  it('distinguishes rename, tick, untick and both changes', () => {
    const text = { from: 'Старый пункт', to: 'Новый пункт' }
    expect(eventLabel(event({ changes: { text } }))).toBe('переименовал(а) пункт чек-листа: «Старый пункт» → «Новый пункт»')
    expect(eventLabel(event({ changes: { done: { from: false, to: true } } }))).toBe('отметил(а) пункт чек-листа')
    expect(eventLabel(event({ changes: { done: { from: true, to: false } } }))).toBe('снял(а) отметку с пункта чек-листа')
    expect(eventLabel(event({ changes: { text, done: { from: false, to: true } } }))).toBe('переименовал(а) пункт чек-листа: «Старый пункт» → «Новый пункт»; отметил(а) пункт')
    expect(eventLabel(event({ changes: { text, done: { from: true, to: false } } }))).toBe('переименовал(а) пункт чек-листа: «Старый пункт» → «Новый пункт»; снял(а) отметку')
  })

  it('keeps old incomplete events neutral and does not invent the previous text', () => {
    for (const changes of [undefined, null, {}, { done: {} }, { done: { to: 'false' } }, { text: 5 }, { text: { to: '' } }]) {
      expect(eventLabel(event({ changes }))).toBe('изменил(а) пункт чек-листа')
    }
    expect(eventLabel(event({ changes: { text: { to: 'Новый пункт' } } }))).toBe('переименовал(а) пункт чек-листа: (прежний текст неизвестен) → «Новый пункт»')
  })
})

describe('attachment history labels', () => {
  it('names removed files and keeps a neutral fallback for incomplete old data', () => {
    expect(eventLabel(event({ attachmentId: 'file', fileName: 'Договор.pdf' }, 'attachment_removed'))).toBe('удалил(а) файл «Договор.pdf»')
    expect(eventLabel(event({}, 'attachment_removed'))).toBe('удалил(а) файл')
    expect(eventLabel(event({ fileName: 'Договор.pdf' }, 'attachment_added'))).toBe('приложил(а) файл «Договор.pdf»')
  })
})
