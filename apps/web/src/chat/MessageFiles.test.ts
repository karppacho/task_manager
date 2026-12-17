import type { AttachmentDto } from '@task-manager/shared/model'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { MessageFiles } from './MessageFiles'

const file = (over: Partial<AttachmentDto> = {}): AttachmentDto => ({
  id: 'f1',
  taskId: null,
  messageId: 'm1',
  fileName: 'фото склада.jpg',
  sizeBytes: 3_700_000,
  mime: 'image/jpeg',
  uploadedBy: 'u1',
  createdAt: '2026-11-03T10:00:00.000Z',
  url: '/api/attachments/f1',
  previewUrl: '/api/attachments/f1/preview',
  ...over,
})

const render = (files: AttachmentDto[]) => renderToStaticMarkup(createElement(MessageFiles, { files }))

describe('MessageFiles', () => {
  it('shows the small copy of a picture and opens the file itself', () => {
    const html = render([file()])
    expect(html).toContain('<img src="/api/attachments/f1/preview"')
    expect(html).toContain('href="/api/attachments/f1"')
    expect(html).not.toContain('href="/api/attachments/f1/preview"')
    expect(html).not.toContain('<img src="/api/attachments/f1"')
  })

  it('shows the file itself when the answer has no preview address (an older server)', () => {
    for (const previewUrl of [null, undefined] as unknown as (string | null)[]) {
      const html = render([file({ previewUrl })])
      expect(html).toContain('<img src="/api/attachments/f1"')
      expect(html).not.toContain('/preview')
    }
  })

  it('gives a document a link and no picture', () => {
    const html = render([file({ fileName: 'акт.pdf', mime: 'application/pdf', previewUrl: null })])
    expect(html).not.toContain('<img')
    expect(html).toContain('href="/api/attachments/f1"')
    expect(html).toContain('акт.pdf')
  })
})
