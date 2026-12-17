import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { request } from '../../api/http'
import { TOURS } from '../tours'
import { testTour } from '../tours/test'
import { resolveAnchor, type AnchorEnv } from './anchors'
import { IDLE, reduce, type TourState } from './machine'
import { fakeTourContext } from './testing'
import { anchorNames } from './types'

vi.mock('../../api/http', () => ({ request: vi.fn() }))

const withTask = fakeTourContext({ openTaskId: 'T-106' })

describe('trial tour', () => {
  it('is registered as ?tour=test', () => {
    expect(TOURS.test).toEqual([testTour])
  })

  it('has the «Помощь» step alone, and the card steps only when a task is open', () => {
    expect(testTour.steps(fakeTourContext()).map((s) => s.id)).toEqual(['help'])
    expect(testTour.steps(withTask).map((s) => s.id)).toEqual(['help', 'task-head', 'task-help'])
  })

  it('takes whichever of the desktop and phone «Помощь» is visible', async () => {
    const step = testTour.steps(fakeTourContext())[0]!
    expect(anchorNames(step)).toEqual(['nav.help', 'nav.help-button'])
    for (const visible of ['nav.help', 'nav.help-button']) {
      const env: AnchorEnv<string> = {
        find: (names) => names.find((n) => n === visible) ?? null,
        now: () => 0,
        sleep: async () => {},
      }
      const found = await resolveAnchor(anchorNames(step), env, new AbortController().signal)
      expect(found).toEqual({ kind: 'found', el: visible })
    }
  })

  it('runs from start to finish without a single request to the server', async () => {
    const steps = testTour.steps(withTask)
    const env: AnchorEnv<string> = { find: (names) => names[0] ?? null, now: () => 0, sleep: async () => {} }
    let state: TourState = reduce(IDLE, { type: 'start', total: steps.length })
    const seen: number[] = []
    while (state.status === 'preparing') {
      const found = await resolveAnchor(anchorNames(steps[state.index]!), env, new AbortController().signal)
      state = reduce(state, { type: 'resolved', index: state.index, framed: found.kind === 'found' })
      seen.push(state.status === 'showing' ? state.index : -1)
      state = reduce(state, { type: 'next' })
    }
    expect(seen).toEqual([0, 1, 2])
    expect(state).toEqual({ status: 'ended', reason: 'finished' })
    expect(request).not.toHaveBeenCalled()
  })

  it('the engine and the tours do not import the API or fetch anything', () => {
    const root = fileURLToPath(new URL('..', import.meta.url))
    const files = ['engine', 'tours'].flatMap((dir) =>
      readdirSync(join(root, dir))
        .filter((name) => /\.tsx?$/.test(name) && !name.includes('.test.'))
        .map((name) => join(root, dir, name)),
    )
    expect(files.length).toBeGreaterThan(5)
    for (const file of files) {
      const code = readFileSync(file, 'utf8')
      expect(code, file).not.toMatch(/from '[./]*\/api(\/|')/)
      expect(code, file).not.toMatch(/\bfetch\(|XMLHttpRequest|sendBeacon|WebSocket|EventSource/)
    }
  })
})
