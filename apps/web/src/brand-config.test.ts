import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Plugin } from 'vite'

interface ProductPwaOptions {
  manifest: { id: string; name: string; short_name: string; start_url: string; scope: string; icons: { src: string }[] }
  injectManifest: { globIgnores: string[] }
}
const state = vi.hoisted(() => ({ legacyFiles: false, options: null as ProductPwaOptions | null }))
vi.mock('node:fs', async (original) => ({
  ...await original<typeof import('node:fs')>(),
  existsSync: () => state.legacyFiles,
}))
vi.mock('vite-plugin-pwa', () => ({ VitePWA: (options: ProductPwaOptions) => { state.options = options; return [] } }))

afterEach(() => { vi.unstubAllEnvs(); vi.resetModules() })

describe('product assets cannot be overridden by a previous local company brand', () => {
  it.each([['/', ''], ['/task-manager/', '1']])('keeps one icon source and existing PWA identity at %s', async (base, demo) => {
    const results = []
    for (const legacy of [false, true]) {
      vi.resetModules()
      state.legacyFiles = legacy
      vi.stubEnv('BASE_PATH', base)
      vi.stubEnv('VITE_DEMO', demo)
      vi.stubEnv('VITE_ICON_DIR', legacy ? 'brand' : 'icons')
      const { default: config } = await import('../vite.config')
      const options = state.options!
      expect(options.manifest).toMatchObject({ id: base, name: 'Task manager', short_name: 'Task manager', start_url: base, scope: base })
      expect(options.manifest.icons.map(({ src }) => src)).toEqual([
        'icons/icon-192.png', 'icons/icon-512.png', 'icons/maskable-192.png', 'icons/maskable-512.png', 'product-mark.svg',
      ])
      expect(options.injectManifest.globIgnores).toContain('**/brand/**')
      const branding = (config.plugins!.flat(3) as Plugin[]).find((plugin) => plugin.name === 'product-brand-html')!
      const html = (branding.transformIndexHtml as (html: string) => string)('<title>__PRODUCT_NAME__</title><link href="/icons/apple-touch-icon.png">')
      expect(html).toBe('<title>Task manager</title><link href="/icons/apple-touch-icon.png">')
      results.push({ manifest: options.manifest, html })
    }
    expect(results[0]).toEqual(results[1])
  })
})
