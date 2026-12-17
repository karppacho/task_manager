import { afterEach, describe, expect, it, vi } from 'vitest'
import { registerOverlayRoot } from '../../nav/overlayRoots'
import { attentionRowVisible, insideAttentionViewport } from './visibility'

afterEach(() => vi.unstubAllGlobals())
const rect = { top: 100, bottom: 160, left: 20, right: 370, width: 350, height: 60 }
function setup() {
  const node = { isConnected: true, getBoundingClientRect: () => rect, contains: (hit: unknown) => hit === node } as unknown as HTMLElement
  const body = { contains: () => true } as unknown as HTMLElement
  const doc = { visibilityState: 'visible', body, documentElement: { clientWidth: 390 }, querySelector: () => null as unknown, querySelectorAll: () => [] as unknown[], elementFromPoint: () => node as unknown }
  vi.stubGlobal('document', doc); vi.stubGlobal('window', { innerHeight: 844 }); vi.stubGlobal('getComputedStyle', () => ({ visibility: 'visible', display: 'block' }))
  return { node, doc }
}

describe('actual attention row visibility', () => {
  it('rejects a partly visible row and accepts it only when the whole row enters the viewport', () => {
    expect(insideAttentionViewport(rect, 390, 844)).toBe(true)
    expect(insideAttentionViewport({ ...rect, top: -1 }, 390, 844)).toBe(false)
    expect(insideAttentionViewport({ ...rect, bottom: 845 }, 390, 844)).toBe(false)
    expect(insideAttentionViewport({ ...rect, right: 391 }, 390, 844)).toBe(false)
  })
  it('does not acknowledge a background tab, menu, covering dialog or fixed overlay', () => {
    const { node, doc } = setup(); expect(attentionRowVisible(node)).toBe(true)
    doc.visibilityState = 'hidden'; expect(attentionRowVisible(node)).toBe(false); doc.visibilityState = 'visible'
    const removeMenu = registerOverlayRoot({ contains: () => false } as unknown as HTMLElement)
    expect(attentionRowVisible(node)).toBe(false); removeMenu()
    doc.elementFromPoint = () => ({}); expect(attentionRowVisible(node)).toBe(false)
  })
  it('allows its own card dialog but blocks a separate newer modal root', () => {
    const { node, doc } = setup()
    // A lower dialog can remain open; the active card and the visible row are above it.
    doc.querySelectorAll = () => [{ contains: () => false }, { contains: (target: unknown) => target === node }]
    expect(attentionRowVisible(node)).toBe(true)
    const unregister = registerOverlayRoot({ contains: () => false } as unknown as HTMLElement)
    try { expect(attentionRowVisible(node)).toBe(false) } finally { unregister() }
  })
})
