/// <reference types="vite/client" />

/** When this build was made (ISO), from `define` in vite.config.ts. */
declare const __BUILD_TIME__: string

interface ImportMetaEnv {
  /** '1' builds the GitHub Pages demo on mock data. */
  readonly VITE_DEMO?: string
}
