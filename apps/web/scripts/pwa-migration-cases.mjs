/** Extended real-browser cases, invoked by check-pwa-session.mjs with PWA_SUITE=migration. No production imports or mocks. */
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export async function runPwaMigrationCases(driver) {
  const { cdp, evaluate, until, click, fill, navigate, reload, newPage, pageState, waitPage, login, passwordStep,
    submitVerify, usedRecoveryCodes, control, ready, record, networkOffline, setPhase, sessions, workerVersions, workerVersionSnapshots,
    networkFailures, authTimeoutScopes, fontRequests, fontResponses, resourceRequests, requestPauses, temporary, root, report } = driver
  let gateSequence = 0
  const candidateContexts = new Set()
  report.migrationGates = []
  const cookie = async (page) => (await cdp('Network.getCookies', { urls: [ready.origin] }, page)).cookies.find((item) => item.name === 'tm_session')?.value
  const workerState = (page) => evaluate(page, `new Promise(resolve=>{const w=navigator.serviceWorker.controller;if(!w)return resolve(null);
    const channel=new MessageChannel(),timer=setTimeout(()=>{channel.port1.close();resolve(null)},1800);
    channel.port1.onmessage=e=>{clearTimeout(timer);channel.port1.close();resolve(e.data)};w.postMessage({type:'TM_SESSION_STATE'},[channel.port2]);})`)
  const activeController = (page) => until(async () => (await workerState(page))?.protocol === 1, 'compatible actual controller', 30_000)
  const gate = async (path, stage, method = 'POST') => {
    const gateId = `migration-${++gateSequence}`
    await control('gate', { gate: { gateId, path, stage, method } })
    return gateId
  }
  const entered = async (gateId) => {
    const state = await until(async () => { const value = await control('gateState', { gateId }); return value.entered && value }, `real gate ${gateId}`, 30_000)
    report.migrationGates.push(state)
    return state
  }
  const release = async (gateId) => {
    const state = await control('releaseGate', { gateId })
    const scope = authTimeoutScopes.find((value) => value.gateId === gateId)
    if (scope) scope.releasedAt = state.releasedAt
    return state
  }
  async function context(artifact, run) {
    await control('artifact', { artifact })
    const { browserContextId } = await cdp('Target.createBrowserContext', { disposeOnDetach: true })
    if (artifact === 'candidate') candidateContexts.add(browserContextId)
    const firstGate = gateSequence + 1
    try { await run(browserContextId) } catch (error) {
      report.migrationFailurePages = []
      for (const [sessionId, target] of sessions) if (target.type === 'page') {
        try { report.migrationFailurePages.push({ state: await pageState(sessionId), statuses: target.statuses.slice(-20),
          visibleErrors: await evaluate(sessionId, '[...document.querySelectorAll(".error-note")].map(e=>e.textContent)') }) }
        catch { report.migrationFailurePages.push({ unavailable: true }) }
      }
      throw error
    } finally {
      for (let index = firstGate; index <= gateSequence; index++) await release(`migration-${index}`)
      await cdp('Target.disposeBrowserContext', { browserContextId })
    }
  }
  async function candidatePage(id) {
    const page = await newPage(ready.origin, id)
    await activeController(page)
    await waitPage(page, (state) => state.login, 'candidate login')
    return page
  }
  const candidateEntry = /<script(?=[^>]*type="module")[^>]*src="([^"]+)"/.exec(readFileSync(join(temporary, 'web/index.html'), 'utf8'))?.[1]
  assert.ok(candidateEntry, 'Actual candidate entry script found in its own artifact')
  const evaluateSync = async (page, expression) => {
    const answer = await cdp('Runtime.evaluate', { expression, returnByValue: true }, page)
    if (answer.exceptionDetails) throw new Error(answer.exceptionDetails.exception?.description ?? answer.exceptionDetails.text)
    return answer.result.value
  }
  const updatedDocument = (page, previous) => until(() => evaluateSync(page, `(() => {
    const entry=document.querySelector('script[type="module"]')?.getAttribute('src');
    return performance.timeOrigin!==${previous} && document.readyState==='complete' && entry===${JSON.stringify(candidateEntry)} && window.TaskManagerStartup?.allowed===true
      ? {timeOrigin:performance.timeOrigin,entry,startupAllowed:true} : false;
  })()`), 'actual new candidate document after update', undefined, /^Execution context was destroyed(?:[.!]|$)/)

  setPhase('migration-q-real-upgrade')
  await context('baseline', async (id) => {
    const step = (name) => { report.upgradeStep = name; setPhase(`migration-q-real-upgrade:${name}`) }
    step('open-baseline-document')
    const page = await newPage(ready.origin, id)
    step('baseline-controller-and-login-ui')
    await waitPage(page, (state) => state.controller && state.login, 'q controller installed')
    step('baseline-real-login')
    await login(page, 'e1')
    step('open-general-chat')
    await click(page, '[data-help="nav.chat"]')
    step('wait-chat-composer')
    await until(() => evaluate(page, '!!document.querySelector(".chat-input")'), 'q chat composer')
    step('write-chat-draft')
    await fill(page, '.chat-input', 'K_UPDATE_DRAFT')
    const old = [...workerVersions.values()].filter((worker) => worker.status === 'activated' && worker.scriptURL === `${ready.origin}/sw.js`).at(-1)
    assert.ok(old)
    step('switch-owned-artifact')
    await control('artifact', { artifact: 'candidate' })
    step('registration-update')
    await evaluate(page, 'navigator.serviceWorker.getRegistration().then(reg=>reg.update()).then(()=>true)')
    step('wait-real-waiting-worker')
    await until(() => evaluate(page, 'navigator.serviceWorker.getRegistration().then(reg=>!!reg.waiting)'), 'real candidate waiting worker')
    step('wait-q-update-button')
    await until(() => evaluate(page, '!!document.querySelector(".pwa-update .btn-primary")'), 'q offers its actual update button')
    const previousDocument = await evaluateSync(page, 'performance.timeOrigin')
    step('click-q-update-button')
    await click(page, '.pwa-update .btn-primary')
    step('wait-new-candidate-document')
    const newDocument = await updatedDocument(page, previousDocument)
    step('wait-compatible-controller')
    await activeController(page)
    step('wait-private-candidate-screen')
    await waitPage(page, (state) => state.private, 'candidate private screen after actual update')
    step('verify-preserved-chat-draft')
    await until(() => evaluate(page, 'document.querySelector(".chat-input")?.value==="K_UPDATE_DRAFT"'), 'draft preserved across real q update')
    const next = await until(() => [...workerVersions.values()].find((worker) => worker.status === 'activated' && worker.scriptURL === `${ready.origin}/sw.js` && worker.versionId !== old.versionId), 'new worker version actually activated')
    record('K: real baseline→candidate waiting/update/controller replacement preserves chat draft', { oldVersion: old.versionId, newVersion: next.versionId,
      previousDocument, newDocument, artifacts: report.builds.map(({ sha, swSha256 }) => ({ sha, swSha256 })) })
  })

  setPhase('migration-forced-new-page-old-q-worker')
  await context('baseline', async (id) => {
    const page = await newPage(ready.origin, id)
    await waitPage(page, (state) => state.controller && state.login, 'q installed in mixed-version context')
    const { targetInfos } = await cdp('Target.getTargets')
    const qTargets = targetInfos.filter((target) => target.type === 'service_worker' && target.browserContextId === id && target.url === `${ready.origin}/sw.js`)
    report.controlledMixSetup = { browserContextId: id, pageTargetId: sessions.get(page).targetId,
      workerTargets: qTargets.map(({ targetId, browserContextId, url }) => ({ targetId, browserContextId, scriptURL: url })) }
    assert.equal(qTargets.length, 1, 'Exactly one actual q worker belongs to this private browser context')
    const qTarget = qTargets[0]
    const oldVersion = await until(() => [...workerVersions.values()].find((worker) => worker.status === 'activated' &&
      worker.scriptURL === qTarget.url && worker.targetId === qTarget.targetId && worker.controlledClients?.includes(sessions.get(page).targetId)), 'exact activated q version controls this page')
    const [qSession, qMetadata] = await until(() => [...sessions].find(([, target]) => target.type === 'service_worker' &&
      target.targetId === qTarget.targetId && target.browserContextId === id), 'exact q worker CDP session')
    assert.equal(await evaluate(qSession, 'self.location.href'), qTarget.url)
    await control('artifact', { artifact: 'candidate' })
    const entryGate = await gate(new URL(candidateEntry, ready.origin).pathname, 'headers', 'GET')
    await cdp('Network.setBypassServiceWorker', { bypass: true }, page)
    await cdp('Page.navigate', { url: ready.origin }, page)
    await entered(entryGate)
    await cdp('Network.setBypassServiceWorker', { bypass: false }, page)
    const beforeClaim = await evaluateSync(page, '!!navigator.serviceWorker.controller')
    assert.equal(beforeClaim, false, 'The bypassed new document starts uncontrolled')
    assert.equal(workerVersions.get(oldVersion.versionId)?.status, 'activated')
    await evaluate(qSession, 'self.clients.claim().then(()=>true)')
    await until(() => evaluateSync(page, `navigator.serviceWorker.controller?.scriptURL===${JSON.stringify(qTarget.url)}`), 'actual old q claims the still-gated new document')
    assert.equal(await workerState(page), null, 'Actual q has no compatible SESSION_STATE response before candidate entry executes')
    const oldWorker = { versionId: oldVersion.versionId, status: oldVersion.status, scriptURL: oldVersion.scriptURL,
      targetId: qTarget.targetId, browserContextId: qMetadata.browserContextId, beforeClaim, afterClaim: true }
    await release(entryGate)
    const blockedApp = await until(() => evaluateSync(page, `(() => {
      const message=document.querySelector('div.app-message > p')?.textContent;
      return document.readyState==='complete' && message==='Нет связи с сервером. Проверьте интернет — попробуем снова через несколько секунд.'
        && [...document.querySelectorAll('div.app-message button')].some(button=>button.textContent==='Повторить') && !document.querySelector('.app')
        ? {message,readyState:document.readyState,private:false} : false;
    })()`), 'actual failed LiveApp under incompatible q controller')
    assert.equal(await evaluateSync(page, `navigator.serviceWorker.controller?.state==='activated' && navigator.serviceWorker.controller.scriptURL===${JSON.stringify(qTarget.url)}`), true)
    assert.equal(await workerState(page), null, 'Failed candidate App still cannot trust q SESSION_STATE')
    report.controlledMixSetup.blockedApp = { ...blockedApp, nativeUpdatePosition: 'after-entry-release-and-failed-app' }
    await evaluate(qSession, 'self.registration.update().then(()=>true)')
    await until(() => evaluate(page, 'navigator.serviceWorker.getRegistration().then(reg=>reg.waiting?.state==="installed")'), 'actual candidate is waiting while failed App remains mounted')
    const waitingTargets = (await cdp('Target.getTargets')).targetInfos.filter((target) => target.type === 'service_worker' &&
      target.browserContextId === id && target.url === qTarget.url && target.targetId !== qTarget.targetId)
    assert.equal(waitingTargets.length, 1, 'Exactly one separate candidate worker is waiting in this context')
    const waitingVersion = await until(() => [...workerVersions.values()].find((worker) => worker.status === 'installed' &&
      worker.versionId !== oldVersion.versionId && worker.targetId === waitingTargets[0].targetId), 'exact candidate waiting version differs from q')
    assert.ok(workerVersions.get(oldVersion.versionId)?.controlledClients?.includes(sessions.get(page).targetId))
    assert.equal(workerVersions.get(oldVersion.versionId)?.status, 'activated')
    assert.equal(await evaluateSync(page, `navigator.serviceWorker.controller?.state==='activated' && navigator.serviceWorker.controller.scriptURL===${JSON.stringify(qTarget.url)}`), true)
    report.controlledMixSetup.waitingVersion = { versionId: waitingVersion.versionId, status: waitingVersion.status,
      targetId: waitingVersion.targetId, browserContextId: id, scriptURL: waitingVersion.scriptURL, updateForcedExplicitly: true }
    await until(() => evaluate(page, '!!navigator.serviceWorker.controller && !!document.querySelector(".pwa-update .btn-primary")'), 'App-level update visible under actual old q controller', 30_000)
    assert.equal((await pageState(page)).private, false)
    assert.equal(await workerState(page), null, 'q must not become a trusted SESSION_STATE source')
    const previousDocument = await evaluateSync(page, 'performance.timeOrigin')
    await click(page, '.pwa-update .btn-primary')
    const newDocument = await updatedDocument(page, previousDocument)
    await activeController(page)
    await waitPage(page, (state) => state.login && !state.private, 'mixed-version recovery completes safely')
    record('K: forced new document/real q controller shows App-level update and recovers without trusted q fallback', {
      previousDocument, newDocument, oldWorker, blockedApp: report.controlledMixSetup.blockedApp, waitingVersion: report.controlledMixSetup.waitingVersion,
      boundary: 'Deliberate CDP old-worker clients.claim before candidate entry, then explicit native registration.update after entry release and an observed failed LiveApp prepare the actual waiting update. This controlled mix is separate from the real q upgrade; auth/API/cookie/worker protocol are not substituted.',
    })
  })

  setPhase('migration-first-controller-mid-auth')
  await context('candidate', async (id) => {
    const swGate = await gate('/sw.js', 'headers', 'GET')
    const page = await newPage(ready.origin, id)
    await entered(swGate)
    await waitPage(page, (state) => state.login && !state.controller, 'real uncontrolled login UI')
    await passwordStep(page, 'e1')
    const verifyGate = await gate('/api/auth/verify', 'body')
    await submitVerify(page, 'e1')
    const stalled = await entered(verifyGate)
    await until(() => sessions.get(page).statuses.some((item) => item.path === '/api/auth/verify' && item.status === 200), 'real verify headers reached browser')
    const installedCookie = await cookie(page)
    assert.ok(installedCookie)
    await release(swGate)
    await waitPage(page, (state) => state.controller && state.controllerChanges > 0, 'controller claims while full auth body is pending')
    await release(verifyGate)
    await waitPage(page, (state) => state.private && state.a && !state.ended, 'fresh-controller trusted bootstrap accepts identity')
    assert.equal(await cookie(page), installedCookie)
    await activeController(page)
    record('K: uncontrolled real verify headers/cookie→first controller claim→full body/bootstrap succeeds', { requestId: stalled.requestId, headersCookieInstalled: true })
  })

  for (const stage of ['headers', 'body']) {
    setPhase(`migration-late-auth-${stage}`)
    await context('candidate', async (id) => {
      const first = await candidatePage(id)
      await passwordStep(first, 'e1')
      const workerTargets = (await cdp('Target.getTargets')).targetInfos.filter((target) => target.type === 'service_worker' &&
        target.browserContextId === id && target.url === `${ready.origin}/sw.js`)
      assert.equal(workerTargets.length, 1, 'One exact candidate SW owns the deliberate verify timeout')
      const workerTarget = workerTargets[0]
      await until(() => [...workerVersions.values()].find((worker) => worker.status === 'activated' && worker.targetId === workerTarget.targetId &&
        worker.controlledClients?.includes(sessions.get(first).targetId)), 'mapped verify worker controls this auth page')
      const [workerSessionId] = await until(() => [...sessions].find(([, target]) => target.type === 'service_worker' &&
        target.targetId === workerTarget.targetId && target.browserContextId === id), 'mapped verify worker session')
      const authGate = await gate('/api/auth/verify', stage)
      const failureStart = networkFailures.length
      const oldPhase = `migration-late-auth-${stage}`
      await submitVerify(first, 'e1')
      const held = await entered(authGate)
      assert.equal(held.status, 200)
      const scope = { phase: oldPhase, browserContextId: id, workerSessionId, workerTargetId: workerTarget.targetId,
        gateId: authGate, serverRequestId: held.requestId, stage, gateStatus: held.status,
        gatePath: held.path, gateMethod: 'POST', enteredAt: held.enteredAt }
      authTimeoutScopes.push(scope) // Register the real held200 scope before observing its abort or starting a new identity.
      if (stage === 'body') {
        // A controlled page only sees buffered headers later; Set-Cookie is applied by Chrome at the real network boundary.
        await until(() => cookie(first), 'real held-body headers installed the old cookie')
      }
      // The application's own bounded auth abort must occur; no arbitrary sleep releases an older exchange.
      const aborted = await until(() => networkFailures.slice(failureStart).find((failure) => failure.phase === oldPhase &&
        failure.sessionId === workerSessionId && failure.targetId === workerTarget.targetId && failure.browserContextId === id &&
        failure.method === 'POST' && failure.url === `${ready.origin}/api/auth/verify` && failure.errorText === 'net::ERR_ABORTED'), 'this old auth actually aborted by its own timeout', 15_000)
      scope.observedAbort = { requestId: aborted.requestId, startedAt: aborted.wallTime * 1000, abortedAt: aborted.wallTimestamp }
      const second = await candidatePage(id)
      await login(second, 'e2')
      const cookieB = await cookie(second)
      const before = await pageState(second)
      await release(authGate)
      await evaluate(second, 'fetch("/api/auth/me").then(r=>r.json()).then(v=>{window.__pwaFreshMe=v.me?.id;return true})')
      assert.equal(await evaluate(second, 'window.__pwaFreshMe'), ready.credentials.e2.id)
      assert.equal(await cookie(second), cookieB)
      const after = await pageState(second)
      assert.equal(after.epoch, before.epoch)
      assert.equal(after.private, true)
      assert.equal(after.a, false)
      record(`K: old auth held at ${stage}, real timeout/new B/released old response cannot overwrite cookie or identity`, { requestId: held.requestId, cookieUnchanged: true })
    })
  }

  setPhase('migration-old-json-logout-new-identity')
  await context('candidate', async (id) => {
    const page = await candidatePage(id)
    await login(page, 'e1')
    const oldEpoch = (await pageState(page)).epoch
    const oldResponse = await gate('/api/workspace', 'body', 'GET')
    await evaluate(page, `void (window.__pwaOldResponse=fetch('/api/workspace').then(async r=>({status:r.status,text:await r.text()})).catch(()=>({networkFailure:true})))`)
    const held = await entered(oldResponse)
    await click(page, '.sidebar-logout button:first-child')
    await waitPage(page, (state) => state.login && state.ended, 'real explicit logout while old snapshot body is pending')
    const oldMessage = await until(() => evaluate(page, `window.__pwaEndedMessages.find(message=>message.epoch===${JSON.stringify(oldEpoch)})`), 'observed actual old-epoch END message')
    await login(page, 'e2')
    const accepted = await pageState(page)
    await release(oldResponse)
    const old = await evaluate(page, 'window.__pwaOldResponse')
    assert.ok(old.networkFailure || (old.status === 401 && !old.text.includes('PWA_PRIVATE_E1')))
    // Deliberately re-deliver an observed old message; label it separately from the real response/cookie network race.
    await evaluate(page, `navigator.serviceWorker.dispatchEvent(new MessageEvent('message',{data:${JSON.stringify(oldMessage)}}));true`)
    await evaluate(page, `navigator.serviceWorker.controller.postMessage({type:'TM_SESSION_ENDED',epoch:${JSON.stringify(oldEpoch)},expired:true});true`)
    await activeController(page) // A real MessageChannel round trip follows the controlled old END in worker FIFO order.
    const after = await pageState(page)
    assert.equal(after.epoch, accepted.epoch)
    assert.equal(after.private, true)
    assert.equal(after.a, false)
    record('K: real old JSON body cannot repopulate A after logout/new B; controlled late END does not revoke B', { requestId: held.requestId,
      controlledMessageInjection: true, boundary: 'Late END is explicit controlled redelivery; response/cookie/logout use real application traffic.' })
  })

  setPhase('migration-explicit-logout-during-auth')
  await context('candidate', async (id) => {
    const first = await candidatePage(id)
    await login(first, 'e1')
    const link = await control('passwordLink', { who: 'e2' })
    assert.equal(typeof link.inviteUrl, 'string', 'Real password-link API returns InviteLinkResponse.inviteUrl')
    const second = await newPage(link.inviteUrl, id)
    await until(() => evaluate(second, 'document.querySelectorAll("input[autocomplete=new-password]").length===2'), 'actual password-link form')
    await fill(second, 'input[autocomplete="new-password"]:first-of-type', ready.credentials.e2.password)
    await evaluate(second, 'document.querySelectorAll("input[autocomplete=new-password]")[1].focus()')
    await cdp('Input.insertText', { text: ready.credentials.e2.password }, second)
    await click(second, '.form-links button')
    const used = usedRecoveryCodes.get('e2') ?? 0
    usedRecoveryCodes.set('e2', used + 1)
    await fill(second, '.mono-input', ready.credentials.e2.recoveryCodes[used])
    const authGate = await gate(new URL(link.inviteUrl).pathname.replace('/password/', '/api/auth/password/'), 'body')
    const previousCookie = await cookie(second)
    await click(second, 'form button[type="submit"]')
    const held = await entered(authGate)
    assert.equal(held.status, 200)
    await until(async () => { const current = await cookie(second); return current && current !== previousCookie }, 'real new-password Set-Cookie headers arrived')
    await click(first, '.sidebar-logout button:first-child')
    await waitPage(first, (state) => state.login && state.ended, 'explicit logout invalidates pending auth immediately')
    await release(authGate)
    await until(async () => (await pageState(second)).ended, 'second document honors explicit logout')
    assert.equal((await pageState(second)).private, false)
    assert.equal(await evaluate(second, 'document.body.innerText.includes("Пароль изменён")'), false)
    record('K: explicit logout while real new-password body is pending cannot be undone by its late success', { requestId: held.requestId })
  })

  setPhase('migration-isolated-xhr401')
  await context('candidate', async (id) => {
    const page = await candidatePage(id)
    await login(page, 'e1')
    await navigate(page, `${ready.origin}/?task=${ready.taskIds.e1}`)
    await until(() => evaluate(page, '!!document.querySelector(".att input[type=file]")'), 'actual task attachment input')
    const second = await newPage(ready.origin, id)
    await waitPage(second, (state) => state.private, 'second tab ready before isolated XHR401')
    const workerTargets = (await cdp('Target.getTargets')).targetInfos.filter((target) => target.type === 'service_worker' &&
      target.browserContextId === id && target.url === `${ready.origin}/sw.js`)
    assert.equal(workerTargets.length, 1, 'Exactly one candidate SW target belongs to this XHR context')
    const workerTarget = workerTargets[0]
    const currentUploadVersion = () => [...(workerVersionSnapshots.get(second)?.values() ?? [])].find((worker) => worker.status === 'activated' &&
      worker.observerSessionId === second && worker.observerTargetId === sessions.get(second).targetId && worker.browserContextId === id &&
      worker.targetId === workerTarget.targetId && worker.scriptURL === workerTarget.url && worker.controlledClients?.includes(sessions.get(page).targetId))
    await until(currentUploadVersion, 'latest second-observer candidate version controls the upload page')
    const [workerSession] = await until(() => [...sessions].find(([, target]) => target.type === 'service_worker' &&
      target.targetId === workerTarget.targetId && target.browserContextId === id), 'exact active candidate SW CDP session')
    assert.equal(await evaluate(workerSession, 'self.location.origin'), ready.origin)
    for (const target of [page, second]) {
      const state = await pageState(target)
      assert.ok(state.private && state.controller)
      assert.equal((await workerState(target))?.protocol, 1)
    }
    const activeVersion = currentUploadVersion()
    assert.ok(activeVersion, 'The latest observer snapshot still controls the page immediately before interception')
    report.xhr401Setup = { browserContextId: id, pageTargetId: sessions.get(page).targetId, workerTargetId: workerTarget.targetId,
      workerSession, versionId: activeVersion.versionId, scriptURL: activeVersion.scriptURL, protocol: 1,
      observerSessionId: activeVersion.observerSessionId, observerPageTargetId: activeVersion.observerTargetId,
      latestSequence: activeVersion.sequence, observedAt: activeVersion.observedAt, controlledClients: activeVersion.controlledClients }
    const uploadUrl = `${ready.origin}/api/tasks/${ready.taskIds.e1}/attachments`
    const pauseStart = requestPauses.length
    const statusStarts = new Map([page, second].map((target) => [target, sessions.get(target).statuses.length]))
    await cdp('Fetch.enable', { patterns: [{ urlPattern: uploadUrl, requestStage: 'Request' }] }, workerSession)
    const path = join(temporary, 'xhr401.txt')
    writeFileSync(path, 'Synthetic XHR401 fixture')
    const { root: doc } = await cdp('DOM.getDocument', {}, page)
    const { nodeId } = await cdp('DOM.querySelector', { nodeId: doc.nodeId, selector: '.att input[type=file]' }, page)
    await cdp('DOM.setFileInputFiles', { nodeId, files: [path] }, page)
    const held = await until(() => requestPauses.slice(pauseStart).find((request) => request.sessionId === workerSession && request.url === uploadUrl && request.method === 'POST'), 'actual XHR SW network leg paused before server dispatch')
    await control('revokeHttp', { who: 'e1' })
    await cdp('Fetch.continueRequest', { requestId: held.requestId }, workerSession)
    await until(() => sessions.get(page).statuses.some((entry) => entry.path === `/api/tasks/${ready.taskIds.e1}/attachments` && entry.status === 401), 'real attachment XHR401 received')
    await cdp('Fetch.disable', {}, workerSession)
    const received401 = [page, second].flatMap((target) => sessions.get(target).statuses.slice(statusStarts.get(target)).filter((entry) => entry.status === 401)).sort((a, b) => a.receivedAt - b.receivedAt)
    assert.equal(received401[0]?.path, new URL(uploadUrl).pathname, 'The upload XHR, rather than a background GET, observes the first protected401')
    for (const target of [page, second]) await waitPage(target, (state) => state.login && state.ended && !state.private && state.cacheKeys.length === 0, 'XHR401 closes both tabs/cache')
    record('K: isolated real task-upload XHR401 revokes both tabs', { browserInterceptionId: held.requestId, firstProtected401: received401[0],
      worker: report.xhr401Setup,
      boundary: 'CDP holds the actual SW network leg of the real Attachments XHR before server dispatch; only private fixture sessions are deleted after the pause, then the real server returns401 to the real XHR.' })
  })

  setPhase('migration-full-shell-and30')
  await context('candidate', async (id) => {
    const step = (name) => { report.fullShellStep = name; setPhase(`migration-full-shell-and30:${name}`) }
    step('login')
    const page = await candidatePage(id)
    await login(page, 'e2')
    for (const section of ['roadmap', 'rating', 'tasks', 'chats']) {
      step(`structure-before-${section}`)
      await click(page, '[data-help="nav.people"]')
      await click(page, '[data-help="nav.people-structure"]')
      await until(() => evaluate(page, 'new URLSearchParams(location.search).get("tab")==="structure"'), 'real structure URL')
      const structureAddress = await evaluate(page, 'location.href')
      // Sections replaceState by design. Use another real application document as the native Back/Forward checkpoint.
      const checkpoint = new URL(structureAddress)
      checkpoint.searchParams.set('view', checkpoint.searchParams.get('view') === 'list' ? 'board' : 'list')
      step(`checkpoint-before-${section}`)
      await navigate(page, checkpoint.href)
      await until(() => evaluate(page, '!!document.querySelector(".org-tree")'), 'structure document checkpoint loaded')
      step(`navigate-${section}`)
      await click(page, `[data-help="nav.${section}"]`)
      step(`clear-tab-${section}`)
      await until(() => evaluate(page, '!new URLSearchParams(location.search).has("tab")'), `AND30 ${section} clears structure tab`)
      const before = await evaluate(page, 'location.search')
      step(`reload-${section}`)
      await reload(page)
      await waitPage(page, (state) => state.private, 'real Shell reload')
      assert.equal(await evaluate(page, 'location.search'), before)
      step(`back-${section}`)
      await evaluate(page, 'history.back();true')
      await until(() => evaluate(page, `location.href===${JSON.stringify(structureAddress)} && !!document.querySelector('.org-tree')`), 'Back restores the real structure document')
      step(`forward-${section}`)
      await evaluate(page, 'history.forward();true')
      await until(() => evaluate(page, `location.search===${JSON.stringify(before)} && !new URLSearchParams(location.search).has('tab') && !!document.querySelector('.app')`), 'Forward restores the canonical section document')
    }
    step('structure-before-direct-chat')
    await click(page, '[data-help="nav.people"]')
    await click(page, '[data-help="nav.people-structure"]')
    await click(page, '.org-node') // The first row is the fixture owner, a colleague of e2.
    step('open-direct-chat')
    await until(() => evaluate(page, '!!document.querySelector(".card-write button:not(:disabled)")'), 'actual employee card Write action')
    await click(page, '.card-write button')
    step('clear-tab-direct-chat')
    await until(() => evaluate(page, `new URLSearchParams(location.search).get('s')==='chats' && !!new URLSearchParams(location.search).get('c') && !new URLSearchParams(location.search).has('tab') && !!document.querySelector('.chat-input')`), 'structure/card/direct chat clears tab after real layer history settles')
    const directAddress = await evaluate(page, 'location.search')
    step('reload-direct-chat')
    await reload(page)
    await until(() => evaluate(page, `location.search===${JSON.stringify(directAddress)} && !!document.querySelector('.chat-input')`), 'direct chat survives real reload without structure tab')
    record('K: full Shell AND30 structure→sections/direct chat and Back/Forward/reload keep URL coherent', {
      boundary: 'Native Back/Forward uses real document checkpoints; section clicks use replaceState, as specified. Direct chat uses the real employee card and layer history.',
    })

    setPhase('intentional-offline-fonts')
    await evaluate(page, `Promise.all(['16px Onest','600 20px Unbounded','600 14px "JetBrains Mono"'].map(font=>document.fonts.load(font,'Тест Font123 →'))).then(()=>true)`)
    const precached = await evaluate(page, `(async()=>{const names=await caches.keys(),fonts=[];for(const name of names)if(name.includes('precache')){const cache=await caches.open(name);for(const req of await cache.keys())if(req.url.endsWith('.woff2'))fonts.push({url:req.url,bytes:(await(await cache.match(req)).arrayBuffer()).byteLength})}return fonts})()`)
    assert.ok(precached.length >= 7)
    assert.ok(precached.every((font) => font.bytes > 0 && font.url.startsWith(ready.origin + '/')))
    assert.ok(fontRequests.length > 0)
    assert.ok(fontRequests.every((entry) => entry.url.startsWith(ready.origin + '/')))
    await cdp('Network.setCacheDisabled', { cacheDisabled: true }, page)
    await cdp('Network.clearBrowserCache', {}, page) // This Chrome/profile is owned by this harness only; SW CacheStorage stays intact.
    const responseStart = fontResponses.length
    await networkOffline(true)
    await reload(page)
    await waitPage(page, (state) => state.private && state.offline, 'real offline document renders')
    const fontCheck = await evaluate(page, `Promise.all(['16px Onest','600 20px Unbounded','600 14px "JetBrains Mono"'].map(font=>document.fonts.load(font,'Тест Font123 →'))).then(()=>Object.fromEntries(['16px Onest','600 20px Unbounded','600 14px "JetBrains Mono"'].map(font=>[font,document.fonts.check(font,'Тест Font123 →')])))`)
    assert.ok(Object.values(fontCheck).every(Boolean))
    const offlineFonts = fontResponses.slice(responseStart).filter((entry) => entry.sessionId === page)
    assert.ok(offlineFonts.length >= 7 && offlineFonts.every((entry) => entry.status === 200 && entry.fromServiceWorker), 'Cold HTTP-cache offline font responses come from the real SW')
    const screenshot = await cdp('Page.captureScreenshot', { format: 'png' }, page)
    mkdirSync(join(root, 'apps/web/.tmp'), { recursive: true })
    const screenshotPath = process.env.PWA_FONT_SCREENSHOT_PATH ?? join(root, 'apps/web/.tmp/pwa-offline-fonts.png')
    writeFileSync(screenshotPath, Buffer.from(screenshot.data, 'base64'))
    await networkOffline(false)
    const candidateResources = resourceRequests.filter((entry) => candidateContexts.has(entry.browserContextId))
    assert.ok(candidateResources.some((entry) => entry.type === 'Stylesheet') && candidateResources.some((entry) => entry.type === 'Font'))
    assert.ok(candidateResources.every((entry) => entry.url.startsWith(ready.origin + '/')), 'Every candidate Stylesheet/Font request and response stays on its own origin, including font CSS')
    record('K: actual local font requests/precache and offline document.fonts prove all three families', {
      precachedFonts: precached, fontCheck, offlineFonts, screenshotPath, candidateResources,
    })
  })
}
