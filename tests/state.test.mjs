import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

import { claimFolder, ensureToken, readToken, writeToken, defaultSettings, normalizeSettings, readSettings, writeSettings, readProjects, writeProjects } from '../state.mjs';
import { DEFAULT_CHAT_MODE_INTENT, DEFAULT_IMAGE_MODE_INTENT } from '../chatgpt-mode-intent.mjs';

async function tempDir() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-desktop-test-'));
  return base;
}

test('state: invalid Dot affinity remains stored without hiding valid Chat keys', async (t) => {
  const dir = await tempDir();
  t.after(async () => fs.rm(dir, { recursive: true, force: true }));
  const invalidDot = { recipient: { kind: 'dot', dotUrl: 'https://chatgpt.com/fixture-dot' }, dotBinding: { dotId: 'missing-conversation' } };
  await writeProjects({ invalidDot, chat: { conversationUrl: 'https://chatgpt.com/c/fixture-chat', modeIntent: 'thinking' } }, dir);
  const first = await readProjects(dir);
  assert.deepEqual(first.invalidDot, invalidDot);
  assert.equal(first.chat.conversationUrl, 'https://chatgpt.com/c/fixture-chat');
  await writeProjects({ ...first, anotherChat: { conversationUrl: 'https://chatgpt.com/c/another-chat' } }, dir);
  const second = await readProjects(dir);
  assert.deepEqual(second.invalidDot, invalidDot);
  assert.equal(second.chat.conversationUrl, 'https://chatgpt.com/c/fixture-chat');
  assert.equal(second.anotherChat.conversationUrl, 'https://chatgpt.com/c/another-chat');
});

test('state: ensureToken creates and is readable', async () => {
  const dir = await tempDir();
  const token = await ensureToken(dir);
  assert.equal(typeof token, 'string');
  assert.ok(token.length >= 20);
  const token2 = await readToken(dir);
  assert.equal(token2, token);
});

test('state: writeToken overrides existing', async () => {
  const dir = await tempDir();
  await writeToken('abc123', dir);
  assert.equal(await readToken(dir), 'abc123');
  await writeToken('def456', dir);
  assert.equal(await readToken(dir), 'def456');
});

test('state: normalizeSettings defaults allowAuthPopups to true', () => {
  const s = normalizeSettings({});
  assert.equal(s.allowAuthPopups, true);
  assert.equal(s.browserBackend, 'electron');
  assert.equal(s.chromeDebugPort, 9222);
  assert.equal(s.chromeProfileMode, 'isolated');
  assert.equal(s.chromeProfileName, 'Default');
  assert.equal(s.maxTabs, 50);
  assert.equal(s.defaultProjectUrl, null);
  assert.equal(s.defaultChatModeIntent, DEFAULT_CHAT_MODE_INTENT);
  assert.equal(s.defaultImageProjectUrl, null);
  assert.equal(s.defaultImageModeIntent, DEFAULT_IMAGE_MODE_INTENT);
  assert.equal(s.defaultImageKey, 'image-default');
});

test('state: readSettings returns defaults when file missing', async () => {
  const dir = await tempDir();
  const s = await readSettings(dir);
  assert.deepEqual(s, defaultSettings());
});

test('state: writeSettings persists allowAuthPopups', async () => {
  const dir = await tempDir();
  const saved = await writeSettings({ allowAuthPopups: false }, dir);
  assert.equal(saved.allowAuthPopups, false);
  const re = await readSettings(dir);
  assert.equal(re.allowAuthPopups, false);
});

test('state: writeSettings persists and clamps maxTabs', async () => {
  const dir = await tempDir();
  const saved = await writeSettings({ maxTabs: 120 }, dir);
  assert.equal(saved.maxTabs, 100);
  const re = await readSettings(dir);
  assert.equal(re.maxTabs, 100);
});

test('state: writeSettings persists default image project URL', async () => {
  const dir = await tempDir();
  const saved = await writeSettings({
    defaultImageProjectUrl: ' https://chatgpt.com/g/g-p-image/project '
  }, dir);
  assert.equal(saved.defaultImageProjectUrl, 'https://chatgpt.com/g/g-p-image/project');
  const re = await readSettings(dir);
  assert.equal(re.defaultImageProjectUrl, 'https://chatgpt.com/g/g-p-image/project');
});

