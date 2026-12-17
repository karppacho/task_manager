// Real production App + auth API + service worker, on a private Postgres5433 database and Chrome profile.
// Run only after the coordinator grants the heavy slot and supplies a committed candidate SHA.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'
import { classifyAuthTimeouts } from './pwa-auth-timeouts.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const candidate = process.env.PWA_CANDIDATE_SHA
assert.match(candidate ?? '', /^[a-f\d]{40}$/i, 'Set PWA_CANDIDATE_SHA to the frozen committed candidate')
const applicationReference = process.env.PWA_APPLICATION_REFERENCE_SHA
if (applicationReference) assert.match(applicationReference, /^[a-f\d]{40}$/i)
const suite = process.env.PWA_SUITE ?? 'core'
assert.ok(['core', 'migration'].includes(suite))
const baselineSha = process.env.PWA_BASELINE_SHA
if (suite === 'migration') assert.match(baselineSha ?? '', /^[a-f0-9]{40}$/i, 'Set PWA_BASELINE_SHA')
const baselineRoot = resolve(process.env.PWA_BASELINE_ROOT ?? join(root, '../tm-finish-baseline'))
const webPort = Number(process.env.PWA_SERVER_PORT ?? 3503)
const debugPort = Number(process.env.PWA_CDP_PORT ?? 9352)
const chromePath = process.env.CHROME_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe'
assert.ok(existsSync(chromePath), 'Set CHROME_PATH to an installed Chrome')
const databaseUrl = process.env.TEST_DATABASE_URL ?? 'postgres://tasks:dev@127.0.0.1:5433/tasks'
const database = new URL(databaseUrl)
assert.equal(database.hostname, '127.0.0.1')
assert.equal(database.port, '5433')
assert.ok(webPort >= 3500 && webPort < 3600)
assert.ok(debugPort >= 9350 && debugPort < 9400)
const pause = (ms = 50) => new Promise((done) => setTimeout(done, ms))
async function until(read, label, timeout = 20_000, transientContext = /context.*(destroyed|not found)|Cannot find context/i) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    try { const value = await read(); if (value) return value } catch (error) {
      // Navigation replaces execution contexts; application/assertion errors are never retried away.
      if (!transientContext.test(error instanceof Error ? error.message : String(error))) throw error
    }
    await pause()
  }
  throw new Error(`Timed out: ${label}`)
}
function cli(executable, args, cwd = root, options = {}) {
  return new Promise((done, reject) => {
    const child = spawn(executable, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...options })
    let output = ''
    child.stdout?.on('data', (chunk) => { output += chunk })
    child.stderr?.on('data', (chunk) => { output += chunk })
    child.once('error', reject)
    child.once('exit', (code) => code === 0 ? done(output.trim()) : reject(new Error(`${args[0]} exit ${code}: ${output.slice(-4000)}`)))
  })
}

// The harness may add its own files/commits, but all application source must be the exact named candidate.
await cli('git', ['cat-file', '-e', `${candidate}^{commit}`])
await cli('git', ['diff', '--quiet', candidate, '--', 'apps/web/src', 'apps/web/public', 'apps/web/index.html', 'apps/web/vite.config.ts',
  'packages/shared', 'apps/server/src', ':(exclude)apps/server/src/test/browser-pwa-support.ts'])
if (applicationReference) await cli('git', ['diff', '--quiet', applicationReference, '--', '.',
  ':(exclude)apps/server/src/test/browser-pwa-support.ts', ':(exclude)apps/web/scripts/check-pwa-session.mjs',
  ':(exclude)apps/web/scripts/pwa-migration-cases.mjs', ':(exclude)apps/web/scripts/pwa-auth-timeouts.mjs',
  ':(exclude)apps/web/scripts/pwa-auth-timeouts.test.mjs'])
