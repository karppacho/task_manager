import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import sharp from 'sharp'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { assertStorageKey, StorageNotFoundError, type FileStorage } from '../../storage'
import { LocalStorage } from '../../storage/local'
import { animatedGif, hugePng, jpegImage, pngImage, webpImage } from '../../test/images'
import { deleteStored, MAX_INPUT_PIXELS, PREVIEW_WIDTH, PreviewMaker, previewKeyOf, RETRY_AFTER_MS, renderPreview, UnreadableBefore } from './preview'

const meta = (bytes: Buffer) => sharp(bytes).metadata()

describe('previewKeyOf', () => {
  it('is a valid storage key next to the original', () => {
    const key = previewKeyOf('tasks/0b1e1e1e-1111-4111-8111-111111111111/2f2f2f2f-2222-4222-8222-222222222222')
    expect(key).toBe('tasks/0b1e1e1e-1111-4111-8111-111111111111/2f2f2f2f-2222-4222-8222-222222222222-w320')
    expect(() => assertStorageKey(key)).not.toThrow()
  })
})

describe('renderPreview', () => {
  it('shrinks a wide picture to 320 px as webp, keeping the proportions', async () => {
    const original = await jpegImage(1000, 600)
    const preview = await renderPreview(original)
    expect(await meta(preview)).toMatchObject({ format: 'webp', width: PREVIEW_WIDTH, height: 192 })
    expect(preview.length).toBeLessThan(original.length)
  })

  it('does not enlarge a narrow picture', async () => {
    expect(await meta(await renderPreview(await pngImage(200, 100)))).toMatchObject({ format: 'webp', width: 200, height: 100 })
    expect(await meta(await renderPreview(await webpImage(320, 100)))).toMatchObject({ width: 320, height: 100 })
  })

  it('keeps transparency', async () => {
    const preview = await renderPreview(await pngImage(800, 400))
    expect((await meta(preview)).hasAlpha).toBe(true)
    const { data, info } = await sharp(preview).raw().toBuffer({ resolveWithObject: true })
    // The left half is opaque red, the right half is clear.
    expect(data[3]).toBe(255)
    expect(data[(info.width - 1) * info.channels + 3]).toBe(0)
  })

  it('stands a photo taken sideways up, as the browser shows the original', async () => {
    // 400 x 200 stored, EXIF orientation 6 (turn 90 degrees): shown as 200 x 400.
    const original = await jpegImage(400, 200, { orientation: 6 })
    expect(await meta(original)).toMatchObject({ width: 400, height: 200, orientation: 6 })
    expect(await meta(await renderPreview(original))).toMatchObject({ width: 200, height: 400 })
  })

  it('takes the first frame of an animation', async () => {
    const gif = await animatedGif(400, 40)
    expect((await sharp(gif, { animated: true }).metadata()).pages).toBe(2)
    const preview = await renderPreview(gif)
    const info = await meta(preview)
    expect(info).toMatchObject({ format: 'webp', width: PREVIEW_WIDTH, height: 32 })
    expect(info.pages ?? 1).toBe(1)
    const { data } = await sharp(preview).removeAlpha().raw().toBuffer({ resolveWithObject: true })
    expect(data[0]).toBeGreaterThan(200) // red
    expect(data[2]).toBeLessThan(60)
  })

  it('refuses what is not a picture, though it starts like one', async () => {
    const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    await expect(renderPreview(Buffer.concat([signature, Buffer.alloc(64, 7)]))).rejects.toThrow()
    await expect(renderPreview(Buffer.from('<html><script>alert(1)</script>'))).rejects.toThrow()
    await expect(renderPreview(Buffer.alloc(0))).rejects.toThrow()
  })

  it('refuses a damaged picture instead of showing half of it', async () => {
    const jpeg = await jpegImage(1200, 900)
    await expect(renderPreview(jpeg.subarray(0, Math.floor(jpeg.length / 2)))).rejects.toThrow()
  })

  it('refuses a picture of more pixels than the limit, a small file that unpacks to a huge one', async () => {
    const side = Math.ceil(Math.sqrt(MAX_INPUT_PIXELS)) + 10
    const bomb = hugePng(side, side)
    expect(bomb.length).toBeLessThan(200_000)
    await expect(renderPreview(bomb)).rejects.toThrow(/pixel limit/)
    // The same kind of file under the limit is fine.
    expect(await meta(await renderPreview(hugePng(2000, 2000)))).toMatchObject({ width: PREVIEW_WIDTH, height: PREVIEW_WIDTH })
  })

  it('still makes the preview of a 50-megapixel photo, and stops one row above the limit', async () => {
    expect(MAX_INPUT_PIXELS).toBe(8192 * 6144)
    expect(await meta(await renderPreview(hugePng(8192, 6144)))).toMatchObject({ format: 'webp', width: PREVIEW_WIDTH, height: 240 })
    await expect(renderPreview(hugePng(8192, 6145))).rejects.toThrow(/pixel limit/)
  })
})

