// Own Chrome/profile and loopback Vite. Built gate runs under self-only CSP; the task fixture uses synthetic data only.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as probeServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import WebSocket from 'ws'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const build = resolve(process.env.FINISH_G_BUILD_DIR ?? join(root, '../../.tmp/finish-g-web-reviewed'))
assert.ok(existsSync(join(build, 'index.html')), 'Build G into its own .tmp first')
const webPort = Number(process.env.FINISH_G_WEB_PORT ?? 3504)
const debugPort = Number(process.env.FINISH_G_CDP_PORT ?? 9353)
const chromePath = process.env.CHROME_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe'
assert.ok(existsSync(chromePath))
for (const port of [webPort, debugPort]) await new Promise((done, reject) => {
  const probe = probeServer()
  probe.once('error', reject)
  probe.listen(port, '127.0.0.1', () => probe.close(done))
})
const profile = mkdtempSync(join(tmpdir(), 'task-manager-finish-g-'))
const contentTypes = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.woff2': 'font/woff2', '.png': 'image/png', '.svg': 'image/svg+xml' }
const server = await createServer({ configFile: false, root, cacheDir: join(profile, 'vite-cache'),
  plugins: [{ name: 'g-built-gate-and-no-sw-fixture',
    resolveId: (id) => id === 'virtual:pwa-register' ? '\0g-pwa-register' : null,
    load: (id) => id === '\0g-pwa-register' ? 'export const registerSW = () => () => {}' : null,
    configureServer(vite) { vite.middlewares.use((request, response, next) => {
      const path = new URL(request.url, 'http://localhost').pathname
      if (path.startsWith('/api/')) {
        response.writeHead(401, { 'Content-Type': 'application/json' }); response.end('{"error":"unauthorized"}'); return
      }
      const file = path === '/' || path.startsWith('/invite/') ? join(build, 'index.html') : resolve(build, '.' + decodeURIComponent(path))
      if (file !== join(build, 'index.html') && !file.startsWith(build + sep)) return next()
      if (!existsSync(file) || !extname(file)) return next()
      response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self' ws:; img-src 'self' data:; font-src 'self'")
      response.setHeader('Content-Type', contentTypes[extname(file)] ?? 'application/octet-stream')
      response.end(readFileSync(file))
    }) },
  }],
  optimizeDeps: { entries: ['scripts/fixtures/compatibility-tasks.html'] },
  define: { __BUILD_TIME__: JSON.stringify('2026-11-05T20:00:00Z') },
  server: { host: '127.0.0.1', port: webPort, strictPort: true,
    fs: { allow: [resolve(root, '../..'), profile, dirname(realpathSync(fileURLToPath(import.meta.resolve('vite'))))] } },
})
let chrome, socket, sequence = 0
const pending = new Map(), errors = [], checks = [], requests = []
const pause = (ms = 50) => new Promise((done) => setTimeout(done, ms))
const deadline = async (read, label) => {
  for (let n = 0; n < 240; n++) { const value = await read(); if (value) return value; await pause() }
  throw new Error(label)
}
function send(method, params = {}) {
  const id = ++sequence
  return new Promise((done, reject) => { pending.set(id, { done, reject }); socket.send(JSON.stringify({ id, method, params })) })
}
async function evaluate(expression) {
  const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
  return result.result.value
}
const origin = `http://127.0.0.1:${webPort}`
const fixturePath = '/scripts/fixtures/compatibility-tasks.html'
const titles = () => evaluate('[...document.querySelectorAll(".task-open")].map(x=>x.textContent)')
const navigate = async (path) => { await send('Page.navigate', { url: origin + path }); await pause(50) }
const fixture = async (query = '') => {
  await navigate(fixturePath + query)
  await deadline(() => evaluate(`!!document.querySelector('[data-help="tasks.show-done"]')`), 'TasksPage fixture did not mount')
}
const click = async (selector) => {
  const point = await evaluate(`(() => { const e=document.querySelector(${JSON.stringify(selector)}); e.scrollIntoView(); const r=e.getBoundingClientRect(); return{x:r.x+r.width/2,y:r.y+r.height/2}; })()`)
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 })
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 })
}

