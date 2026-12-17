import { afterEach, describe, expect, it, vi } from 'vitest'
import { registerOverlayRoot, topOverlayRoot } from './overlayRoots'

const element = (name: string) => ({ name }) as unknown as HTMLElement

describe('overlay roots', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('the topmost is the last opened; a closed one leaves; with none open it is the page', () => {
    const body = element('body')
    vi.stubGlobal('document', { body })
    const card = element('card')
    const sheet = element('sheet')

    expect(topOverlayRoot()).toBe(body)
    const closeCard = registerOverlayRoot(card)
    const closeSheet = registerOverlayRoot(sheet)
    expect(topOverlayRoot()).toBe(sheet)

    closeSheet()
    expect(topOverlayRoot()).toBe(card)
    closeSheet() // twice is harmless
    expect(topOverlayRoot()).toBe(card)
    closeCard()
    expect(topOverlayRoot()).toBe(body)
  })

  it('a window under the top one can close first', () => {
    vi.stubGlobal('document', { body: element('body') })
    const card = element('card')
    const sheet = element('sheet')
    const closeCard = registerOverlayRoot(card)
    const closeSheet = registerOverlayRoot(sheet)
    closeCard()
    expect(topOverlayRoot()).toBe(sheet)
    closeSheet()
  })
})
