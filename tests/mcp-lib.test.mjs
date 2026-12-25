import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

import { ensureToken, writeState } from '../state.mjs';
import { ensureDesktopRunning, normalizeDesktopStatus, requestJson } from '../mcp-lib.mjs';

const repoDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

async function tempDir() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-desktop-test-'));
  return base;
}

function makeFetch({ getServerId }) {
  return async (url) => {
    const u = String(url);
    if (u.endsWith('/health')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return { ok: true, serverId: getServerId() };
        }
      };
    }
    throw new Error(`unexpected_url:${url}`);
  };
}

test('mcp-lib: requestJson throws with status and body', async () => {
  const fetchImpl = async () => ({
    ok: false,
    status: 403,
    async json() {
      return { error: 'forbidden', message: 'nope' };
    }
  });

  await assert.rejects(
    () => requestJson({ baseUrl: 'http://x', token: 't', method: 'GET', path: '/status', fetchImpl }),
    (err) => {
      assert.equal(err.message, 'nope');
      assert.equal(err.data.status, 403);
      assert.equal(err.data.body.error, 'forbidden');
      return true;
    }
  );
});

test('mcp-lib: status normalization fails unknown compatibility variants closed', () => {
  const normalized = normalizeDesktopStatus({ ok: true, compatibility: { schemaVersion: 999, verdict: 'ok' } });
  assert.equal(normalized.compatibility.verdict, 'incompatible');
  assert.equal(normalized.compatibility.apparatus.verdict, 'incomplete');
});

test('mcp-lib: ensureDesktopRunning uses existing connection when serverId matches', async () => {
  const dir = await tempDir();
  await ensureToken(dir);
  await writeState({ ok: true, port: 12345, serverId: 'sid-a' }, dir);

  const token = 't';
  await fs.writeFile(path.join(dir, 'token.txt'), `${token}\n`, 'utf8');

  const conn = await ensureDesktopRunning({
    stateDir: dir,
    fetchImpl: makeFetch({ getServerId: () => 'sid-a' }),
    spawnImpl: () => {
      throw new Error('should_not_spawn');
    },
    timeoutMs: 1000
  });
  assert.equal(conn.serverId, 'sid-a');
});

test('mcp-lib: ensureDesktopRunning spawns if serverId mismatches and then recovers', async () => {
  const dir = await tempDir();
  const token = 't';
  await ensureToken(dir);
  await fs.writeFile(path.join(dir, 'token.txt'), `${token}\n`, 'utf8');
  await writeState({ ok: true, port: 12345, serverId: 'sid-old' }, dir);

  let fetchServerId = 'sid-wrong';
  const fetchImpl = makeFetch({ getServerId: () => fetchServerId });

  let spawned = 0;
  const spawnImpl = (_cmd, _args, opts) => {
    spawned += 1;
    assert.equal(opts?.env?.AGENTIFY_DESKTOP_SHOW_TABS, 'true');
    assert.equal(opts?.detached, true);
    // Simulate that the spawned app writes a new state with matching serverId.
    fetchServerId = 'sid-new';
    void writeState({ ok: true, port: 12345, serverId: 'sid-new' }, dir);
    return { unref() {} };
  };

  const conn = await ensureDesktopRunning({ stateDir: dir, fetchImpl, spawnImpl, timeoutMs: 3000, showTabs: true });
  assert.ok(spawned >= 1);
  assert.equal(conn.serverId, 'sid-new');
});

test('mcp-lib: Windows spawn uses Node-hosted Electron CLI without shell', async () => {
  const dir = await tempDir();
  const token = 't';
  await ensureToken(dir);
  await fs.writeFile(path.join(dir, 'token.txt'), `${token}\n`, 'utf8');
  await writeState({ ok: true, port: 12345, serverId: 'sid-old' }, dir);

  let fetchServerId = 'sid-wrong';
  let spawnedCmd = null;
  let spawnedArgs = null;
  let spawnShell = null;
  const conn = await ensureDesktopRunning({
    stateDir: dir,
    fetchImpl: makeFetch({ getServerId: () => fetchServerId }),
    platform: 'win32',
    spawnImpl: (cmd, args, opts) => {
      spawnedCmd = cmd;
      spawnedArgs = args;
      spawnShell = opts?.shell;
      fetchServerId = 'sid-new';
      void writeState({ ok: true, port: 12345, serverId: 'sid-new' }, dir);
      return { unref() {} };
    },
    timeoutMs: 3000
  });
  assert.equal(conn.serverId, 'sid-new');
  const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  assert.equal(spawnedCmd, process.execPath);
  assert.equal(spawnedArgs?.[0], path.join(packageRoot, 'node_modules', 'electron', 'cli.js'));
  assert.equal(spawnedArgs?.[1], path.join(packageRoot, 'main.mjs'));
  assert.equal(spawnShell, false);
});

