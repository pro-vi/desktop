import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { saveBundle } from '../bundle-store.mjs';
import { refuseContextFolders } from '../http/query-run.mjs';

const run = promisify(execFile);
const windows = process.platform === 'win32';
const mainPath = fileURLToPath(new URL('../main.mjs', import.meta.url));

const dataUrl = (source) => `data:text/javascript,${encodeURIComponent(source)}`;
// Stands in for Electron until the app asks for its instance lock. The lock is
// refused, so main.mjs ends there and opens nothing.
const electron = dataUrl(`
  export const app = {
    commandLine: { appendSwitch() {} }, setName() {}, setPath() {}, quit() {},
    requestSingleInstanceLock() { console.log(process.cwd()); return false; }
  };
  export const [Notification, BrowserWindow, ipcMain, shell, Menu, dialog] = [];
  export default {};
`);
const useStandIn = dataUrl(`
  import { registerHooks } from 'node:module';
  registerHooks({ resolve: (name, context, next) =>
    (name === 'electron' ? { url: ${JSON.stringify(electron)}, shortCircuit: true } : next(name, context)) });
`);

async function folderAfterStart(before) {
  const folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-start-folder-')));
  const { stdout } = await run('/bin/sh', [
    '-c', `cd "$0" && ${before} && exec "$@"`, folder, process.execPath, '--import', useStandIn, mainPath, '--state-dir', folder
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
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-start-folder-'));
  t.after(() => fs.rm(stateDir, { recursive: true, force: true }));
  await saveBundle(stateDir, { name: 'notes', contextPaths: [path.join(stateDir, 'notes.md')] });
  const deleted = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-start-folder-'));
  const before = process.cwd();
  t.after(() => process.chdir(before));
  process.chdir(deleted);
  await fs.rmdir(deleted);
  await assert.rejects(refuseContextFolders({ stateDir, bundleName: 'notes' }), { syscall: 'uv_cwd' });
});
