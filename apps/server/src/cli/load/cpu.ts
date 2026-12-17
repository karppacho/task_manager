// Processor time: of the server process (the CPU line of load:run) and of the whole machine (how quiet it was when a number was taken).
// Node cannot read another process's time itself; on Windows (the check machine) PowerShell's Get-Process can.
import { execFile } from 'node:child_process'
import os from 'node:os'
import { round } from './stats'

/** Seconds of processor time (kernel and user) the process has used so far; null when it cannot be read (no such process, not Windows). */
export function processCpuSeconds(pid: number): Promise<number | null> {
  if (process.platform !== 'win32' || !Number.isInteger(pid) || pid <= 0) return Promise.resolve(null)
  const command = `(Get-Process -Id ${pid}).TotalProcessorTime.TotalSeconds.ToString([cultureinfo]::InvariantCulture)`
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { timeout: 30_000, windowsHide: true }, (error, stdout) => {
      const seconds = Number(String(stdout).trim())
      resolve(error || !Number.isFinite(seconds) ? null : seconds)
    })
  })
}

/** Idle and total processor time of all logical cores together, in ms, at one moment. */
export interface CpuTimes {
  idle: number
  total: number
}

export function cpuTimes(): CpuTimes {
  let idle = 0
  let total = 0
  for (const { times } of os.cpus()) {
    idle += times.idle
    total += times.user + times.nice + times.sys + times.idle + times.irq
  }
  return { idle, total }
}

/** How much of the processor time between two samples was used by anything at all, in percent; null when no time passed. */
export function busyPercent(from: CpuTimes, to: CpuTimes): number | null {
  const total = to.total - from.total
  return total > 0 ? round(100 * (1 - (to.idle - from.idle) / total), 0) : null
}

/** How quiet the machine was around a measurement: the whole machine, every process on it, ours included. */
export interface MachineLoad {
  cores: number
  /** In the pause before the first request: the load of everything else. */
  busyBeforePercent: number | null
  /** While the numbers were taken. */
  busyDuringPercent: number | null
}

/** Above this share of busy time in the pause before a measurement, the numbers are not the code's alone. */
export const BUSY_BEFORE_WARNING_PERCENT = 40

/** Watches the machine for `pauseMs` and gives back a function that closes the picture when the measurement is over. */
export async function watchMachine(pauseMs = 2000): Promise<() => MachineLoad> {
  const first = cpuTimes()
  await new Promise<void>((resolve) => setTimeout(resolve, pauseMs))
  const second = cpuTimes()
  const busyBeforePercent = busyPercent(first, second)
  return () => ({ cores: os.cpus().length, busyBeforePercent, busyDuringPercent: busyPercent(second, cpuTimes()) })
}