test('mcp-lib: ensureDesktopRunning resolves bundled electron relative to desktop package, not cwd', async () => {
  const dir = await tempDir();
  const token = 't';
  await ensureToken(dir);
  await fs.writeFile(path.join(dir, 'token.txt'), `${token}\n`, 'utf8');

  const originalCwd = process.cwd();
  const fakeCwd = await tempDir();
  let spawnedCmd = null;
  let spawnedArgs = null;
  let running = false;
  try {
    process.chdir(fakeCwd);
    const fetchImpl = makeFetch({ getServerId: () => (running ? 'sid-new' : 'sid-missing') });
    const spawnImpl = (cmd, args, opts) => {
      spawnedCmd = cmd;
      spawnedArgs = args;
      assert.equal(opts?.detached, true);
      running = true;
      void writeState({ ok: true, port: 12345, serverId: 'sid-new' }, dir);
      return { unref() {} };
    };

    const conn = await ensureDesktopRunning({ stateDir: dir, fetchImpl, spawnImpl, timeoutMs: 3000 });
    assert.equal(conn.serverId, 'sid-new');
    // The binary and entry must resolve from the package's own directory,
    // regardless of cwd or what the checkout folder happens to be named.
    assert.equal(path.isAbsolute(spawnedCmd), true);
    assert.equal(spawnedCmd, path.join(repoDir, 'node_modules', '.bin', process.platform === 'win32' ? 'electron.cmd' : 'electron'));
    assert.equal(spawnedArgs?.[0], path.join(repoDir, 'main.mjs'));
    assert.equal(spawnedCmd.startsWith(fakeCwd), false);
  } finally {
    process.chdir(originalCwd);
  }
});

