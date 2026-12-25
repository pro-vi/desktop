import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs/promises';
import { text } from 'node:stream/consumers';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { readState, readToken } from './state.mjs';
import { parseChatGptCompatibilityStatus } from './chatgpt-compatibility.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function fileExists(p) {
  try {
    await fs.stat(p);
    return true;
  } catch {
    return false;
  }
}

// The electron package downloads a missing binary when it is run. From here that
// can outlast the start limit unseen, and two at once can leave a binary that never
// starts, so a missing one is an error. path.txt names the binary, and is the last
// file the installer writes (electron 45.8.2).
export async function electronInstalled() {
  const folder = path.resolve(__dirname, 'node_modules', 'electron');
  const binary = await fs.readFile(path.join(folder, 'path.txt'), 'utf8').catch(() => '');
  return binary !== '' && await fileExists(path.join(folder, 'dist', binary));
}

const majorOf = (version) => /\d+/.exec(String(version || ''))?.[0] ?? null;

// A checkout moved to another commit can still hold the packages of the old one.
// Electron 39 deletes what sites saved in IndexedDB in a profile that 45 has used
// (39.8.10 after 45.8.2), so an app never starts on a major version other than its own.
async function assertElectronVersion() {
  const { devDependencies } = JSON.parse(await fs.readFile(path.join(__dirname, 'package.json'), 'utf8'));
  const wanted = majorOf(devDependencies?.electron);
  const found = majorOf(await fs.readFile(path.join(__dirname, 'node_modules', 'electron', 'dist', 'version'), 'utf8').catch(() => ''));
  if (wanted && found !== wanted) {
    throw new Error(`wrong_electron_version: this commit needs Electron ${wanted}, and the installed version is ${found ?? 'unknown'}. Do not install in place while sessions use the packages in ${await fs.realpath(path.join(__dirname, 'node_modules'))}. "Packages of a checkout in use" in CLAUDE.md has the steps`);
  }
}

// Windows starts node_modules/.bin/electron.cmd, which Node spawns only
// through a shell, so there Electron's cli.js runs under this Node instead.
// Other platforms run node_modules/.bin/electron directly.
async function electronLaunch({ platform, env, needsBinary }) {
  const override = platform === 'win32' && String(env.AGENTIFY_DESKTOP_ELECTRON_BIN || '').trim();
  if (override) {
    return {
      command: override,
      argsPrefix: [],
      shell: /\.(cmd|bat)$/i.test(override)
    };
  }

  const link = path.resolve(__dirname, 'node_modules', '.bin', 'electron');
  if (needsBinary) {
    // Whoever replaces the packages of a checkout in use takes this link away first, and
    // for a moment the whole folder. This process has loaded packages from it, so it is
    // no checkout in which nobody has installed anything.
    if (!(await fileExists(platform === 'win32' ? path.join(__dirname, 'node_modules', 'electron') : link))) {
      throw new Error(`packages_being_replaced: the link that starts Electron is missing in ${__dirname}, as it is while its packages are replaced. Try again in a few minutes, and install nothing there meanwhile. If nobody is replacing them, run "npm ci" there`);
    }
    if (!(await electronInstalled())) {
      throw new Error(`missing_electron_binary: in one session only, run "npm run prepare" in ${__dirname}`);
    }
    await assertElectronVersion();
  }
  if (platform === 'win32') {
    const electronCli = path.resolve(__dirname, 'node_modules', 'electron', 'cli.js');
    return { command: process.execPath, argsPrefix: [electronCli], shell: false };
  }
  return { command: link, argsPrefix: [], shell: false };
}

async function loadConnection({ stateDir, env }) {
  const state = await readState(stateDir);
  const token = await readToken(stateDir, env);
  if (!state?.port || !state.serverId || !token) return null;
  return { baseUrl: `http://127.0.0.1:${state.port}`, token, serverId: state.serverId };
}

// Another program can hold the recorded port after the app quits, so the token
// is sent only once the reply names the app that wrote state.json. /health
// reads no provider page, so a hung tab cannot delay it.
async function isRecordedApp({ conn, fetchImpl, signal }) {
  const health = await fetchImpl(`${conn.baseUrl}/health`, { signal });
  const data = await health.json().catch(() => null);
  return health.status === 200 && data?.ok === true && data.serverId === conn.serverId;
}

const noReply = (cause) => new TypeError('fetch failed', { cause });

// Stands in for fetch, which gives up when a reply has not begun after 300 s
// (Node 24.14). A blocking /query replies only when its run ends. Failures keep
// fetch's shape, because callers report its message and cause. The whole reply
// is read before this resolves, so one cut off midway is a failure too.
function fetchWithoutTimeLimit(url, { method, headers, body, signal } = {}) {
  return new Promise((resolve, reject) => {
    const fail = (cause) => reject(signal?.aborted ? signal.reason : noReply(cause));
    // A connection of its own: a kept one can close just as it is reused.
    const request = http.request(url, { method, headers, signal, agent: false }, (res) => {
      text(res).then((reply) => resolve(new Response(reply || null, { status: res.statusCode }))).catch(fail);
    });
    request.on('error', fail);
    request.end(body);
  });
}

// No complete reply came from the app. An error reworded on its way here keeps
// the original as its cause.
export function isNoReply(error) {
  return [error, error?.cause].some((failure) => failure?.message === 'fetch failed');
}

