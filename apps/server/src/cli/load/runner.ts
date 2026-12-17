// load:run — N clients that behave like the web app. Each opens the live channel /api/ws with its session cookie, loads the list and
// the two unread counters, and on every event does what the web does (reactions.ts); one client in turn acts, once a second, through
// the usual routes (actions.ts). Everything is counted: requests per address, reloads per event, the delay from an action to its
// event at each client, and the processor time of the server. The CLI (run.ts) only parses flags and prints what this returns.
import os from 'node:os'
import { moscowParts, type WorkspaceDto } from '@task-manager/shared/model'
import { ACTION_MIX, chooseAction, expectedEventKey, type ActionKind } from './actions'
import { busyPercent, cpuTimes, processCpuSeconds, watchMachine, type MachineLoad } from './cpu'
import { Api, cookieOf, jsonOf, labelOf, type Reply } from './http'
import { applyToList, DEBOUNCE_MS, eventKey, reactionsTo, type LiveEvent } from './reactions'
import { createRng, type Rng } from './rng'
import { pickClients, type ClientSeat } from './roster'
import { round, summarize, type Summary } from './stats'

export const ACTIONS_PER_SECOND = 1
/** After the last action, how long events and the reloads they cause are given to come in, at the least. */
const GRACE_MS = 1500
/** How long the server is given, after the window, to finish what it has been asked for. */
export const DRAIN_SECONDS = 60
const STAGGER_MS = 50
const SOCKET_OPEN_SECONDS = 60
const GENERATOR_SEED = 4242

type Phase = 'start' | 'run'

interface RequestRecord {
  label: string
  phase: Phase
  ms: number
  bytes: number
  status: number
}

interface EventRecord {
  client: number
  type: string
  key: string | null
  at: number
}

interface ActionRecord {
  kind: ActionKind
  startedAt: number
  /** Null while the answer has not come. */
  status: number | null
  /** The event this action calls, once it worked. */
  key: string | null
}

class Recorder {
  readonly requests: RequestRecord[] = []
  readonly events: EventRecord[] = []
  readonly actions: ActionRecord[] = []
  skipped = 0
  failedToPlay = 0
  /** Requests sent and not answered yet. */
  readonly pending = new Map<number, { label: string; phase: Phase; startedAt: number }>()
  private sent = 0

  begin(label: string, phase: Phase): number {
    this.sent += 1
    this.pending.set(this.sent, { label, phase, startedAt: performance.now() })
    return this.sent
  }

  end(id: number): void {
    this.pending.delete(id)
  }
}

/**
 * One kind of reload of one client, the way the web does it: an event starts a timer, another event within DEBOUNCE_MS restarts it,
 * and when it runs the data is fetched. `screen` keeps, for each event, how long it took from its arrival to the end of the reload
 * that answers it («событие → экран»).
 */
export class Reloader {
  triggers = 0
  reloads = 0
  readonly screen: number[] = []
  private timer: ReturnType<typeof setTimeout> | null = null
  private waiting: number[] = []
  private running = 0

  constructor(private readonly reload: () => Promise<unknown>) {}

  trigger(at: number): void {
    this.triggers += 1
    this.waiting.push(at)
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => this.fire(), DEBOUNCE_MS)
  }

  get busy(): boolean {
    return this.timer !== null || this.running > 0
  }

  /** An event is waiting for its quiet moment: the request has not gone out yet. */
  get scheduled(): boolean {
    return this.timer !== null
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  private fire(): void {
    this.timer = null
    const answered = this.waiting.splice(0)
    this.reloads += 1
    this.running += 1
    void this.reload()
      .catch(() => {})
      .finally(() => {
        const done = performance.now()
        for (const at of answered) this.screen.push(done - at)
        this.running -= 1
      })
  }
}

const CHECK_SESSION = (login: string) => `Есть ли сеанс tok-${login} в базе (load:seed создаёт их для всех), и тот ли адрес сервера?`

/** The client could not start: the session is not there, the live channel does not open. Its text says what to check. */
export class StartError extends Error {}

class SimClient {
  phase: Phase = 'start'
  socketLost = false
  readonly cookie: string
  readonly list: Reloader
  readonly unread: Reloader
  readonly bell: Reloader
  private body: Buffer | null = null
  private parsed: { body: Buffer; value: WorkspaceDto } | null = null
  private socket: WebSocket | null = null
  private stopping = false