test('mcp-lib: with no Electron binary a start fails at once and runs nothing', async (t) => {
  const dir = await tempDir();
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  // A checkout of its own: the module looks for Electron beside itself.
  const checkout = path.join(dir, 'checkout');
  await fs.cp(repoDir, checkout, {
    recursive: true,
    filter: (source) => /^(|providers(\/.*)?|[^/]+\.(mjs|json))$/.test(path.relative(repoDir, source).replaceAll(path.sep, '/'))
  });
  const electron = path.join(checkout, 'node_modules', 'electron');
  const ran = path.join(dir, 'electron-ran');
  await fs.mkdir(path.join(checkout, 'node_modules', '.bin'), { recursive: true });
  await fs.mkdir(electron);
  await fs.writeFile(path.join(electron, 'cli.js'), `#!/usr/bin/env node
import('node:fs').then((fs) => { fs.writeFileSync(${JSON.stringify(ran)}, ''); process.exitCode = 1; });
`, { mode: 0o755 });
  await fs.symlink(path.join('..', 'electron', 'cli.js'), path.join(checkout, 'node_modules', '.bin', 'electron'));
  await fs.symlink(path.join(repoDir, 'node_modules', 'zod'), path.join(checkout, 'node_modules', 'zod'), 'junction');
  const { ensureDesktopRunning: start } = await import(pathToFileURL(path.join(checkout, 'mcp-lib.mjs')).href);
  const hasRun = () => fs.access(ran).then(() => true, () => false);

  await assert.rejects(start({ stateDir: dir, start: true }), /missing_electron_binary/);
  await fs.writeFile(path.join(electron, 'path.txt'), 'electron');
  await assert.rejects(start({ stateDir: dir, start: true }), /missing_electron_binary/);
  assert.equal(await hasRun(), false);

  await fs.mkdir(path.join(electron, 'dist'));
  await fs.writeFile(path.join(electron, 'dist', 'electron'), '');
  // An older Electron would delete what sites saved in a profile that a newer one used.
  const wanted = JSON.parse(await fs.readFile(path.join(checkout, 'package.json'), 'utf8')).devDependencies.electron.match(/\d+/)[0];
  for (const version of [String(Number(wanted) - 6), String(Number(wanted) + 1), '']) {
    await fs.writeFile(path.join(electron, 'dist', 'version'), version && `${version}.8.10`);
    await assert.rejects(start({ stateDir: dir, start: true }), (error) => error.message.startsWith('wrong_electron_version: ') &&
      error.message.includes(`needs Electron ${wanted}`) && error.message.includes(version || 'unknown') && error.message.includes('Do not install in place'));
  }
  // Someone replaces the packages: the link through which every session starts the app is
  // away, while the old version still lies there.
  const link = path.join(checkout, 'node_modules', '.bin', 'electron');
  // So it is while one folder of packages takes the other's place, and for good where an
  // install was cut off.
  for (const away of [...(process.platform === 'win32' ? [] : [link]), electron, path.join(checkout, 'node_modules')]) {
    await fs.rename(away, `${away}.away`);
    await assert.rejects(start({ stateDir: dir, start: true }),
      /^Error: packages_being_replaced: .*Try again in a few minutes.*install nothing.*If nobody is replacing them, run "npm ci"/, away);
    await fs.rename(`${away}.away`, away);
  }
  await fs.writeFile(path.join(electron, 'dist', 'version'), `${wanted}.0.0`);
  assert.equal(await hasRun(), false);
  const stop = new AbortController();
  let ended = false;
  const failure = start({ stateDir: dir, start: true, signal: stop.signal })
    .then(() => null, (error) => error)
    .finally(() => { ended = true; });
  while (!ended && !(await hasRun())) await new Promise((resolve) => setTimeout(resolve, 50));
  stop.abort();
  assert.equal((await failure)?.name, 'AbortError');

  // Two calls make one start. A launcher that ends normally is started again, but
  // not once the binary is gone.
  await fs.writeFile(path.join(electron, 'cli.js'), `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(ran)}, 'again');
fs.rmSync(${JSON.stringify(path.join(electron, 'dist'))}, { recursive: true, force: true });
`);
  const calls = ['a', 'b'].map(() => start({ stateDir: path.join(dir, 'other'), start: true }));
  await Promise.all(calls.map((call) => assert.rejects(call, /missing_electron_binary/)));
  assert.equal(await fs.readFile(ran, 'utf8'), 'again');
});