for (const port of [webPort, debugPort]) {
  await new Promise((done, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(port, '127.0.0.1', () => probe.close(done))
  })
}
const temporary = mkdtempSync(join(tmpdir(), 'task-manager-pwa-session-'))
const dist = join(temporary, 'web')
const baselineDist = join(temporary, 'baseline-web')
const servedDist = suite === 'migration' ? join(temporary, 'served-web') : dist
const profile = join(temporary, 'chrome')
const storage = join(temporary, 'files')
mkdirSync(storage)
let server
let chrome
let socket
let sequence = 0
let controlSequence = 0
const pending = new Map()
const controlPending = new Map()
const sessions = new Map()
const workerVersions = new Map()
const workerVersionSnapshots = new Map()
let workerVersionSequence = 0
const errors = []
const requests = new Map()
const networkFailures = []
const authTimeoutScopes = []
const fontRequests = []
const fontResponses = []
const resourceRequests = []
const cdpTrace = []
const lifecycleTrace = []
const defaultContexts = new Map()
const requestPauses = []
const phases = []
let phase = 'setup'
let intentionalOffline = false
const dialogs = []
const checks = []
let ready
let success = false
let serverClosed = false
let serverOutput = ''
const report = { candidate, suite, applicationReference, applicationSourceDiffExitCode: applicationReference ? 0 : undefined, webPort, debugPort, checks }
const safeUrl = (url) => {
  try { const parsed = new URL(url); return (parsed.origin + parsed.pathname).replace(/(\/api\/auth\/password\/|\/api\/invites\/|\/password\/|\/invite\/)[^/?]+/g, '$1[redacted]') } catch { return url }
}
function setPhase(label) { phase = label; phases.push({ label, timestamp: Date.now() }) }
function classifyExceptions() {
  const expected = []
  const unexpected = []
  const usedFailures = new Set()
  for (const [index, error] of errors.entries()) {
    const exactOfflineFetch = error.target === 'service_worker' && error.intentionalOffline === true &&
      error.description?.split('\n')[0] === 'TypeError: Failed to fetch' &&
      error.stack?.some((frame) => frame.function === 'network' && frame.source === `${ready.origin}/sw.js`)
    const failure = exactOfflineFetch && networkFailures.find((failed, failureIndex) => !usedFailures.has(failureIndex) &&
      failed.sessionId === error.sessionId && failed.phase === error.phase && failed.intentionalOffline &&
      failed.url.startsWith(ready.origin + '/api/') && failed.errorText.startsWith('net::ERR_') &&
      Math.abs(failed.wallTimestamp - error.timestamp) <= 1000)
    if (failure) {
      usedFailures.add(networkFailures.indexOf(failure))
      expected.push({ exceptionIndex: index, exception: error, correlatedFailure: failure })
    } else unexpected.push(error)
  }
  const auth = classifyAuthTimeouts(unexpected, authTimeoutScopes, networkFailures, ready?.origin)
  return { expected, expectedAuthTimeouts: auth.expected.map((entry) => ({ ...entry, exceptionIndex: errors.indexOf(entry.exception) })), unexpected: auth.unexpected }
}