try {
  await server.listen()
  chrome = spawn(chromePath, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--no-proxy-server', `--user-data-dir=${profile}`, `--remote-debugging-port=${debugPort}`, '--remote-debugging-address=127.0.0.1', 'about:blank'],
  { windowsHide: true, stdio: 'ignore' })
  await deadline(async () => { try { return (await fetch(`http://127.0.0.1:${debugPort}/json/version`)).ok } catch { return false } }, 'Own Chrome did not start')
  const target = await (await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' })).json()
  socket = new WebSocket(target.webSocketDebuggerUrl)
  socket.on('message', (bytes) => {
    const reply = JSON.parse(bytes.toString())
    if (reply.method === 'Runtime.exceptionThrown') errors.push(reply.params.exceptionDetails)
    if (reply.method === 'Network.requestWillBeSent') requests.push(reply.params.request.url)
    if (reply.method === 'Fetch.requestPaused') void send('Fetch.failRequest', { requestId: reply.params.requestId, errorReason: 'ConnectionFailed' })
    const call = pending.get(reply.id)
    if (call) { pending.delete(reply.id); if (reply.error) call.reject(new Error(reply.error.message)); else call.done(reply.result) }
  })
  await new Promise((done, reject) => { socket.once('open', done); socket.once('error', reject) })
  for (const domain of ['Page', 'Runtime', 'Network']) await send(domain + '.enable')
  await send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 900, deviceScaleFactor: 1, mobile: false })
  // This run deliberately omits optional capabilities and never installs a SW or requests notification permission.
  await send('Page.addScriptToEvaluateOnNewDocument', { source: 'delete Navigator.prototype.serviceWorker; delete window.Notification; delete window.PushManager; delete window.CloseWatcher;' })

  for (const [ua, touch] of [
    ['Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36 Chrome/87.0 Mobile Safari/537.36', false],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 16_3 like Mac OS X) CriOS/125.0 Mobile Safari/604.1', true],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) Version/16.3 Mobile Safari/605.1.15', true],
  ]) {
    await send('Emulation.setUserAgentOverride', { userAgent: ua })
    await send('Emulation.setTouchEmulationEnabled', { enabled: touch, maxTouchPoints: 5 })
    const before = requests.length
    await navigate('/invite/preserve-token?from=check#keep')
    await deadline(() => evaluate('window.TaskManagerStartup?.allowed===false'), 'Old core was not refused')
    assert.equal(await evaluate('document.querySelector("#startup-title").textContent'), 'Обновите браузер')
    assert.equal(await evaluate('document.querySelector("#root").childElementCount'), 0)
    assert.equal(requests.slice(before).some((url) => /\/assets\/main-.*\.js/.test(url)), false, 'React chunk requested before admission')
    assert.equal(await evaluate('getComputedStyle(document.querySelector("#startup-status")).backgroundColor'), 'rgb(241, 242, 244)')
    await click('#startup-retry')
    await deadline(() => evaluate('window.TaskManagerStartup?.allowed===false'), 'Retry did not preserve rejection')
    assert.equal(await evaluate('location.pathname+location.search+location.hash'), '/invite/preserve-token?from=check#keep')
    checks.push('Known old core: external CSS/self CSP/update screen/no React chunk/invitation-preserving retry: ' + ua)
  }

  await send('Emulation.setUserAgentOverride', { userAgent: 'UnrecognizedBrowser/1' })
  await send('Emulation.setTouchEmulationEnabled', { enabled: false })
  await send('Fetch.enable', { patterns: [{ urlPattern: '*/assets/main-*.js', requestStage: 'Request' }] })
  await navigate('/?retry=preserve#keep')
  await deadline(() => evaluate('document.querySelector("#startup-title")?.textContent==="Не удалось загрузить приложение"'), 'Chunk failure did not show connectivity retry')
  assert.equal(await evaluate('window.TaskManagerStartup.allowed'), true)
  await send('Fetch.disable')
  await click('#startup-retry')
  await deadline(() => evaluate('!!document.querySelector("#root")?.childElementCount && document.querySelector("#startup-status").hidden'), 'Unknown capable browser did not start React')
  assert.equal(await evaluate('location.pathname+location.search+location.hash'), '/?retry=preserve#keep')
  checks.push('Unknown capable UA and absent optional APIs accepted; failed lazy React chunk described as connectivity; retry retains URL and mounts React')

  await fixture()
  assert.deepEqual(await titles(), ['Г Открытая'])
  assert.equal(await evaluate(`document.querySelector('[data-help="tasks.show-done"]').getAttribute('aria-pressed')`), 'false')
  await click('[data-help="tasks.show-done"]')
  await deadline(async () => (await titles()).includes('Г Недавняя'), 'Toggle on did not reveal recent completion')
  assert.deepEqual(new Set(await titles()), new Set(['Г Открытая', 'Г Недавняя', 'Г Граница']))
  await click('.list-more button')
  await deadline(async () => (await titles()).includes('Г Старый 2'), 'Archive page1 missing')
  await click('.list-more button')
  await deadline(async () => (await titles()).includes('Г Старый 3'), 'Archive page2 missing')
  const paged = await titles()
  assert.equal(new Set(paged).size, paged.length)
  await click('[data-help="tasks.show-done"]')
  await deadline(async () => (await titles()).length === 1, 'Toggle off did not hide completions')
  checks.push('PC05 real TasksPage: default hidden → on shows recent+30-day border → archive two overlapping pages without duplicate → off hides all done')

  await fixture('?q=' + encodeURIComponent('Г Старый'))
  assert.deepEqual(await titles(), [])
  assert.deepEqual(await evaluate('window.gQueries'), [])
  await fixture('?done=1&q=' + encodeURIComponent('Г Старый'))
  await deadline(async () => (await titles()).includes('Г Старый 2'), 'Search did not ask archive when done shown')
  assert.deepEqual(new Set(await titles()), new Set(['Г Старый 1', 'Г Старый 2']))
  await fixture('?status=done')
  await deadline(async () => (await titles()).includes('Г Старый 2'), 'Done status did not ask archive')
  assert.equal((await titles()).includes('Г Открытая'), false)
  await fixture('?from=2026-09-01&to=2026-09-30')
  await deadline(async () => (await titles()).includes('Г Старый 2'), 'Closing period did not ask archive')
  assert.deepEqual(new Set(await titles()), new Set(['Г Старый 1', 'Г Старый 2']))
  checks.push('PC05 real URL filters: search without done hides completions; done+search/status=done/old closing period ask archive and show matching rows')

  await fixture()
  await click('[data-help="nav.view-board"]')
  await deadline(() => evaluate('!!document.querySelector(".board")'), 'Board did not open')
  assert.equal(await evaluate('document.querySelector(".board-note")'), null)
  assert.deepEqual(new Set(await titles()), new Set(['Г Открытая', 'Г Недавняя', 'Г Граница']))
  assert.equal(await evaluate('!!document.querySelector(".board-more button")'), true)
  checks.push('Kanban caption removed; same 30-day border/window and archive button retained')

  assert.equal(await evaluate('document.querySelector(".bell").getAttribute("aria-label")'), 'Уведомления, непрочитанных: 2')
  await evaluate('window.gSetBell(0)')
  await deadline(() => evaluate('!document.querySelector(".bell-count")'), 'Bell did not clear count')
  assert.equal(await evaluate('document.querySelector(".bell").getAttribute("aria-label")'), 'Уведомления')
  checks.push('PC13 actual NotificationBell presentation follows notification count2→0; server direct/group/mention/read rules are covered by existing database suites')
  assert.deepEqual(errors, [])
  const report = JSON.stringify({ checks, uncaughtExceptions: errors.length, webPort, debugPort, chromePid: chrome.pid,
    limitations: ['Old browser UAs are emulated in current Chrome; no Chrome87 or physical phone binary was executed',
      'TasksPage fixture has synthetic workspace/archive responses; database window and notification policy remain existing-suite checks',
      'OS installation/camera/MIUI/download dialogs and sound require manual device acceptance'] }, null, 2)
  if (process.env.FINISH_G_REPORT) writeFileSync(process.env.FINISH_G_REPORT, report)
  console.log(report)
} finally {
  socket?.close(); chrome?.kill(); await server.close()
  assert.equal(dirname(resolve(profile)), resolve(tmpdir()))
  assert.ok(basename(profile).startsWith('task-manager-finish-g-'))
  try { rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch { console.error('Own profile retained: ' + profile) }
}