test('mcp-lib: relaunch retries after a lock-denied launcher exits normally', async (t) => {
  const dir = await tempDir();
  let launcher;
  t.after(async () => {
    try {
      if (launcher?.exitCode === null) {
        launcher.kill();
        await once(launcher, 'exit');
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
  await fs.writeFile(path.join(dir, 'token.txt'), 't\n');
  await writeState({ port: 12345, serverId: 'sid-old' }, dir);
  let running = false;
  let spawned = 0;
  const healthyFetch = makeFetch({ getServerId: () => 'sid-new' });
  // The default start limit: on a busy machine a Node process can take
  // seconds to start and exit.
  const conn = await ensureDesktopRunning({
    stateDir: dir,
    fetchImpl: (...args) => {
      if (!running) throw new Error('connection_refused');
      return healthyFetch(...args);
    },
    spawnImpl: () => {
      spawned += 1;
      if (spawned === 1) {
        launcher = spawn(process.execPath, ['-e', 'process.exit(0)']);
        return launcher;
      }
      assert.equal(launcher.exitCode, 0);
      running = true;
      void writeState({ port: 12345, serverId: 'sid-new' }, dir);
      return { unref() {} };
    }
  });
  assert.equal(spawned, 2);
  assert.equal(conn.serverId, 'sid-new');
});

test('mcp-lib: an unresponsive live launcher times out without spawning a competitor', async (t) => {
  const dir = await tempDir();
  await fs.writeFile(path.join(dir, 'token.txt'), 't\n');
  await writeState({ port: 12345, serverId: 'sid-old' }, dir);
  let spawned = 0;
  let launcher;
  t.after(async () => {
    try {
      if (launcher?.exitCode === null) {
        launcher.kill();
        await once(launcher, 'exit');
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
  await assert.rejects(() => ensureDesktopRunning({
    stateDir: dir,
    timeoutMs: 700,
    fetchImpl: async () => { throw new Error('connection_refused'); },
    spawnImpl: () => {
      spawned += 1;
      launcher = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
      return launcher;
    }
  }), { message: 'desktop_start_timeout' });
  assert.equal(spawned, 1);
});

test('mcp-lib: a failed launcher is not repeatedly respawned', async (t) => {
  const dir = await tempDir();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  let spawned = 0;
  await assert.rejects(() => ensureDesktopRunning({
    stateDir: dir,
    timeoutMs: 700,
    fetchImpl: async () => { throw new Error('connection_refused'); },
    spawnImpl: () => {
      spawned += 1;
      return { exitCode: 1, unref() {} };
    }
  }), { message: 'desktop_start_timeout' });
  assert.equal(spawned, 1);
});

// State folders with a token and no app. start(dir) asks for the folder's app.
// That app answers from serve(dir) until stop(dir), and its launcher never ends.
async function appFolders(t, count) {
  const dirs = [];
  const launches = [];
  const ended = new AbortController();
  t.after(() => ended.abort());
  for (let i = 0; i < count; i += 1) {
    const dir = await tempDir();
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    await fs.writeFile(path.join(dir, 'token.txt'), 't\n');
    dirs.push(dir);
  }
  return {
    dirs,
    launches,
    serve: (dir) => writeState({ port: 1, serverId: 'sid-new' }, dir),
    stop: (dir) => writeState({ port: 1, serverId: 'sid-ended' }, dir),
    start: (stateDir, options) => ensureDesktopRunning({
      stateDir,
      signal: ended.signal,
      fetchImpl: makeFetch({ getServerId: () => 'sid-new' }),
      spawnImpl: (_command, _args, { env }) => {
        const launcher = { exitCode: null, signalCode: null, unref() {} };
        launches.push({ dir: env.AGENTIFY_DESKTOP_STATE_DIR, launcher });
        return launcher;
      },
      ...options
    })
  };
}

const until = async (condition) => {
  while (!condition()) await new Promise((resolve) => setTimeout(resolve, 5));
};

test('mcp-lib: calls that wait for the same app share one launch, and each folder has its own', { timeout: 20_000 }, async (t) => {
  const { dirs: [dir, other], launches, serve, start } = await appFolders(t, 2);
  const calls = Promise.all([start(dir), start(dir), start(dir), start(other)]);
  calls.catch(() => {});
  await until(() => launches.length >= 2);
  // Long enough for each call to look again, and to launch again if it would.
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.deepEqual(launches.map((launch) => launch.dir).sort(), [dir, other].sort());
  // The app met another one on its folder and ended, so one more start is due.
  launches.find((launch) => launch.dir === dir).launcher.exitCode = 0;
  await until(() => launches.length >= 3);
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.deepEqual(launches.slice(2).map((launch) => launch.dir), [dir]);
  await Promise.all([serve(dir), serve(other)]);
  assert.deepEqual((await calls).map((conn) => conn.serverId), Array(4).fill('sid-new'));
});

test('mcp-lib: a launch that brought no app in time does not keep the next call from starting one', { timeout: 20_000 }, async (t) => {
  const { dirs: [dir], launches, start } = await appFolders(t, 1);
  await assert.rejects(start(dir, { timeoutMs: 400 }), { message: 'desktop_start_timeout' });
  assert.equal(launches.length, 1);
  // Also when the clock was set back since.
  const now = Date.now;
  t.mock.method(Date, 'now', () => now() - 3_600_000);
  await assert.rejects(start(dir, { timeoutMs: 400 }), { message: 'desktop_start_timeout' });
  assert.equal(launches.length, 2);
  // Nor does one whose caller left before that.
  const left = new AbortController();
  const call = start(dir, { timeoutMs: 1000, signal: left.signal });
  await until(() => launches.length === 3);
  left.abort();
  await assert.rejects(call, { name: 'AbortError' });
  await assert.rejects(start(dir, { timeoutMs: 1500 }), { message: 'desktop_start_timeout' });
  assert.equal(launches.length, 4);
});

test('mcp-lib: an app that no longer answers is started again, also while its process is still there', { timeout: 20_000 }, async (t) => {
  const { dirs: [dir], launches, serve, stop, start } = await appFolders(t, 1);
  for (const count of [1, 2]) {
    const call = start(dir);
    call.catch(() => {});
    await until(() => launches.length === count);
    await serve(dir);
    await call;
    await stop(dir);
  }
});

test('mcp-lib: a stale PID belonging to another process does not block startup', async (t) => {
  const dir = await tempDir();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'token.txt'), 't\n');
  await writeState({ port: 12345, serverId: 'sid-live', pid: process.pid }, dir);
  let spawned = 0;
  let running = false;
  const healthyFetch = makeFetch({ getServerId: () => 'sid-new' });
  const conn = await ensureDesktopRunning({
    stateDir: dir,
    timeoutMs: 1000,
    fetchImpl: (...args) => {
      if (!running) throw new Error('connection_refused');
      return healthyFetch(...args);
    },
    spawnImpl: () => {
      spawned += 1;
      running = true;
      void writeState({ port: 12345, serverId: 'sid-new' }, dir);
      return { unref() {} };
    }
  });
  assert.equal(spawned, 1);
  assert.equal(conn.serverId, 'sid-new');
});

test('mcp-lib: connection validation shares the startup deadline', async (t) => {
  const dir = await tempDir();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'token.txt'), 't\n');
  await writeState({ port: 12345, serverId: 'sid-live', pid: process.pid }, dir);
  let aborted = false;
  await assert.rejects(() => ensureDesktopRunning({
    stateDir: dir,
    timeoutMs: 80,
    fetchImpl: async (_url, { signal } = {}) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve({ ok: false, json: async () => ({}) }), 2000);
      const abort = () => {
        clearTimeout(timer);
        aborted = true;
        reject(signal.reason);
      };
      // On a busy machine the deadline can pass before this request starts.
      if (signal?.aborted) abort();
      else signal?.addEventListener('abort', abort, { once: true });
    }),
    spawnImpl: () => { throw new Error('must_not_spawn'); }
  }), { message: 'desktop_start_timeout' });
  assert.equal(aborted, true);
});

test('mcp-lib: an app started for a caller gets that caller\'s AGENTIFY_* variables and no others', async (t) => {
  const dir = await tempDir();
  const own = { AGENTIFY_DESKTOP_ELECTRON_BIN: '/process/electron', AGENTIFY_DESKTOP_MAX_TABS: '7', AGENTIFY_DESKTOP_TOKEN: 'process-token' };
  const saved = Object.keys(own).map((name) => [name, process.env[name]]);
  Object.assign(process.env, own);
  t.after(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  let launch;
  await assert.rejects(ensureDesktopRunning({
    stateDir: dir,
    env: { AGENTIFY_DESKTOP_ELECTRON_BIN: '/caller/electron', AGENTIFY_DESKTOP_BROWSER_BACKEND: 'chrome-cdp' },
    platform: 'win32',
    spawnImpl: (command, _args, { env }) => {
      launch = { command, env };
      throw new Error('launched');
    }
  }), { message: 'launched' });
  assert.equal(launch.command, '/caller/electron');
  assert.deepEqual(
    Object.entries(launch.env).filter(([name]) => name.startsWith('AGENTIFY_')).sort(),
    [['AGENTIFY_DESKTOP_BROWSER_BACKEND', 'chrome-cdp'], ['AGENTIFY_DESKTOP_ELECTRON_BIN', '/caller/electron'], ['AGENTIFY_DESKTOP_STATE_DIR', dir]]
  );
  assert.equal(launch.env.PATH, process.env.PATH);
});

test('mcp-lib: a launcher that cannot start fails its own call', { timeout: 10_000 }, async (t) => {
  const dir = await tempDir();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  // Node reports this through an event, which ends the process if nobody listens.
  await assert.rejects(ensureDesktopRunning({
    stateDir: dir,
    spawnImpl: () => spawn(path.join(dir, 'no-such-electron'))
  }), { code: 'ENOENT' });
});

async function startServer(t, handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ path: req.url, authorization: req.headers.authorization });
    return handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const { port } = server.address();
  return { port, requests, baseUrl: `http://127.0.0.1:${port}` };
}