function cdp(method, params = {}, sessionId) {
  const id = ++sequence
  const target = sessions.get(sessionId)
  const trace = { id, method, sessionId, target: target?.type ?? 'browser', targetId: target?.targetId,
    browserContextId: target?.browserContextId, executionContextId: defaultContexts.get(sessionId), phase, startedAt: Date.now() }
  cdpTrace.push(trace) // Method/target/timing only; never record command parameters or returned values.
  return new Promise((done, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      Object.assign(trace, { finishedAt: Date.now(), status: 'timeout', finishedExecutionContextId: defaultContexts.get(sessionId) })
      reject(new Error(`CDP timeout: ${method}; target=${trace.target}; session=${sessionId ?? 'browser'}; phase=${trace.phase}`))
    }, 15_000)
    pending.set(id, { done, reject, timer, trace })
    socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
  })
}
function control(method, extra = {}) {
  const id = ++controlSequence
  return new Promise((done, reject) => {
    const timer = setTimeout(() => { controlPending.delete(id); reject(new Error(`Server control timeout: ${method}`)) }, 20_000)
    controlPending.set(id, { done, reject, timer })
    server.send({ id, method, ...extra })
  })
}
async function evaluate(sessionId, expression) {
  const answer = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId)
  if (answer.exceptionDetails) throw new Error(answer.exceptionDetails.exception?.description ?? answer.exceptionDetails.text)
  return answer.result.value
}
async function pageState(sessionId) {
  const state = await evaluate(sessionId, `(async () => {
    const raw=localStorage.getItem('tm-session-state'); let state; try { state=JSON.parse(raw) } catch {}
    const cache=await caches.has('tm-api')?await caches.open('tm-api'):null, keys=cache?await cache.keys():[];
    const bodies=await Promise.all(keys.map(async k => {try {return await (await cache.match(k)).json()}catch{return null}}));
    const text=document.body.innerText;
    return {path:location.href, query:Object.fromEntries([...new URLSearchParams(location.search)].filter(([key])=>['s','tab','view','task','c'].includes(key))),
      screenHeading:document.querySelector('main h1')?.textContent?.trim(),
      controller:!!navigator.serviceWorker.controller, controllerChanges:window.__pwaControllerChanges??0,
      login:!!document.querySelector('input[autocomplete="username"]'), private:!!document.querySelector('.app'),
      a:text.includes('PWA_PRIVATE_E1'),b:text.includes('PWA_PRIVATE_E2'), offline:text.includes('Нет сети'),
      ended:state?.ended,epoch:state?.epoch,cacheKeys:keys.map(k=>new URL(k.url).pathname),
      socketCloses:window.__pwaSocketCloses??[],cachedIds:bodies.flatMap(body=>body?.me?.id?[body.me.id]:[]),
      cachedMarkers:bodies.flatMap(body=>(body?.tasks??[]).map(t=>t.title).filter(t=>t.startsWith('PWA_PRIVATE_')))};
  })()`)
  return { ...state, path: safeUrl(state.path) }
}
async function waitPage(sessionId, predicate, label, timeout) {
  return until(async () => { const state = await pageState(sessionId); return predicate(state) && state }, label, timeout)
}
async function click(sessionId, selector) {
  await cdp('Target.activateTarget', { targetId: sessions.get(sessionId).targetId })
  const point = await evaluate(sessionId, `(() => {const e=document.querySelector(${JSON.stringify(selector)}); if(!e)throw Error('Missing selector');
    e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;
    if(r.width<=0||r.height<=0||x<0||y<0||x>=innerWidth||y>=innerHeight||!e.contains(document.elementFromPoint(x,y)))
      throw Error('Click target hidden or covered: '+${JSON.stringify(selector)});
    return{x,y}})()`)
  await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point }, sessionId)
  await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point }, sessionId)
}
async function fill(sessionId, selector, text) {
  await evaluate(sessionId, `document.querySelector(${JSON.stringify(selector)}).focus()`)
  await cdp('Input.insertText', { text }, sessionId)
}
async function navigate(sessionId, url) {
  await cdp('Page.navigate', { url }, sessionId)
  await until(() => evaluate(sessionId, 'document.readyState === "complete"'), 'navigation loaded')
}
async function reload(sessionId) {
  const previous = await evaluate(sessionId, 'performance.timeOrigin')
  await cdp('Page.reload', {}, sessionId)
  await until(() => evaluate(sessionId, `performance.timeOrigin!==${previous} && document.readyState==='complete'`), 'new document completed after reload', 30_000)
}
async function newPage(url, browserContextId) {
  const { targetId } = await cdp('Target.createTarget', { url: 'about:blank', ...(browserContextId ? { browserContextId } : {}) })
  const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true })
  sessions.set(sessionId, { type: 'page', targetId, browserContextId, sockets: 0, statuses: [] })
  await cdp('Page.enable', {}, sessionId)
  await cdp('Page.setLifecycleEventsEnabled', { enabled: true }, sessionId)
  await cdp('Runtime.enable', {}, sessionId)
  await cdp('Network.enable', {}, sessionId)
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId)
  await cdp('ServiceWorker.enable', {}, sessionId)
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `window.__pwaControllerChanges=0;window.__pwaSocketCloses=[];
    window.__pwaFileAppends=[];const append=FormData.prototype.append;let originalFile;
    FormData.prototype.append=function(...args){const value=args[1];if(args[0]==='file'&&value instanceof File&&value.name==='pwa-lost-success.txt'){
      originalFile??=value;window.__pwaFileAppends.push({sameFile:originalFile===value,size:value.size});}return Reflect.apply(append,this,args);};
    navigator.serviceWorker?.addEventListener('controllerchange',()=>window.__pwaControllerChanges++);
    window.__pwaEndedMessages=[];navigator.serviceWorker?.addEventListener('message',event=>{if(event.data?.type==='TM_SESSION_ENDED')window.__pwaEndedMessages.push(event.data);});
    window.WebSocket=new Proxy(window.WebSocket,{construct(target,args){const socket=Reflect.construct(target,args);
      socket.addEventListener('close',event=>window.__pwaSocketCloses.push(event.code));return socket;}});` }, sessionId)
  await navigate(sessionId, url)
  return sessionId
}
async function networkOffline(value) {
  if (value) intentionalOffline = true
  await control('offline', { value })
  for (const [sessionId] of sessions) {
    try {
      await cdp('Network.emulateNetworkConditions', { offline: value, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }, sessionId)
    } catch (error) { if (sessions.has(sessionId)) throw error }
  }
  if (!value) intentionalOffline = false
}
const usedRecoveryCodes = new Map()
async function passwordStep(sessionId, who) {
  const credential = ready.credentials[who]
  await waitPage(sessionId, (state) => state.login, `${who} login form`)
  await fill(sessionId, 'input[autocomplete="username"]', credential.login)
  await fill(sessionId, 'input[autocomplete="current-password"]', credential.password)
  await click(sessionId, 'form button[type="submit"]')
  await until(() => evaluate(sessionId, '!!document.querySelector(".code-input")'), 'real auth challenge')
}
async function submitVerify(sessionId, who) {
  const credential = ready.credentials[who]
  await click(sessionId, '.form-links button:first-child')
  const used = usedRecoveryCodes.get(who) ?? 0
  usedRecoveryCodes.set(who, used + 1)
  await fill(sessionId, '.mono-input', credential.recoveryCodes[used])
  await click(sessionId, 'form button[type="submit"]')
}
async function login(sessionId, who) {
  await passwordStep(sessionId, who)
  await submitVerify(sessionId, who)
  return waitPage(sessionId, (state) => state.private && state[who === 'e1' ? 'a' : 'b'], `${who} authenticated private board`, 30_000)
}
async function assertCleared(pages, label) {
  for (const page of pages) {
    await waitPage(page, (state) => state.login && !state.private && !state.a && !state.b && state.ended && state.cacheKeys.length === 0, label)
  }
}
function record(label, evidence = {}) { checks.push({ label, ...evidence }); console.log(`PASS ${label}`) }

