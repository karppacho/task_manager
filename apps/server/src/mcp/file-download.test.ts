import { afterEach, describe, expect, it, vi } from 'vitest'
import { checkFileUrl, dispositionFileName, downloadFile, FileDownloadError, fileCallLog, hostAllowed, parseFileHosts, removeSpooled } from './file-download'

const HOSTS = parseFileHosts('*.oaiusercontent.com')

describe('the hosts a file may come from', () => {
  it('reads MCP_FILE_HOSTS as a list in lower case', () => {
    expect(parseFileHosts(' Files.Example.com , *.OaiUserContent.com,, ')).toEqual(['files.example.com', '*.oaiusercontent.com'])
    expect(parseFileHosts('')).toEqual([])
  })

  it('lets a subdomain through a wildcard, never the bare domain nor a look-alike', () => {
    expect(hostAllowed('files.oaiusercontent.com', HOSTS)).toBe(true)
    expect(hostAllowed('sdmntprcentralus.oaiusercontent.com', HOSTS)).toBe(true)
    expect(hostAllowed('a.b.oaiusercontent.com', HOSTS)).toBe(true)
    expect(hostAllowed('oaiusercontent.com', HOSTS)).toBe(false)
    expect(hostAllowed('evil-oaiusercontent.com', HOSTS)).toBe(false)
    expect(hostAllowed('files.oaiusercontent.com.evil.example', HOSTS)).toBe(false)
    expect(hostAllowed('files.oaiusercontent.com', parseFileHosts('files.oaiusercontent.com'))).toBe(true)
    expect(hostAllowed('other.oaiusercontent.com', parseFileHosts('files.oaiusercontent.com'))).toBe(false)
    expect(hostAllowed('files.oaiusercontent.com', [])).toBe(false)
  })

  it('accepts only https links to a listed host on the default port without credentials', () => {
    const good = checkFileUrl('https://files.oaiusercontent.com/file-abc/photo.png?se=2026-10-28&sig=SECRET', HOSTS)
    expect(good).toMatchObject({ ok: true, host: 'files.oaiusercontent.com' })
    expect(checkFileUrl('  https://FILES.oaiusercontent.com/x ', HOSTS)).toMatchObject({ ok: true, host: 'files.oaiusercontent.com' })

    expect(checkFileUrl('http://files.oaiusercontent.com/x', HOSTS)).toEqual({ ok: false, problem: 'not_https', host: 'files.oaiusercontent.com' })
    expect(checkFileUrl('ftp://files.oaiusercontent.com/x', HOSTS)).toMatchObject({ ok: false, problem: 'not_https' })
    expect(checkFileUrl('https://evil.example/x', HOSTS)).toEqual({ ok: false, problem: 'host_not_allowed', host: 'evil.example' })
    expect(checkFileUrl('https://files.oaiusercontent.com.evil.example/x', HOSTS)).toMatchObject({ ok: false, problem: 'host_not_allowed' })
    expect(checkFileUrl('https://127.0.0.1/x', HOSTS)).toMatchObject({ ok: false, problem: 'host_not_allowed' })
    expect(checkFileUrl('https://[::1]/x', HOSTS)).toMatchObject({ ok: false, problem: 'host_not_allowed' })
    expect(checkFileUrl('https://user:pass@files.oaiusercontent.com/x', HOSTS)).toMatchObject({ ok: false, problem: 'invalid' })
    expect(checkFileUrl('https://files.oaiusercontent.com:8443/x', HOSTS)).toMatchObject({ ok: false, problem: 'invalid' })
    expect(checkFileUrl('chat_upload://image_0', HOSTS)).toMatchObject({ ok: false })
    expect(checkFileUrl('не ссылка', HOSTS)).toEqual({ ok: false, problem: 'invalid', host: null })
  })

  it('logs the host only: no path, no signature, no query', () => {
    const entry = fileCallLog(checkFileUrl('https://files.oaiusercontent.com/file-abc/photo.png?se=2026-10-28&sig=SECRET', HOSTS))
    expect(entry).toEqual({ fileHost: 'files.oaiusercontent.com', allowed: true })
    const refused = fileCallLog(checkFileUrl('https://evil.example/private/path?sig=SECRET', HOSTS))
    expect(refused).toEqual({ fileHost: 'evil.example', allowed: false, problem: 'host_not_allowed' })
    for (const logged of [entry, refused]) expect(JSON.stringify(logged)).not.toMatch(/SECRET|sig=|path|file-abc/)
  })
})

