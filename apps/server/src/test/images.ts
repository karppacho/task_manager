import { crc32, deflateSync } from 'node:zlib'
import sharp from 'sharp'

/** Real pictures for the preview tests (the other tests' "images" are only a signature and noise, which no library can read). */

/** A solid-colour JPEG; `orientation` is the EXIF tag a phone writes for a photo taken sideways. */
export async function jpegImage(width: number, height: number, options: { color?: string; orientation?: number } = {}): Promise<Buffer> {
  const image = sharp({ create: { width, height, channels: 3, background: options.color ?? '#3366cc' } }).jpeg()
  return (options.orientation ? image.withMetadata({ orientation: options.orientation }) : image).toBuffer()
}

/** A PNG with an alpha channel (a transparent right half), so the copy can be checked to keep it. */
export async function pngImage(width: number, height: number): Promise<Buffer> {
  const half = await sharp({ create: { width: Math.floor(width / 2), height, channels: 4, background: { r: 200, g: 40, b: 40, alpha: 1 } } })
    .png()
    .toBuffer()
  return sharp({ create: { width, height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite([{ input: half, left: 0, top: 0 }])
    .png()
    .toBuffer()
}

export const webpImage = (width: number, height: number): Promise<Buffer> =>
  sharp({ create: { width, height, channels: 3, background: '#33aa66' } }).webp().toBuffer()

/** A two-frame GIF, the first frame red and the second blue. */
export async function animatedGif(width: number, height: number): Promise<Buffer> {
  const frame = (background: string) => sharp({ create: { width, height, channels: 3, background } }).png().toBuffer()
  const frames = await Promise.all([frame('#ff0000'), frame('#0000ff')])
  return sharp(frames, { join: { animated: true } }).gif({ loop: 0, delay: [100, 100] }).toBuffer()
}

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const checksum = Buffer.alloc(4)
  checksum.writeUInt32BE(crc32(body))
  return Buffer.concat([length, body, checksum])
}

/**
 * A valid 1-bit PNG of this size made by hand: a few kilobytes of file that unpack to `width * height` pixels,
 * which is what the pixel limit is for, without the test having to hold that many pixels itself.
 */
export function hugePng(width: number, height: number): Buffer {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 1 // bit depth
  header[9] = 0 // greyscale
  const row = Buffer.alloc(1 + Math.ceil(width / 8)) // filter byte + bits
  const rows = Buffer.alloc(row.length * height)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}