test('mcp-lib: only the app that wrote state.json is accepted, and the check sends no token', async (t) => {
  const healthy = JSON.stringify({ ok: true, serverId: 'sid-a' });
  for (const { name, state = { serverId: 'sid-a' }, status = 200, reply = healthy, accepted = false } of [
    { name: 'the recorded app', accepted: true },
    { name: 'a web page', reply: '<!doctype html><title>Other program</title>' },
    { name: 'an empty object', reply: '{}' },
    { name: 'null', reply: 'null' },
    { name: 'ok is false', reply: JSON.stringify({ ok: false, serverId: 'sid-a' }) },
    { name: 'ok is only truthy', reply: JSON.stringify({ ok: 1, serverId: 'sid-a' }) },
    { name: 'another serverId', reply: JSON.stringify({ ok: true, serverId: 'sid-b' }) },
    { name: 'no serverId in the reply', reply: '{"ok":true}' },
    { name: 'no serverId in state.json', state: {} },
    { name: 'no serverId on either side', state: {}, reply: '{"ok":true}' },
    { name: 'a null serverId on both sides', state: { serverId: null }, reply: '{"ok":true,"serverId":null}' },
    { name: 'an empty serverId on both sides', state: { serverId: '' }, reply: '{"ok":true,"serverId":""}' },
    { name: 'a status other than 200', status: 203 }
  ]) {
    await t.test(name, async (t) => {
      const dir = await tempDir();
      const app = await startServer(t, (_req, res) => res.writeHead(status).end(reply));
      t.after(() => fs.rm(dir, { recursive: true, force: true }));
      await fs.writeFile(path.join(dir, 'token.txt'), 't\n');
      await writeState({ port: app.port, ...state }, dir);
      const connecting = ensureDesktopRunning({
        stateDir: dir,
        timeoutMs: 5000,
        spawnImpl: () => { throw new Error('not_accepted'); }
      });
      if (accepted) assert.equal((await connecting).serverId, 'sid-a');
      else await assert.rejects(connecting, { message: 'not_accepted' });
      assert.deepEqual(app.requests.filter(({ path: p, authorization }) => p !== '/health' || authorization), []);
    });
  }
});

