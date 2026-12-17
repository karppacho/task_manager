import { defineConfig } from 'vitest/config'

// Unit tests of pure functions, no DOM yet. Apart from vite.config.ts so the PWA and icon plugins stay out of tests.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
})
