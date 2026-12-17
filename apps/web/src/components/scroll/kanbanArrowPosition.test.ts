import { afterEach, describe, expect, it, vi } from 'vitest'
import { kanbanArrowPosition } from './kanbanArrowPosition'
import { followKanbanArrows } from './useKanbanArrowPosition'

const board = (top: number, height = 1000) => ({ top, height, bottom: top + height })
describe('approved mobile kanban arrow position', () => {
  it('keeps the initial anchor, follows the visible middle after scroll, and stops at the board end', () => {
    const viewport = { top: 0, height: 844 }
    expect(kanbanArrowPosition(board(324), viewport)).toEqual({ top: 160, hidden: false })
    expect(kanbanArrowPosition(board(-135), viewport)).toEqual({ top: 557, hidden: false })
    expect(kanbanArrowPosition(board(-700), viewport)).toEqual({ top: 978, hidden: false })
  })
  it('centers a short board and hides a circle that cannot fit', () => {
    expect(kanbanArrowPosition(board(100, 100), { top: 0, height: 844 })).toEqual({ top: 78, hidden: false })
    expect(kanbanArrowPosition(board(100, 40), { top: 0, height: 844 }).hidden).toBe(true)
    expect(kanbanArrowPosition(board(324), { top: 0, height: 390 })).toEqual({ top: 160, hidden: true })
    expect(kanbanArrowPosition(board(-1100), { top: 0, height: 844 }).hidden).toBe(true)
  })
  it('uses the visual viewport offset and height', () => {
    expect(kanbanArrowPosition(board(-100), { top: 80, height: 400 })).toEqual({ top: 380, hidden: false })
  })
})

afterEach(() => vi.unstubAllGlobals())
it('coalesces scroll frames and removes mobile listeners, pending RAF and CSS on desktop/unmount', () => {
  const media = Object.assign(new EventTarget(), { matches: true })
  const visual = Object.assign(new EventTarget(), { offsetTop: 0, height: 844 })
  const frames = new Map<number, FrameRequestCallback>()
  let sequence = 0
  const win = Object.assign(new EventTarget(), {
    visualViewport: visual, innerHeight: 844, matchMedia: () => media,
    requestAnimationFrame: (callback: FrameRequestCallback) => { frames.set(++sequence, callback); return sequence },
    cancelAnimationFrame: (id: number) => frames.delete(id),
  })
  const doc = new EventTarget(), disconnect = vi.fn(), properties = new Map<string, string>()
  vi.stubGlobal('window', win)
  vi.stubGlobal('document', doc)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect = disconnect })
  const rect = vi.fn(() => board(324))
  const area = { dataset: {} as Record<string, string>, getBoundingClientRect: rect, style: {
    setProperty: (key: string, value: string) => properties.set(key, value),
    getPropertyValue: (key: string) => properties.get(key) ?? '',
    removeProperty: (key: string) => properties.delete(key),
  } } as unknown as HTMLElement
  const position = followKanbanArrows(area)
  expect(properties.get('--kanban-arrow-center')).toBe('160px')
  doc.dispatchEvent(new Event('scroll')); visual.dispatchEvent(new Event('scroll')); win.dispatchEvent(new Event('resize'))
  expect(frames.size).toBe(1)
  media.matches = false; media.dispatchEvent(new Event('change'))
  expect(frames.size).toBe(0)
  expect(properties.size).toBe(0)
  expect(area.dataset).toEqual({})
  expect(disconnect).toHaveBeenCalledTimes(1)
  doc.dispatchEvent(new Event('scroll')); win.dispatchEvent(new Event('resize')); visual.dispatchEvent(new Event('resize'))
  expect(frames.size).toBe(0)
  media.matches = true; media.dispatchEvent(new Event('change'))
  expect(properties.get('--kanban-arrow-center')).toBe('160px')
  position.refresh(); expect(frames.size).toBe(1)
  position.destroy()
  expect(frames.size).toBe(0)
  expect(area.dataset).toEqual({})
  media.dispatchEvent(new Event('change')); doc.dispatchEvent(new Event('scroll')); visual.dispatchEvent(new Event('scroll'))
  expect(frames.size).toBe(0)
})
