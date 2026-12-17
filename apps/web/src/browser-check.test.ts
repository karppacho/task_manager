import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { describe, expect, it, vi } from 'vitest'

const source = readFileSync(new URL('../public/browser-check.js', import.meta.url), 'utf8')

function check(ua: string, touch = 0, remove: string[] = []) {
  const ids = ['startup-status', 'startup-title', 'startup-message', 'startup-hint', 'startup-retry']
  const elements = Object.fromEntries(ids.map((id) => [id, {
    textContent: '', hidden: id === 'startup-retry', click: undefined as (() => void) | undefined,
    setAttribute() { this.hidden = true }, removeAttribute() { this.hidden = false },
    addEventListener(_event: string, listener: () => void) { this.click = listener },
  }]))
  const window: Record<string, unknown> = {
    Promise, Map, Set, Symbol, URL, URLSearchParams, fetch: vi.fn(), AbortController, Object,
    ResizeObserver: class {}, IntersectionObserver: class {}, HTMLDialogElement: { prototype: { showModal() {} } },
    crypto: { randomUUID: () => 'id' }, isSecureContext: true,
    location: { href: 'https://tasks.test/invite/keep-token?next=task#keep', protocol: 'https:', reload: vi.fn() },
  }
  window.globalThis = window
  for (const key of remove) delete window[key]
  vm.runInNewContext(source, { window, navigator: { userAgent: ua, maxTouchPoints: touch }, document: { getElementById: (id: string) => elements[id] } })
  return { window, elements, startup: window.TaskManagerStartup as { allowed: boolean; ready(): void; failed(): void } }
}

describe('classic pre-React browser admission', () => {
  it.each([
    ['Chrome/87.0 Mobile Safari/537.36', false],
    ['Mozilla/5.0 (Linux; Android 11; wv) AppleWebKit/537.36 Chrome/87.0 Version/4.0 Safari/537.36', false],
    ['Chrome/110.0 Safari/537.36', false], ['Chrome/111.0 Safari/537.36', true],
    ['Chrome/120.0 Safari/537.36 Edg/110.0', false], ['Chrome/111.0 Safari/537.36 Edg/111.0', true],
    ['Firefox/113.0', false], ['Firefox/114.0', true],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/16.3 Safari/605.1.15', false],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/16.4 Safari/605.1.15', true],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 16_3 like Mac OS X) CriOS/125.0 Mobile Safari/604.1', false],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 16_4 like Mac OS X) CriOS/87.0 Mobile Safari/604.1', true],
    ['Mozilla/5.0 (iPad; CPU OS 16_4 like Mac OS X) FxiOS/99.0 Mobile Safari/605.1.15', true],
    ['UnrecognizedBrowser/1', true], ['', true],
  ])('checks the declared core minimum for %s', (ua, allowed) => {
    expect(check(ua).startup.allowed).toBe(allowed)
  })

  it('recognizes desktop-mode iPad by touch and Safari core rather than the frozen Mac OS version', () => {
    expect(check('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) Version/16.3 Mobile Safari/605.1.15', 5).startup.allowed).toBe(false)
    expect(check('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) Version/16.4 Mobile Safari/605.1.15', 5).startup.allowed).toBe(true)
    expect(check('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) CriOS/120.0 Safari/605.1.15', 5).startup.allowed).toBe(true)
  })

  it.each(['fetch', 'AbortController', 'ResizeObserver', 'IntersectionObserver', 'HTMLDialogElement', 'crypto'])('refuses missing required %s even for an unknown UA', (feature) => {
    expect(check('Unknown', 0, [feature]).startup.allowed).toBe(false)
  })

  it('does not require optional push, notifications, service worker or CloseWatcher', () => {
    expect(check('Unknown', 0, ['PushManager', 'Notification', 'serviceWorker', 'CloseWatcher']).startup.allowed).toBe(true)
  })

  it('keeps the invitation URL for retry and describes a chunk failure as connectivity, independent of browser admission', () => {
    const fixture = check('Chrome/111.0')
    fixture.startup.failed()
    expect(fixture.elements['startup-title']!.textContent).toBe('Не удалось загрузить приложение')
    expect(fixture.elements['startup-message']!.textContent).toContain('подключение')
    expect(fixture.elements['startup-title']!.textContent).not.toContain('браузер')
    fixture.elements['startup-retry']!.click!()
    expect(fixture.window.location).toMatchObject({ href: 'https://tasks.test/invite/keep-token?next=task#keep' })
    expect((fixture.window.location as { reload: ReturnType<typeof vi.fn> }).reload).toHaveBeenCalledOnce()
    fixture.startup.ready()
    expect(fixture.elements['startup-status']!.hidden).toBe(true)
  })
})
