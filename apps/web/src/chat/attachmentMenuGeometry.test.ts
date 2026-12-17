import { describe, expect, it } from 'vitest'
import { attachmentMenuPosition } from './attachmentMenuGeometry'

const viewport = { left: 0, top: 0, width: 360, height: 640 }
const menu = { width: 200, height: 142 }

describe('attachment menu visible bounds', () => {
  it('chooses the side with more room and keeps an 8px inset', () => {
    expect(attachmentMenuPosition({ left: 24, top: 500, bottom: 544 }, menu, viewport)).toEqual({ left: 24, top: 352, width: 200, maxHeight: 486 })
    expect(attachmentMenuPosition({ left: 24, top: 20, bottom: 64 }, menu, viewport)).toEqual({ left: 24, top: 70, width: 200, maxHeight: 562 })
  })

  it('uses the visual viewport after a keyboard/zoom offset and clamps the right edge', () => {
    const position = attachmentMenuPosition({ left: 345, top: 290, bottom: 334 }, menu, { left: 100, top: 160, width: 300, height: 240 })
    expect(position).toEqual({ left: 192, top: 168, width: 200, maxHeight: 116 })
  })

  it('limits height for internal scrolling and width on a narrow viewport', () => {
    expect(attachmentMenuPosition({ left: 0, top: 90, bottom: 134 }, menu, { ...viewport, width: 170, height: 180 }))
      .toEqual({ left: 8, top: 8, width: 154, maxHeight: 76 })
  })

  it('uses all available height if neither side fits a row', () => {
    expect(attachmentMenuPosition({ left: 10, top: 25, bottom: 69 }, menu, { ...viewport, height: 100 }))
      .toEqual({ left: 10, top: 8, width: 200, maxHeight: 84 })
    expect(attachmentMenuPosition({ left: 10, top: 800, bottom: 844 }, menu, { ...viewport, height: 100 }).maxHeight).toBe(84)
  })

  it.each([0, 20, 150, 620, 800])('keeps a menu anchored at y=%s inside the viewport', (top) => {
    const position = attachmentMenuPosition({ left: 330, top, bottom: top + 44 }, menu, viewport)
    const height = Math.min(menu.height, position.maxHeight)
    expect(position.left).toBeGreaterThanOrEqual(8)
    expect(position.left + position.width).toBeLessThanOrEqual(352)
    expect(position.top).toBeGreaterThanOrEqual(8)
    expect(position.top + height).toBeLessThanOrEqual(632)
  })
})
