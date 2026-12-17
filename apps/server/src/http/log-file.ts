import fs from 'node:fs'
import { join } from 'node:path'
import { moscowParts } from '@task-manager/shared/model'

/** A log file goes when its day is more than this many days before today; today and that many days back stay. */
export const LOG_KEEP_DAYS = 14

const DAY_MS = 24 * 60 * 60 * 1000
const LOG_FILE = /^server-(\d{4}-\d{2}-\d{2})(?:-(\d{1,6}))?\.log$/
export const LOG_FILE_BYTES = 20 * 1024 * 1024
export const LOG_TOTAL_BYTES = 256 * 1024 * 1024

export const logFileName = (day: string, part = 0) => `server-${day}${part ? `-${String(part).padStart(4, '0')}` : ''}.log`

/** The oldest day still kept when `day` is today (both YYYY-MM-DD). */
function oldestKept(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) - LOG_KEEP_DAYS * DAY_MS).toISOString().slice(0, 10)
}

/**
 * The server log as a file a day: `<dir>/server-YYYY-MM-DD.log`, the date by Moscow time like every date in the app. A stream for pino
 * (`write`): the day is checked on each line, and the first line of a new day opens a fresh file before closing the previous one.
 * Writes remain synchronous so a final fatal line lands before exit. Rotation leaves no deferred descriptor-close queue.
 * Age retention is capped by bytes as well: segments are at most 20 MiB, all owned log files at most 256 MiB.
 * Older segments may leave before 14 days under a storm. No file is renamed while open (Windows).
 */
export class DailyLogFile {
  private fd: number
  private day: string
  private closed = false
  private part = 0
  private activeName: string
  private bytes = 0
  private totalBytes = 0
  private blockedUntil = 0
  private dropped = 0
  private readonly maxFileBytes: number
  private readonly maxTotalBytes: number

  constructor(
    private readonly dir: string,
    private readonly now: () => Date = () => new Date(),
    limits: { maxFileBytes?: number; maxTotalBytes?: number } = {},
  ) {
    this.maxFileBytes = limits.maxFileBytes ?? LOG_FILE_BYTES
    this.maxTotalBytes = limits.maxTotalBytes ?? LOG_TOTAL_BYTES
    if (this.maxFileBytes < 1 || this.maxTotalBytes < this.maxFileBytes) throw new Error('Invalid log size limits')
    this.day = moscowParts(now()).date
    for (const file of this.files()) if (file.day === this.day) this.part = Math.max(this.part, file.part)
    this.activeName = logFileName(this.day, this.part)
    fs.mkdirSync(dir, { recursive: true })
    this.fd = fs.openSync(join(dir, this.activeName), 'a', 0o600)
    this.sweep()
    this.bytes = this.files().find((file) => file.name === this.activeName)?.bytes ?? 0
  }

  get droppedLines(): number { return this.dropped }

  write(line: string): void {
    if (this.closed) return
    const at = this.now().getTime()
    if (at < this.blockedUntil) { this.dropped++; return }
    const size = Buffer.byteLength(line)
    if (size > this.maxFileBytes) { this.drop(at); return }
    const day = moscowParts(this.now()).date
    if (day !== this.day) this.switchTo(day, 0)
    if (this.bytes + size > this.maxFileBytes) this.switchTo(this.day, this.part + 1)
    if (this.totalBytes + size > this.maxTotalBytes) this.sweep(size)
    // Disk errors/deletion refusal must not make the cap itself create more synchronous IO on every request.
    if (this.bytes + size > this.maxFileBytes || this.totalBytes + size > this.maxTotalBytes) { this.drop(at); return }
    try {
      const buffer = Buffer.from(line)
      let written = 0
      while (written < buffer.length) {
        const count = fs.writeSync(this.fd, buffer, written, buffer.length - written)
        if (count <= 0) throw new Error('Log write made no progress')
        written += count
        this.bytes += count; this.totalBytes += count
      }
    } catch { this.drop(at, 'Log file write failed; file lines suppressed for 60 seconds') }
  }

  /** Closes the file once the lines written are on disk; lines after that are dropped. Does not fail: a problem is reported on stderr. */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    try { fs.closeSync(this.fd) } catch { process.stderr.write('Log file close failed\n') }
  }

  private switchTo(day: string, part: number): void {
    this.day = day
    const name = logFileName(day, part)
    try {
      const nextFd = fs.openSync(join(this.dir, name), 'a', 0o600)
      try { fs.closeSync(this.fd) } catch {}
      this.fd = nextFd
      this.activeName = name; this.part = part
      this.bytes = this.files().find((file) => file.name === name)?.bytes ?? 0
    } catch (error) {
      // The lines keep going to the file that is open: a day in the wrong file is better than a line lost (or a request failed over a log).
      process.stderr.write(`Log file ${name} not opened, still writing to the previous one: ${(error as Error).message}\n`)
    }
    this.sweep()
  }

  private files(): { name: string; day: string; part: number; bytes: number }[] {
    const files: { name: string; day: string; part: number; bytes: number }[] = []
    try {
      for (const name of fs.readdirSync(this.dir)) {
        const match = LOG_FILE.exec(name)
        if (!match) continue
        const stat = fs.lstatSync(join(this.dir, name))
        if (stat.isFile()) files.push({ name, day: match[1], part: Number(match[2] ?? 0), bytes: stat.size })
      }
    } catch {}
    return files.sort((a, b) => a.day.localeCompare(b.day) || a.part - b.part)
  }

  private drop(at: number, message = 'Log size budget exceeded; file lines suppressed for 60 seconds'): void {
    this.dropped++
    this.blockedUntil = at + 60_000
    process.stderr.write(`${message}\n`)
  }

  private sweep(reserve = 0): void {
    const oldest = oldestKept(this.day)
    const files = this.files()
    this.totalBytes = files.reduce((sum, file) => sum + file.bytes, 0)
    for (const file of files) {
      if (file.name === this.activeName) continue
      if (file.day < oldest || this.totalBytes + reserve > this.maxTotalBytes) {
        // A file somebody holds open (Windows) stays until the next sweep.
        try {
          fs.unlinkSync(join(this.dir, file.name))
          this.totalBytes -= file.bytes
        } catch {}
      }
    }
  }
}
