import { randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Transform, type Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { apiError } from '../../http/errors'
import { SNIFF_BYTES } from './files'

export const TOO_LARGE_MESSAGE = 'Файл больше 25 МБ'
export const tooLarge = () => apiError(413, 'validation', { message: TOO_LARGE_MESSAGE })

/** A body written to a temp file: its exact size is known and the first bytes are kept to tell the type. */
export interface Spooled {
  path: string
  size: number
  head: Buffer
}

/**
 * Streams a body to a temp file: the exact size is known before the object store sees it
 * (S3 needs Content-Length) and nothing larger than a chunk is held in memory.
 * With `maxBytes` the copy stops as soon as the body is longer (413), without reading the rest; with `signal` it stops
 * (and fails) when the signal fires. The caller removes `path` when done.
 */
export async function spool(body: Readable, maxBytes?: number, signal?: AbortSignal): Promise<Spooled> {
  const path = join(tmpdir(), `tm-upload-${randomUUID()}`)
  const result: Spooled = { path, size: 0, head: Buffer.alloc(0) }
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      result.size += chunk.length
      if (maxBytes !== undefined && result.size > maxBytes) return done(tooLarge())
      if (result.head.length < SNIFF_BYTES) {
        result.head = Buffer.concat([result.head, chunk.subarray(0, SNIFF_BYTES - result.head.length)])
      }
      done(null, chunk)
    },
  })
  try {
    await pipeline(body, meter, createWriteStream(path, { flags: 'wx' }), ...(signal ? [{ signal }] : []))
  } catch (error) {
    await rm(path, { force: true })
    throw error
  }
  return result
}
