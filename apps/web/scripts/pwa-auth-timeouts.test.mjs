import assert from 'node:assert/strict'
import test from 'node:test'
import { classifyAuthTimeouts } from './pwa-auth-timeouts.mjs'

const origin = 'http://127.0.0.1:3503'
function fixture(stage = 'headers') {
  const phase = `migration-late-auth-${stage}`
  const error = { target: 'service_worker', text: 'Uncaught (in promise)', description: 'AbortError: Aborted', source: `${origin}/sw.js`,
    line: 0, column: 0, intentionalOffline: false, timestamp: 18020, phase, browserContextId: 'context', targetId: 'worker', sessionId: 'session' }
  const failure = { requestId: 'network-request', sessionId: 'session', targetId: 'worker', browserContextId: 'context', phase,
    intentionalOffline: false, method: 'POST', url: `${origin}/api/auth/verify`, errorText: 'net::ERR_ABORTED', wallTime: 10, wallTimestamp: 18010 }
  const scope = { stage, phase, browserContextId: 'context', workerTargetId: 'worker', workerSessionId: 'session', gateId: 'gate',
    serverRequestId: 'server-request', gateStatus: 200, gatePath: '/api/auth/verify', gateMethod: 'POST', enteredAt: 10030, releasedAt: 19000,
    observedAbort: { requestId: 'network-request', startedAt: 10000, abortedAt: 18010 } }
  return { error, failure, scope }
}
for (const stage of ['headers', 'body']) test(`accepts only a registered held ${stage} verify deadline`, () => {
  const { error, failure, scope } = fixture(stage)
  const result = classifyAuthTimeouts([error], [scope], [failure], origin)
  assert.equal(result.expected.length, 1)
  assert.equal(result.expected[0].elapsedMs, 8010)
  assert.deepEqual(result.unexpected, [])
  assert.equal(result.expected[0].exception, error, 'Raw exception is preserved by reference')
})
const negativeCases = {
  'page exception': ({ error }) => { error.target = 'page' },
  'different error': ({ error }) => { error.description = 'TypeError: Failed to fetch' },
  'different text': ({ error }) => { error.text = 'Uncaught' },
  'application stack': ({ error }) => { error.stack = [{ function: 'auth' }] },
  'other source': ({ error }) => { error.source = `${origin}/other.js` },
  'other line': ({ error }) => { error.line = 1 },
  'other column': ({ error }) => { error.column = 1 },
  'offline phase': ({ error }) => { error.intentionalOffline = true },
  'wrong phase': ({ error }) => { error.phase = 'other' },
  'wrong context': ({ error }) => { error.browserContextId = 'other' },
  'wrong target': ({ error }) => { error.targetId = 'other' },
  'wrong session': ({ error }) => { error.sessionId = 'other' },
  'missing gate': ({ scope }) => { delete scope.gateId },
  'no server request': ({ scope }) => { delete scope.serverRequestId },
  'no observed abort': ({ scope }) => { delete scope.observedAbort },
  'gate non200': ({ scope }) => { scope.gateStatus = 503 },
  'wrong gate path': ({ scope }) => { scope.gatePath = '/api/workspace' },
  'wrong gate method': ({ scope }) => { scope.gateMethod = 'GET' },
  'unsupported stage': ({ scope }) => { scope.stage = 'request' },
  'already released': ({ scope }) => { scope.releasedAt = 18000 },
  'not yet held': ({ scope }) => { scope.enteredAt = 18030 },
  'unknown release': ({ scope }) => { delete scope.releasedAt },
  'unobserved request id': ({ failure }) => { failure.requestId = 'other' },
  'other network context': ({ failure }) => { failure.browserContextId = 'other' },
  'other network target': ({ failure }) => { failure.targetId = 'other' },
  'other network session': ({ failure }) => { failure.sessionId = 'other' },
  'other network phase': ({ failure }) => { failure.phase = 'other' },
  'other network error': ({ failure }) => { failure.errorText = 'net::ERR_FAILED' },
  'other network URL': ({ failure }) => { failure.url = `${origin}/api/auth/login` },
  'other network method': ({ failure }) => { failure.method = 'GET' },
  'too early abort': ({ failure, scope }) => { failure.wallTimestamp = 17899; scope.observedAbort.abortedAt = 17899 },
  'too late abort': ({ failure, scope }) => { failure.wallTimestamp = 20001; scope.observedAbort.abortedAt = 20001; scope.releasedAt = 21000 },
  'far exception': ({ error }) => { error.timestamp = 18261 },
  'unobserved abort time': ({ scope }) => { scope.observedAbort.abortedAt++ },
  'unobserved start time': ({ scope }) => { scope.observedAbort.startedAt++ },
}
for (const [label, change] of Object.entries(negativeCases)) test(`rejects ${label}`, () => {
  const sample = fixture()
  change(sample)
  const result = classifyAuthTimeouts([sample.error], [sample.scope], [sample.failure], origin)
  assert.equal(result.expected.length, 0)
  assert.deepEqual(result.unexpected, [sample.error])
})
test('consumes a scope and network request only once, even if records are duplicated', () => {
  const { error, scope, failure } = fixture()
  const result = classifyAuthTimeouts([error, { ...error }], [scope, { ...scope }], [failure, { ...failure }], origin)
  assert.equal(result.expected.length, 1)
  assert.equal(result.unexpected.length, 1)
})
test('requires actual matching evidence, rather than error text alone', () => {
  const { error, scope, failure } = fixture()
  for (const [scopes, failures] of [[[], [failure]], [[scope], []]]) {
    assert.deepEqual(classifyAuthTimeouts([error], scopes, failures, origin).unexpected, [error])
  }
})
