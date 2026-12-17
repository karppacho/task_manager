import { describe, expect, it } from 'vitest'
import { ConnectivityDiagnosticsInput, ConnectivityEvent, DiagnosticsInput } from './api'

const event = { kind: 'http.done', at: 1_800_000_000_000, route: 'workspace', status: 200, durationMs: 100, requestId: 'request_123' }
const note = { source: 'page', event: 'connectivity', details: { runId: 'page_run_123', events: [event], dropped: 0 } }

describe('connectivity diagnostic vocabulary', () => {
  it('accepts the documented page and worker contract', () => {
    expect(ConnectivityDiagnosticsInput.parse(note)).toEqual(note)
    expect(DiagnosticsInput.safeParse({ ...note, source: 'sw' }).success).toBe(true)
  })
  it('rejects arbitrary text, nested data, URLs, invalid enums and additional fields at every level', () => {
    for (const input of [
      { ...note, url: 'https://secret.test' },
      { ...note, details: { ...note.details, token: 'secret' } },
      { ...note, details: { ...note.details, build: 'https://example.test/?token=SYNTHETIC_SECRET' } },
      { ...note, details: { ...note.details, runId: 'secret/path' } },
      { ...note, details: { ...note.details, events: [{ ...event, headers: {} }] } },
      { ...note, details: { ...note.details, events: [{ ...event, reason: 'database message' }] } },
      { ...note, details: { ...note.details, events: [{ ...event, requestId: 'https://token.test' }] } },
    ]) expect(ConnectivityDiagnosticsInput.safeParse(input).success).toBe(false)
  })
  it('bounds event count and every numeric measurement including non-finite values', () => {
    for (const events of [[], Array.from({ length: 13 }, () => event)]) {
      expect(ConnectivityDiagnosticsInput.safeParse({ ...note, details: { ...note.details, events } }).success).toBe(false)
    }
    for (const patch of [{ at: Infinity }, { at: -1 }, { at: 1.5 }, { durationMs: NaN }, { durationMs: Infinity },
      { delayMs: 86_400_001 }, { status: 0 }, { status: 200.5 }, { code: 5000 }, { inflight: 1001 }]) {
      expect(ConnectivityEvent.safeParse({ ...event, ...patch }).success).toBe(false)
    }
  })
  it('keeps installed-worker push/link notes with real UUIDs and flags only', () => {
    const taskId = 'a5205905-68e3-4d21-9f92-9c43da317d6d'
    expect(DiagnosticsInput.safeParse({ source: 'sw', event: 'push-click', details: { window: true, focus: 'refused', action: 'message', stored: true, taskId } }).success).toBe(true)
    expect(DiagnosticsInput.safeParse({ source: 'page', event: 'link', details: { via: 'start', taskId, inData: true } }).success).toBe(true)
    expect(DiagnosticsInput.safeParse({ source: 'page', event: 'link' }).success).toBe(true)
    expect(DiagnosticsInput.safeParse({ source: 'page', event: 'link', details: { taskId: 'secret text' } }).success).toBe(false)
    expect(DiagnosticsInput.safeParse({ source: 'page', event: 'arbitrary-secret', details: {} }).success).toBe(false)
  })
})
