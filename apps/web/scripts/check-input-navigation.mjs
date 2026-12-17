// A loopback-only browser regression: actual React inputs, CDP composition/keyboard, native dialog cancel.
// It never connects to an API or a user browser/profile. Android system Back still needs a device check.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import WebSocket from 'ws'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const webPort = Number(process.env.FINISH_C_WEB_PORT ?? 3501)
const debugPort = Number(process.env.FINISH_C_CDP_PORT ?? 9350)
const chromePath = process.env.CHROME_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe'
assert.ok(existsSync(chromePath), 'Set CHROME_PATH to an installed Chrome executable')
for (const port of [webPort, debugPort]) {
  await new Promise((resolveReady, reject) => {
    const probe = createNetServer()
    probe.once('error', reject)
    probe.listen(port, '127.0.0.1', () => probe.close(resolveReady))
  })
}
const profile = mkdtempSync(join(tmpdir(), 'task-manager-finish-c-'))
const server = await createServer({ configFile: false, root, cacheDir: join(profile, 'vite-cache'),
  // Sidebar imports the PWA facade, but this isolated fixture must never install a service worker.
  plugins: [{ name: 'fixture-no-service-worker',
    resolveId: (id) => id === 'virtual:pwa-register' ? '\0fixture-pwa-register' : null,
    load: (id) => id === '\0fixture-pwa-register' ? 'export const registerSW = () => () => {}' : null,
  }],
  optimizeDeps: { entries: ['scripts/fixtures/input-navigation.html'] },
  define: { __BUILD_TIME__: JSON.stringify('2026-11-05T15:00:00.000Z') },
  server: { host: '127.0.0.1', port: webPort, strictPort: true,
    fs: { allow: [resolve(root, '../..'), profile, dirname(realpathSync(fileURLToPath(import.meta.resolve('vite'))))] } },
})
let chrome
let socket
let sequence = 0
const pending = new Map()
const errors = []
const checks = []
const pause = (ms = 50) => new Promise((done) => setTimeout(done, ms))
const deadline = async (read, message) => {
  for (let n = 0; n < 200; n++) {
    const value = await read()
    if (value) return value
    await pause()
  }
  throw new Error(message)
}
function send(method, params = {}) {
  const id = ++sequence
  return new Promise((done, reject) => {
    pending.set(id, { done, reject })
    socket.send(JSON.stringify({ id, method, params }))
  })
}
const evaluate = async (expression) => {
  const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text)
  return result.result.value
}
const state = () => evaluate('window.finishState')
const waitState = (test, message) => deadline(async () => { const current = await state(); return test(current) ? current : null }, message)
const focus = (selector) => evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`)
const reset = async () => {
  await send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 })
  await evaluate('document.activeElement?.blur(); window.resetFinish()')
  await pause()
  await waitState((s) => s?.items.length === 0 && !s.selected && !s.menu && !s.sheet, 'reset')
}
const key = async (name = 'Enter') => {
  const code = name === 'Enter' ? 13 : 27
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: name, code: name, windowsVirtualKeyCode: code,
    nativeVirtualKeyCode: code, ...(name === 'Enter' ? { text: '\r', unmodifiedText: '\r' } : {}) })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code: name, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code })
}
const click = async (selector) => {
  const rect = await evaluate(`(() => { const el=document.querySelector(${JSON.stringify(selector)}); el.scrollIntoView(); const r=el.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()`)
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...rect, button: 'left', clickCount: 1 })
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...rect, button: 'left', clickCount: 1 })
}

try {
  await server.listen()
  chrome = spawn(chromePath, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--no-proxy-server', `--user-data-dir=${profile}`,
    `--remote-debugging-port=${debugPort}`, '--remote-debugging-address=127.0.0.1', 'about:blank'],
  { windowsHide: true, stdio: 'ignore' })
  await deadline(async () => { try { return (await fetch(`http://127.0.0.1:${debugPort}/json/version`)).ok } catch { return false } }, 'Chrome did not start')
  const target = await (await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' })).json()
  socket = new WebSocket(target.webSocketDebuggerUrl)
  socket.on('message', (bytes) => {
    const response = JSON.parse(bytes.toString())
    if (response.method === 'Runtime.exceptionThrown') errors.push(response.params.exceptionDetails)
    const request = pending.get(response.id)
    if (request) {
      pending.delete(response.id)
      if (response.error) request.reject(new Error(response.error.message))
      else request.done(response.result)
    }
  })
  await new Promise((done, reject) => { socket.once('open', done); socket.once('error', reject) })
  await send('Page.enable')
  await send('Runtime.enable')
  await send('Page.navigate', { url: `http://127.0.0.1:${webPort}/scripts/fixtures/input-navigation.html` })
  await deadline(() => evaluate('!!window.finishState'), 'Fixture did not mount')

  for (const [selector, field] of [['[aria-label="Новый пункт чек-листа"]', 'items'], ['#single-form input', 'selected'], ['#multi-form input', 'many']]) {
    for (const composing of [false, true]) {
      await reset()
      await focus(selector)
      if (composing) await send('Input.imeSetComposition', { text: field === 'items' ? 'Новый пункт' : 'Иван', selectionStart: 0, selectionEnd: 0 })
      else await send('Input.insertText', { text: field === 'items' ? 'Новый пункт ' : 'Иван ' })
      await key()
      const current = await waitState((s) => field === 'selected' ? s.selected === 'u1' : s[field].length === 1, `${field} Enter composing=${composing}`)
      assert.equal(current.submits, 0)
      const event = await evaluate('window.finishEvents.filter(e=>e.key==="Enter").at(-1)')
      assert.equal(event.prevented, true, JSON.stringify({ field, composing, event }))
      assert.equal(event.isComposing, composing, JSON.stringify({ field, composing, event }))
      checks.push(`${field}: real CDP Enter/13 composing=${composing}, form submits=0`)
    }
    await reset()
    await focus(selector)
    await send('Input.insertText', { text: field === 'items' ? '未確定' : 'Иван' })
    const prevented = await evaluate(`!document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',keyCode:229,isComposing:true,bubbles:true,cancelable:true}))`)
    assert.equal(prevented, true)
    const current = await state()
    assert.equal(current.submits, 0)
    assert.equal(field === 'selected' ? current.selected : current[field].length, field === 'selected' ? '' : 0)
    checks.push(`${field}: synthetic IME Enter/229 cancelled without selection/addition`)
  }
  await reset()
  await focus('#textarea')
  await send('Input.insertText', { text: 'Первая' })
  await key()
  await send('Input.insertText', { text: 'Вторая' })
  assert.equal(await evaluate('document.querySelector("#textarea").value'), 'Первая\nВторая')
  assert.equal((await state()).submits, 0)
  checks.push('textarea: real Enter preserves newline, no submit')

  await click('#open-sheet')
  await waitState((s) => s.sheet, 'sheet open')
  await evaluate('document.querySelector("#file").dispatchEvent(new Event("cancel",{bubbles:true,cancelable:false}))')
  assert.equal((await state()).sheet, true)
  await click('#open-nested')
  await waitState((s) => s.nested, 'nested sheet open')
  await key('Escape')
  await waitState((s) => !s.nested && s.sheet, 'Escape closes only nested sheet')
  await key('Escape')
  await waitState((s) => !s.sheet, 'Escape closes remaining sheet')
  checks.push('dialog: synthetic bubbled file cancel preserves sheet; real Escape closes nested dialogs one at a time')

  // A narrow desktop is still desktop: no root CloseWatcher, history Back leaves the document.
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false })
  await evaluate('history.pushState({},"","?desktop=1")')
  const history = await send('Page.getNavigationHistory')
  const beforeFixture = history.entries.find((entry) => entry.url === 'about:blank')
  assert.ok(beforeFixture)
  await send('Page.navigateToHistoryEntry', { entryId: beforeFixture.id })
  await deadline(() => evaluate('location.href === "about:blank"'), 'desktop Back must leave fixture')
  checks.push('desktop narrow window: browser history Back leaves document')

  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
  await send('Emulation.setTouchEmulationEnabled', { enabled: true })
  await send('Page.navigate', { url: `http://127.0.0.1:${webPort}/scripts/fixtures/input-navigation.html` })
  await deadline(() => evaluate('!!window.finishState'), 'mobile fixture did not mount')
  assert.equal(await evaluate('matchMedia("(pointer:coarse)").matches'), true)
  assert.equal(await evaluate('typeof CloseWatcher'), 'function')
  await pause(100)
  // Trusted Escape exercises the browser-native CloseWatcher pipeline. It is not Android system Back.
  for (const delay of [1000, 7000]) {
    await key('Escape')
    await waitState((s) => s.menu, 'native root close opens menu')
    await pause(delay)
    await key('Escape')
    await waitState((s) => !s.menu, 'native menu close keeps app')
    assert.match(await evaluate('location.pathname'), /input-navigation.html$/)
  }
  checks.push('mobile emulation: native CloseWatcher root/menu close cycles without taps, pauses 1s/7s; Android system Back untested')
  await click('#open-sheet')
  await waitState((s) => s.sheet, 'mobile sheet open')
  await key('Escape')
  await waitState((s) => !s.sheet && !s.menu, 'mobile dialog close must not open root menu in same native request')
  checks.push('mobile emulation: root watcher does not share close with dialog')
  assert.deepEqual(errors, [])
  console.log(JSON.stringify({ chromePid: chrome.pid, webPort, debugPort, checks, uncaughtExceptions: errors.length,
    limitations: ['Synthetic file cancel event; actual OS picker cancellation still requires manual check',
      'CDP composition models browser events; real Gboard and Japanese/Chinese IME remain manual',
      'Trusted Escape tests native CloseWatcher pipeline, not Android system Back'] }, null, 2))
} finally {
  socket?.close()
  chrome?.kill()
  await server.close()
  // Only this run's checked, absolute mkdtemp profile. Chrome may keep a file locked briefly on Windows.
  assert.ok(profile.startsWith(join(tmpdir(), 'task-manager-finish-c-')))
  try { rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch { console.error(`Profile retained: ${profile}`) }
}
