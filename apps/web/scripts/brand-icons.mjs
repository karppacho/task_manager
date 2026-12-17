// Reproducible tracked product icons: npm run icons -w apps/web.
// The approved vector sources live in public/; local company logos are never inputs.
import { copyFile, mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { resolve, join } from 'node:path'
import sharp from 'sharp'

const logo = fileURLToPath(new URL('../public/product-mark.svg', import.meta.url))
const badge = fileURLToPath(new URL('../public/product-badge.svg', import.meta.url))
const defaultOut = fileURLToPath(new URL('../public/icons/', import.meta.url))
const GRAPHITE = { r: 23, g: 24, b: 27, alpha: 1 }
const CLEAR = { r: 0, g: 0, b: 0, alpha: 0 }
const PNG = { compressionLevel: 9, adaptiveFiltering: false, palette: false }

export async function generateBrandIcons(out = defaultOut) {
  await mkdir(out, { recursive: true })
  async function icon(name, size, scale, background) {
    const inner = Math.round(size * scale)
    const art = await sharp(logo, { density: 600 }).resize(inner, inner, { fit: 'contain', background: CLEAR }).png(PNG).toBuffer()
    await sharp({ create: { width: size, height: size, channels: 4, background } })
      .composite([{ input: art, gravity: 'centre' }]).png(PNG).toFile(join(out, name))
  }
  await icon('icon-192.png', 192, 1, CLEAR)
  await icon('icon-512.png', 512, 1, CLEAR)
  // Full-bleed graphite; all of the mark stays inside the central 80% safe circle.
  await icon('maskable-192.png', 192, 0.8, GRAPHITE)
  await icon('maskable-512.png', 512, 0.8, GRAPHITE)
  // iOS applies its own corner mask to this opaque square.
  await icon('apple-touch-icon.png', 180, 1, GRAPHITE)
  await icon('favicon-16.png', 16, 1, CLEAR)
  await icon('favicon-32.png', 32, 1, CLEAR)
  await sharp(badge).resize(96, 96).png(PNG).toFile(join(out, 'badge-96.png'))
  await copyFile(logo, join(out, 'icon.svg'))
  return out
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(`Иконки готовы: ${await generateBrandIcons()}`)
}
