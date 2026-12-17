import { rm } from 'node:fs/promises'
import { Readable } from 'node:stream'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import { ATTACHMENT_MAX_BYTES } from '@task-manager/shared/model'
import { ApiHttpError } from '../http/errors'
import { spool, type Spooled } from '../modules/attachments/spool'

/**
 * Downloading the file that ChatGPT hands to attach_file (`openai/fileParams`: a temporary link of OpenAI's file server).
 * The link comes from outside, so it is trusted only as far as the config allows (MCP_FILE_HOSTS): https, a listed host,
 * the default port, no credentials, no redirects (a redirect would be a way to any other address), a time limit,
 * a size limit that stops the copy as soon as it is exceeded, and a temp file instead of memory.
 */

export const DOWNLOAD_TIMEOUT_MS = 60_000

/** MCP_FILE_HOSTS as a list: lower case, `*.domain` for any subdomain. */
export function parseFileHosts(value: string): string[] {
  return value
    .split(',')
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean)
}

/** `files.example.com` is allowed by itself or by `*.example.com` (any depth, never the bare domain). */
export function hostAllowed(host: string, allowed: readonly string[]): boolean {
  return allowed.some((pattern) => (pattern.startsWith('*.') ? host.endsWith(pattern.slice(1)) : host === pattern))
}

export type FileUrlCheck =
  | { ok: true; url: URL; host: string }
  | { ok: false; problem: 'invalid' | 'not_https' | 'host_not_allowed'; host: string | null }

/** Whether the link may be fetched at all; the host (never the path or the signature in the query) is what gets logged. */
export function checkFileUrl(raw: string, allowed: readonly string[]): FileUrlCheck {
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    return { ok: false, problem: 'invalid', host: null }
  }
  const host = url.hostname.toLowerCase()
  if (url.protocol !== 'https:') return { ok: false, problem: 'not_https', host }
  if (url.username !== '' || url.password !== '' || url.port !== '') return { ok: false, problem: 'invalid', host }
  if (!hostAllowed(host, allowed)) return { ok: false, problem: 'host_not_allowed', host }
  return { ok: true, url, host }
}

/** What goes to the server log about a link: the host and the verdict, never the path, the query or the signature. */
export function fileCallLog(check: FileUrlCheck): { fileHost: string | null; allowed: boolean; problem?: string } {
  return check.ok ? { fileHost: check.host, allowed: true } : { fileHost: check.host, allowed: false, problem: check.problem }
}

export type DownloadFailure = 'redirect' | 'status' | 'too_large' | 'timeout' | 'network'

export class FileDownloadError extends Error {
  constructor(
    readonly reason: DownloadFailure,
    message: string,
    /** The status of the file server's answer, for `status`. */
    readonly status?: number,
  ) {
    super(message)
    this.name = 'FileDownloadError'
  }
}

export interface Downloaded {
  /** The temp file; the caller removes it (removeSpooled). */
  spooled: Spooled
  contentType: string | null
  /** The name from Content-Disposition, when the file server sent one. */
  fileName: string | null
}

/** The file name of a Content-Disposition header (RFC 6266 / 5987), or null. */
export function dispositionFileName(header: string | null): string | null {
  if (!header) return null
  const encoded = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(header)?.[1]
  if (encoded) {
    try {
      return decodeURIComponent(encoded.trim())
    } catch {
      // Fall through to the plain name.
    }
  }
  const plain = /filename\s*=\s*"([^"]*)"/.exec(header)?.[1] ?? /filename\s*=\s*([^;]+)/.exec(header)?.[1]
  return plain?.trim() || null
}

/**
 * Fetches an already checked link into a temp file. Never follows a redirect, gives up after `timeoutMs` (headers and body
 * together) and as soon as the body is longer than `maxBytes`. Reads `fetch` when called, so a test can stand in for the network.
 */
export async function downloadFile(url: URL, options: { maxBytes?: number; timeoutMs?: number } = {}): Promise<Downloaded> {
  const maxBytes = options.maxBytes ?? ATTACHMENT_MAX_BYTES
  const signal = AbortSignal.timeout(options.timeoutMs ?? DOWNLOAD_TIMEOUT_MS)
  const aborted = () => (signal.aborted ? new FileDownloadError('timeout', 'Файловый сервер не ответил вовремя') : null)

  let response: Response
  try {
    response = await globalThis.fetch(url, { redirect: 'manual', signal, headers: { accept: '*/*' } })
  } catch (error) {
    throw aborted() ?? new FileDownloadError('network', `Файловый сервер недоступен: ${(error as Error).message}`)
  }
  try {
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      throw new FileDownloadError('redirect', 'Файловый сервер переадресовал на другой адрес', response.status)
    }
    if (!response.ok || !response.body) throw new FileDownloadError('status', `Файловый сервер ответил ${response.status}`, response.status)
    const declared = Number(response.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > maxBytes) throw new FileDownloadError('too_large', 'Файл больше 25 МБ')

    const spooled = await spool(Readable.fromWeb(response.body as unknown as NodeReadableStream), maxBytes, signal).catch((error: unknown) => {
      if (error instanceof ApiHttpError && error.status === 413) throw new FileDownloadError('too_large', 'Файл больше 25 МБ')
      throw aborted() ?? new FileDownloadError('network', `Файл не скачался до конца: ${(error as Error).message}`)
    })
    return { spooled, contentType: response.headers.get('content-type'), fileName: dispositionFileName(response.headers.get('content-disposition')) }
  } catch (error) {
    // Do not leave the connection reading a body nobody needs.
    await response.body?.cancel().catch(() => {})
    throw error
  }
}

export const removeSpooled = (spooled: Spooled | undefined) => (spooled ? rm(spooled.path, { force: true }) : Promise.resolve())