describe('PreviewMaker and deleteStored', () => {
  let dir: string
  let storage: LocalStorage
  const log = { warn: vi.fn() }

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tm-preview-test-'))
    storage = new LocalStorage(dir)
  })
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const original = (key: string, body = Buffer.from('original bytes')) =>
    storage.put(key, Readable.from(body), { contentType: 'image/png', size: body.length })
  const files = async () => (await readdir(join(dir, 'tasks'), { recursive: true })).filter((name) => !name.endsWith('.part')).sort()
  const exists = async (key: string) => storage.get(key).then((o) => (o.stream.destroy(), true), () => false)
  const always = () => Promise.resolve(true)
  const never = () => Promise.resolve(false)

  it('stores the copy next to the original and answers with its bytes', async () => {
    const key = 'tasks/t1/f1'
    await original(key)
    const maker = new PreviewMaker(storage, { stillThere: always, log, render: async () => Buffer.from('small') })
    expect((await maker.make({ id: 'f1', storageKey: key })).toString()).toBe('small')
    const stored = await storage.get(previewKeyOf(key))
    expect(Buffer.concat(await stored.stream.toArray()).toString()).toBe('small')
    expect(await exists(key)).toBe(true)
  })

  it('shares one run among simultaneous first requests', async () => {
    const key = 'tasks/t2/f2'
    await original(key)
    const render = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30))
      return Buffer.from('shared')
    })
    const put = vi.spyOn(storage, 'put')
    const maker = new PreviewMaker(storage, { stillThere: always, log, render })
    const answers = await Promise.all(Array.from({ length: 6 }, () => maker.make({ id: 'f2', storageKey: key })))
    expect(answers.map((bytes) => bytes.toString())).toEqual(Array(6).fill('shared'))
    expect(render).toHaveBeenCalledTimes(1)
    expect(put.mock.calls.filter(([stored]) => stored === previewKeyOf(key))).toHaveLength(1)
    put.mockRestore()
    // Done, so the next first request (the copy was lost, say) makes it again.
    await storage.delete(previewKeyOf(key))
    await maker.make({ id: 'f2', storageKey: key })
    expect(render).toHaveBeenCalledTimes(2)
  })

  it('makes at most two at a time and lets none starve', async () => {
    let now = 0
    let most = 0
    const render = async () => {
      now += 1
      most = Math.max(most, now)
      await new Promise((resolve) => setTimeout(resolve, 20))
      now -= 1
      return Buffer.from('x')
    }
    const maker = new PreviewMaker(storage, { stillThere: always, log, render })
    const keys = Array.from({ length: 7 }, (_, i) => `tasks/t3/f${i}`)
    await Promise.all(keys.map((key) => original(key)))
    await Promise.all(keys.map((key, i) => maker.make({ id: `f${i}`, storageKey: key })))
    expect(most).toBe(2)
    for (const key of keys) expect(await exists(previewKeyOf(key))).toBe(true)
  })

  it('rejects for everyone waiting on a picture it cannot read, and stores nothing', async () => {
    const key = 'tasks/t4/f4'
    await original(key)
    const render = async () => {
      throw new Error('Input buffer has corrupt header')
    }
    const maker = new PreviewMaker(storage, { stillThere: always, log, render })
    const asked = await Promise.allSettled([maker.make({ id: 'f4', storageKey: key }), maker.make({ id: 'f4', storageKey: key })])
    expect(asked.map((result) => result.status)).toEqual(['rejected', 'rejected'])
    expect(await exists(previewKeyOf(key))).toBe(false)
  })

  it('gives its place back when a picture fails: more failures than places, and a good picture still gets through', async () => {
    const render = async (bytes: Buffer) => {
      if (bytes.toString() === 'bad') throw new Error('corrupt')
      return Buffer.from('good')
    }
    const maker = new PreviewMaker(storage, { stillThere: always, log, render })
    for (let i = 0; i < 5; i++) {
      await original(`tasks/t4b/bad${i}`, Buffer.from('bad'))
      await expect(maker.make({ id: `bad${i}`, storageKey: `tasks/t4b/bad${i}` })).rejects.toThrow('corrupt')
    }
    await original('tasks/t4b/fine', Buffer.from('fine'))
    expect((await maker.make({ id: 'fine', storageKey: 'tasks/t4b/fine' })).toString()).toBe('good')
  })

  it('leaves a picture it could not read alone for ten minutes, then tries it again', async () => {
    const key = 'tasks/t10/f10'
    const file = { id: 'f10', storageKey: key }
    await original(key)
    let now = 5_000_000
    let broken = true
    const render = vi.fn(async () => {
      if (broken) throw new Error('Input buffer has corrupt header')
      return Buffer.from('fixed')
    })
    const maker = new PreviewMaker(storage, { stillThere: always, log, render, now: () => now })
    await expect(maker.make(file)).rejects.toThrow('corrupt header')
    expect(render).toHaveBeenCalledTimes(1)
    // A moment later (a view by another colleague): refused at once, with the library not asked and the original not even read.
    const reads = vi.spyOn(storage, 'get')
    now += RETRY_AFTER_MS - 1
    await expect(maker.make(file)).rejects.toBeInstanceOf(UnreadableBefore)
    expect(render).toHaveBeenCalledTimes(1)
    expect(reads).not.toHaveBeenCalled()
    reads.mockRestore()
    // Past the time it is tried again (a failure of the moment is not for ever), and a success is no longer held against it.
    now += 1
    broken = false
    expect((await maker.make(file)).toString()).toBe('fixed')
    expect(render).toHaveBeenCalledTimes(2)
    await storage.delete(previewKeyOf(key))
    expect((await maker.make(file)).toString()).toBe('fixed')
  })

  it('remembers only what the library failed on: a missing original is tried again at once', async () => {
    const file = { id: 'f11', storageKey: 'tasks/t11/f11' }
    const maker = new PreviewMaker(storage, { stillThere: always, log, render: async () => Buffer.from('made') })
    await expect(maker.make(file)).rejects.toBeInstanceOf(StorageNotFoundError)
    await original(file.storageKey)
    expect((await maker.make(file)).toString()).toBe('made')
  })

  it('remembers at most a thousand pictures: the oldest are let go first', async () => {
    const fake = {
      get: async () => ({ stream: Readable.from([Buffer.from('x')]), size: 1 }),
      put: async () => {},
      delete: async () => {},
    } as unknown as FileStorage
    let now = 1
    const render = vi.fn(async () => {
      throw new Error('corrupt')
    })
    const maker = new PreviewMaker(fake, { stillThere: always, log, render, now: () => now })
    const fileOf = (i: number) => ({ id: `f${i}`, storageKey: `tasks/many/f${i}` })
    for (let i = 0; i < 1001; i++) {
      now += 1
      await expect(maker.make(fileOf(i))).rejects.toThrow('corrupt')
    }
    // The last is remembered, the first is not (the thousand and first pushed it out).
    await expect(maker.make(fileOf(1000))).rejects.toBeInstanceOf(UnreadableBefore)
    await expect(maker.make(fileOf(0))).rejects.toThrow('corrupt')
    expect(render).toHaveBeenCalledTimes(1002)
  })

  it('rejects when the original is gone from the storage', async () => {
    const maker = new PreviewMaker(storage, { stillThere: always, log, render: async () => Buffer.from('x') })
    await expect(maker.make({ id: 'gone', storageKey: 'tasks/t5/gone' })).rejects.toBeInstanceOf(StorageNotFoundError)
  })

  it('answers with the copy though it could not be kept, and says so', async () => {
    const key = 'tasks/t6/f6'
    await original(key)
    const failing = vi.spyOn(storage, 'put').mockRejectedValueOnce(new Error('disk full'))
    const warn = vi.fn()
    const maker = new PreviewMaker(storage, { stillThere: always, log: { warn }, render: async () => Buffer.from('copy') })
    expect((await maker.make({ id: 'f6', storageKey: key })).toString()).toBe('copy')
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ attachmentId: 'f6' }), 'preview not stored')
    expect(await exists(previewKeyOf(key))).toBe(false)
    failing.mockRestore()
  })

  it('removes a copy made after its file was deleted', async () => {
    const key = 'tasks/t7/f7'
    await original(key)
    const maker = new PreviewMaker(storage, { stillThere: never, log, render: async () => Buffer.from('late') })
    await maker.make({ id: 'f7', storageKey: key })
    expect(await exists(previewKeyOf(key))).toBe(false)
    // A failing check leaves the copy: not knowing is not a reason to throw it away.
    const unsure = new PreviewMaker(storage, { stillThere: () => Promise.reject(new Error('db down')), log, render: async () => Buffer.from('late') })
    await unsure.make({ id: 'f7', storageKey: key })
    expect(await exists(previewKeyOf(key))).toBe(true)
  })

  it('deletes the file and its copy, and a missing one is no error', async () => {
    const key = 'tasks/t8/f8'
    await original(key)
    await original(previewKeyOf(key))
    await deleteStored(storage, key)
    expect(await exists(key)).toBe(false)
    expect(await exists(previewKeyOf(key))).toBe(false)
    await expect(deleteStored(storage, key)).resolves.toBeUndefined()
    expect((await files()).filter((name) => name.startsWith('t8'))).toEqual(['t8'])
  })

  it('tries both removals and reports the first failure', async () => {
    const del = vi.fn<FileStorage['delete']>().mockRejectedValueOnce(new Error('S3 is down')).mockResolvedValue(undefined)
    const fake = { put: vi.fn(), get: vi.fn(), delete: del } as FileStorage
    await expect(deleteStored(fake, 'tasks/t9/f9')).rejects.toThrow('S3 is down')
    expect(del.mock.calls.map(([key]) => key).sort()).toEqual(['tasks/t9/f9', 'tasks/t9/f9-w320'])
  })
})
