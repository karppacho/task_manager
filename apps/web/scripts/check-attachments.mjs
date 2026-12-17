// Loopback-only geometry/interaction checks with real React components and production CSS. Upload APIs are fixture stubs.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import WebSocket from 'ws'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const webPort = Number(process.env.FINISH_F_WEB_PORT ?? 3502)
const debugPort = Number(process.env.FINISH_F_CDP_PORT ?? 9351)
const chromePath = process.env.CHROME_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe'
assert.ok(existsSync(chromePath), 'Set CHROME_PATH to an installed Chrome executable')
for (const port of [webPort, debugPort]) {
  await new Promise((done, reject) => {
    const probe = createNetServer()
    probe.once('error', reject)
    probe.listen(port, '127.0.0.1', () => probe.close(done))
  })
}
const profile = mkdtempSync(join(tmpdir(), 'task-manager-finish-f-'))
const server = await createServer({ configFile: false, root, cacheDir: join(profile, 'vite-cache'),
  plugins: [{ name: 'fixture-no-service-worker',
    resolveId: (id) => id === 'virtual:pwa-register' ? '\0fixture-pwa-register' : null,
    load: (id) => id === '\0fixture-pwa-register' ? 'export const registerSW = () => () => {}' : null,
  }],
  optimizeDeps: { entries: ['scripts/fixtures/attachments.html'] },
  define: { __BUILD_TIME__: JSON.stringify('2026-11-05T15:00:00.000Z') },
  server: { host: '127.0.0.1', port: webPort, strictPort: true,
    fs: { allow: [resolve(root, '../..'), profile, dirname(realpathSync(fileURLToPath(import.meta.resolve('vite'))))] } },
})
let chrome
let socket
let sequence = 0
const pending = new Map()
const errors = []
const choosers = []
const checks = []
let success = false
const pause = (ms = 40) => new Promise((done) => setTimeout(done, ms))
async function deadline(read, message) {
  for (let n = 0; n < 250; n++) { const result = await read(); if (result) return result; await pause() }
  throw new Error(message)
}
function send(method, params = {}) {
  const id = ++sequence
  return new Promise((done, reject) => { pending.set(id, { done, reject }); socket.send(JSON.stringify({ id, method, params })) })
}
async function evaluate(expression) {
  const response = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text)
  return response.result.value
}
const state = () => evaluate('window.fixtureFilesState()')
const waitState = (test, message) => deadline(async () => { const value = await state(); return test(value) && value }, message)
async function click(selector, touch = false) {
  const rect = await evaluate(`(() => { const el=document.querySelector(${JSON.stringify(selector)}); if(!el) throw new Error('Missing '+${JSON.stringify(selector)}); el.scrollIntoView({block:'nearest'}); const r=el.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()`)
  if (touch) {
    await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ ...rect, id: 1 }] })
    await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  } else {
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...rect, button: 'left', clickCount: 1 })
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...rect, button: 'left', clickCount: 1 })
  }
}
async function key(name) {
  const code = { Enter: 13, Escape: 27, ArrowDown: 40, ArrowUp: 38, Home: 36, End: 35 }[name]
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: name, code: name, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code,
    ...(name === 'Enter' ? { text: '\r', unmodifiedText: '\r' } : {}) })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code: name, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code })
}
async function configure(kind, count) {
  await evaluate(`window.configureFiles(${JSON.stringify(kind)},${count})`)
  await deadline(() => evaluate(`[...document.querySelectorAll('h2')].some(el=>el.textContent.includes(${JSON.stringify(kind)})) && !!document.querySelector('.chat-input')`), `scene ${kind}`)
  await pause()
}
async function device(kind, width = 390, height = 750) {
  const touch = kind !== 'desktop'
  const userAgent = kind === 'ios' ? 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1'
    : kind === 'android' ? 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/156.0.0.0 Mobile Safari/537.36'
      : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/156.0.0.0 Safari/537.36'
  await send('Emulation.setUserAgentOverride', { userAgent })
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: touch })
  await send('Emulation.setTouchEmulationEnabled', { enabled: touch })
  await send('Page.navigate', { url: `http://127.0.0.1:${webPort}/scripts/fixtures/attachments.html?device=${kind}` })
  await deadline(() => evaluate('!!window.fixtureFilesState && !!document.querySelector(".chat-input")'), `${kind} fixture mount`)
}
async function geometry(label) {
  const measurements = await evaluate(`(() => {
    const menu=document.querySelector('.chat-attach-menu');
    if(!menu) throw new Error('Missing menu');
    const r=menu.getBoundingClientRect(),v=visualViewport;
    return {left:r.left,top:r.top,right:r.right,bottom:r.bottom,width:r.width,height:r.height,
      viewport:{left:v.offsetLeft,top:v.offsetTop,right:v.offsetLeft+v.width,bottom:v.offsetTop+v.height},
      position:getComputedStyle(menu).position,parent:menu.parentElement.tagName,
      clippedByChat:!!menu.closest('.chat'),overflow:getComputedStyle(menu).overflowY};
  })()`)
  const { viewport } = measurements
  assert.equal(measurements.position, 'fixed', label)
  assert.equal(measurements.clippedByChat, false, label)
  assert.ok(measurements.left >= viewport.left + 7.5 && measurements.top >= viewport.top + 7.5, `${label}: ${JSON.stringify(measurements)}`)
  assert.ok(measurements.right <= viewport.right - 7.5 && measurements.bottom <= viewport.bottom - 7.5, `${label}: ${JSON.stringify(measurements)}`)
  for (let index = 0; index < 3; index++) {
    await evaluate(`document.querySelectorAll('.chat-attach-menu button')[${index}].scrollIntoView({block:'nearest'})`)
    await pause()
    const hit = await evaluate(`(() => { const b=document.querySelectorAll('.chat-attach-menu button')[${index}],r=b.getBoundingClientRect(); return b.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)); })()`)
    assert.equal(hit, true, `${label}: source ${index} hit test`)
  }
  checks.push({ label, ...measurements, allSourcesHit: true })
}

