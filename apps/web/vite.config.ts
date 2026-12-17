import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'
import { PRODUCT_NAME } from './src/product'

// GitHub Pages serves the site from /<repo>/, so CI passes BASE_PATH (and VITE_DEMO=1 for mock data).
const base = process.env.BASE_PATH ?? '/'

export default defineConfig({
  base,
  // Shown at the bottom of the menu: which build a phone is really running.
  define: { __BUILD_TIME__: JSON.stringify(new Date().toISOString()) },
  plugins: [
    react(),
    {
      name: 'product-brand-html',
      transformIndexHtml: (html) => html.replaceAll('__PRODUCT_NAME__', PRODUCT_NAME),
    },
    VitePWA({
      // Own service worker (src/sw.ts): precache + offline workspace + web push.
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      // An update waits for «Обновить» (src/pwa/UpdatePrompt): a silent reload could eat a half-typed task.
      registerType: 'prompt',
      // Registered from bundled code (src/pwa/register.ts); the server's CSP forbids inline scripts.
      injectRegister: false,
      manifest: {
        id: base,
        name: PRODUCT_NAME,
        short_name: PRODUCT_NAME,
        description: `${PRODUCT_NAME} · задачи команды`,
        lang: 'ru',
        dir: 'ltr',
        display: 'standalone',
        orientation: 'any',
        start_url: base,
        scope: base,
        theme_color: '#17181B',
        background_color: '#F1F2F4',
        // Relative to the manifest, so they work under any base.
        icons: [
          { src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: 'icons/maskable-192.png', sizes: '192x192', type: 'image/png', purpose: 'maskable' },
          { src: 'icons/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
          { src: 'product-mark.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
        ],
      },
      // The glob already takes the icons; the plugin adds manifest.webmanifest itself.
      includeManifestIcons: false,
      // Browsers fetch the manifest without cookies by default; a tunnel's warning cookie (Tuna) or a closed
      // test server would then answer with HTML instead, and Chrome stops offering to install the app.
      useCredentials: true,
      injectManifest: {
        // woff2: the typefaces (src/fonts.css) work offline too.
        globPatterns: ['**/*.{js,css,html,jpg,png,svg,ico,woff2}'],
        // A previous local company brand may still be on disk, but is never an app asset.
        globIgnores: ['**/brand/**'],
      },
      // `PWA_DEV=1 npm run dev` runs the service worker in dev too (push tests against the local server).
      devOptions: {
        enabled: process.env.PWA_DEV === '1',
        type: 'module',
        navigateFallback: 'index.html',
      },
    }),
  ],
  server: {
    // `npm run dev` + `npm run dev:server`: one origin, so the session cookie just works. ws: /api/ws.
    proxy: {
      '/api': { target: 'http://127.0.0.1:3000', ws: true },
    },
  },
})
