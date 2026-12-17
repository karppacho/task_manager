// Baseline capture of the real App/API/SW, using only a private server, DB and Chrome profile.
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'
import { verifyRemovalSmoke } from './company-structure-removal-smoke.mjs'
import { verifyScrollSmoke } from './company-structure-scroll-smoke.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const audit = process.env.COMPANY_AUDIT_DIR
const removalStage = process.env.COMPANY_CHECK_STAGE === '4'
const scrollStage = process.env.COMPANY_CHECK_STAGE === '5'
const stage = scrollStage ? '5' : removalStage ? '4' : '3'
const capturePrefix = removalStage || scrollStage ? `${Date.now()}-` : ''
assert.ok(audit && isAbsolute(audit), 'Set absolute COMPANY_AUDIT_DIR outside the candidate repository')
assert.match(basename(audit), /^company-structure-[a-z\d-]+$/i)
const origin = 'http://127.0.0.1:3550'
const cdpPort = Number(process.env.COMPANY_CDP_PORT ?? 9550)
assert.equal(cdpPort, 9550, 'Use the agreed CDP port9550')
assert.ok(existsSync(join(audit, 'web/index.html')), 'Build the candidate into COMPANY_AUDIT_DIR/web first')
const chromePath = process.env.CHROME_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe'
assert.ok(existsSync(chromePath))
const databaseUrl = process.env.TEST_DATABASE_URL ?? 'postgres://tasks:dev@127.0.0.1:5433/tasks'
assert.equal(new URL(databaseUrl).hostname, '127.0.0.1')
assert.equal(new URL(databaseUrl).port, '5433')
for (const port of [3550, cdpPort]) await new Promise((done, reject) => {
  const probe = createServer()
  probe.once('error', reject)
  probe.listen(port, '127.0.0.1', () => probe.close(done))
})
mkdirSync(join(audit, 'screenshots'), { recursive: true })
const profile = mkdtempSync(join(tmpdir(), 'task-manager-company-structure-'))
const runtimeEnv = Object.fromEntries(['PATH', 'Path', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']
  .filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]]))
let server, chrome, socket, ready
let sequence = 0
const pending = new Map()
const runtimeErrors = []
const responses = []
const requests = []
const report = { head: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
  origin, cdpPort, profile, captures: [], checks: [], websockets: [] }