try {
  const vite = join(root, 'node_modules/vite/bin/vite.js')
  await cli(process.execPath, [vite, 'build', '--outDir', dist, '--emptyOutDir'], join(root, 'apps/web'))
  assert.ok(existsSync(join(dist, 'sw.js')), 'Production service worker was built')
  report.builds = [{ sha: candidate, swSha256: createHash('sha256').update(readFileSync(join(dist, 'sw.js'))).digest('hex') }]
  if (suite === 'migration') {
    assert.equal(await cli('git', ['rev-parse', 'HEAD'], baselineRoot), baselineSha)
    await cli('git', ['diff', '--quiet', baselineSha], baselineRoot)
    await cli(process.execPath, [join(baselineRoot, 'node_modules/vite/bin/vite.js'), 'build', '--outDir', baselineDist, '--emptyOutDir'], join(baselineRoot, 'apps/web'))
    report.builds.push({ sha: baselineSha, swSha256: createHash('sha256').update(readFileSync(join(baselineDist, 'sw.js'))).digest('hex') })
    assert.notEqual(report.builds[0].swSha256, report.builds[1].swSha256)
    cpSync(dist, servedDist, { recursive: true })
  }
  server = spawn(process.execPath, ['--import', 'tsx', join(root, 'apps/server/src/test/browser-pwa-support.ts')], {
    cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { ...process.env, TEST_DATABASE_URL: databaseUrl, PWA_SERVER_PORT: String(webPort), PWA_WEB_DIST: servedDist, PWA_FILE_STORAGE: storage,
      ...(suite === 'migration' ? { PWA_BASELINE_ARTIFACT: baselineDist, PWA_CANDIDATE_ARTIFACT: dist } : {}) },
  })
  server.stdout.on('data', (chunk) => { serverOutput += chunk })
  server.stderr.on('data', (chunk) => { serverOutput += chunk })
  server.on('message', (message) => {
    if (message.type === 'ready') ready = message
    const item = controlPending.get(message.id)
    if (item) { controlPending.delete(message.id); clearTimeout(item.timer); message.error ? item.reject(new Error(message.error)) : item.done(message.result) }
  })
  server.once('exit', () => { serverClosed = true })
  await until(() => { if (serverClosed) throw new Error(`Private server stopped: ${serverOutput.slice(-3000)}`); return ready }, 'private migrated database/server', 90_000)
  report.serverPid = ready.pid
  report.database = ready.database
  chrome = spawn(chromePath, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--no-proxy-server', `--user-data-dir=${profile}`, `--remote-debugging-port=${debugPort}`, '--remote-debugging-address=127.0.0.1', 'about:blank'],
  { windowsHide: true, stdio: 'ignore' })
  report.chromePid = chrome.pid
  const version = await until(async () => { try { return await (await fetch(`http://127.0.0.1:${debugPort}/json/version`)).json() } catch { return null } }, 'private Chrome')
  report.browser = version.Browser
  socket = new WebSocket(version.webSocketDebuggerUrl)
  socket.on('message', (bytes) => {
    const message = JSON.parse(bytes.toString())
    const item = pending.get(message.id)
    if (item) {
      pending.delete(message.id)
      clearTimeout(item.timer)
      Object.assign(item.trace, { finishedAt: Date.now(), status: message.error ? 'protocolError' : 'ok',
        finishedExecutionContextId: defaultContexts.get(message.sessionId),
        ...(message.error ? { errorCode: message.error.code, error: message.error.message } : {}) })
      message.error ? item.reject(new Error(message.error.message)) : item.done(message.result)
    }
    const eventTarget = sessions.get(message.sessionId)
    const eventMeta = { event: message.method, sessionId: message.sessionId, targetId: eventTarget?.targetId,
      browserContextId: eventTarget?.browserContextId, receivedAt: Date.now(), phase }
    if (message.method === 'Runtime.executionContextCreated') {
      const context = message.params.context
      if (context.auxData?.isDefault) defaultContexts.set(message.sessionId, context.id)
      lifecycleTrace.push({ ...eventMeta, executionContextId: context.id, uniqueId: context.uniqueId,
        isDefault: context.auxData?.isDefault, frameId: context.auxData?.frameId, origin: safeUrl(context.origin) })
    }
    if (message.method === 'Runtime.executionContextDestroyed') {
      lifecycleTrace.push({ ...eventMeta, executionContextId: message.params.executionContextId, uniqueId: message.params.executionContextUniqueId })
      if (defaultContexts.get(message.sessionId) === message.params.executionContextId) defaultContexts.delete(message.sessionId)
    }
    if (message.method === 'Runtime.executionContextsCleared') {
      lifecycleTrace.push({ ...eventMeta, executionContextId: defaultContexts.get(message.sessionId) })
      defaultContexts.delete(message.sessionId)
    }
    if (['Page.frameStartedLoading', 'Page.frameStoppedLoading', 'Page.lifecycleEvent'].includes(message.method)) {
      lifecycleTrace.push({ ...eventMeta, frameId: message.params.frameId, loaderId: message.params.loaderId,
        name: message.params.name, timestamp: message.params.timestamp })
    }
    if (message.method === 'Page.frameNavigated') {
      const frame = message.params.frame
      lifecycleTrace.push({ ...eventMeta, frameId: frame.id, parentId: frame.parentId, loaderId: frame.loaderId, url: safeUrl(frame.url) })
    }
    if (message.method === 'Runtime.exceptionThrown') {
      const detail = message.params.exceptionDetails
      let description = detail.exception?.description ?? detail.text
      for (const credential of Object.values(ready.credentials)) {
        for (const secret of [credential.password, ...credential.recoveryCodes]) description = description.replaceAll(secret, '[redacted]')
      }
      errors.push({ target: sessions.get(message.sessionId)?.type, text: detail.text, description, source: safeUrl(detail.url),
        targetId: sessions.get(message.sessionId)?.targetId, browserContextId: sessions.get(message.sessionId)?.browserContextId,
        sessionId: message.sessionId, timestamp: detail.timestamp ?? message.params.timestamp, receivedAt: Date.now(), phase, intentionalOffline,
        line: detail.lineNumber, column: detail.columnNumber,
        stack: detail.stackTrace?.callFrames.map((frame) => ({ function: frame.functionName, source: safeUrl(frame.url), line: frame.lineNumber, column: frame.columnNumber })) })
    }
    if (message.method === 'Network.requestWillBeSent' && message.params.request.url.startsWith(ready.origin + '/api/')) {
      requests.set(`${message.sessionId}:${message.params.requestId}`, { sessionId: message.sessionId, requestId: message.params.requestId,
        targetId: sessions.get(message.sessionId)?.targetId, browserContextId: sessions.get(message.sessionId)?.browserContextId,
        url: safeUrl(message.params.request.url), method: message.params.request.method,
        timestamp: message.params.timestamp, wallTime: message.params.wallTime })
    }
    if (message.method === 'Network.requestWillBeSent' && message.params.type === 'Font') {
      fontRequests.push({ sessionId: message.sessionId, url: safeUrl(message.params.request.url), timestamp: message.params.timestamp })
    }
    if (['Network.requestWillBeSent', 'Network.responseReceived'].includes(message.method) && ['Stylesheet', 'Font'].includes(message.params.type)) {
      resourceRequests.push({ event: message.method, type: message.params.type, sessionId: message.sessionId,
        browserContextId: sessions.get(message.sessionId)?.browserContextId,
        url: safeUrl((message.params.request ?? message.params.response).url), phase })
    }
    if (message.method === 'Network.loadingFailed') {
      const request = requests.get(`${message.sessionId}:${message.params.requestId}`)
      if (request) networkFailures.push({ ...request, timestamp: message.params.timestamp, errorText: message.params.errorText,
        wallTimestamp: (request.wallTime - request.timestamp + message.params.timestamp) * 1000,
        receivedAt: Date.now(), phase, intentionalOffline })
    }
    if (message.method === 'Network.webSocketCreated') { const page = sessions.get(message.sessionId); if (page) page.sockets++ }
    if (message.method === 'Network.responseReceived') {
      const page = sessions.get(message.sessionId)
      if (page && message.params.response.url.startsWith(ready.origin + '/api/')) page.statuses.push({ path: safeUrl(message.params.response.url).slice(ready.origin.length),
        status: message.params.response.status, requestId: message.params.requestId, receivedAt: Date.now(), phase })
      if (message.params.type === 'Font') fontResponses.push({ sessionId: message.sessionId, url: safeUrl(message.params.response.url),
        status: message.params.response.status, fromServiceWorker: message.params.response.fromServiceWorker === true, phase })
    }
    if (message.method === 'Fetch.requestPaused') requestPauses.push({ sessionId: message.sessionId, requestId: message.params.requestId,
      url: safeUrl(message.params.request.url), method: message.params.request.method })
    if (message.method === 'ServiceWorker.workerVersionUpdated') {
      for (const worker of message.params.versions) workerVersions.set(worker.versionId, worker)
      const sequence = ++workerVersionSequence
      if (!workerVersionSnapshots.has(message.sessionId)) workerVersionSnapshots.set(message.sessionId, new Map())
      for (const worker of message.params.versions) workerVersionSnapshots.get(message.sessionId).set(worker.versionId,
        { ...worker, observerSessionId: message.sessionId, observerTargetId: eventTarget?.targetId,
          browserContextId: eventTarget?.browserContextId, sequence, observedAt: eventMeta.receivedAt })
      lifecycleTrace.push({ ...eventMeta, sequence, versions: message.params.versions.map((worker) => ({ versionId: worker.versionId,
        status: worker.status, runningStatus: worker.runningStatus, scriptURL: safeUrl(worker.scriptURL),
        targetId: worker.targetId, controlledClients: worker.controlledClients })) })
    }
    if (message.method === 'Page.javascriptDialogOpening') {
      dialogs.push({ type: message.params.type, message: message.params.message })
      void cdp('Page.handleJavaScriptDialog', { accept: true }, message.sessionId).catch(() => {})
    }
    if (message.method === 'Target.attachedToTarget' && message.params.targetInfo.type === 'service_worker') {
      const sessionId = message.params.sessionId
      sessions.set(sessionId, { type: 'service_worker', targetId: message.params.targetInfo.targetId, browserContextId: message.params.targetInfo.browserContextId, sockets: 0, statuses: [] })
      void Promise.all([cdp('Runtime.enable', {}, sessionId), cdp('Network.enable', {}, sessionId)])
        .catch((error) => { if (sessions.has(sessionId)) errors.push({ target: 'service_worker', text: error.message }) })
    }
    if (message.method === 'Target.detachedFromTarget') sessions.delete(message.params.sessionId)
  })
  await new Promise((done, reject) => { socket.once('open', done); socket.once('error', reject) })
  await cdp('Target.setDiscoverTargets', { discover: true })
  await cdp('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true,
    filter: [{ type: 'service_worker', exclude: false }, { exclude: true }] })

  if (suite === 'migration') {
    const { runPwaMigrationCases } = await import('./pwa-migration-cases.mjs')
    await runPwaMigrationCases({ cdp, evaluate, until, click, fill, navigate, reload, newPage, pageState, waitPage,
      login, passwordStep, submitVerify, usedRecoveryCodes, control, ready, record, networkOffline, setPhase,
      sessions, workerVersions, workerVersionSnapshots, networkFailures, authTimeoutScopes, fontRequests, fontResponses, resourceRequests, requestPauses, temporary, root, report })
  } else {
  setPhase('first-install')
  const first = await newPage(ready.origin)
  await waitPage(first, (state) => state.login && state.controller && state.controllerChanges > 0, 'first install and controllerchange', 30_000)
  record('first install: production SW takes control and real login UI remains available')
  setPhase('login-two-tabs')
  const signedIn = await login(first, 'e1')
  assert.equal(signedIn.b, false)
  assert.equal(signedIn.ended, false)
  const second = await newPage(ready.origin)
  await waitPage(second, (state) => state.private && state.a && !state.b, 'same-identity second tab')
  await waitPage(first, (state) => state.cachedIds.includes(ready.credentials.e1.id) && state.cachedMarkers.includes('PWA_PRIVATE_E1'), 'real personal snapshots cached')
  record('real password/recovery-code verify, two tabs and personal snapshots', { tabs: 2 })

  setPhase('intentional-offline-snapshot')
  await networkOffline(true)
  await reload(first)
  await waitPage(first, (state) => state.private && state.a && !state.b && state.offline, 'offline snapshot before received revocation', 30_000)
  record('offline reload before received revocation reads the personal snapshot and warns')
  const before401 = await control('snapshot')
  await control('revokeHttp', { who: 'e1' })
  await networkOffline(false)
  setPhase('received-protected401')
  const status = await evaluate(first, 'fetch("/api/directory?browser401",{credentials:"same-origin"}).then(r=>r.status)')
  assert.equal(status, 401)
  await assertCleared([first, second], 'protected401 clears both tabs')
  const after401 = await control('snapshot')
  const protected401s = (snapshot) => Object.entries(snapshot.responses).filter(([key]) => key.endsWith(':401')).reduce((total, [, count]) => total + count, 0)
  assert.ok(protected401s(after401) > protected401s(before401), 'A real server401, not only the worker synthetic refusal, was received')
  const socketsAfter401 = [sessions.get(first).sockets, sessions.get(second).sockets]
  await pause(1500)
  assert.deepEqual([sessions.get(first).sockets, sessions.get(second).sockets], socketsAfter401)
  record('protected HTTP401 clears both tabs/cache; no reconnect in the 1.5s observation window')

  setPhase('intentional-offline-worker-restart')
  const worker = [...workerVersions.values()].find((entry) => entry.status === 'activated' && entry.scriptURL === `${ready.origin}/sw.js`)
  assert.ok(worker, 'Actual active worker version observed')
  await cdp('ServiceWorker.stopWorker', { versionId: worker.versionId }, first)
  await cdp('ServiceWorker.startWorker', { scopeURL: ready.origin + '/' }, first)
  await networkOffline(true)
  await reload(first)
  await assertCleared([first, second], 'worker restart and offline reload honor known-ended marker')
  record('worker stop/start preserves durable revocation on offline reload')
  await networkOffline(false)

  setPhase('administrator-disable-ws4401')
  await login(first, 'e1')
  await navigate(second, ready.origin)
  await waitPage(second, (state) => state.private && state.a, 'second tab restored after new confirmed login')
  const closed4401Before = await Promise.all([first, second].map(async (page) => (await pageState(page)).socketCloses.filter((code) => code === 4401).length))
  await control('disable', { who: 'e1' })
  await assertCleared([first, second], 'real admin disable WS4401 clears both tabs')
  for (const [index, page] of [first, second].entries()) {
    await waitPage(page, (state) => state.socketCloses.filter((code) => code === 4401).length > closed4401Before[index], 'Actual WebSocket receives4401 from disable')
  }
  record('real administrator disable closes WS with4401 and clears both tabs')

  setPhase('new-identity')
  await login(first, 'e2')
  await navigate(second, ready.origin)
  await waitPage(second, (state) => state.private && state.b && !state.a, 'new identity isolated in both tabs')
  await waitPage(first, (state) => !state.cachedMarkers.includes('PWA_PRIVATE_E1') && state.cachedIds.includes(ready.credentials.e2.id), 'old identity absent from API cache')
  record('confirmed new identity replaces revoked identity without its private snapshot')
  setPhase('lost-committed-upload201-gateway502')
  const uploadPath = join(temporary, 'pwa-lost-success.txt')
  writeFileSync(uploadPath, 'Synthetic browser attachment, no company data.\n')
  await navigate(first, `${ready.origin}/?task=${ready.taskIds.e2}`)
  await until(() => evaluate(first, '!!document.querySelector("dialog[open] .att input[type=file]")'), 'real task Attachments input')
  await control('loseUpload')
  await control('holdRetry', { value: true })
  const { root: documentRoot } = await cdp('DOM.getDocument', {}, first)
  const { nodeId } = await cdp('DOM.querySelector', { nodeId: documentRoot.nodeId, selector: 'dialog[open] .att input[type=file]' }, first)
  await cdp('DOM.setFileInputFiles', { nodeId, files: [uploadPath] }, first)
  await until(() => evaluate(first, '!!document.querySelector(".att-upload.is-failed .link-button")'), 'lost201 produces real Retry UI')
  const committed = await control('uploadSnapshot')
  assert.equal(committed.rows.length, 1)
  assert.equal(committed.attachmentAddedEvents, 1)
  assert.equal(committed.lostUpload.originalCommitted201, true)
  assert.equal(committed.lostUpload.injected502, true)
  assert.match(committed.lostUpload.uploadId, /^[a-f\d-]{36}$/i)
  await evaluate(first, 'void (window.__pwaRetryRow=document.querySelector(".att-upload"))')
  await click(first, '.att-upload.is-failed .link-button')
  await until(async () => (await control('uploadSnapshot')).requests.length === 2, 'real retry XHR reached the backend')
  assert.equal(await evaluate(first, 'window.__pwaRetryRow===document.querySelector(".att-upload")'), true)
  await control('holdRetry', { value: false })
  await until(() => evaluate(first, '!document.querySelector(".att-upload") && [...document.querySelectorAll(".att-body .att-name")].filter(e=>e.textContent==="pwa-lost-success.txt").length===1'), 'retry completes with one visible file')
  const retried = await control('uploadSnapshot')
  assert.equal(retried.requests.length, 2)
  assert.equal(retried.requests[0].uploadId, retried.requests[1].uploadId)
  assert.equal(retried.rows.length, 1)
  assert.equal(retried.rows[0].id, committed.rows[0].id)
  assert.equal(retried.attachmentAddedEvents, 1)
  const fileAppends = await evaluate(first, 'window.__pwaFileAppends')
  assert.equal(fileAppends.length, 2)
  assert.ok(fileAppends.every((entry) => entry.sameFile && entry.size > 0), 'Both real multipart XHRs use the same retained original File')
  await reload(first)
  await until(() => evaluate(first, '[...document.querySelectorAll(".att-body .att-name")].filter(e=>e.textContent==="pwa-lost-success.txt").length===1'), 'one file after a real reload')
  await click(first, '.panel-close')
  await until(() => evaluate(first, '!document.querySelector("dialog[open]")'), 'task closed before logout')
  record('F: committed201 lost as gateway502, real XHR Retry keeps UUID/row; one attachment/event after reload', {
    originalCommitted201: true, injected502: true, requestId: committed.lostUpload.requestId,
    retryRequestId: retried.requests[1].requestId, uploadId: committed.lostUpload.uploadId,
    sameFileRetained: true, backendRows: retried.rows.length, attachmentAddedEvents: retried.attachmentAddedEvents,
    boundary: 'Successful response replaced by a gateway502 after real commit; this browser case does not simulate a TCP disconnect',
  })
  setPhase('explicit-logout-hanging-server')
  await control('holdLogout', { value: true })
  const beforeLogout = Date.now()
  await click(first, '.sidebar-logout button:nth-child(2)')
  await assertCleared([first, second], 'explicit logout is immediate despite hanging remote request')
  assert.ok(Date.now() - beforeLogout < 2500, 'Local cleanup must precede the 3s remote timeout')
  await until(() => dialogs.some((entry) => entry.type === 'alert' && entry.message.includes('не подтверждено')), 'unconfirmed remote logout-all message', 7000)
  record('explicit logout-all closes locally before timeout and reports remote completion unconfirmed')
  await control('holdLogout', { value: false })
  setPhase('intentional-offline-after-logout')
  await networkOffline(true)
  await reload(first)
  await assertCleared([first, second], 'offline restart after explicit logout hides private data')
  record('offline reload after explicit logout shows login, no prior personal data')
  }
  const classified = classifyExceptions()
  report.expectedOfflineNetworkErrors = classified.expected
  report.expectedAuthTimeouts = classified.expectedAuthTimeouts
  report.unexpectedExceptions = classified.unexpected
  assert.deepEqual(classified.unexpected, [], 'No unexpected page/worker exceptions; raw exceptions are retained')
  success = true
} catch (error) {
  report.failure = error instanceof Error ? error.message : String(error)
  report.dialogs = dialogs
  // Only synthetic account names, lengths, error text and status/path; never passwords, codes, cookies or response bodies.
  report.failurePages = []
  if (socket?.readyState === WebSocket.OPEN) {
    for (const [sessionId, target] of sessions) if (target.type === 'page') {
      try {
        report.failurePages.push({ state: await pageState(sessionId), statuses: target.statuses.slice(-20),
          form: await evaluate(sessionId, `({username:document.querySelector('input[autocomplete="username"]')?.value,
            passwordLength:document.querySelector('input[autocomplete="current-password"]')?.value.length,
            submitDisabled:document.querySelector('form button[type="submit"]')?.disabled,
            errors:[...document.querySelectorAll('.error-note')].map(e=>e.textContent)})`) })
      } catch { report.failurePages.push({ unavailable: true }) }
    }
  }
  if (ready && server?.connected) { try { report.failureServer = await control('snapshot') } catch {} }
  throw error
} finally {
  if (socket?.readyState === WebSocket.OPEN) {
    try { await cdp('Browser.close') } catch {}
    socket.close()
  }
  chrome?.kill()
  if (server?.connected) {
    try { await control('close') } catch (error) { report.serverCleanupError = error instanceof Error ? error.message : String(error) }
  }
  if (server) {
    const stopped = await until(() => serverClosed, 'own server shutdown/database cleanup', 10_000).catch(() => false)
    if (!stopped) { report.serverCleanupError ??= 'Child did not confirm cleanup'; server.kill() }
  }
  report.uncaught = errors
  const classified = classifyExceptions()
  report.success = success && !report.serverCleanupError && classified.unexpected.length === 0
  report.expectedOfflineNetworkErrors = classified.expected
  report.expectedAuthTimeouts = classified.expectedAuthTimeouts
  report.unexpectedExceptions = classified.unexpected
  report.exceptionCounts = { raw: errors.length, expectedOffline: classified.expected.length, expectedAuthTimeouts: classified.expectedAuthTimeouts.length, unexpected: classified.unexpected.length }
  report.networkFailures = networkFailures
  report.authTimeoutScopes = authTimeoutScopes
  report.phases = phases
  report.fontRequests = fontRequests
  report.fontResponses = fontResponses
  report.resourceRequests = resourceRequests
  report.cdpTrace = cdpTrace
  report.lifecycleTrace = lifecycleTrace
  report.dialogs = dialogs
  report.nodePid = process.pid
  report.limitations = ['Desktop headless Chrome; no real phone/PWA installation or OS picker/push checks',
    'Recovery codes are real one-time auth API credentials seeded only in a disposable database',
    ...(suite === 'core' ? [
      'Bounded smoke; delayed-cookie, q upgrade and isolated XHR401 are separate migration checks',
      'First-install smoke waits for a controller before login; mid-auth controller claim is not covered',
      'Offline reload is proved for the reloaded tab; an existing second-tab WebSocket may remain connected',
    ] : [
      'Forced old-q/new-document mix uses CDP bypass before candidate JS; ordinary q upgrade uses its real update UI',
      'Late END is controlled redelivery of an actually observed message, separately labeled from real auth/header/body traffic',
      'Native Back/Forward uses real document checkpoints; section clicks replaceState by existing design',
      'Isolated XHR401 uses real File/XHR and server authorization after a CDP dispatch gate',
    ]), 'Reconnect deadline exhaustiveness remains unit/integration evidence']
  const reportPath = process.env.PWA_REPORT_PATH ?? join(root, 'apps/web/.tmp/finish-b-pwa-browser.json')
  assert.ok(temporary.startsWith(join(tmpdir(), 'task-manager-pwa-session-')))
  try { rmSync(temporary, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch { report.retainedTemporary = temporary }
  mkdirSync(dirname(reportPath), { recursive: true })
  writeFileSync(reportPath, JSON.stringify(report, null, 2))
  if (!report.success) process.exitCode = 1
  console.log(JSON.stringify({ ...report, reportPath }, null, 2))
}