describe('the file name of the file server', () => {
  it('reads Content-Disposition in both spellings', () => {
    expect(dispositionFileName(`attachment; filename*=UTF-8''%D0%B0%D0%BA%D1%82.pdf`)).toBe('акт.pdf')
    expect(dispositionFileName('attachment; filename="report.pdf"')).toBe('report.pdf')
    expect(dispositionFileName('attachment; filename=report.pdf')).toBe('report.pdf')
    expect(dispositionFileName('inline')).toBeNull()
    expect(dispositionFileName(null)).toBeNull()
  })
})

describe('downloading', () => {
  const url = new URL('https://files.oaiusercontent.com/file-abc')
  afterEach(() => vi.unstubAllGlobals())
  const serve = (handler: (input: unknown, init: RequestInit | undefined) => Response | Promise<Response>) => {
    const mock = vi.fn(async (input: unknown, init?: RequestInit) => handler(input, init))
    vi.stubGlobal('fetch', mock)
    return mock
  }
  const fails = async (promise: Promise<unknown>) => {
    const error = await promise.then(
      () => null,
      (caught: unknown) => caught,
    )
    expect(error).toBeInstanceOf(FileDownloadError)
    return error as FileDownloadError
  }

  it('copies the body to a temp file, keeping the size, the first bytes and the headers', async () => {
    const mock = serve(() => new Response(Buffer.from('%PDF-1.7 тело'), { headers: { 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="a.pdf"' } }))
    const got = await downloadFile(url)
    try {
      expect(got.spooled.size).toBe(Buffer.byteLength('%PDF-1.7 тело'))
      expect(got.spooled.head).toHaveLength(16)
      expect(got.spooled.head.subarray(0, 5).toString()).toBe('%PDF-')
      expect(got).toMatchObject({ contentType: 'application/pdf', fileName: 'a.pdf' })
      // Redirects are never followed; the link is fetched once.
      expect(mock).toHaveBeenCalledTimes(1)
      expect(mock.mock.calls[0]![1]).toMatchObject({ redirect: 'manual' })
    } finally {
      await removeSpooled(got.spooled)
    }
  })

  it('refuses a redirect without following it', async () => {
    const mock = serve(() => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data' } }))
    expect((await fails(downloadFile(url))).reason).toBe('redirect')
    expect(mock).toHaveBeenCalledTimes(1)
  })

  it('names an answer that is not a file', async () => {
    serve(() => new Response('нет', { status: 403 }))
    expect(await fails(downloadFile(url))).toMatchObject({ reason: 'status', status: 403 })
    serve(() => new Response('нет', { status: 500 }))
    expect(await fails(downloadFile(url))).toMatchObject({ reason: 'status', status: 500 })
  })

  it('refuses a file that declares more than the limit, and stops a body that turns out longer', async () => {
    serve(() => new Response(Buffer.from('x'), { headers: { 'content-length': String(26 * 1024 * 1024) } }))
    expect((await fails(downloadFile(url))).reason).toBe('too_large')

    // No length declared: the copy stops soon after the limit and does not read the rest of a huge body.
    let pulled = 0
    serve(
      () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              pulled += 1
              controller.enqueue(new Uint8Array(1024 * 1024))
              if (pulled >= 500) controller.close()
            },
          }),
        ),
    )
    expect((await fails(downloadFile(url))).reason).toBe('too_large')
    expect(pulled).toBeLessThan(60)

    serve(() => new Response(Buffer.alloc(2048)))
    expect((await fails(downloadFile(url, { maxBytes: 1024 }))).reason).toBe('too_large')
    const exact = await downloadFile(url, { maxBytes: 2048 })
    expect(exact.spooled.size).toBe(2048)
    await removeSpooled(exact.spooled)
  })

  it('gives up on a server that does not answer, and on one that stops in the middle', async () => {
    serve((_input, init) => new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason))))
    expect((await fails(downloadFile(url, { timeoutMs: 50 }))).reason).toBe('timeout')

    // The headers come, the body never ends.
    serve(() => new Response(new ReadableStream({ pull: () => new Promise(() => {}) })))
    expect((await fails(downloadFile(url, { timeoutMs: 100 }))).reason).toBe('timeout')

    serve(() => {
      throw new TypeError('fetch failed')
    })
    expect(await fails(downloadFile(url))).toMatchObject({ reason: 'network' })
  })
})
