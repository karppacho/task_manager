// Real App smoke for permanent removal, on the private harness origin/profile only.
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import WebSocket from 'ws'

async function connect(url, onEvent = () => {}) {
  const socket = new WebSocket(url), pending = new Map()
  let sequence = 0
  socket.on('message', (bytes) => {
    const event = JSON.parse(bytes.toString()), request = pending.get(event.id)
    if (request) { pending.delete(event.id); clearTimeout(request.timer); event.error ? request.reject(Error(event.error.message)) : request.resolve(event.result) }
    else if (event.method) onEvent(event)
  })
  socket.on('close', () => { for (const request of pending.values()) { clearTimeout(request.timer); request.reject(Error('Own CDP socket closed')) }; pending.clear() })
  await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++sequence, timer = setTimeout(() => { pending.delete(id); reject(Error(`Own CDP timeout:${method}`)) }, 20000)
    pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
  })
  const evaluate = async (expression) => {
    const value = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (value.exceptionDetails) throw Error('Secondary page evaluation failed')
    return value.result.value
  }
  return { send, evaluate, close: () => socket.close() }
}

export async function verifyRemovalSmoke(h) {
  const { origin, audit, report, credentials, ready, send, evaluate, navigate, capture, click, clickIn, until, delay } = h
  const owner = credentials.users.o, employee = credentials.users.e1
  const api = async (method, path, body) => {
    const response = await fetch(origin + '/api' + path, { method, headers: { Cookie: 'tm_session=' + owner.sessionToken, Origin: origin, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) })
    assert.ok(response.ok, `Private fixture API:${method} ${path}:${response.status}`)
    return response.status === 204 ? null : response.json()
  }
  const make = (title, extra = {}) => api('POST', '/tasks', { title, responsibleId: employee.id, dueDate: '2026-12-20', ...extra })
  const drop = async (id) => { const preview = await api('POST', `/tasks/${id}/removal-preview`); return api('DELETE', `/tasks/${id}`, { previewToken: preview.previewToken }) }
  const parent = await make('Удаление завершённой задачи — реальная проверка')
  const child = await make('Завершённая подзадача того же постановщика', { parentId: parent.id })
  await api('POST', `/tasks/${child.id}/transition`, { to: 'done' })
  await api('POST', `/tasks/${parent.id}/transition`, { to: 'done' })
  const open = await make('Удаление задачи с открытым черновиком')
  const browserVersion = await (await fetch(`http://127.0.0.1:${h.cdpPort}/json/version`)).json()
  let held, workerSession, second, context
  const frames = [], networkRequests = [], workerRequests = new Map(), workerFailures = []
  let closedSockets = 0
  const browser = await connect(browserVersion.webSocketDebuggerUrl, (event) => {
    if (event.sessionId === workerSession) {
      if (event.method === 'Network.requestWillBeSent') workerRequests.set(event.params.requestId, new URL(event.params.request.url).pathname)
      if (event.method === 'Network.loadingFailed') workerFailures.push({ path: workerRequests.get(event.params.requestId), error: event.params.errorText })
    }
    if (event.method !== 'Fetch.requestPaused') return
    if (workerSession && event.sessionId === workerSession && !held) held = event.params
    else void browser.send('Fetch.continueResponse', { requestId: event.params.requestId }, event.sessionId)
  })
  try {
    context = (await browser.send('Target.createBrowserContext')).browserContextId
    const target = await browser.send('Target.createTarget', { url: 'about:blank', browserContextId: context })
    const page = await until(async () => (await (await fetch(`http://127.0.0.1:${h.cdpPort}/json/list`)).json()).find((item) => item.id === target.targetId), 'Own secondary target missing')
    second = await connect(page.webSocketDebuggerUrl, (event) => {
      if (event.method === 'Runtime.exceptionThrown') report.runtimeErrorsSecondary = [...(report.runtimeErrorsSecondary ?? []), event.params.exceptionDetails.text]
      if (event.method === 'Network.webSocketClosed') closedSockets++
      if (event.method === 'Network.webSocketFrameReceived') { try { frames.push(JSON.parse(event.params.response.payloadData)) } catch {} }
      if (event.method === 'Network.requestWillBeSent' && event.params.request.url.startsWith(origin + '/api/')) networkRequests.push({ method: event.params.request.method, path: new URL(event.params.request.url).pathname })
    })
    await second.send('Page.enable'); await second.send('Runtime.enable'); await second.send('Network.enable')
    await second.send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.__ownSockets=[];const NativeWebSocket=window.WebSocket;window.WebSocket=class extends NativeWebSocket{constructor(...args){super(...args);window.__ownSockets.push(this)}};' })
    await second.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false })
    const secondClick = async (selector) => assert.ok(await second.evaluate(`(() => {const item=document.querySelector(${JSON.stringify(selector)});if(!item)return false;item.click();return true})()`), `Secondary control:${selector}`)
    const secondFill = async (selector, value) => {
      assert.ok(await second.evaluate(`(() => {const input=document.querySelector(${JSON.stringify(selector)});if(!input)return false;input.focus();input.select();return true})()`), `Secondary input:${selector}`)
      await second.send('Input.insertText', { text: value })
    }
    const secondNavigate = async (path) => {
      await second.send('Page.navigate', { url: origin + path })
      await until(() => second.evaluate('!!document.querySelector(".sidebar")'), 'Secondary real App missing')
      await delay(350)
    }
    const secondCapture = async (name) => {
      const shot = await second.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
      const path = join(audit, 'screenshots', h.capturePrefix + name + '.png'); writeFileSync(path, Buffer.from(shot.data, 'base64'))
      report.captures.push({ name, path, context: 'employee-private', viewport: await second.evaluate('({width:innerWidth,height:innerHeight,bodyWidth:document.body.scrollWidth})') })
    }
    await second.send('Page.navigate', { url: origin })
    await until(() => second.evaluate('!!navigator.serviceWorker.controller && !!document.querySelector(\'input[autocomplete="username"]\')'), 'Secondary SW/login missing')
    await secondFill('input[autocomplete="username"]', employee.login)
    await secondFill('input[autocomplete="current-password"]', employee.password)
    await secondClick('form button[type="submit"]')
    await until(() => second.evaluate('!!document.querySelector(".code-input")'), 'Secondary 2FA challenge missing')
    await secondClick('.form-links button:first-child'); await secondFill('.mono-input', employee.recoveryCodes[0]); await secondClick('form button[type="submit"]')
    await until(() => second.evaluate('!!document.querySelector(".sidebar")'), 'Secondary real UI login failed')
    report.checks.push('Two isolated browser contexts: real password/recovery-code UI sign-in as author and responsible')

    await secondNavigate('/?task=' + parent.id)
    await until(() => second.evaluate(`document.querySelector('[data-help="task.title"]')?.textContent.includes(${JSON.stringify(parent.title)}) || document.body.innerText.includes(${JSON.stringify(parent.title)})`), 'Secondary done task not open')
    assert.equal(await second.evaluate('!!document.querySelector(".task-menu")'), false, 'Responsible must not receive permanent removal menu')
    const epochBefore = await second.evaluate('JSON.parse(localStorage.getItem("tm-session-state")).epoch')
    const sw = (await browser.send('Target.getTargets')).targetInfos.find((item) => item.type === 'service_worker' && item.browserContextId === context && item.url.startsWith(origin))
    assert.ok(sw, 'Secondary real SW target missing')
    workerSession = (await browser.send('Target.attachToTarget', { targetId: sw.targetId, flatten: true })).sessionId
    await browser.send('Network.enable', {}, workerSession)
    await browser.send('Fetch.enable', { patterns: [{ urlPattern: origin + '/api/workspace', requestStage: 'Response' }] }, workerSession)
    await second.evaluate('window.__lateSnapshot=fetch("/api/workspace").then(async response=>({status:response.status,body:await response.json()}));true')
    await until(() => held, 'Real SW workspace response was not intercepted')
    const original = await browser.send('Fetch.getResponseBody', { requestId: held.requestId }, workerSession)
    assert.ok((original.base64Encoded ? Buffer.from(original.body, 'base64').toString() : original.body).includes(parent.id), 'Held SW response must contain the soon-to-be-deleted task')

    await navigate('/?task=' + parent.id)
    await until(() => evaluate('!!document.querySelector(".task-menu")'), 'Author done-task menu missing')
    await click('.task-menu summary'); await click('.task-menu-items button')
    await until(() => evaluate('document.querySelectorAll(".removal-composition li").length===2'), 'Exact done descendants not shown')
    await capture('stage4-desktop-removal-confirm')
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
    await capture('stage4-mobile-removal-confirm')
    assert.equal(await evaluate('document.body.scrollWidth<=innerWidth'), true)
    await clickIn('dialog[aria-label="Удалить задачу навсегда?"]', 'Удалить навсегда')
    await until(() => second.evaluate(`!document.body.innerText.includes(${JSON.stringify(parent.title)}) && !new URLSearchParams(location.search).get('task')`), 'Other real client kept the deleted done task open')
    await browser.send('Fetch.continueResponse', { requestId: held.requestId }, workerSession)
    await browser.send('Fetch.disable', {}, workerSession)
    const late = await second.evaluate('window.__lateSnapshot')
    assert.equal(late.status, 409, 'Same-epoch held snapshot must be rejected')
    assert.equal(await second.evaluate('JSON.parse(localStorage.getItem("tm-session-state")).epoch'), epochBefore)
    await until(async () => !(await second.evaluate('caches.open("tm-api").then(c=>c.match("/api/workspace")).then(r=>r?r.text():"")')).includes(parent.id), 'Deleted task survived real SW cache purge')
    await secondCapture('stage4-live-removal-other-context')
    report.checks.push('Done author menu + exact closed child confirmation; real same-epoch SW late response409, other live card closes, no reopen')

    for (const section of ['rating', 'pulse']) {
      const hidden = await make('Скрытая от ответственного задача для ' + section, { responsibleId: credentials.users.e3.id })
      await api('POST', `/tasks/${hidden.id}/transition`, { to: 'done' })
      await secondNavigate('/?s=' + section)
      await until(() => second.evaluate(`document.querySelector(${JSON.stringify(section === 'rating' ? '.rating-list' : '.pulse-table')})!==null`), 'Analytics page not loaded:' + section)
      const before = networkRequests.filter((item) => item.path === '/api/' + section).length
      const visibility = await second.evaluate(`fetch('/api/tasks/${hidden.id}').then(response=>response.status)`)
      assert.equal(visibility, 404, 'Analytics observer must be a real non-viewer of the removed task')
      const frameStart = frames.length
      await drop(hidden.id)
      await until(() => networkRequests.filter((item) => item.path === '/api/' + section).length > before, 'Open nonviewer analytics did not refetch:' + section)
      assert.ok(frames.slice(frameStart).some((event) => event.type === 'data.changed'))
      assert.ok(!frames.slice(frameStart).some((event) => event.taskId === hidden.id), 'Nonviewer received a private task ID')
      await secondCapture('stage4-live-nonviewer-' + section)
    }
    report.checks.push('Already open Rating and Pulse refetch on payload-free data.changed for a real non-viewer, without task IDs')

    // A mounted composer cannot recreate the draft cleared by the permanent event.
    await secondNavigate('/?task=' + open.id)
    await until(() => second.evaluate('!!document.querySelector(".chat-composer textarea")'), 'Mounted task composer missing')
    await secondFill('.chat-composer textarea', 'Черновик, который исчезнет вместе с задачей')
    await until(() => second.evaluate(`!!localStorage.getItem('tm:draft:chat:${employee.id}:${open.id}')`), 'Task chat draft was not saved')
    await drop(open.id)
    await until(() => second.evaluate(`!localStorage.getItem('tm:draft:chat:${employee.id}:${open.id}') && !new URLSearchParams(location.search).get('task')`), 'Mounted composer recreated a removed draft')
    report.checks.push('A real mounted chat composer loses its draft and closes after another context removes the task')

    // Old archive extras must disappear even when their permanent event was missed offline.
    await secondNavigate('/?task=' + ready.removalArchiveId)
    await until(() => second.evaluate('document.body.innerText.includes("Архивная задача для проверки удаления offline")'), 'Archived task did not load through by-ids')
    await second.evaluate(`localStorage.setItem('tm:draft:subtask:${employee.id}:${ready.removalArchiveId}',JSON.stringify({title:'Офлайн черновик старой задачи'}))`)
    await second.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 })
    await browser.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 }, workerSession)
    const closedBefore = closedSockets
    await second.evaluate('window.__ownSockets.forEach(socket=>socket.close(1000,"own offline simulation"));true')
    await until(() => closedSockets > closedBefore, 'Own client socket was not actually closed offline')
    const missedStart = frames.length
    await drop(ready.removalArchiveId)
    await delay(300)
    assert.equal(frames.slice(missedStart).filter((event) => event.type === 'task.removed' && event.taskId === ready.removalArchiveId).length, 0, 'Deletion event was received; this would not prove missed-event recovery')
    await second.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 })
    await browser.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }, workerSession)
    await second.evaluate('window.dispatchEvent(new Event("online"));true')
    await until(() => second.evaluate(`!document.body.innerText.includes('Архивная задача для проверки удаления offline') && !localStorage.getItem('tm:draft:subtask:${employee.id}:${ready.removalArchiveId}')`), 'Reconnect kept an old extra or its offline draft')
    report.checks.push('Reconnect after missed deletion revalidates old archive extras and saved subtask drafts')

    // The real App bootstraps from BOTH snapshots after a same-session deletion.
    await until(() => second.evaluate('caches.open("tm-api").then(async c=>Boolean(await c.match("/api/workspace"))&&Boolean(await c.match("/api/auth/me")))'), 'Fresh workspace and retained identity cache missing')
    await second.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 })
    await browser.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 }, workerSession)
    await second.evaluate('window.__ownSockets.forEach(socket=>socket.close(1000,"own offline reload"));true')
    await second.send('Page.reload', { ignoreCache: false })
    await until(() => second.evaluate('!!document.querySelector(".sidebar")'), 'Full offline reload lost authenticated App')
    assert.equal(await second.evaluate('!!document.querySelector(\'input[autocomplete="username"]\')'), false)
    assert.equal(await second.evaluate(`document.body.innerText.includes(${JSON.stringify(parent.title)})`), false)
    await until(() => second.evaluate('!!document.querySelector(".pwa-offline")'), 'Actual offline banner missing after reload')
    const cachedResponses = await second.evaluate('Promise.all(["/api/workspace","/api/auth/me"].map(async path=>{const response=await fetch(path);return{path,status:response.status,cached:response.headers.get("x-tm-cached-at")}}))')
    assert.ok(cachedResponses.every((response) => response.status === 200 && response.cached), 'Offline App bootstrap did not use cached identity and workspace')
    await until(() => ['/api/workspace', '/api/auth/me'].every((path) => workerFailures.some((failure) => failure.path === path)), 'Real worker network failure was not observed for both bootstrap snapshots')
    report.offlineProof = { cachedResponses, workerFailures, missedRemovalFrames: 0, closedSockets }
    await secondCapture('stage4-offline-full-reload')
    report.checks.push('Actual full offline page reload retains authenticated App and excludes removed task content')
    await second.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 })
    await browser.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }, workerSession)
    assert.deepEqual(report.runtimeErrorsSecondary ?? [], [])
    report.removal = { completedParent: parent.id, completedChild: child.id, archiveTask: ready.removalArchiveId, sameEpochPreserved: true, lateSnapshotStatus: late.status, twoContexts: true, offlineFullReload: true }
  } catch (error) {
    if (second) {
      try {
        await second.evaluate('document.querySelectorAll("input,textarea").forEach(input=>{input.value=""});true')
        report.safeSecondaryScreenText = await second.evaluate('document.body.innerText.slice(0,6000)')
        const screenshot = await second.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
        const path = join(audit, 'screenshots', h.capturePrefix + 'stage4-secondary-failed.png')
        writeFileSync(path, Buffer.from(screenshot.data, 'base64')); report.captures.push({ name: 'stage4-secondary-failed', path })
      } catch { report.secondaryDiagnosticsFailed = true }
    }
    throw error
  } finally {
    if (held && workerSession) await browser.send('Fetch.continueResponse', { requestId: held.requestId }, workerSession).catch(() => {})
    second?.close()
    if (context) await browser.send('Target.disposeBrowserContext', { browserContextId: context }).catch(() => {})
    browser.close()
  }
}