test('mcp-lib: aborting a request closes it and rejects with the given reason', { timeout: 10_000 }, async (t) => {
  const entered = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const app = await startServer(t, (_req, res) => {
    res.once('close', () => closed.resolve(res.writableEnded));
    entered.resolve();
  });
  const cancel = new AbortController();
  const reason = new Error('caller_left');
  const call = requestJson({ baseUrl: app.baseUrl, token: 't', method: 'POST', path: '/query', body: {}, signal: cancel.signal });
  call.catch(() => {});
  await entered.promise;
  cancel.abort(reason);
  await assert.rejects(call, (error) => error === reason);
  assert.equal(await closed.promise, false);
});

test('mcp-lib: a reply that starts after fetch would give up is still received', { timeout: 15_000 }, async (t) => {
  const fetchGaveUp = Promise.withResolvers();
  const app = await startServer(t, async (_req, res) => {
    await fetchGaveUp.promise;
    res.end(JSON.stringify({ ok: true, runId: 'late' }));
  });
  // Node 24.14's fetch waits 300 s for a reply to begin. Shorten that limit, and
  // show that it is in force, so that the request below outlasts it.
  const dispatcher = Symbol.for('undici.globalDispatcher.1');
  await fetch('data:,');
  const original = globalThis[dispatcher];
  const impatient = new original.constructor({ headersTimeout: 500 });
  globalThis[dispatcher] = impatient;
  t.after(async () => {
    globalThis[dispatcher] = original;
    await impatient.destroy();
  });
  const late = requestJson({ baseUrl: app.baseUrl, token: 't', method: 'POST', path: '/query', body: {} });
  late.catch(() => {});
  await assert.rejects(fetch(app.baseUrl), (error) => error.cause?.code === 'UND_ERR_HEADERS_TIMEOUT');
  fetchGaveUp.resolve();
  assert.deepEqual(await late, { ok: true, runId: 'late' });
});

test('mcp-lib: a lost or cut-off reply is an error, and the request is not sent again', { timeout: 10_000 }, async (t) => {
  for (const lose of [
    (res) => res.destroy(),
    (res) => {
      res.writeHead(200, { 'content-length': 100 });
      res.write('{"ok":true,', () => res.destroy());
    }
  ]) {
    const app = await startServer(t, (_req, res) => lose(res));
    await assert.rejects(
      requestJson({ baseUrl: app.baseUrl, token: 't', method: 'POST', path: '/query', body: {} }),
      { message: 'fetch failed' }
    );
    assert.equal(app.requests.length, 1);
  }
});
