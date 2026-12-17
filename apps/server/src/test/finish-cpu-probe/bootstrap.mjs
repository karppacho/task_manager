// Offline one-shot bootstrap diagnostic. No runLoad/measure/app/DB or network calls.
import { readFile, writeFile, open, mkdir, unlink } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import dgram from 'node:dgram';
import dns from 'node:dns';

const FILE = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(FILE), '../../../../..');
const BASE = process.env.FINISH_BASE_SHA;
const OBSERVER = process.env.FINISH_OBSERVER_SHA;
const SOURCES = {
  baseline: { root: path.resolve(ROOT, '../tm-finish-baseline'), sha: process.env.FINISH_BASELINE_SHA },
  candidate: { root: path.resolve(ROOT, '../tm-finish-candidate'), sha: process.env.FINISH_CANDIDATE_SHA },
};
const OUT = path.join(ROOT, '.tmp/finish-cpu-probe');
const LOCK = path.join(OUT, 'cpu-window.lock');
const exec = promisify(execFile);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const need = (ok, code) => { if (!ok) throw new Error(code); };
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const sourceFile = (source, file) => path.join(source.root, 'apps/server/src/cli/load', file + '.ts');
const helperFile = (file) => path.join(ROOT, 'apps/server/src/test/finish-observer', file + '.ts');
const importFile = (file) => import(pathToFileURL(file).href);

async function frozen(kind, approved) {
  need([BASE, OBSERVER, SOURCES[kind]?.sha].every(value => /^[a-f0-9]{40}$/.test(value)), 'SOURCE_SHAS_REQUIRED');
  need(SOURCES[kind] && /^[a-f0-9]{40}$/.test(approved), 'EXACT_KIND_AND_PROBE_SHA_REQUIRED');
  const git = async (root, ...args) => (await exec('git', ['-C', root, ...args], { timeout: 3000, windowsHide: true, maxBuffer: 100000 })).stdout.trim();
  need(path.basename(ROOT) === 'tm-finish-l-cpu-probe' && await git(ROOT, 'branch', '--show-current') === 'finish/l-cpu-probe', 'WRONG_PROBE_WORKTREE');
  for (const [root, expected] of [[ROOT, approved], [SOURCES[kind].root, SOURCES[kind].sha]]) {
    need(await git(root, 'rev-parse', 'HEAD') === expected, 'SOURCE_HEAD_CHANGED');
    need(await git(root, 'status', '--porcelain', '--untracked-files=no') === '', 'SOURCE_TRACKED_DIRTY');
  }
  await git(ROOT, 'diff', '--quiet', BASE, approved, '--', 'apps/server/src/test/finish-observer', 'apps/server/src/test/finish-load');
  await git(ROOT, 'diff', '--quiet', OBSERVER, BASE, '--', 'apps/server/src/test/finish-observer');
}

// The parent stays outside actual TS imports. Quiet sampling is bounded and precedes the fresh child.
function cpuTimes() {
  let total = 0, idle = 0;
  for (const { times } of os.cpus()) { idle += times.idle; total += times.user + times.nice + times.sys + times.idle + times.irq; }
  return { idle, total };
}
async function settleQuiet(samples) {
  await sleep(3000);
  for (let n = 0; n < 3; n++) {
    const before = cpuTimes(); await sleep(2000); const after = cpuTimes();
    const total = after.total - before.total;
    const percent = total > 0 ? Math.round(100 * (1 - (after.idle - before.idle) / total)) : null;
    samples.push({ utc: new Date().toISOString(), busyPercent: percent });
    need(Number.isFinite(percent) && percent >= 0 && percent <= 40, 'PRE_BOOTSTRAP_QUIET_FAILED');
  }
  return samples;
}