try {
  await server.listen()
  chrome = spawn(chromePath, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--no-proxy-server', `--user-data-dir=${profile}`,
    `--remote-debugging-port=${debugPort}`, '--remote-debugging-address=127.0.0.1', 'about:blank'], { windowsHide: true, stdio: 'ignore' })
  await deadline(async () => { try { return (await fetch(`http://127.0.0.1:${debugPort}/json/version`)).ok } catch { return false } }, 'Chrome startup')
  const target = await (await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' })).json()
  socket = new WebSocket(target.webSocketDebuggerUrl)
  socket.on('message', (bytes) => {
    const message = JSON.parse(bytes.toString())
    if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails)
    if (message.method === 'Page.fileChooserOpened') choosers.push(message.params)
    const request = pending.get(message.id)
    if (request) { pending.delete(message.id); message.error ? request.reject(new Error(message.error.message)) : request.done(message.result) }
  })
  await new Promise((done, reject) => { socket.once('open', done); socket.once('error', reject) })
  await send('Page.enable'); await send('Runtime.enable')
  await send('Page.setInterceptFileChooserDialog', { enabled: true })

  for (const kind of ['desktop', 'ios']) {
    await device(kind, 390, 750)
    for (const chat of ['task', 'general', 'direct', 'group']) {
      await configure(chat, 0)
      const count = choosers.length
      await click('.chat-attach', kind === 'ios')
      await deadline(() => choosers.length > count, `${kind}/${chat}: native chooser`)
      const current = await state()
      assert.equal(current.menu, false)
      assert.deepEqual(current.fileClicks.at(-1), { accept: '', multiple: true, immediate: true })
      assert.equal(await evaluate('document.querySelector(".chat-attach").hasAttribute("aria-haspopup")'), false)
      await evaluate('document.querySelector(".chat-attach-input:not([accept])").dispatchEvent(new Event("cancel",{bubbles:true}))')
      if (chat === 'task') assert.equal((await state()).dialog, true)
      checks.push({ label: `${kind}/${chat}: direct synchronous any-file/multiple chooser, no menu, cancel keeps card` })
    }
    if (kind === 'desktop') {
      const count = choosers.length
      await evaluate('document.querySelector(".chat-attach").focus()')
      await key('Enter')
      await deadline(() => choosers.length > count, 'desktop keyboard native chooser')
      assert.equal((await state()).menu, false)
      checks.push({ label: 'narrow desktop: keyboard Enter opens native chooser' })
    }
  }

  await device('android')
  for (const chat of ['task', 'general', 'direct', 'group']) for (const count of [0, 1, 45]) {
    await configure(chat, count)
    await click('.chat-attach', true)
    await waitState((value) => value.menu, 'Android menu open')
    await geometry(`${chat}/${count}: normal viewport`)
    assert.equal(await evaluate('document.querySelector(".chat-attach-menu").parentElement.tagName'), chat === 'task' ? 'DIALOG' : 'BODY')
    await key('Escape')
    await waitState((value) => !value.menu && (chat !== 'task' || value.dialog), 'Escape closes menu only')
  }
  await configure('task', 0)
  for (const [index, accept, multiple] of [[1, 'image/*', false], [2, 'image/*', true], [3, '', true]]) {
    await click('.chat-attach', true)
    await waitState((value) => value.menu, 'source menu')
    const count = choosers.length
    await click(`.chat-attach-menu li:nth-child(${index}) button`, true)
    await deadline(() => choosers.length > count, `Android source ${index} native chooser`)
    const current = await state()
    assert.equal(current.menu, false)
    assert.equal(current.dialog, true)
    assert.deepEqual(current.fileClicks.at(-1), { accept, multiple, immediate: false })
    await evaluate(`document.querySelectorAll('.chat-attach-input')[${index - 1}].dispatchEvent(new Event('cancel',{bubbles:true}))`)
    assert.equal((await state()).dialog, true)
    checks.push({ label: `Android source ${index}: trusted tap opens correct native chooser, cancel keeps card` })
  }
  await click('.chat-attach', true)
  await waitState((value) => value.menu, 'outside click menu')
  await click('.panel-title', true)
  await waitState((value) => !value.menu && value.dialog, 'outside pointer closes only portal menu')
  checks.push({ label: 'outside pointer recognizes portal/anchor and closes only the source menu' })
  await configure('task', 0)
  await evaluate('document.querySelector(".chat-input").focus()')
  await send('Input.insertText', { text: 'Черновик сохраняется' })
  await click('.chat-attach', true)
  assert.equal(await evaluate('document.activeElement.classList.contains("chat-input")'), true)
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 240, deviceScaleFactor: 1, mobile: true })
  await pause(100)
  await geometry('task: keyboard-sized viewport resize')
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 120, deviceScaleFactor: 1, mobile: true })
  await pause(100)
  await geometry('task: tiny height with internal menu scrolling')
  await send('Emulation.setDeviceMetricsOverride', { width: 750, height: 320, deviceScaleFactor: 1, mobile: true })
  await pause(100)
  await geometry('task: landscape resize')
  await evaluate('document.querySelector("dialog").scrollBy(0,80)')
  await pause(100)
  await geometry('task: dialog scroll with portal open')
  await evaluate('history.back()')
  await waitState((value) => !value.menu && value.dialog, 'Back closes menu only')
  assert.equal((await state()).text, 'Черновик сохраняется')
  checks.push({ label: 'touch focus, Back and draft preserved through resize/scroll' })

  await configure('general', 0)
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 240, deviceScaleFactor: 1, mobile: true })
  await click('.chat-attach', true)
  await waitState((value) => value.menu, 'body portal under sticky header')
  await geometry('general: short viewport above sticky header')
  await send('Emulation.setPageScaleFactor', { pageScaleFactor: 1.5 })
  await pause(100)
  await geometry('general: visualViewport zoom resize')
  await send('Emulation.setPageScaleFactor', { pageScaleFactor: 1 })
  await key('Escape')
  await waitState((value) => !value.menu, 'zoom menu close')
  await configure('task', 0)

  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 750, deviceScaleFactor: 1, mobile: true })
  await evaluate('document.querySelector(".chat-attach").focus()')
  await key('Enter')
  await waitState((value) => value.menu, 'keyboard menu')
  assert.equal(await evaluate('document.activeElement.textContent'), 'Сделать фото')
  await key('ArrowDown')
  assert.equal(await evaluate('document.activeElement.textContent'), 'Фото из галереи')
  await key('End')
  assert.equal(await evaluate('document.activeElement.textContent'), 'Файл')
  await key('Escape')
  await waitState((value) => !value.menu && value.dialog, 'keyboard Escape')
  assert.equal(await evaluate('document.activeElement.classList.contains("chat-attach")'), true)
  checks.push({ label: 'keyboard first item, arrows/End and Escape focus return' })

  await evaluate('window.selectFixtureFiles("chat",[{name:"first.txt"},{name:"second.txt"}])')
  await waitState((value) => value.pending.length === 2, 'parallel selected uploads')
  await evaluate('window.settleFixtureUpload("second.txt");window.settleFixtureUpload("first.txt",true)')
  await waitState((value) => value.tray[0]?.retry && value.tray[1]?.failed === false, 'failed first upload')
  await evaluate('window.originalTrayRow=document.querySelector(".chat-tray-item");document.querySelector(".chat-tray-item .chat-action").click();document.querySelector(".chat-tray-item .chat-action")?.click()')
  await waitState((value) => value.uploads.length === 3 && value.pending.length === 1, 'same-row retry')
  assert.equal(await evaluate('window.originalTrayRow===document.querySelector(".chat-tray-item")'), true)
  await evaluate('window.settleFixtureUpload("first.txt")')
  await waitState((value) => value.tray.length === 2 && value.tray.every((row) => !row.failed), 'retry completed')
  assert.equal((await state()).uploads.every((item) => item.sameFile), true)
  await click('.chat-send', true)
  await waitState((value) => value.sends.length === 1 && value.tray.length === 0, 'send files')
  assert.deepEqual((await state()).sends[0].ids, ['uploaded-2', 'uploaded-1'])
  checks.push({ label: 'chat: out-of-order upload completion + original File retry keeps same row/order, no duplicate send' })
  await evaluate('window.selectFixtureFiles("chat",[{name:"empty.txt",size:0},{name:"huge.txt",size:26214401}])')
  await waitState((value) => value.tray.length === 2 && value.tray.every((row) => row.failed && !row.retry), 'invalid files have no retry')
  checks.push({ label: 'chat: empty/over25MB files have no retry' })

  await evaluate('window.selectFixtureFiles("task",[{name:"task.txt"}])')
  await waitState((value) => value.pending.includes('task.txt'), 'task upload')
  await evaluate('window.settleFixtureUpload("task.txt",true)')
  await deadline(() => evaluate('!!document.querySelector(".att-upload .link-button")'), 'task retry action')
  await evaluate('window.originalTaskRow=document.querySelector(".att-upload");document.querySelector(".att-upload .link-button").click();document.querySelector(".att-upload .link-button")?.click()')
  await waitState((value) => value.uploads.filter((item) => item.area === 'task').length === 2, 'task retry exactly once')
  const taskUploads = (await state()).uploads.filter((item) => item.area === 'task')
  assert.match(taskUploads[0].uploadId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
  assert.equal(taskUploads[1].uploadId, taskUploads[0].uploadId, 'task retry retains its uploadId')
  assert.equal(await evaluate('window.originalTaskRow===document.querySelector(".att-upload")'), true)
  await evaluate('window.settleFixtureUpload("task.txt")')
  await deadline(() => evaluate('!document.querySelector(".att-upload") && [...document.querySelectorAll(".att-name")].filter(el=>el.textContent==="task.txt").length===1'), 'one task file')
  assert.equal((await state()).uploads.every((item) => item.sameFile), true)
  await evaluate('window.selectFixtureFiles("task",[{name:"task.txt",reuse:true}])')
  await waitState((value) => value.uploads.filter((item) => item.area === 'task').length === 3, 'separate intentional selection')
  const selectedAgain = (await state()).uploads.filter((item) => item.area === 'task').at(-1)
  assert.equal(selectedAgain.sameFile, true, 'fixture intentionally selects the identical File object again')
  assert.match(selectedAgain.uploadId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
  assert.notEqual(selectedAgain.uploadId, taskUploads[0].uploadId, 'new selection receives a new uploadId')
  await evaluate('window.settleFixtureUpload("task.txt")')
  await deadline(() => evaluate('!document.querySelector(".att-upload") && [...document.querySelectorAll(".att-name")].filter(el=>el.textContent==="task.txt").length===2'), 'separate selection is not deduplicated')
  await evaluate('window.selectFixtureFiles("task",[{name:"empty-task.txt",size:0},{name:"huge-task.txt",size:26214401}])')
  await deadline(() => evaluate('document.querySelectorAll(".att-upload.is-failed").length===2'), 'invalid task files')
  assert.equal(await evaluate('document.querySelectorAll(".att-upload .link-button").length'), 0)
  checks.push({ label: 'task: same File/same-row/stable-uploadId retry; separate selection gets a new UUID; invalid files have no retry' })

  assert.equal(await evaluate('document.querySelectorAll(".chat-download-hint,.att-download-hint").length'), 0)
  await click('.chat-file-link', true)
  assert.equal(await evaluate('document.querySelector(".chat-download-hint").textContent'), 'Ищите файл в загрузках браузера')
  await click('.att-body a.att-name', true)
  assert.equal(await evaluate('document.querySelector(".att-download-hint").textContent'), 'Ищите файл в загрузках браузера')
  checks.push({ label: 'Android: download hint appears beside the clicked document in chat/task, without claiming completion' })
  assert.deepEqual(errors, [])
  success = true
  console.log(JSON.stringify({ chromePid: chrome.pid, nodePid: process.pid, webPort, debugPort, checks, uncaughtExceptions: errors.length,
    limitations: ['Fixture upload APIs are stubs; AND47 server order/second participant/reload require integration',
      'File chooser intercepted by CDP and cancel dispatched; actual OS picker remains manual',
      'Viewport resize models keyboard/rotation bounds; real Android keyboard/system Back and iOS picker require device checks'] }, null, 2))
} finally {
  try { if (socket?.readyState === WebSocket.OPEN) await send('Browser.close') } catch {}
  socket?.close()
  chrome?.kill()
  await server.close()
  mkdirSync(join(root, '.tmp'), { recursive: true })
  writeFileSync(join(root, '.tmp', 'finish-f-browser.json'), JSON.stringify({ success, chromePid: chrome?.pid, nodePid: process.pid,
    webPort, debugPort, checks, uncaughtExceptions: errors.length }, null, 2))
  assert.ok(profile.startsWith(join(tmpdir(), 'task-manager-finish-f-')))
  try { rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch { console.error(`Profile retained: ${profile}`) }
}
