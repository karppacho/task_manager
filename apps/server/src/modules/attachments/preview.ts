import { Readable } from 'node:stream'
import type { FileStorage } from '../../storage'

/** Width of the small copy shown in the lists and the chats; a narrower picture is kept as it is. */
export const PREVIEW_WIDTH = 320
export const PREVIEW_TYPE = 'image/webp'
const PREVIEW_QUALITY = 80
/**
 * Pictures with more pixels than this are not unpacked (a small file can hold gigabytes of them); they are served whole.
 * That is a 50-megapixel phone photo. At this size a progressive JPEG or an interlaced PNG takes about 250 MB and 1-3 s to
 * unpack (plain ones stream), and PARALLEL pictures may be at it at once.
 */
export const MAX_INPUT_PIXELS = 8192 * 6144
/** Pictures made at once: the library works on the same threads as the disk and the password check. */
const PARALLEL = 2
/** A picture the library could not read is left alone this long: its file is served at once, with nothing read, tried or logged again. */
export const RETRY_AFTER_MS = 10 * 60_000
const REMEMBERED_MAX = 1000

/** Where the preview of a stored file lives; the storage key has no dots, so this one is valid too. */
export const previewKeyOf = (storageKey: string): string => `${storageKey}-w${PREVIEW_WIDTH}`

// Loaded on the first picture: a server whose library cannot start still serves every file, just without previews.
let loaded: Promise<typeof import('sharp').default> | undefined
function loadSharp() {
  loaded ??= import('sharp').then(({ default: sharp }) => {
    // Each picture is made once, so the library's own cache would only keep memory.
    sharp.cache(false)
    return sharp
  })
  return loaded
}

/** The small copy as webp, upright as the EXIF says, the first frame of an animation. Rejects when the picture cannot be read. */
export async function renderPreview(original: Buffer): Promise<Buffer> {
  const sharp = await loadSharp()
  // The default `failOn` ('warning') stays: bytes from users are untrusted, a damaged picture is served whole instead.
  return sharp(original, { limitInputPixels: MAX_INPUT_PIXELS })
    .autoOrient()
    .resize({ width: PREVIEW_WIDTH, withoutEnlargement: true })
    .webp({ quality: PREVIEW_QUALITY })
    .toBuffer()
}

/**
 * Removes a stored file with its preview. Deleting what is not there is no error, so it is right for every kind of file;
 * both removals are tried, and the first failure is thrown after.
 */
export async function deleteStored(storage: FileStorage, storageKey: string): Promise<void> {
  const results = await Promise.allSettled([storage.delete(storageKey), storage.delete(previewKeyOf(storageKey))])
  const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
  if (failed) throw failed.reason
}

/** What `make` rejects with for a picture that could not be read a moment ago (the first failure was reported when it happened). */
export class UnreadableBefore extends Error {
  constructor() {
    super('This picture could not be read a moment ago')
    this.name = 'UnreadableBefore'
  }
}

export interface PreviewOptions {
  /** Whether the file's record is still there once its preview is stored. */
  stillThere: (attachmentId: string) => Promise<boolean>
  /** Persist a retry for an orphan produced after removal; called after IO, without SQL locks around render/put. */
  orphaned?: (storageKey: string) => Promise<void>
  log: { warn: (details: object, message: string) => void }
  /** The picture-making step; tests pass their own. */
  render?: (original: Buffer) => Promise<Buffer>
  /** The clock in milliseconds; tests pass their own. */
  now?: () => number
}

/**
 * Makes the previews: reads the original, shrinks it, stores the copy under `previewKeyOf`. At most PARALLEL run at a time,
 * and many first requests for one preview share a single run. Across processes the same can happen twice, which is fine:
 * the copy is the same bytes either way and a storage `put` replaces whole (local: written aside and renamed; S3: one PUT).
 * A picture the library could not read is remembered for RETRY_AFTER_MS, so a damaged or oversized one that stays in a chat is not
 * read and tried at every view (nor logged); what failed for another reason (no original in the storage) is not remembered.
 */
export class PreviewMaker {
  private readonly running = new Map<string, Promise<Buffer>>()
  /** Preview key -> when the library failed on it; oldest first. */
  private readonly failedAt = new Map<string, number>()
  private active = 0
  private readonly waiting: (() => void)[] = []

  constructor(
    private readonly storage: FileStorage,
    private readonly options: PreviewOptions,
  ) {}

  /** The preview bytes. Rejects when there is no original or it is not a picture the library can shrink (UnreadableBefore: not tried again yet). */
  make(file: { id: string; storageKey: string }): Promise<Buffer> {
    const key = previewKeyOf(file.storageKey)
    if (this.failedRecently(key)) return Promise.reject(new UnreadableBefore())
    let run = this.running.get(key)
    if (!run) {
      run = this.inSlot(() => this.build(file, key)).finally(() => this.running.delete(key))
      this.running.set(key, run)
    }
    return run
  }

  private async inSlot<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= PARALLEL) await new Promise<void>((resolve) => this.waiting.push(resolve))
    else this.active += 1
    try {
      return await task()
    } finally {
      // The next in line takes this place as it is; with nobody waiting the place is free again.
      const next = this.waiting.shift()
      if (next) next()
      else this.active -= 1
    }
  }

  private now(): number {
    return (this.options.now ?? Date.now)()
  }

  private failedRecently(key: string): boolean {
    const at = this.failedAt.get(key)
    if (at === undefined) return false
    if (this.now() - at < RETRY_AFTER_MS) return true
    this.failedAt.delete(key)
    return false
  }

  private remember(key: string): void {
    if (this.failedAt.size >= REMEMBERED_MAX) {
      for (const [other, at] of this.failedAt) if (this.now() - at >= RETRY_AFTER_MS) this.failedAt.delete(other)
      // Still full of recent ones: the oldest goes.
      if (this.failedAt.size >= REMEMBERED_MAX) this.failedAt.delete(this.failedAt.keys().next().value!)
    }
    this.failedAt.set(key, this.now())
  }

  private async build(file: { id: string; storageKey: string }, key: string): Promise<Buffer> {
    const object = await this.storage.get(file.storageKey)
    const original = Buffer.concat(await object.stream.toArray())
    let bytes: Buffer
    try {
      bytes = await (this.options.render ?? renderPreview)(original)
    } catch (error) {
      this.remember(key)
      throw error
    }
    // A copy that cannot be kept is still good for this answer; the next request makes it again.
    await this.storage
      .put(key, Readable.from(bytes), { contentType: PREVIEW_TYPE, size: bytes.length })
      .catch((error) => this.options.log.warn({ attachmentId: file.id, err: error }, 'preview not stored'))
    // The file may have been deleted while the picture was being made, after its owner had removed a copy that did not exist yet;
    // nobody would ever remove this one then.
    const there = await this.options.stillThere(file.id).catch((error) => {
      this.options.log.warn({ attachmentId: file.id, err: error }, 'preview ownership could not be checked')
      return true // A failed lookup is not evidence of deletion; never enqueue a live original.
    })
    if (!there) {
      await this.options.orphaned?.(file.storageKey)
      await this.storage.delete(key).catch(() => {})
    }
    return bytes
  }
}