test('state: writeSettings normalizes ChatGPT mode intents', async () => {
  const dir = await tempDir();
  const saved = await writeSettings({ defaultChatModeIntent: ' Pro ', defaultChatModelIntent: ' legacy pro ', defaultImageModeIntent: ' reasoning ' }, dir);
  assert.equal(saved.defaultChatModeIntent, 'extended-pro');
  assert.equal(Object.prototype.hasOwnProperty.call(saved, 'defaultChatModelIntent'), false);
  assert.equal(saved.defaultImageModeIntent, 'thinking');
  const re = await readSettings(dir);
  assert.equal(re.defaultChatModeIntent, 'extended-pro');
  assert.equal(Object.prototype.hasOwnProperty.call(re, 'defaultChatModelIntent'), false);
  assert.equal(re.defaultImageModeIntent, 'thinking');
});

test('state: writeSettings persists default image key', async () => {
  const dir = await tempDir();
  const saved = await writeSettings({ defaultImageKey: ' images ' }, dir);
  assert.equal(saved.defaultImageKey, 'images');
  const re = await readSettings(dir);
  assert.equal(re.defaultImageKey, 'images');
});

test('state: normalizeSettings clamps backend fields', () => {
  const s = normalizeSettings({
    browserBackend: 'chrome-cdp',
    chromeDebugPort: 70000,
    chromeExecutablePath: ' /Applications/Google Chrome.app/Contents/MacOS/Google Chrome ',
    chromeProfileMode: 'existing',
    chromeProfileName: ' Profile 2 '
  });
  assert.equal(s.browserBackend, 'chrome-cdp');
  assert.equal(s.chromeDebugPort, 65535);
  assert.equal(s.chromeExecutablePath, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  assert.equal(s.chromeProfileMode, 'existing');
  assert.equal(s.chromeProfileName, 'Profile 2');
});

// Another process that claims a folder, says whether it got it, and stays.
async function claimant(t, dir, afterwards = 'setInterval(() => {}, 1000)') {
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    const { claimFolder } = await import(${JSON.stringify(new URL('../state.mjs', import.meta.url).href)});
    process.stdout.write(claimFolder(process.argv[1]) ? 'held' : 'refused');
    ${afterwards};
  `, dir], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = once(child, 'exit');
  t.after(async () => {
    child.kill('SIGKILL');
    await exited;
  });
  const [answer] = await once(child.stdout, 'data');
  return { answer: String(answer), child, exited };
}

// Windows needs no claim, because there the kernel holds Electron's own lock.
const oneAppPerFolder = { skip: process.platform === 'win32' };

test('state: one process holds a state folder, whatever path leads there', oneAppPerFolder, async (t) => {
  const dir = await tempDir();
  const link = `${dir}-link`;
  await fs.symlink(dir, link);
  t.after(() => Promise.all([dir, link].map((it) => fs.rm(it, { recursive: true, force: true }))));
  assert.equal((await claimant(t, dir)).answer, 'held');
  for (const way of [dir, link, `${dir}/.`]) assert.equal(claimFolder(way), null, way);
});

test('state: a folder is free again once its holder is killed or lets go', oneAppPerFolder, async (t) => {
  const dir = await tempDir();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const first = await claimant(t, dir);
  assert.equal(first.answer, 'held');
  first.child.kill('SIGKILL');
  await first.exited;
  const release = claimFolder(dir);
  assert.equal((await claimant(t, dir)).answer, 'refused');
  release();
  assert.equal((await claimant(t, dir)).answer, 'held');
});

test('state: a claimed folder that did not exist is open to its owner only', oneAppPerFolder, async (t) => {
  const dir = await tempDir();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const umask = process.umask(0o022);
  t.after(() => process.umask(umask));
  claimFolder(path.join(dir, 'state', 'profile'))();
  for (const made of ['state', 'state/profile']) assert.equal((await fs.stat(path.join(dir, made))).mode & 0o777, 0o700, made);
});

test('state: a claim waits for a holder that is about to end', oneAppPerFolder, async (t) => {
  const dir = await tempDir();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const holder = await claimant(t, dir, "setInterval(() => {}, 1000); process.on('SIGTERM', () => setTimeout(process.exit, 500))");
  assert.equal(holder.answer, 'held');
  assert.equal(claimFolder(dir), null);
  holder.child.kill('SIGTERM');
  const release = claimFolder(dir, { waitMs: 60_000 });
  assert.equal(typeof release, 'function');
  release();
});
