// load:measure — the main «before» and «after» of «Долг» 16: the size of an answer (as it is and gzipped, the server does not
// compress) and the time of the same request sent several times in a row, for the owner and for an employee. One client, no
// events, nothing else on the server: the numbers are the cost of a single answer.
import { watchMachine, type MachineLoad } from './cpu'
import { Api, cookieOf, jsonOf, type Reply } from './http'
import { gzipBytes, summarize, type Summary } from './stats'

export interface EndpointMeasure {
  path: string
  /** HTTP status of the answers; the first bad one if any. */
  status: number
  bytes: number | null
  gzipBytes: number | null
  /** The first request, not counted in `ms`: the cold one. */
  coldMs: number | null
  ms: Summary
  /** What the answer holds, in words: «10000 задач». */
  facts: string | null
  errors: number
}

export interface PersonMeasure {
  login: string
  role: string | null
  /** Tasks in the list the person gets. */
  tasks: number | null
  endpoints: EndpointMeasure[]
}

export interface MeasureReport {
  base: string
  startedAt: string
  runs: number
  /** How busy the machine was before and during the measurement (cpu.ts): a busy one makes every number larger. */
  machine: MachineLoad
  people: PersonMeasure[]
}

export interface MeasureOptions {
  base: string
  logins: readonly string[]
  runs: number
  /** How long the machine is watched in silence before the first request (cpu.ts); the tests shorten it. */
  baselineMs?: number
  log?: (line: string) => void
}

interface Probe {
  path: string
  /** A line about the contents of the first answer. */
  facts: (answer: unknown) => { text: string; tasks?: number; role?: string } | null
}

const PROBES: Probe[] = [
  {
    path: '/api/workspace',
    facts: (answer) => {
      const list = answer as { tasks?: unknown[]; users?: unknown[]; me?: { role?: string } } | null
      return list?.tasks ? { text: `${list.tasks.length} задач, ${list.users?.length ?? 0} человек`, tasks: list.tasks.length, role: list.me?.role } : null
    },
  },
  {
    path: '/api/chats/unread',
    facts: (answer) => {
      const unread = answer as { general?: number; tasks?: object; chats?: object } | null
      return unread?.tasks ? { text: `чатов задач с новым: ${Object.keys(unread.tasks).length}, в общем чате: ${unread.general ?? 0}` } : null
    },
  },
  {
    path: '/api/notifications/unread',
    facts: (answer) => {
      const unread = answer as { count?: number } | null
      return unread && typeof unread.count === 'number' ? { text: `непрочитанных: ${unread.count}` } : null
    },
  },
]

export async function measure(options: MeasureOptions): Promise<MeasureReport> {
  const log = options.log ?? (() => {})
  const api = new Api(options.base)
  try {
    const closeMachine = await watchMachine(options.baselineMs)
    const people: PersonMeasure[] = []
    for (const login of options.logins) {
      const cookie = cookieOf(login)
      const person: PersonMeasure = { login, role: null, tasks: null, endpoints: [] }
      for (const probe of PROBES) {
        log(`${login}: ${probe.path}…`)
        const cold: Reply = await api.request('GET', probe.path, { cookie })
        const result: EndpointMeasure = {
          path: probe.path,
          status: cold.status,
          bytes: null,
          gzipBytes: null,
          coldMs: cold.status > 0 ? cold.ms : null,
          ms: summarize([]),
          facts: null,
          errors: cold.status === 200 ? 0 : 1,
        }
        person.endpoints.push(result)
        // No session, no such route, a server that is down: the answer is the same every time, no point timing it.
        if (cold.status !== 200) {
          if (cold.status === 401) break
          continue
        }
        const facts = probe.facts(jsonOf(cold))
        result.facts = facts?.text ?? null
        if (facts?.role) person.role = facts.role
        if (facts?.tasks !== undefined) person.tasks = facts.tasks
        result.bytes = cold.bytes
        result.gzipBytes = gzipBytes(cold.body)
        const times: number[] = []
        for (let i = 0; i < options.runs; i += 1) {
          const reply = await api.request('GET', probe.path, { cookie })
          if (reply.status !== 200) {
            result.errors += 1
            continue
          }
          result.bytes = reply.bytes
          times.push(reply.ms)
        }
        result.ms = summarize(times)
      }
      people.push(person)
    }
    return { base: options.base, startedAt: new Date().toISOString(), runs: options.runs, machine: closeMachine(), people }
  } finally {
    api.close()
  }
}