const delay = (ms = 100) => new Promise((done) => setTimeout(done, ms))
async function waitExit(child, label, timeout = 15_000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  await new Promise((done, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} did not exit; own PID:${child.pid}`)), timeout)
    child.once('exit', () => { clearTimeout(timer); done() })
  })
}
async function isPortFree(port) {
  return new Promise((done) => {
    const probe = createServer()
    probe.once('error', () => done(false))
    probe.listen(port, '127.0.0.1', () => probe.close(() => done(true)))
  })
}
async function until(read, label, timeout = 30_000) {
  const end = Date.now() + timeout
  while (Date.now() < end) { const value = await read(); if (value) return value; await delay() }
  throw new Error(label)
}
function send(method, params = {}) {
  const id = ++sequence
  return new Promise((done, reject) => {
    const timeout = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)) }, 20_000)
    pending.set(id, { done: (value) => { clearTimeout(timeout); done(value) }, reject: (error) => { clearTimeout(timeout); reject(error) } })
    socket.send(JSON.stringify({ id, method, params }))
  })
}
async function evaluate(expression) {
  const value = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (value.exceptionDetails) throw new Error('Page evaluation failed')
  return value.result.value
}
async function navigate(path = '/') {
  await send('Page.navigate', { url: origin + path })
  await until(() => evaluate('document.readyState === "complete" && !!document.querySelector(".sidebar")'), 'Real App did not mount')
  await evaluate('document.fonts.ready.then(() => true)')
  await until(()=>evaluate('!document.body.innerText.includes("Нет связи с сервером")'),'Real App live channel did not become connected')
  await delay(300)
}
async function clickText(text) {
  const clicked = await evaluate(`(() => { const el=[...document.querySelectorAll('button,a')].find(e=>e.textContent.trim()===${JSON.stringify(text)}); if(!el)return false; el.click();return true })()`)
  assert.ok(clicked, `Missing existing control: ${text}`)
  await delay(500)
}
async function click(selector) {
  assert.ok(await evaluate(`(() => { const el=document.querySelector(${JSON.stringify(selector)});if(!el)return false;el.click();return true })()`), `Missing UI control:${selector}`)
}
async function trustedClick(selector) {
  const point=await evaluate(`(() => {const element=document.querySelector(${JSON.stringify(selector)});if(!element)return null;element.scrollIntoView({block:'center'});const box=element.getBoundingClientRect();return {x:box.left+box.width/2,y:box.top+box.height/2}})()`)
  assert.ok(point,`Missing trusted-click target:${selector}`)
  await send('Input.dispatchMouseEvent',{type:'mousePressed',...point,button:'left',clickCount:1})
  await send('Input.dispatchMouseEvent',{type:'mouseReleased',...point,button:'left',clickCount:1})
  await delay(250)
}
async function check(selector, checked = true) {
  assert.ok(await evaluate(`(() => {const input=document.querySelector(${JSON.stringify(selector)});if(!input)return false;if(input.checked!==${JSON.stringify(checked)})input.click();return true})()`),`Missing checkbox:${selector}`)
  await delay(150)
}
async function fill(selector, value) {
  assert.ok(await evaluate(`(() => { const el=document.querySelector(${JSON.stringify(selector)});if(!el)return false;el.focus();el.select();return true })()`), `Missing UI input:${selector}`)
  await send('Input.insertText', { text: value })
}
async function capture(name) {
  const online=await evaluate('!document.body.innerText.includes("Нет связи с сервером")')
  if (!name.includes('failed')) assert.equal(online,true,'Online proof still shows a stale/offline banner')
  const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
  const path = join(audit, 'screenshots', capturePrefix + name + '.png')
  writeFileSync(path, Buffer.from(shot.data, 'base64'))
  report.captures.push({ name, path, online, viewport: await evaluate('({width:innerWidth,height:innerHeight,bodyWidth:document.body.scrollWidth})') })
}

async function choose(selector, value) {
  assert.ok(await evaluate(`(() => {const el=document.querySelector(${JSON.stringify(selector)});if(!el)return false;el.value=${JSON.stringify(value)};el.dispatchEvent(new Event('change',{bubbles:true}));return true})()`), `Missing select:${selector}`)
  await delay(150)
}
async function clickIn(selector, text) {
  assert.ok(await evaluate(`(() => {const root=document.querySelector(${JSON.stringify(selector)});const button=[...(root?.querySelectorAll('button')??[])].find(item=>item.textContent.trim()===${JSON.stringify(text)});if(!button)return false;button.click();return true})()`), `Missing ${selector}: ${text}`)
  await delay(200)
}
async function delayPreview(part) {
  await evaluate(`(() => {const fetchBefore=window.fetch.bind(window);const held={part:${JSON.stringify(part)},waiting:false};window.__previewDelay=held;window.fetch=async(...args)=>{const response=await fetchBefore(...args);if(String(args[0]).includes(held.part)){held.waiting=true;await new Promise(resolve=>window.__releasePreview=resolve)}return response};})()`)
}

async function fieldSelect(label, value, root = 'body') {
  assert.ok(await evaluate(`(() => {const field=[...document.querySelector(${JSON.stringify(root)}).querySelectorAll('label.field')].find(item=>item.querySelector('.field-label')?.textContent===${JSON.stringify(label)});const input=field?.querySelector('select');if(!input)return false;input.value=${JSON.stringify(value)};input.dispatchEvent(new Event('change',{bubbles:true}));return true})()`), `Missing field:${label}`)
  await delay(200)
}
async function openAdminUnit(name, control) {
  await evaluate(`(() => {const row=[...document.querySelectorAll('.admin-row')].find(row=>row.querySelector('.admin-row-name')?.textContent===${JSON.stringify(name)});[...row.querySelectorAll('button')].find(button=>button.textContent===${JSON.stringify(control)}).click()})()`)
  await delay(250)
}
async function getWorkspace() { return evaluate('fetch("/api/workspace").then(r=>r.json())') }
async function verifySuccessfulWrites(credentials) {
  await navigate('/?s=people')
  assert.ok(await evaluate(`(() => {const row=[...document.querySelectorAll('.people-row')].find(item=>item.querySelector('.user-row-name')?.textContent.includes('Кирилл Макетов'));if(!row)return false;row.click();return true})()`))
  await until(() => evaluate('!!document.querySelector(".card-facts")'), 'Employee card did not load')
  const state = await getWorkspace()
  const projectB = state.divisions.find(item=>item.name==='Проект Бета').id
  const framesBefore=report.websockets.reduce((sum,item)=>sum+(item.frames??0),0)
  const external = await fetch(origin+'/api/users/'+credentials.users.e1.id, { method:'PATCH', headers:{Cookie:'tm_session='+credentials.users.o.sessionToken,'Content-Type':'application/json',Origin:origin}, body:JSON.stringify({divisionScope:'selected',divisionIds:[projectB]}) })
  assert.equal(external.status,200)
  await until(() => evaluate(`(() => {const fact=[...document.querySelectorAll('.card-fact')].find(item=>item.querySelector('dt')?.textContent==='Подразделения');return fact?.querySelector('dd')?.textContent.includes('Проект Бета')})()`), 'Open employee card did not refresh membership from another real session',5000)
  assert.ok(report.websockets.reduce((sum,item)=>sum+(item.frames??0),0)>framesBefore,'External directory mutation did not arrive over the real live channel')
  await capture('stage3-live-card-membership')
  await evaluate(`(() => {const fact=[...document.querySelectorAll('.card-fact')].find(item=>item.querySelector('dt')?.textContent==='Подразделения');fact.querySelector('button').click()})()`)
  await fieldSelect('Подразделения','all','dialog[open]')
  await clickIn('dialog[open] .card-inline-form','Сохранить')
  await until(async()=> (await getWorkspace()).users.find(item=>item.id===credentials.users.e1.id).divisionScope==='all', 'Membership form did not save')
  await capture('stage3-employee-membership-saved')
  report.checks.push('Employee membership: live external-session refresh, then successful UI save to all')

  await navigate('/?s=admin')
  await clickText('Структура компании')
  await clickIn('.admin [aria-label="Структура компании"]','Офисы')
  const officeName=await evaluate('document.querySelector(".admin-list .admin-row-name").textContent')
  const officeBefore=(await getWorkspace()).offices.find(item=>item.name===officeName)
  await evaluate(`document.querySelector('.admin-list .admin-row button').click()`)
  await delay(200)
  await fill('dialog[open] .form input[maxlength="300"]','ул. Примерная, д.1 · тестовый вход')
  await clickIn('dialog[open]','Сохранить')
  await until(async()=> (await getWorkspace()).offices.some(item=>item.address==='ул. Примерная, д.1 · тестовый вход'), 'Office metadata form did not save')
  await until(()=>evaluate('!document.querySelector("dialog[open]")'),'Office editor did not close after save')
  assert.deepEqual((await getWorkspace()).offices.find(item=>item.id===officeBefore.id).divisionIds,officeBefore.divisionIds,'Office address edit changed division links')
  report.checks.push('Office metadata saved through real UI; shared physical office and links retained')

  await clickIn('.admin [aria-label="Структура компании"]','Отделы')
  await openAdminUnit('Маркетинг','Охват отдела')
  await fieldSelect('Охват отдела','selected','dialog[open]')
  await check('dialog[open] .structure-choice-list input[type="checkbox"]')
  await clickIn('dialog[open]','Предварительный просмотр')
  await until(()=>evaluate('document.querySelector("dialog[open]")?.innerText.includes("Расхождения")'), 'Scope preview not rendered')
  await capture('stage3-scope-preview-discrepancies')
  await clickIn('dialog[open]','Подтвердить охват отдела')
  await until(async()=> (await getWorkspace()).units.find(item=>item.name==='Маркетинг').divisionScope==='selected', 'Scope confirm did not save')
  await until(()=>evaluate('!document.querySelector("dialog[open]")'),'Scope editor did not close after confirm')
  await openAdminUnit('ИТ','Руководитель')
  await fill('dialog[open] .picker-input','Иван Макетов')
  await click('dialog[open] .picker-option')
  await clickIn('dialog[open]','Предварительный просмотр')
  await until(()=>evaluate('document.querySelector("dialog[open]")?.innerText.includes("Будет изменено")'), 'Heads preview not rendered')
  await capture('stage3-heads-preview')
  await clickIn('dialog[open]','Подтвердить назначения и переводы')
  await until(async()=> (await getWorkspace()).units.find(item=>item.name==='ИТ').headUserId===credentials.users.m2.id, 'Heads UI confirm did not save')
  await until(()=>evaluate('!document.querySelector("dialog[open]")'),'Heads editor did not close after confirm')
  report.checks.push('Department scope discrepancy preview/confirm and replacement of IT head saved through real UI')
}

async function verifyStructureUI() {
  const before = await evaluate('fetch("/api/admin/journal").then(r=>r.json()).then(value=>value.items.map(item=>item.id))')
  await clickIn('.admin [aria-label="Структура компании"]', 'Отделы')
  await evaluate(`(() => {const row=[...document.querySelectorAll('.admin-row')].find(row=>row.querySelector('.admin-row-name')?.textContent==='Маркетинг');[...row.querySelectorAll('button')].find(button=>button.textContent==='Охват отдела').click()})()`)
  await delay(250)
  await choose('dialog[open] .form select', 'selected')
  await check('dialog[open] .structure-choice-list input[type="checkbox"]')
  await delayPreview('/divisions/preview')
  await clickIn('dialog[open]', 'Предварительный просмотр')
  await until(() => evaluate('window.__previewDelay.waiting'), 'Scope preview delay did not intercept')
  await choose('dialog[open] .form select', 'all')
  await evaluate('window.__releasePreview()')
  await delay(250)
  assert.equal(await evaluate('[...document.querySelectorAll("dialog[open] button")].some(button=>button.textContent.includes("Подтвердить охват"))'), false)
  await capture('stage3-scope-preview-invalidated')
  await clickIn('dialog[open]', 'Отмена')
  await evaluate(`(() => {const row=[...document.querySelectorAll('.admin-row')].find(row=>row.querySelector('.admin-row-name')?.textContent==='Маркетинг');[...row.querySelectorAll('button')].find(button=>button.textContent==='Руководитель').click()})()`)
  await delay(250)
  await delayPreview('/heads/preview')
  await clickIn('dialog[open]', 'Предварительный просмотр')
  await until(() => evaluate('window.__previewDelay.waiting'), 'Heads preview delay did not intercept')
  await clickIn('dialog[open]', 'Снять назначение')
  await evaluate('window.__releasePreview()')
  await delay(250)
  assert.equal(await evaluate('[...document.querySelectorAll("dialog[open] button")].some(button=>button.textContent.includes("Подтвердить назначения"))'), false)
  await capture('stage3-heads-preview-invalidated')
  await clickIn('dialog[open]', 'Отмена')
  const after = await evaluate('fetch("/api/admin/journal").then(r=>r.json()).then(value=>value.items.map(item=>item.id))')
  assert.deepEqual(after, before, 'Cancelled/invalidated previews wrote to the journal')
  report.checks.push('Delayed scope and heads previews: editing invalidates late response, no confirm and no journal writes')

  await navigate('/?task='+ready.taskIds[0])
  await until(() => evaluate('!!document.querySelector(\'[data-help="task.add-subtask"]\')'), 'Parent subtask control missing')
  await click('[data-help="task.add-subtask"]')
  await delay(200)
  await fill('dialog[open] .form [data-help="create.title"] input', 'Подзадача с архивным контекстом')
  const postedBefore = requests.filter(item=>item.method==='POST' && item.path==='/api/tasks').length
  await clickIn('dialog[open]', 'Создать подзадачу')
  await delay(250)
  assert.ok(await evaluate('document.querySelector("dialog[open] form .error-note > p")?.textContent.includes("архивировано")'), 'Form did not explain the rejected archived context')
  assert.equal(requests.filter(item=>item.method==='POST' && item.path==='/api/tasks').length,postedBefore,'Invalid child was sent to the API')
  const children = await evaluate(`fetch('/api/tasks/'+${JSON.stringify(ready.taskIds[0])}).then(r=>r.json()).then(value=>value.subtasks.length)`)
  assert.equal(children, 0, 'A new child was created with an archived inherited context')
  await evaluate('document.querySelector(\'dialog[open] .form select\').scrollIntoView({block:"center"})')
  await capture('stage3-archived-parent-child-blocked')
  report.checks.push('New subtask inherits archived parent visibly; creation blocked without API mutation')
  await fieldSelect('Подразделение задачи','company','dialog[open]')
  await clickIn('dialog[open]', 'Создать подзадачу')
  const createdChild = await until(async()=> {
    const details=await evaluate(`fetch('/api/tasks/'+${JSON.stringify(ready.taskIds[0])}).then(r=>r.json())`)
    return details.subtasks[0]
  }, 'The same filled child form did not create a company task')
  assert.equal(createdChild.divisionScope,'company')
  assert.equal(createdChild.divisionId,null)
  await navigate('/?task='+createdChild.id)
  await until(()=>evaluate('!!document.querySelector(\'button[aria-label="Изменить: Подразделение задачи"]\')'),'Task context edit control missing')
  await click('button[aria-label="Изменить: Подразделение задачи"]')
  const brand = (await getWorkspace()).divisions.find(item=>item.name==='Проект Бета').id
  await fieldSelect('Подразделение задачи',brand,'dialog[open] .inline-edit')
  await clickIn('.inline-edit','Сохранить')
  await until(async()=> (await getWorkspace()).tasks.find(item=>item.id===createdChild.id)?.divisionId===brand,'Task context UI edit did not save')
  await capture('stage3-task-context-saved')
  report.checks.push('Same child form creates company context after correction; task card edits context to Проект Бета')
}

async function verifyFilters() {
  await navigate('/?view=places')
  const state=await getWorkspace()
  const projectA=state.divisions.find(item=>item.name==='Проект Альфа').id
  const projectB=state.divisions.find(item=>item.name==='Проект Бета').id
  await fieldSelect('Сотрудники подразделения',projectA)
  await click('.structure-extra-filters > summary')
  await fieldSelect('Подразделение задачи',projectB)
  await click('.structure-extra-filters input[type="checkbox"]')
  const selected=await evaluate('({employee:new URLSearchParams(location.search).get("employeeDivisionId"),task:new URLSearchParams(location.search).get("taskDivisionId"),company:new URLSearchParams(location.search).get("includeCompany")})')
  assert.deepEqual(selected,{employee:projectA,task:projectB,company:'true'})
  await capture('stage3-two-independent-filters')
  await trustedClick('.office-card')
  await until(()=>evaluate('history.state?.depth>0'),'A trusted team click did not create a history layer')
  await evaluate('history.back()')
  await delay(450)
  assert.ok(await evaluate('!!document.querySelector(".office-cards")'),'Back did not restore the department overview')
  assert.equal(await evaluate('new URLSearchParams(location.search).get("employeeDivisionId")'),projectA)
  assert.equal(await evaluate('new URLSearchParams(location.search).get("taskDivisionId")'),projectB)
  await evaluate('history.forward()')
  await delay(400)
  assert.equal(await evaluate('new URLSearchParams(location.search).get("employeeDivisionId")'),projectA)
  assert.equal(await evaluate('new URLSearchParams(location.search).get("taskDivisionId")'),projectB)
  await trustedClick('.office-card')
  await until(()=>evaluate('history.state?.depth>0'),'The next team click did not create a history layer')
  await fieldSelect('Сотрудники подразделения',projectB)
  await delay(400)
  assert.ok(await evaluate('!!document.querySelector(".office-cards")'),'Explicit employee-brand change retained an old team path')
  assert.equal(await evaluate('new URLSearchParams(location.search).get("employeeDivisionId")'),projectB)
  assert.equal(await evaluate('new URLSearchParams(location.search).get("unit")'),null)
  assert.equal(await evaluate('new URLSearchParams(location.search).get("resp")'),null)
  const saved=await evaluate('location.pathname+location.search')
  await navigate(saved)
  assert.equal(await evaluate('new URLSearchParams(location.search).get("employeeDivisionId")'),projectB)
  assert.equal(await evaluate('new URLSearchParams(location.search).get("taskDivisionId")'),projectB)
  await click('[data-help="nav.view-board"]')
  await delay(300)
  assert.equal(await evaluate('new URLSearchParams(location.search).get("employeeDivisionId")'),projectB)
  report.checks.push('Independent employee/task/company filters persist in URL and reload, Back closes team, explicit employee change clears old path, board retains filters')
}

try {
  const childReady = new Promise((done, reject) => {
    server = spawn(process.execPath, ['--import', 'tsx', join(root, 'apps/server/src/test/company-structure-local.ts')], {
      cwd: root, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: { ...runtimeEnv, TEST_DATABASE_URL: databaseUrl, COMPANY_AUDIT_DIR: audit, COMPANY_SERVER_PORT: '3550', COMPANY_CHECK_STAGE: stage },
    })
    server.on('message', (message) => { if (message.type === 'ready') done(message) })
    server.once('error', reject)
    server.once('exit', (code) => reject(new Error(`Private server exited before ready: ${code}`)))
    server.stderr.on('data', (bytes) => process.stderr.write(bytes))
  })
  let startupTimer
  try {
    ready = await Promise.race([childReady, new Promise((_, reject) => {
      startupTimer = setTimeout(() => reject(new Error('Private server startup timeout')), 60_000)
    })])
  } finally { clearTimeout(startupTimer) }
  Object.assign(report, { serverPid: ready.pid, database: ready.database, isolatedConfig: {
    schedule: ready.schedule, telegram: ready.telegram, push: ready.push, s3: ready.s3, sharedPath: ready.sharedPath } })
  const credentials = JSON.parse(readFileSync(ready.credentialsPath, 'utf8'))
  chrome = spawn(chromePath, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--no-proxy-server', `--user-data-dir=${profile}`,
    `--remote-debugging-port=${cdpPort}`, '--remote-debugging-address=127.0.0.1', 'about:blank'],
    { windowsHide: true, stdio: 'ignore', env: runtimeEnv })
  report.chromePid = chrome.pid
  await until(async () => { try { return (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).ok } catch { return false } }, 'Private Chrome did not start')
  const target = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: 'PUT' })).json()
  socket = new WebSocket(target.webSocketDebuggerUrl)
  socket.on('message', (bytes) => {
    const event = JSON.parse(bytes.toString())
    if (event.method === 'Runtime.exceptionThrown') runtimeErrors.push(event.params.exceptionDetails.text)
    if (event.method === 'Network.webSocketCreated') report.websockets.push({id:event.params.requestId,path:new URL(event.params.url).pathname,created:true})
    if (event.method === 'Network.webSocketHandshakeResponseReceived') { const ws=report.websockets.find(item=>item.id===event.params.requestId);if(ws)ws.status=event.params.response.status }
    if (event.method === 'Network.webSocketFrameError') { const ws=report.websockets.find(item=>item.id===event.params.requestId);if(ws)ws.error=event.params.errorMessage }
    if (event.method === 'Network.webSocketClosed') { const ws=report.websockets.find(item=>item.id===event.params.requestId);if(ws)ws.closed=true }
    if (event.method === 'Network.webSocketFrameReceived') { const ws=report.websockets.find(item=>item.id===event.params.requestId);if(ws)ws.frames=(ws.frames??0)+1 }
    if (event.method === 'Network.requestWillBeSent' && event.params.request.url.startsWith(origin+'/api/')) requests.push({path:new URL(event.params.request.url).pathname,method:event.params.request.method})
    if (event.method === 'Network.responseReceived' && event.params.response.url.startsWith(origin + '/api/')) {
      responses.push({ path: new URL(event.params.response.url).pathname, status: event.params.response.status })
    }
    const request = pending.get(event.id)
    if (request) { pending.delete(event.id); event.error ? request.reject(new Error(event.error.message)) : request.done(event.result) }
  })
  socket.on('close',()=>{for(const request of pending.values())request.reject(new Error('Private CDP connection closed'));pending.clear()})
  await new Promise((done, reject) => { socket.once('open', done); socket.once('error', reject) })
  await send('Page.enable')
  await send('Runtime.enable')
  await send('Network.enable')
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false })
  await send('Page.navigate', { url: origin })
  await until(() => evaluate('document.readyState === "complete"'), 'Login page not ready')
  // Match the existing PWA harness: initial installation must control the page before auth changes its epoch.
  await until(() => evaluate('!!navigator.serviceWorker.controller'), 'Private service worker did not control login page')
  await delay(500)
  // Genuine UI sign-in also exercises the PWA session-epoch handoff. Secrets stay in the private context.
  const owner = credentials.users.o
  await until(() => evaluate('!!document.querySelector(\'input[autocomplete="username"]\')'), 'Real login form missing')
  await fill('input[autocomplete="username"]', owner.login)
  await fill('input[autocomplete="current-password"]', owner.password)
  await click('form button[type="submit"]')
  await until(() => evaluate('!!document.querySelector(".code-input")'), 'Real auth challenge missing')
  await click('.form-links button:first-child')
  await fill('.mono-input', owner.recoveryCodes[0])
  await click('form button[type="submit"]')
  await until(() => evaluate('!!document.querySelector(".sidebar")'), 'UI sign-in did not mount real App')
  report.checks.push('Real password/recovery-code UI login, including PWA session handoff')
  await navigate()
  const workspace = await evaluate('fetch("/api/workspace").then(async r=>({status:r.status,tasks:(await r.json()).tasks.length}))')
  assert.equal(workspace.status, 200)
  assert.equal(workspace.tasks, 5)
  report.checks.push('Real workspace API:200, synthetic tasks:5')
  if (scrollStage) {
    await verifyScrollSmoke({ origin, report, credentials, send, evaluate, navigate, capture, trustedClick, fill, until, delay })
  } else if (removalStage) {
    await verifyRemovalSmoke({ origin, cdpPort, audit, capturePrefix, report, credentials, ready, send, evaluate, navigate, capture, click, clickIn, until, delay })
  } else {
  await capture('stage3-desktop-departments')
  await clickText('Сотрудники')
  await capture('stage3-desktop-people')
  await clickText('Администрирование')
  await clickText('Структура компании')
  await capture('stage3-desktop-admin')
  await verifyStructureUI()
  await verifySuccessfulWrites(credentials)
  await verifyFilters()
  await navigate('/?view=places')
  await click('[data-help="nav.tasks"]')
  await delay(500)
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
  await delay(300)
  await capture('stage3-mobile-departments')
  await click('[data-help="nav.view-board"]')
  await delay(300)
  await capture('stage3-mobile-board')
  }
  const worker = await evaluate('navigator.serviceWorker.ready.then(r=>({scope:r.scope,active:!!r.active}))')
  assert.equal(worker.scope, origin + '/')
  assert.equal(worker.active, true)
  report.checks.push('Real candidate service worker active on private origin')
  report.runtimeErrors = runtimeErrors
  assert.deepEqual(runtimeErrors, [])
  report.success = true
} catch (error) {
  report.success = false
  report.error = error instanceof Error ? error.message : 'Baseline capture failed'
  if (socket?.readyState === WebSocket.OPEN) {
    try {
      await evaluate('document.querySelectorAll(\'input[type="password"],input[autocomplete="username"],.mono-input,.code-input\').forEach(e=>{e.value=""})')
      report.safeScreenText = await evaluate('document.body.innerText.slice(0,6000)')
      await capture(`stage${stage}-failed-safe-screen`)
    } catch { report.diagnosticsFailed = true }
  }
  process.exitCode = 1
} finally {
  const cleanupErrors=[]
  if(socket?.readyState===WebSocket.OPEN){try{await send('Browser.close')}catch{/* Closing Chrome can close CDP before the reply. */}}
  socket?.close()
  try {
    if (chrome && chrome.exitCode === null && chrome.signalCode === null) {
      chrome.kill()
      await waitExit(chrome, 'Private Chrome',30_000)
    }
  } catch (error) { cleanupErrors.push(error instanceof Error ? error.message : 'Private Chrome cleanup failed') }
  try {
    if (server?.connected) server.send({ type: 'shutdown' })
    await waitExit(server, 'Private server',30_000)
  } catch (error) { cleanupErrors.push(error instanceof Error ? error.message : 'Private server cleanup failed') }
  try {
    await until(async () => await isPortFree(3550) && await isPortFree(cdpPort), 'Private ports did not close', 10_000)
    report.portsFree = { server: await isPortFree(3550), cdp: await isPortFree(cdpPort) }
    assert.equal(report.portsFree.server, true, 'Own server port3550 remains occupied')
    assert.equal(report.portsFree.cdp, true, 'Own CDP port9550 remains occupied')
  } catch (error) {
    cleanupErrors.push(error instanceof Error ? error.message : 'Private port cleanup failed')
  }
  if(cleanupErrors.length){report.success=false;report.cleanupError=cleanupErrors.join('; ');process.exitCode=1}
  report.serverExitCode = server?.exitCode
  report.responses = responses
  report.runtimeErrors = runtimeErrors
  report.profileRetained = profile
  const reportPath = join(audit, `stage${stage}-report.json`)
  writeFileSync(reportPath, JSON.stringify(report, null, 2))
  if (removalStage || scrollStage) writeFileSync(join(audit, `stage${stage}-report-${capturePrefix.slice(0,-1)}.json`), JSON.stringify(report, null, 2))
  // A checked private path is retained for review; no broad process or filesystem cleanup.
  process.stdout.write(JSON.stringify({ success: report.success, report: reportPath, captures: report.captures.length }) + '\n')
}