async function bootstrap(kind, nonce) {
  const source = SOURCES[kind]; need(source && /^[a-f0-9-]{36}$/.test(nonce), 'INVALID_CHILD_IDENTITY');
  const started = performance.now();
  const stages = [];
  const stage = (name) => stages.push({ name, utc: new Date().toISOString(), elapsedMs: performance.now() - started, cumulativeCpuUs: process.cpuUsage() });
  const restore = [];
  const denied = [];
  const block = (object, name) => {
    const original = object[name];
    object[name] = function () { denied.push(name); throw new Error('OFFLINE_NETWORK_DISABLED'); };
    restore.push(() => { object[name] = original; });
  };
  // Deny transport, listeners, DNS, fetch and WebSocket construction before fixed local TS imports.
  for (const [object, names] of [[net, ['connect', 'createConnection', 'createServer']], [net.Socket.prototype, ['connect']],
    [net.Server.prototype, ['listen']], [tls, ['connect', 'createServer']], [http, ['request', 'get', 'createServer']],
    [https, ['request', 'get', 'createServer']], [dgram, ['createSocket']], [dns, ['lookup', 'resolve']], [globalThis, ['fetch']]]) {
    for (const name of names) block(object, name);
  }
  let metrics, observer, Native;
  stage('entry-and-network-deny-installed');
  try {
    const { processMetrics } = await importFile(helperFile('metrics'));
    const { observeClient } = await importFile(helperFile('client'));
    stage('observer-helpers-imported');
    const { Api, cookieOf } = await importFile(sourceFile(source, 'http'));
    need(typeof cookieOf === 'function', 'COOKIE_EXPORT_MISSING'); stage('api-imported');
    metrics = processMetrics(); observer = observeClient(Api, nonce.replaceAll('-', ''), 3505); stage('observers-initialized');
    Native = globalThis.WebSocket; stage('native-websocket-read');
    const { reactionsTo } = await importFile(sourceFile(source, 'reactions'));
    globalThis.WebSocket = class extends Native {
      constructor(...args) {
        denied.push('WebSocket'); throw new Error('OFFLINE_NETWORK_DISABLED');
        // Unreachable constructor body mirrors1407; no instance/socket may be created by this probe.
        super(...args);
        this.addEventListener('message', (message) => {
          try {
            const event = JSON.parse(String(message.data));
            if (!event || typeof event.type !== 'string') throw new Error('Invalid event');
            const reaction = reactionsTo(event);
            const ordinary = (event.type === 'task.changed' && !!event.task) || event.type === 'task.removed';
            if (ordinary) observer.probe.ordinaryEvents++;
            if (reaction.workspace) {
              observer.probe.workspaceTriggers++;
              if (ordinary) observer.probe.ordinaryWorkspaceTriggers++;
              if (event.type === 'tasks.resync' || event.type === 'directory.changed') observer.probe.allowedWorkspaceTriggers++;
            }
          } catch { observer.probe.wsJsonErrors++; }
        });
      }
    };
    stage('reactions-import-and-websocket-definition');
    const args = await importFile(sourceFile(source, 'args'));
    const cpu = await importFile(sourceFile(source, 'cpu')); stage('args-and-cpu-imported');
    const ownCpuSeconds = await cpu.processCpuSeconds(process.pid);
    need(Number.isFinite(ownCpuSeconds), 'OWN_PROCESS_CPU_UNAVAILABLE'); stage('own-process-cpu-helper-complete');
    const runner = await importFile(sourceFile(source, 'runner'));
    need(typeof runner.runLoad === 'function', 'RUNNER_EXPORT_MISSING'); stage('runner-imported-without-call');
    args.parseRunArgs(['--base', 'http://127.0.0.1:3505', '--clients', '100', '--seconds', '60', '--server-pid', String(process.pid), '--full']);
    observer.phase('startup'); metrics.mark('startup'); stage('before-native-watchMachine');
    const cpuStart = process.cpuUsage(); const windowStart = performance.now(); const windowUtc = new Date().toISOString();
    const machineDone = await cpu.watchMachine(2000); // Only this native2s window; no runLoad/measure or HTTP follows.
    const windowElapsedMs = performance.now() - windowStart; const ownWindowCpuUs = process.cpuUsage(cpuStart);
    const machine = machineDone(); stage('native-watchMachine-complete');
    observer.close();
    const client = observer.report(); const processReport = metrics.close(); metrics = undefined; observer = undefined;
    need(denied.length === 0 && client.requests.length === 0 && client.failures.length === 0, 'OFFLINE_BOUNDARY_VIOLATED');
    need(Number.isFinite(machine.busyBeforePercent), 'CPU_SAMPLE_UNAVAILABLE'); stage('observers-closed');
    const oneCorePercent = (ownWindowCpuUs.user + ownWindowCpuUs.system) / (windowElapsedMs * 10);
    return { completed: true, offlineOnly: true, kind, pid: process.pid, nonce, node: process.version, source,
      observerReference: OBSERVER, helperPaths: [helperFile('metrics'), helperFile('client')],
      importedSourcePaths: ['http', 'reactions', 'args', 'cpu', 'runner'].map((name) => sourceFile(source, name)),
      entryPerformanceMs: started, stages, ownCpuSecondsBeforeRunner: ownCpuSeconds, cumulativeCpuUs: process.cpuUsage(),
      nativeWindow: { utc: windowUtc, elapsedMs: windowElapsedMs, machine, ownWindowCpuUs, ownCpuPercentOneCore: oneCorePercent, ownCpuPercentAllLogicalCores: oneCorePercent / os.cpus().length },
      counters: { transportAttempts: denied.length, httpRequests: client.requests.length, failures: client.failures, probe: client.probe }, processMetrics: processReport,
      boundary: 'Offline bootstrap sample, not a load retry or matched app profile. Parent quiet precedes a fresh child. Native busyDuring is immediate-only. No server/DB/network; ownPID replaces serverPID. Guard/static import order differs from1407.' };
  } finally {
    observer?.close(); metrics?.close(); if (Native) globalThis.WebSocket = Native;
    for (const undo of restore.reverse()) undo();
  }
}