  constructor(
    readonly index: number,
    readonly login: string,
    private readonly api: Api,
    private readonly rec: Recorder,
  ) {
    this.cookie = cookieOf(login)
    this.list = new Reloader(async () => {
      const reply = await this.call('GET', '/api/workspace')
      if (reply.status === 200) this.body = reply.body
    })
    this.unread = new Reloader(() => this.call('GET', '/api/chats/unread'))
    this.bell = new Reloader(() => this.call('GET', '/api/notifications/unread'))
  }

  /** One request, counted. */
  async call(method: string, path: string, json?: unknown): Promise<Reply> {
    const label = labelOf(method, path)
    const id = this.rec.begin(label, this.phase)
    try {
      const reply = await this.api.request(method, path, { cookie: this.cookie, json })
      this.rec.requests.push({ label, phase: this.phase, ms: reply.ms, bytes: reply.bytes, status: reply.status })
      return reply
    } finally {
      this.rec.end(id)
    }
  }

  /** The live channel first, before the heavy loads: on a server that is already busy its handshake would wait in the same queue. */
  connect(): Promise<void> {
    return this.open()
  }

  /** What the web does when it opens: the list and the two counters. */
  async load(): Promise<void> {
    const [list] = await Promise.all([
      this.call('GET', '/api/workspace'),
      this.call('GET', '/api/chats/unread'),
      this.call('GET', '/api/notifications/unread'),
    ])
    if (list.status !== 200) {
      const why = list.status === 0 ? `нет ответа (${list.error})` : `HTTP ${list.status}`
      throw new StartError(`«${this.login}»: GET /api/workspace — ${why}. ${CHECK_SESSION(this.login)}`)
    }
    this.body = list.body
  }

  private open(): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(this.api.wsUrl, { headers: { Cookie: this.cookie } })
      let opened = false
      const timer = setTimeout(() => {
        reject(new StartError(`«${this.login}»: сокет /api/ws не открылся за ${SOCKET_OPEN_SECONDS} с`))
        socket.close()
      }, SOCKET_OPEN_SECONDS * 1000)
      socket.onopen = () => {
        opened = true
        clearTimeout(timer)
        resolve()
      }
      socket.onmessage = (message) => this.frame(String(message.data), performance.now())
      socket.onerror = () => {
        clearTimeout(timer)
        if (!opened) reject(new StartError(`«${this.login}»: сокет /api/ws не открылся. ${CHECK_SESSION(this.login)}`))
      }
      socket.onclose = () => {
        clearTimeout(timer)
        if (!this.stopping) this.socketLost = true
        if (!opened) reject(new StartError(`«${this.login}»: сокет /api/ws закрылся, не открывшись. ${CHECK_SESSION(this.login)}`))
      }
      this.socket = socket
    })
  }

  private frame(data: string, at: number): void {
    let event: LiveEvent
    try {
      event = JSON.parse(data) as LiveEvent
    } catch {
      return
    }
    this.rec.events.push({ client: this.index, type: event.type, key: eventKey(event), at })
    this.follow(event)
    const reactions = reactionsTo(event)
    if (reactions.workspace) this.list.trigger(at)
    if (reactions.unread) this.unread.trigger(at)
    if (reactions.bell) this.bell.trigger(at)
  }

  /** What the web does with a task that comes in an event, without a request: the list changes in place, so the next action is chosen on it. */
  private follow(event: LiveEvent): void {
    if (event.type !== 'task.changed' && event.type !== 'task.removed') return
    const list = this.snapshot()
    if (list) list.tasks = [...applyToList(list.tasks, event, list.doneSince)]
  }

  /** The list as the client has it now (the last answer, with the events since, read when first needed: the reads are the only costly part). */
  snapshot(): WorkspaceDto | null {
    if (!this.body) return null
    if (this.parsed?.body !== this.body) this.parsed = { body: this.body, value: JSON.parse(this.body.toString('utf8')) as WorkspaceDto }
    return this.parsed.value
  }

  get busy(): boolean {
    return this.list.busy || this.unread.busy || this.bell.busy
  }

  /** Reloads that are waiting for their 300 ms and have not asked yet. */
  get scheduledReloads(): number {
    return [this.list, this.unread, this.bell].filter((reloader) => reloader.scheduled).length
  }

  stop(): void {
    this.stopping = true
    this.list.stop()
    this.unread.stop()
    this.bell.stop()
    this.socket?.close()
  }
}

