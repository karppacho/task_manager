import { describe, expect, it } from 'vitest'
import { mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { makePlan, digest, BASELINE_SHA } from '../finish-load/contract'
import { coverage, makeObserverPlan, TRUSTED_DIGESTS, validateObserverPlan, CANDIDATE_SHA, RESOURCE_ID } from './contract'
import { CAPS, ENDPOINTS, ServerObservations } from './trace'
import type { ClientTrace } from './client'
import { claimLocks } from './locks'

const nonce = 'a'.repeat(32)
function plan() {
  const original = makePlan({ runId: 'review_demo', resourceId: RESOURCE_ID, now: new Date('2025-01-01T00:00:00.000Z'), harness: { root: 'old', sha: 'a'.repeat(40) }, baseline: { root: 'baseline', sha: BASELINE_SHA }, candidate: { root: 'candidate', sha: CANDIDATE_SHA }, out: 'old' })
  return makeObserverPlan({ original, harness: { root: 'observer', sha: 'b'.repeat(40) }, out: 'new', nonce, trusted: TRUSTED_DIGESTS.map((sha256, n) => ({ file: path.resolve(`old${n}/manifest.json`), sha256 })) })
}
function captured() {
  const obs = new ServerObservations(nonce, () => 1)
  const clients: ClientTrace[] = []
  for (const [phase, count] of [['warm', 25], ['measure', 21]] as const) for (const login of ['owner', 'emp001']) for (const endpoint of ENDPOINTS.slice(0, 3)) for (let n = 0; n < count; n++) {
    const id = `${nonce}:${phase}:${clients.length + 1}`
    clients.push({ id, phase, endpoint, login, enqueue: 0, socket: 1, writeFinish: 2, headers: 3, bodyEnd: 4, nativeReplyResolved: 5, gateStart: 6, gateEnd: 7, complete: 8, originalReplyMs: 4, status: 200, bytes: 20 })
    obs.add({ id, phase, endpoint, raw: 0, afterAuthAndEarlyHooks: 2, preHandler: 3, preSerialization: 4, onSend: 5, finish: 6, status: 200, queries: [{ category: 'auth', start: 0, end: 1, failed: false, rowCount: 1 }], acquires: [{ start: 0, end: 0.5, failed: false }] })
  }
  return { clients, server: { ...obs.report(), metrics: { overflow: false } } }
}
describe('fixed diagnostic contract and negative coverage', () => {
  it('allows exactly four20k phases, one attempt, same original resources; altered source/policy/profile/nonce cannot pass review', () => {
    const p = plan(); const raw = JSON.stringify(p)
    expect(p.trials.map((x) => x.id)).toEqual(['20k-baseline-full', '20k-baseline-measure', '20k-candidate-full', '20k-candidate-measure'])
    expect(() => validateObserverPlan(p, raw, digest(raw))).not.toThrow()
    for (const mutate of [(x: any) => x.policy.cpuLimit = 50, (x: any) => x.diagnostic.attemptsPerProfile = 2, (x: any) => x.trials.push(x.trials[0]), (x: any) => x.candidate.sha = 'c'.repeat(40), (x: any) => x.diagnostic.nonce = 'SECRET']) {
      const changed = structuredClone(p); mutate(changed); const text = JSON.stringify(changed)
      expect(() => validateObserverPlan(changed, text, digest(text))).toThrow()
    }
    expect(() => validateObserverPlan(p, raw, '0'.repeat(64))).toThrow()
  })
  it('requires exact client/server matches, auth/query coverage, all role/endpoint samples, and finite complete timelines', () => {
    const trial = plan().trials.find((x) => x.kind === 'measure')!
    const { clients, server } = captured()
    expect(coverage(trial, clients, server, [])).toEqual([])
    server.requests.pop(); expect(coverage(trial, clients, server, [])).toContain('missing-or-duplicate-match')
    const next = captured(); next.server.requests[0]!.queries = []
    expect(coverage(trial, next.clients, next.server, [])).toContain('missing-http-auth-query')
    delete next.clients[2]!.bodyEnd
    expect(coverage(trial, next.clients, next.server, [])).toContain('client-timeline')
    expect(coverage(trial, [], { ...next.server, requests: [] }, [])).toContain('warm-coverage')
    expect(coverage(trial, clients, server, ['unsupported-query-shape'], true)).toContain('metrics-overflow')
  })
  it('fails bounded-buffer overflow without storing the rejected request', () => {
    const obs = new ServerObservations(nonce)
    const row = { id: 'SECRET overflow', phase: 'warm' as const, endpoint: 'GET /api/workspace' as const, raw: 0, queries: [], acquires: [] }
    obs.requests.length = CAPS.requests
    expect(obs.add(row)).toBe(false); expect(obs.failures.has('request-cap')).toBe(true)
    expect(JSON.stringify(obs.report())).not.toContain('SECRET')
  })
  it('claims five locks with partial-acquisition cleanup; foreign bytes are preserved', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'finish-observer-lock-test-'))
    const files = Array.from({ length: 5 }, (_, n) => path.join(dir, `lock${n}`))
    try {
      await writeFile(files[3]!, 'foreign', { flag: 'wx' })
      await expect(claimLocks(files, 'own')).rejects.toThrow()
      for (const file of files.slice(0, 3)) await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readFile(files[3]!, 'utf8')).toBe('foreign')
      await rm(files[3]!); const release = await claimLocks(files, 'own')
      await writeFile(files[2]!, 'changed')
      await expect(release()).rejects.toThrow('cleanup failed')
      expect(await readFile(files[2]!, 'utf8')).toBe('changed')
      for (const file of [files[0]!, files[1]!, files[3]!, files[4]!]) await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      // Delete only the five exact fixture files; never recursively traverse a computed temporary path.
      for (const file of files) await rm(file, { force: true })
      await rmdir(dir)
    }
  })
})