async function parent(kind, approved) {
  await frozen(kind, approved);
  const artifactOut = path.join(OUT, approved);
  await mkdir(artifactOut, { recursive: true });
  const output = path.join(artifactOut, kind + '.json');
  const owner = JSON.stringify({ pid: process.pid, nonce: randomUUID(), kind });
  await writeFile(LOCK, owner, { flag: 'wx', mode: 0o600 });
  let handle, child, timer;
  const result = { completed: false, source: SOURCES[kind], probeSha: approved, output, failure: null };
  try {
    handle = await open(output, 'wx', 0o600); // One artifact per version and approved SHA; no automatic repeat.
    result.stage = 'quiet'; result.quiet = [];
    await settleQuiet(result.quiet);
    result.stage = 'bootstrap';
    const nonce = randomUUID();
    const env = {};
    for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'COMSPEC', 'ComSpec', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE']) if (process.env[key]) env[key] = process.env[key];
    child = spawn(process.execPath, ['--import', 'tsx', FILE, '--child', kind, nonce], { cwd: path.join(SOURCES[kind].root, 'apps/server'), env, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    result.childPid = child.pid;
    let report;
    child.once('message', (value) => { report = value; });
    const code = await new Promise((resolve, reject) => {
      timer = setTimeout(() => { child.kill('SIGTERM'); reject(new Error('OWN_CHILD_TIMEOUT')); }, 45000);
      child.once('error', reject); child.once('exit', (value) => resolve(value));
    });
    clearTimeout(timer);
    need(code === 0 && report?.completed && report.pid === child.pid && report.nonce === nonce && report.kind === kind, 'OWN_CHILD_REPORT_FAILED');
    result.bootstrap = report; result.childExited = true;
    await frozen(kind, approved); result.completed = true;
  } catch { result.failure = 'Offline diagnostic stopped; preserve this artifact, no automatic retry'; }
  finally {
    clearTimeout(timer);
    if (child && child.exitCode === null && child.signalCode === null) {
      let exitTimer;
      const exited = new Promise((resolve) => {
        child.once('exit', () => { clearTimeout(exitTimer); resolve(true); });
        exitTimer = setTimeout(() => resolve(false), 5000);
      });
      child.kill('SIGTERM'); result.childExited = await exited;
    }
    if (child && (child.exitCode !== null || child.signalCode !== null)) result.childExited = true;
    if (child && !result.childExited) { result.completed = false; result.failure = 'Own child exit unconfirmed; preserve lock and inspect its exact PID'; result.lockRetained = true; }
    if (handle) { try { await handle.writeFile(JSON.stringify(result, null, 2) + '\n'); } finally { await handle.close(); } }
    if (!result.lockRetained) { need(await readFile(LOCK, 'utf8') === owner, 'LOCK_OWNER_CHANGED'); await unlink(LOCK); }
  }
  console.log(JSON.stringify({ completed: result.completed, output, sha256: handle ? sha(await readFile(output)) : null }));
  if (!result.completed) process.exitCode = 1;
}

try {
  const [mode, kind, approval, ...extra] = process.argv.slice(2);
  need(extra.length === 0, 'EXACT_ARGUMENTS_REQUIRED');
  if (mode === '--child') {
    const report = await bootstrap(kind, approval);
    need(process.connected, 'OWN_IPC_REQUIRED'); process.send(report, () => process.disconnect());
  } else await parent(mode, kind);
} catch { console.error('Offline bootstrap probe stopped'); process.exitCode = 1; if (process.connected) process.disconnect(); }