// ---------- the report ----------

export interface AddressStats {
  label: string
  requests: number
  /** Per minute over the time of the run (the first action to the last answer). */
  perMinute: number
  /** No answer, or an answer of 400 and above. */
  errors: number
  avgBytes: number | null
  /** Of the answered ones. */
  ms: Summary
  /** Asked, and no answer by the end of the time given (a server that cannot keep up). */
  unfinished: number
  /** How long the longest of them had been waiting. */
  longestWaitMs: number | null
}

export interface ReloadStats {
  /** Events that start this reload. */
  triggerEvents: number
  reloads: number
  /** Reloads per event that starts them (a burst within 300 ms costs one); null with no events. */
  perTriggerEvent: number | null
  /** Reloads per action that worked: how many clients reload for one action. */
  perAction: number | null
  /** From the arrival of an event to the end of the reload that answers it. */
  eventToScreenMs: Summary
}

export type ServerLoad =
  | { pid: number; cpuSeconds: number; wallSeconds: number; cpuPercentOfOneCore: number; logicalCores: number }
  | { pid: number | null; skipped: string }

export interface RunReport {
  base: string
  startedAt: string
  options: { clients: number; seconds: number; actionsPerSecond: number; owner: string }
  clients: ClientSeat[]
  actions: {
    sent: number
    ok: number
    /** Sent, and no answer by the end. */
    unanswered: number
    skipped: number
    /** Statuses of those that did not work, by status. */
    failures: Record<string, number>
    byKind: Record<ActionKind, { sent: number; ok: number }>
  }
  events: { total: number; byType: Record<string, number> }
  addresses: AddressStats[]
  start: AddressStats[]
  reloads: { list: ReloadStats; unread: ReloadStats; bell: ReloadStats }
  /** From sending an action to its event at each client that got it. */
  actionToEvent: { pairs: number; recipientsPerAction: number | null; actionsWithoutEvent: number; ms: Summary }
  server: ServerLoad
  /** How busy the whole machine was before the run and during it (cpu.ts): a busy one makes every number larger. */
  machine: MachineLoad
  seconds: { window: number; total: number }
  /** Requests and reloads still waiting when the time given to finish ran out. */
  unfinished: number
  socketsLost: number
}

function addressStats(
  records: readonly RequestRecord[],
  waiting: readonly { label: string; startedAt: number }[],
  seconds: number,
  now: number,
): AddressStats[] {
  const labels = new Set([...records.map((record) => record.label), ...waiting.map((request) => request.label)])
  return [...labels]
    .map((label) => {
      const list = records.filter((record) => record.label === label)
      const stuck = waiting.filter((request) => request.label === label)
      return {
        label,
        requests: list.length,
        perMinute: seconds > 0 ? round((list.length / seconds) * 60) : 0,
        errors: list.filter((record) => record.status === 0 || record.status >= 400).length,
        avgBytes: list.length > 0 ? Math.round(list.reduce((total, record) => total + record.bytes, 0) / list.length) : null,
        ms: summarize(list.filter((record) => record.status > 0).map((record) => record.ms)),
        unfinished: stuck.length,
        longestWaitMs: stuck.length > 0 ? round(Math.max(...stuck.map((request) => now - request.startedAt))) : null,
      }
    })
    .sort((a, b) => b.requests + b.unfinished - (a.requests + a.unfinished) || a.label.localeCompare(b.label))
}

function reloadStats(reloaders: readonly Reloader[], actionsOk: number): ReloadStats {
  const triggerEvents = reloaders.reduce((total, reloader) => total + reloader.triggers, 0)
  const reloads = reloaders.reduce((total, reloader) => total + reloader.reloads, 0)
  return {
    triggerEvents,
    reloads,
    perTriggerEvent: triggerEvents > 0 ? round(reloads / triggerEvents, 2) : null,
    perAction: actionsOk > 0 ? round(reloads / actionsOk, 2) : null,
    eventToScreenMs: summarize(reloaders.flatMap((reloader) => reloader.screen)),
  }
}