// Gives up on an app that has not answered within limitMs: a hung page never
// answers, and most page reads in the app wait for it without a limit. The half
// minutes are counted, because in Node 24.14 one long timer also runs while a
// Mac sleeps.
export async function requestUnlessHung(request, { signal, limitMs = 5 * 60_000, ...options }) {
  const hung = new AbortController();
  const halfMinutes = Math.ceil(limitMs / 30_000);
  let silent = 0;
  const timer = setInterval(() => { if (++silent === halfMinutes) hung.abort(); }, 30_000);
  try {
    return await request({ ...options, signal: signal ? AbortSignal.any([signal, hung.signal]) : hung.signal });
  } catch (error) {
    if (!hung.signal.aborted || signal?.aborted) throw error;
    throw Object.assign(noReply(error), { silentMinutes: halfMinutes / 2 });
  } finally {
    clearInterval(timer);
  }
}

// How long the app was silent, when that is why a request failed. An error
// reworded on its way here keeps the original as its cause.
export function silentMinutes(error) {
  return error?.silentMinutes ?? (error?.cause ? silentMinutes(error.cause) : undefined);
}

export function normalizeDesktopStatus(data = {}) {
  return {
    ...(data && typeof data === 'object' && !Array.isArray(data) ? data : {}),
    compatibility: parseChatGptCompatibilityStatus(data?.compatibility)
  };
}

export async function requestJson({ baseUrl, token, method, path: pth, body, fetchImpl = fetchWithoutTimeLimit, signal }) {
  const res = await fetchImpl(`${baseUrl}${pth}`, {
    method,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`
    },
    body: body ? JSON.stringify(body) : undefined,
    signal
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.error) {
    const err = new Error(data?.message || data?.error || `http_${res.status}`);
    err.data = { status: res.status, body: data };
    throw err;
  }
  return data;
}

// This process can serve callers whose AGENTIFY_* variables differ, so an app
// started for one gets that caller's and never the process's own.
function appEnvironment(env) {
  const shared = Object.entries(process.env).filter(([name]) => !name.startsWith('AGENTIFY_'));
  return { ...Object.fromEntries(shared), ...env };
}

// The last start this process made for each state folder whose app has not answered
// yet. Several calls can wait for one app, and beside a start in progress a second
// one normally only ends again, so they share it. An app that failed to start runs
// on until someone closes its error box, so a start is shared only until the limit
// of the call that made it.
const starts = new Map();

function isStarting(stateDir) {
  const { launcher, limit } = starts.get(stateDir) ?? {};
  return launcher?.exitCode === null && launcher.signalCode === null && !limit.aborted;
}

export async function ensureDesktopRunning({
  stateDir,
  env = process.env,
  signal: callerSignal,
  fetchImpl = fetchWithoutTimeLimit,
  spawnImpl = spawn,
  timeoutMs = 30_000,
  // A test's stand-in app can end before the test does. The real app must not take
  // its place, signed out and on the real network. `node --test` sets the variable,
  // and a server that a test starts with its environment inherits it (Node 24.14.0).
  // bin/agentify-mcp-start removes it from the shared server, whose tests run in
  // copies of the checkout without Electron.
  start = !(process.env.NODE_TEST_CONTEXT && spawnImpl === spawn),
  showTabs = false,
  platform = process.platform
}) {
  const deadline = Date.now() + timeoutMs;
  const startup = AbortSignal.timeout(timeoutMs);
  const signal = callerSignal ? AbortSignal.any([callerSignal, startup]) : startup;
  callerSignal?.throwIfAborted();
  const findApp = async () => {
    const conn = await loadConnection({ stateDir, env });
    const found = conn && await isRecordedApp({ conn, fetchImpl, signal }).catch(() => false);
    if (!found || signal.aborted) return null;
    starts.delete(stateDir);
    return conn;
  };
  const running = await findApp();
  if (running) return running;
  if (!start) throw new Error('app_not_running');

  callerSignal?.throwIfAborted();
  const entry = path.join(__dirname, 'main.mjs');
  if (!(await fileExists(entry))) throw new Error('missing_desktop_entry');

  let spawned = false;
  let launcher;
  let launchError;
  while (Date.now() < deadline) {
    const conn = await findApp();
    if (conn) return conn;
    callerSignal?.throwIfAborted();
    if (launchError) throw launchError;
    if (signal.aborted || Date.now() >= deadline) break;
    // An app that finds another one on its folder exits normally. Retry after
    // that launcher exits, since an app that ends closes HTTP before it lets go
    // of the folder.
    const due = () => (!spawned || launcher?.exitCode === 0) && !isStarting(stateDir);
    // Looked for before each start, because the binary can go while this waits.
    // During the look another call can start the app.
    const launch = due() && await electronLaunch({ platform, env, needsBinary: spawnImpl === spawn });
    if (launch && due()) {
      launcher = spawnImpl(launch.command, [...launch.argsPrefix, entry], {
        detached: true,
        stdio: 'ignore',
        env: {
          ...appEnvironment(env),
          AGENTIFY_DESKTOP_STATE_DIR: stateDir,
          ...(showTabs ? { AGENTIFY_DESKTOP_SHOW_TABS: 'true' } : {})
        },
        shell: launch.shell
      });
      spawned = true;
      starts.set(stateDir, { launcher, limit: startup });
      launcher?.once?.('error', (error) => { launchError = error; });
      launcher?.unref?.();
    }
    await sleep(Math.max(0, Math.min(300, deadline - Date.now())), undefined, { signal: callerSignal });
  }
  callerSignal?.throwIfAborted();
  throw new Error('desktop_start_timeout');
}
