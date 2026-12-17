// Chrome may report a rejected native respondWith derivative for a deliberately aborted auth exchange.
// This recognizes only the two registered, held, real verify deadline injections; all raw errors remain reportable.
export function classifyAuthTimeouts(errors, scopes, failures, origin) {
  const expected = []
  const unexpected = []
  const usedScopes = new Set()
  const usedRequests = new Set()
  const finite = (value) => typeof value === 'number' && Number.isFinite(value)
  for (const [exceptionIndex, exception] of errors.entries()) {
    let matched
    if (exception.target === 'service_worker' && exception.text === 'Uncaught (in promise)' &&
        exception.description === 'AbortError: Aborted' && exception.source === `${origin}/sw.js` &&
        exception.line === 0 && exception.column === 0 && exception.intentionalOffline === false && finite(exception.timestamp) &&
        (exception.stack === undefined || (Array.isArray(exception.stack) && exception.stack.length === 0))) {
      for (const scope of scopes) {
        const scopeKey = `${scope.browserContextId}:${scope.gateId}:${scope.serverRequestId}`
        if (usedScopes.has(scopeKey) || !['headers', 'body'].includes(scope.stage) ||
            scope.phase !== `migration-late-auth-${scope.stage}` || exception.phase !== scope.phase ||
            !scope.browserContextId || !scope.workerTargetId || !scope.workerSessionId || !scope.gateId || !scope.serverRequestId ||
            scope.gateStatus !== 200 || scope.gatePath !== '/api/auth/verify' || scope.gateMethod !== 'POST' ||
            exception.browserContextId !== scope.browserContextId || exception.targetId !== scope.workerTargetId || exception.sessionId !== scope.workerSessionId ||
            !finite(scope.enteredAt) || !finite(scope.releasedAt) || scope.enteredAt > exception.timestamp || exception.timestamp > scope.releasedAt ||
            !scope.observedAbort) continue
        for (const failure of failures) {
          const requestKey = `${failure.sessionId}:${failure.requestId}`
          const startedAt = failure.wallTime * 1000
          const elapsed = failure.wallTimestamp - startedAt
          if (usedRequests.has(requestKey) || failure.requestId !== scope.observedAbort.requestId ||
              failure.sessionId !== scope.workerSessionId || failure.targetId !== scope.workerTargetId || failure.browserContextId !== scope.browserContextId ||
              failure.phase !== scope.phase || failure.intentionalOffline !== false || failure.method !== 'POST' ||
              failure.url !== `${origin}/api/auth/verify` || failure.errorText !== 'net::ERR_ABORTED' ||
              !finite(failure.wallTime) || !finite(failure.wallTimestamp) || elapsed < 7900 || elapsed > 10000 ||
              scope.observedAbort.startedAt !== startedAt || scope.observedAbort.abortedAt !== failure.wallTimestamp ||
              startedAt > scope.enteredAt || scope.enteredAt > failure.wallTimestamp || failure.wallTimestamp > scope.releasedAt ||
              Math.abs(exception.timestamp - failure.wallTimestamp) > 250) continue
          usedScopes.add(scopeKey)
          usedRequests.add(requestKey)
          matched = { exceptionIndex, exception, scope, correlatedFailure: failure, elapsedMs: elapsed }
          break
        }
        if (matched) break
      }
    }
    if (matched) expected.push(matched)
    else unexpected.push(exception)
  }
  return { expected, unexpected }
}