/** For each action that worked, the delay until each client that got its event; the earliest event of the key at or after the send. */
function actionToEvent(rec: Recorder): RunReport['actionToEvent'] {
  const byKey = new Map<string, EventRecord[]>()
  for (const event of rec.events) if (event.key) byKey.set(event.key, [...(byKey.get(event.key) ?? []), event])
  const delays: number[] = []
  let withKey = 0
  let without = 0
  for (const action of rec.actions) {
    if (!action.key) continue
    withKey += 1
    const first = new Map<number, number>()
    for (const event of byKey.get(action.key) ?? []) {
      if (event.at < action.startedAt) continue
      first.set(event.client, Math.min(first.get(event.client) ?? Infinity, event.at))
    }
    if (first.size === 0) without += 1
    for (const at of first.values()) delays.push(at - action.startedAt)
  }
  return {
    pairs: delays.length,
    recipientsPerAction: withKey > 0 ? round(delays.length / withKey, 1) : null,
    actionsWithoutEvent: without,
    ms: summarize(delays),
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export interface RunOptions {
  base: string
  /** The login of the owner: the first client, whose list tells who the others are. */
  owner: string
  clients: number
  seconds: number
  /** Default ACTIONS_PER_SECOND; the commands do not change it, the tests do. */
  actionsPerSecond?: number
  drainSeconds?: number
  /** How long the machine is watched in silence before the first request (cpu.ts); the tests shorten it. */
  baselineMs?: number
  /** The server process, to read its processor time; without it the CPU line says so. */
  serverPid?: number | null
  log?: (line: string) => void
}

/** The kinds of action in the order to try them: a weighted draw without repeats, so a kind with nothing to do falls to the next. */
function kindsInOrder(rng: Rng): ActionKind[] {
  const rest = [...ACTION_MIX]
  const order: ActionKind[] = []
  while (rest.length > 0) {
    const pick = rng.weighted(rest, ([, weight]) => weight)
    order.push(pick[0])
    rest.splice(rest.indexOf(pick), 1)
  }
  return order
}

export async function runLoad(options: RunOptions): Promise<RunReport> {
  const log = options.log ?? (() => {})
  const rate = options.actionsPerSecond ?? ACTIONS_PER_SECOND
  const api = new Api(options.base)
  const rec = new Recorder()
  const clients: SimClient[] = []
  const startedAt = new Date().toISOString()
  try {
    const closeMachine = await watchMachine(options.baselineMs)
    // The owner first: his list is the directory, and tells who the other clients are.
    const first = new SimClient(0, options.owner, api, rec)
    clients.push(first)
    log(`Запускаю клиентов (${options.clients})…`)
    await first.connect()
    await first.load()
    const users = first.snapshot()!.users
    const seats = pickClients(users, options.clients, options.owner)
    const rest = seats.slice(1).map((seat, k) => new SimClient(k + 1, seat.login, api, rec))
    clients.push(...rest)
    // A little apart, as people open the app one after another: every live channel first, then the first loads.
    const apart = (work: (client: SimClient) => Promise<void>) =>
      Promise.all(
        rest.map(async (client, k) => {
          await sleep(k * STAGGER_MS)
          await work(client)
        }),
      )
    await apart((client) => client.connect())
    await apart((client) => client.load())
    for (const client of clients) client.phase = 'run'
    log(`Клиенты готовы. Нагрузка ${options.seconds} с, действие ${rate} в секунду.`)

    const rng = createRng(GENERATOR_SEED)
    const cpuBefore = options.serverPid ? await processCpuSeconds(options.serverPid) : null
    const machineFrom = cpuTimes()
    const t0 = performance.now()
    const total = Math.floor(options.seconds * rate)
    for (let i = 0; i < total; i += 1) {
      await sleep(Math.max(0, t0 + (i * 1000) / rate - performance.now()))
      const client = clients[rng.int(0, clients.length - 1)]!
      void play(client, rng, rec).catch(() => {
        rec.failedToPlay += 1
      })
    }

    // Let the events and the reloads they cause come in; wait for the server to finish, up to the time given.
    await sleep(GRACE_MS)
    const deadline = performance.now() + (options.drainSeconds ?? DRAIN_SECONDS) * 1000
    while ((rec.pending.size > 0 || clients.some((client) => client.busy)) && performance.now() < deadline) await sleep(100)
    const end = performance.now()
    const waiting = [...rec.pending.values()]
    const unfinished = waiting.length + clients.reduce((total, client) => total + client.scheduledReloads, 0)
    const machine: MachineLoad = { ...closeMachine(), busyDuringPercent: busyPercent(machineFrom, cpuTimes()) }
    const cpuAfter = options.serverPid ? await processCpuSeconds(options.serverPid) : null

    const wall = (end - t0) / 1000
    const run = rec.requests.filter((record) => record.phase === 'run')
    const worked = (action: ActionRecord) => action.status !== null && action.status >= 200 && action.status < 300
    const ok = rec.actions.filter(worked)
    const byKind = Object.fromEntries(ACTION_MIX.map(([kind]) => [kind, { sent: 0, ok: 0 }])) as RunReport['actions']['byKind']
    const failures: Record<string, number> = {}
    for (const action of rec.actions) {
      byKind[action.kind].sent += 1
      if (worked(action)) byKind[action.kind].ok += 1
      else if (action.status !== null) failures[String(action.status)] = (failures[String(action.status)] ?? 0) + 1
    }
    const byType: Record<string, number> = {}
    for (const event of rec.events) byType[event.type] = (byType[event.type] ?? 0) + 1

    let server: ServerLoad
    if (!options.serverPid) server = { pid: null, skipped: 'не задан --server-pid' }
    else if (cpuBefore === null || cpuAfter === null) server = { pid: options.serverPid, skipped: 'время процессора не прочиталось (только Windows; процесс должен быть жив)' }
    else {
      const cpuSeconds = cpuAfter - cpuBefore
      server = {
        pid: options.serverPid,
        cpuSeconds: round(cpuSeconds),
        wallSeconds: round(wall),
        cpuPercentOfOneCore: round((cpuSeconds / wall) * 100),
        logicalCores: os.cpus().length,
      }
    }

    return {
      base: options.base,
      startedAt,
      options: { clients: options.clients, seconds: options.seconds, actionsPerSecond: rate, owner: options.owner },
      clients: seats,
      actions: {
        sent: rec.actions.length,
        ok: ok.length,
        unanswered: rec.actions.filter((action) => action.status === null).length,
        skipped: rec.skipped + rec.failedToPlay,
        failures,
        byKind,
      },
      events: { total: rec.events.length, byType },
      addresses: addressStats(run, waiting.filter((request) => request.phase === 'run'), wall, end),
      start: addressStats(
        rec.requests.filter((record) => record.phase === 'start'),
        waiting.filter((request) => request.phase === 'start'),
        0,
        end,
      ),
      reloads: {
        list: reloadStats(clients.map((client) => client.list), ok.length),
        unread: reloadStats(clients.map((client) => client.unread), ok.length),
        bell: reloadStats(clients.map((client) => client.bell), ok.length),
      },
      actionToEvent: actionToEvent(rec),
      server,
      machine,
      seconds: { window: options.seconds, total: round(wall) },
      unfinished,
      socketsLost: clients.filter((client) => client.socketLost).length,
    }
  } finally {
    for (const client of clients) client.stop()
    api.close()
  }
}

/** One action of one client: decided on the client's own copy of the list, sent, written down. */
async function play(client: SimClient, rng: Rng, rec: Recorder): Promise<void> {
  const snapshot = client.snapshot()
  if (!snapshot) {
    rec.skipped += 1
    return
  }
  const today = moscowParts(new Date()).date
  let action = null
  for (const kind of kindsInOrder(rng)) {
    action = chooseAction(kind, snapshot, rng, today)
    if (action) break
  }
  if (!action) {
    rec.skipped += 1
    return
  }
  // Written down when sent, so an action the server never answered is counted too.
  const record: ActionRecord = { kind: action.kind, startedAt: performance.now(), status: null, key: null }
  rec.actions.push(record)
  const reply = await client.call(action.method, action.path, action.json)
  record.status = reply.status
  if (reply.status >= 200 && reply.status < 300) record.key = expectedEventKey(action, jsonOf<{ id?: string }>(reply))
}
