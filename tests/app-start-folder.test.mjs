import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { saveBundle } from '../bundle-store.mjs';
import { refuseContextFolders } from '../http/query-run.mjs';
import { claimFolder, writeState, writeToken } from '../state.mjs';

const run = promisify(execFile);
const windows = process.platform === 'win32';
const mainPath = fileURLToPath(new URL('../main.mjs', import.meta.url));

const dataUrl = (source) => `data:text/javascript,${encodeURIComponent(source)}`;
// Stands in for Electron while the app starts. A test gives the parts of `app` and
// `dialog` that it looks at. Nothing opens a window.
const useStandIn = ({ app, dialog = '', before = '' }) => {
  const electron = dataUrl(`
    export const app = {
      commandLine: { appendSwitch() {} }, setName() {}, setPath() {}, quit() {}, listeners: {},
      on(event, listener) { app.listeners[event] = listener; }, ${app}
    };
    // Whether another process can claim this folder.
    const claimable = (folder) => process.getBuiltinModule('node:child_process').execFileSync(process.execPath, [
      '--input-type=module', '-e', 'const { claimFolder } = await import(process.argv[1]); console.log(Boolean(claimFolder(process.argv[2])))',
      ${JSON.stringify(new URL('../state.mjs', import.meta.url).href)}, folder
    ], { encoding: 'utf8' }).trim() === 'true';
    export const dialog = { ${dialog} };
    export const systemPreferences = { registered: {}, registerDefaults(defaults) { Object.assign(systemPreferences.registered, defaults); } };
    export const [Notification, BrowserWindow, ipcMain, shell, Menu] = [];
    export default {};
  `);
  return dataUrl(`
    ${before}
    import { registerHooks } from 'node:module';
    registerHooks({ resolve: (name, context, next) =>
      (name === 'electron' ? { url: ${JSON.stringify(electron)}, shortCircuit: true } : next(name, context)) });
  `);
};
const askedForLock = useStandIn({ app: 'requestSingleInstanceLock() { console.log(process.cwd()); return false; }' });

async function tempFolder(t) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-start-folder-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  return folder;
}

async function folderAfterStart(before) {
  const folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-start-folder-')));
  const { stdout } = await run('/bin/sh', [
    '-c', `cd "$0" && ${before} && exec "$@"`, folder, process.execPath, '--import', askedForLock, mainPath, '--state-dir', folder
  ]);
  await fs.rm(folder, { recursive: true, force: true });
  return { folder, used: stdout.trim() };
}

test('an app started in a deleted folder moves to one that exists, and any other stays', { skip: windows }, async () => {
  const live = await folderAfterStart('true');
  assert.equal(live.used, live.folder);
  assert.equal((await folderAfterStart('rmdir "$0"')).used, '/');
});

test('a saved bundle whose paths cannot be checked fails with the error itself', { skip: windows }, async (t) => {
  const stateDir = await tempFolder(t);
  await saveBundle(stateDir, { name: 'notes', contextPaths: [path.join(stateDir, 'notes.md')] });
  const deleted = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-start-folder-'));
  const before = process.cwd();
  t.after(() => process.chdir(before));
  process.chdir(deleted);
  await fs.rmdir(deleted);
  await assert.rejects(refuseContextFolders({ stateDir, bundleName: 'notes' }), { syscall: 'uv_cwd' });
});

// A folder that this process holds, as a running app does, with a stand-in for
// that app's HTTP server. start() starts another app there and says how far it got.
async function heldFolder(t, answer) {
  const stateDir = await tempFolder(t);
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push([req.url, req.headers.authorization]);
    res.end(JSON.stringify(answer(req.url)));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  await writeToken('its-token', stateDir);
  await writeState({ port: server.address().port, serverId: 'running' }, stateDir);
  const started = useStandIn({ app: `
    requestSingleInstanceLock: () => true, quit() { console.log('ends'); }, whenReady() { console.log('starts'); process.exit(); }
  ` });
  return {
    requests,
    release: claimFolder(stateDir),
    start: async () => (await run(process.execPath, ['--import', started, mainPath, '--state-dir', stateDir])).stdout.trim()
  };
}

test('a second app on a state folder has the first one show its window, and ends', { skip: windows }, async (t) => {
  const { requests, release, start } = await heldFolder(t, () => ({ ok: true, serverId: 'running' }));
  assert.equal(await start(), 'ends');
  assert.deepEqual(requests, [['/health', undefined], ['/show', 'Bearer its-token']]);
  release();
  assert.equal(await start(), 'starts');
});

test('a second app ends when the first one holds the folder without answering', { skip: windows }, async (t) => {
  const { start } = await heldFolder(t, () => ({ ok: false }));
  assert.equal(await start(), 'ends');
});

test('an app takes over the folder of one that is ending', { skip: windows }, async (t) => {
  const { release, start } = await heldFolder(t, () => {
    setTimeout(release, 500);
    return { ok: false };
  });
  assert.equal(await start(), 'starts');
});

// An app that says when it is ready whether others can claim its state folder and
// its profile, and once more after Electron quit. By then Electron's lock is free.
const looksAtClaims = (stateDir, meanwhile = '') => useStandIn({ app: `
  requestSingleInstanceLock: () => true,
  async whenReady() {
    const look = () => console.log(...${JSON.stringify([stateDir, path.join(stateDir, 'electron-user-data')])}.map(claimable));
    look();
    app.releaseSingleInstanceLock = () => console.log('unlocked', claimable(${JSON.stringify(stateDir)}));
    ${meanwhile}
    app.listeners.quit();
    look();
    process.exit();
  }
` });

