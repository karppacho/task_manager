import fs, { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { DailyLogFile } from './log-file'

describe('daily log byte retention', () => {
  it('rotates without renaming an open file and removes oldest owned segments before the total cap is exceeded', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'log-byte-bounds-'))
    const file = new DailyLogFile(dir, () => new Date('2026-11-17T10:00:00Z'), { maxFileBytes: 8, maxTotalBytes: 16 })
    try {
      writeFileSync(join(dir, 'user-notes.txt'), 'user material is not an owned log')
      for (let i = 0; i < 30; i++) {
        file.write('abc\n')
        const names = readdirSync(dir).filter((name) => name.endsWith('.log'))
        expect(names.every((name) => statSync(join(dir, name)).size <= 8)).toBe(true)
        expect(names.reduce((sum, name) => sum + statSync(join(dir, name)).size, 0)).toBeLessThanOrEqual(16)
      }
      expect(readFileSync(join(dir, 'user-notes.txt'), 'utf8')).toBe('user material is not an owned log')
      expect(file.droppedLines).toBe(0)
    } finally { await file.close(); rmSync(dir, { recursive: true, force: true }) }
  })
  it('resumes the last segment after restart and includes existing bytes in the cap', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'log-resume-'))
    writeFileSync(join(dir, 'server-2026-11-17-0003.log'), '12345678')
    const file = new DailyLogFile(dir, () => new Date('2026-11-17T10:00:00Z'), { maxFileBytes: 8, maxTotalBytes: 16 })
    try {
      file.write('next\n')
      expect(readFileSync(join(dir, 'server-2026-11-17-0003.log'), 'utf8')).toBe('12345678')
      expect(readFileSync(join(dir, 'server-2026-11-17-0004.log'), 'utf8')).toBe('next\n')
    } finally { await file.close(); rmSync(dir, { recursive: true, force: true }) }
  })

  it('does not crash on a full disk or retry disk IO for every suppressed line', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'log-disk-failure-'))
    let at = new Date('2026-11-17T10:00:00Z')
    const file = new DailyLogFile(dir, () => at)
    const reported = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const writer = vi.spyOn(fs, 'writeSync').mockImplementationOnce(() => { throw new Error('ENOSPC') })
    try {
      expect(() => file.write('first\n')).not.toThrow()
      for (let i = 0; i < 100; i++) file.write('suppressed\n')
      expect(writer).toHaveBeenCalledTimes(1)
      expect(file.droppedLines).toBe(101)
      expect(reported).toHaveBeenCalledTimes(1)
      at = new Date(at.getTime() + 60_001)
      file.write('recovered\n')
      expect(readFileSync(join(dir, 'server-2026-11-17.log'), 'utf8')).toBe('recovered\n')
    } finally { writer.mockRestore(); reported.mockRestore(); await file.close(); rmSync(dir, { recursive: true, force: true }) }
  })
})
