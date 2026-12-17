import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { watchMobileClose, watchRootMobileClose } from './mobileClose'

const ios = vi.hoisted(() => ({ value: false }))
vi.mock('../pwa/usePush', () => ({ isIos: () => ios.value }))

class NativeWatcher {
  static instances: NativeWatcher[] = []
  onclose: (() => void) | null = null
  destroyed = false
  constructor() { NativeWatcher.instances.push(this) }
  destroy() { this.destroyed = true }
  close() {
    if (this.destroyed) return
    this.destroy()
    this.onclose?.()
  }
}

const media = () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })
let phone: ReturnType<typeof media>
let touch: ReturnType<typeof media>

beforeEach(() => {
  vi.useFakeTimers()
  ios.value = false
  NativeWatcher.instances = []
  phone = media()
  touch = media()
  vi.stubGlobal('window', {
    CloseWatcher: NativeWatcher,
    matchMedia: (query: string) => query.includes('pointer') ? touch : phone,
  })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('native Android close watcher', () => {
  it('closes the menu once and destroys only its watcher on cleanup', () => {
    const close = vi.fn()
    const stop = watchMobileClose(close)
    const watcher = NativeWatcher.instances[0]!
    watcher.close()
    watcher.close()
    expect(close).toHaveBeenCalledOnce()
    stop()
    expect(watcher.destroyed).toBe(true)
    expect(phone.removeEventListener).toHaveBeenCalledWith('change', expect.any(Function))
  })

  it.each(['desktop', 'wide-touch', 'ios', 'unsupported'])('keeps %s navigation on its existing path', (kind) => {
    if (kind === 'desktop') touch.matches = false
    if (kind === 'wide-touch') phone.matches = false
    if (kind === 'ios') ios.value = true
    if (kind === 'unsupported') delete (window as Window & { CloseWatcher?: unknown }).CloseWatcher
    const stop = watchMobileClose(vi.fn())
    expect(NativeWatcher.instances).toHaveLength(0)
    stop()
  })

  it('removes the watcher when resizing to desktop and restores it when mobile again', () => {
    const stop = watchMobileClose(vi.fn())
    const changed = phone.addEventListener.mock.calls[0]![1] as () => void
    phone.matches = false
    changed()
    expect(NativeWatcher.instances[0]!.destroyed).toBe(true)
    phone.matches = true
    changed()
    expect(NativeWatcher.instances).toHaveLength(2)
    stop()
    expect(NativeWatcher.instances[1]!.destroyed).toBe(true)
  })
})

describe('root watcher and dialogs', () => {
  function registry() {
    let open = false
    let change: () => void = () => {}
    const off = vi.fn()
    return {
      hasLayers: () => open,
      onChange: (listener: () => void) => { change = listener; return off },
      set: (value: boolean) => { open = value; change() },
      off,
    }
  }

  it('opens the root menu, then handles another native close after the menu is closed without a tap', () => {
    const stack = registry()
    const openMenu = vi.fn(() => stack.set(true))
    const stop = watchRootMobileClose(stack, openMenu)
    vi.runAllTimers()
    NativeWatcher.instances[0]!.close()
    expect(openMenu).toHaveBeenCalledOnce()
    stack.set(false)
    expect(NativeWatcher.instances).toHaveLength(1) // wait until the menu/dialog has unmounted
    vi.runAllTimers()
    NativeWatcher.instances[1]!.close()
    expect(openMenu).toHaveBeenCalledTimes(2)
    stop()
    expect(stack.off).toHaveBeenCalledOnce()
  })

  it('never leaves a root watcher grouped with an open dialog and rechecks a queued open', () => {
    const stack = registry()
    const stop = watchRootMobileClose(stack, vi.fn())
    stack.set(true)
    vi.runAllTimers()
    expect(NativeWatcher.instances).toHaveLength(0)
    stack.set(false)
    vi.runAllTimers()
    const root = NativeWatcher.instances[0]!
    stack.set(true)
    expect(root.destroyed).toBe(true)
    stack.set(false)
    stack.set(true)
    vi.runAllTimers()
    expect(NativeWatcher.instances).toHaveLength(1)
    stop()
  })

  it('cancels pending creation on teardown', () => {
    const stack = registry()
    const stop = watchRootMobileClose(stack, vi.fn())
    stop()
    vi.runAllTimers()
    expect(NativeWatcher.instances).toHaveLength(0)
  })
})