test('an app lets go of its state folder when Electron quits, and of its profile only with its process', { skip: windows }, async (t) => {
  const stateDir = await tempFolder(t);
  const { stdout } = await run(process.execPath, ['--import', looksAtClaims(stateDir), mainPath, '--state-dir', stateDir]);
  assert.equal(stdout, 'false false\nunlocked false\ntrue false\n');
});

test('an app opens a profile that an ended app holds for long, and claims it when it quits', { skip: windows }, async (t) => {
  const stateDir = await tempFolder(t);
  const releaseProfile = claimFolder(path.join(stateDir, 'electron-user-data'));
  const app = spawn(process.execPath, ['--import', looksAtClaims(stateDir, "await new Promise((next) => process.stdin.once('data', next));"), mainPath, '--state-dir', stateDir], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => app.kill('SIGKILL'));
  const before = performance.now();
  const [first] = await once(app.stdout, 'data');
  assert.equal(String(first), 'false false\n');
  assert.ok(performance.now() - before > 5_000);
  releaseProfile();
  app.stdin.write('go');
  assert.equal(await text(app.stdout), 'unlocked false\ntrue false\n');
});

test('an app that Electron refuses lets go of its state folder when it quits', { skip: windows }, async (t) => {
  const stateDir = await tempFolder(t);
  const refused = useStandIn({ app: `
    requestSingleInstanceLock: () => false, releaseSingleInstanceLock() {},
    quit() {
      app.listeners.quit?.();
      console.log(claimable(${JSON.stringify(stateDir)}));
    }
  ` });
  const { stdout } = await run(process.execPath, ['--import', refused, mainPath, '--state-dir', stateDir]);
  assert.equal(stdout, 'true\n');
});

test('an app whose state folder was removed quits without making it again', { skip: windows }, async (t) => {
  const stateDir = await tempFolder(t);
  const removed = useStandIn({ app: `
    requestSingleInstanceLock: () => true, releaseSingleInstanceLock() { console.log('unlocked'); },
    whenReady() {
      const { existsSync, rmSync } = process.getBuiltinModule('node:fs');
      rmSync(${JSON.stringify(stateDir)}, { recursive: true });
      app.listeners.quit();
      console.log(existsSync(${JSON.stringify(stateDir)}));
      process.exit();
    }
  ` });
  const { stdout } = await run(process.execPath, ['--import', removed, mainPath, '--state-dir', stateDir]);
  assert.equal(stdout, 'unlocked\nfalse\n');
});

test('an app that cannot claim its profile when it quits still lets go of its state folder', { skip: windows }, async (t) => {
  const stateDir = await tempFolder(t);
  const profile = path.join(stateDir, 'electron-user-data');
  const broken = useStandIn({ app: `
    requestSingleInstanceLock: () => true, releaseSingleInstanceLock() { console.log('unlocked'); },
    whenReady() {
      const { rmSync, writeFileSync } = process.getBuiltinModule('node:fs');
      rmSync(${JSON.stringify(profile)}, { recursive: true });
      writeFileSync(${JSON.stringify(profile)}, '');
      app.listeners.quit();
      console.log(claimable(${JSON.stringify(stateDir)}));
      process.exit();
    }
  ` });
  const { stdout } = await run(process.execPath, ['--import', broken, mainPath, '--state-dir', stateDir]);
  assert.equal(stdout, 'unlocked\ntrue\n');
});

// macOS keeps the app from getting ready while it asks, and only a person can answer.
test('after crashes, macOS does not ask whether to reopen the windows', { skip: process.platform !== 'darwin' }, async (t) => {
  const stateDir = await tempFolder(t);
  const starting = useStandIn({ app: `
    requestSingleInstanceLock: () => true,
    whenReady() {
      console.log(systemPreferences.registered.ApplePersistenceIgnoreState);
      process.exit();
    }
  ` });
  const { stdout } = await run(process.execPath, ['--import', starting, mainPath, '--state-dir', stateDir]);
  assert.equal(stdout, 'true\n');
});

test('an app that never gets ready ends, so that the next one can start', { skip: windows }, async (t) => {
  const stateDir = await tempFolder(t);
  const neverReady = useStandIn({ app: `
    requestSingleInstanceLock: () => true, exit(code) { console.log('exit', code); process.exit(); },
    whenReady() {
      console.log('waits');
      return new Promise(() => {});
    }
  `, before: 'const { setTimeout } = globalThis; globalThis.setTimeout = (end, ms) => setTimeout(end, ms / 100);' });
  const { stdout } = await run(process.execPath, ['--import', neverReady, mainPath, '--state-dir', stateDir]);
  assert.equal(stdout, 'waits\nexit 0\n');
});

// The box stays until someone closes it, and until then the app's process runs on.
test('an app that failed to start saves why and lets go of its folder before it shows its box', { skip: windows }, async (t) => {
  const stateDir = await tempFolder(t);
  const fails = useStandIn({
    app: `requestSingleInstanceLock: () => true, async whenReady() { throw new Error('no_window_server'); },
      releaseSingleInstanceLock() { app.unlocked = true; }`,
    dialog: `showErrorBox() {
      const { error } = JSON.parse(process.getBuiltinModule('node:fs').readFileSync(${JSON.stringify(path.join(stateDir, 'state.json'))}, 'utf8'));
      // Electron ends an app whose last window closed, unless the app listens.
      const stays = Boolean(app.listeners['window-all-closed']);
      console.log(JSON.stringify({ error, free: claimable(${JSON.stringify(stateDir)}), unlocked: app.unlocked, stays }));
    }`
  });
  const { code, stdout } = await run(process.execPath, ['--import', fails, mainPath, '--state-dir', stateDir]).catch((error) => error);
  assert.equal(code, 1);
  assert.deepEqual(JSON.parse(stdout), { error: 'no_window_server', free: true, unlocked: true, stays: true });
});
