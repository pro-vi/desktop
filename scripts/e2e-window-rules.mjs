#!/usr/bin/env node
// Starts the real app with a throwaway state folder and checks what a page in a
// signed-in window may do: which popups open, which permissions it gets, and
// which addresses agentify_navigate opens. Every host name resolves to a loopback server
// in this process, so no provider page is reached and nothing leaves the machine.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import electron from 'electron';

import { readState } from '../state.mjs';

const repoDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const START_LIMIT_MS = 60_000;
const PAGE_LIMIT_MS = 30_000;

// Runs in the page. The clipboard and location are only queried: a granted
// request would overwrite the person's clipboard or look up where they are.
async function tryWindowRules() {
  const opens = (url, name, features) => {
    const popup = window.open(url, name, features);
    popup?.close();
    return !!popup;
  };
  const answer = (promise) => promise.then(() => 'granted', (error) => error.name);
  const state = async (name) => (await navigator.permissions.query({ name })).state;
  const blankFromForeignFrame = new Promise((resolve) => {
    window.addEventListener('message', (event) => resolve(event.data), { once: true });
  });
  const frame = document.createElement('iframe');
  frame.src = 'https://unlisted.example.net/frame';
  document.body.append(frame);
  const signIn = window.open('', 'auth0:authorize:popup', 'width=400,height=600');
  const fromSignIn = signIn?.open('https://unlisted.example.net/', 'second', 'width=300,height=300');
  const popupOfPopup = signIn ? !!fromSignIn : null;
  fromSignIn?.close();
  const foreignFrameKeptPopup = await blankFromForeignFrame;
  // By now the app has had the same second to close this one.
  const blankSignIn = !!signIn && !signIn.closed;
  signIn?.close();
  return {
    popups: {
      blankSignIn,
      signInAddress: opens('https://accounts.google.com/o/oauth2/auth', 'g_auth_code_window', 'width=500,height=600'),
      blankUnnamed: opens('about:blank'),
      blankSizedOtherName: opens('about:blank', 'preview', 'width=400,height=600'),
      unlistedAddress: opens('https://unlisted.example.net/', 'oauth_popup_2', 'width=400,height=600'),
      popupOfPopup,
      blankFromForeignFrame: foreignFrameKeptPopup
    },
    permissions: {
      camera: await answer(navigator.mediaDevices.getUserMedia({ video: true })),
      microphone: await answer(navigator.mediaDevices.getUserMedia({ audio: true })),
      notifications: await Notification.requestPermission(),
      geolocation: await state('geolocation'),
      clipboardRead: await state('clipboard-read'),
      clipboardWrite: await state('clipboard-write')
    }
  };
}

// Runs in a frame of another site. The app closes the window just after it opens,
// so what counts is whether it is still there a second later.
function openFromForeignFrame() {
  const popup = window.open('', 'oauth_popup_3', 'width=300,height=300');
  if (popup) popup.location = 'https://unlisted.example.net/';
  setTimeout(() => {
    parent.postMessage(!!popup && !popup.closed, '*');
    popup?.close();
  }, 1_000);
}

const PAGES = {
  '/window-rules': `<!doctype html><body><script>(${tryWindowRules})().catch((error) => ({ error: String(error) }))
    .then((result) => fetch('/report', { method: 'POST', body: JSON.stringify(result) }))</script>`,
  '/frame': `<!doctype html><script>(${openFromForeignFrame})()</script>`
};

const EXPECTED = {
  popups: {
    blankSignIn: true,
    signInAddress: true,
    blankUnnamed: false,
    blankSizedOtherName: false,
    unlistedAddress: false,
    popupOfPopup: false,
    blankFromForeignFrame: false
  },
  permissions: {
    camera: 'NotAllowedError',
    microphone: 'NotAllowedError',
    notifications: 'denied',
    geolocation: 'denied',
    clipboardRead: 'denied',
    clipboardWrite: 'granted'
  },
  refusedAddresses: {
    'file:///etc/hosts': 'address_not_allowed',
    'data:text/html,hello': 'address_not_allowed',
    'https://127.0.0.1/': 'address_not_allowed',
    'https://localhost/': 'address_not_allowed',
    'https://192.168.1.1/': 'address_not_allowed',
    'javascript:void(0)': 'address_not_allowed'
  }
};

function within(promise, limitMs, what) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what}: no result in ${limitMs} ms`)), limitMs);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

async function startPageServer(stateDir) {
  const key = path.join(stateDir, 'key.pem');
  const cert = path.join(stateDir, 'cert.pem');
  await promisify(execFile)('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=loopback'
  ]);
  let reported;
  const report = new Promise((resolve) => { reported = resolve; });
  const server = https.createServer({ key: await fs.readFile(key), cert: await fs.readFile(cert) }, async (req, res) => {
    if (req.method === 'POST' && req.url === '/report') {
      let body = '';
      for await (const chunk of req) body += chunk;
      reported(JSON.parse(body));
      return res.end();
    }
    res.setHeader('content-type', 'text/html');
    res.end(PAGES[req.url] ?? '<!doctype html>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, report, port: server.address().port };
}

async function waitForApp(stateDir, exited) {
  let gone = false;
  exited.then(() => { gone = true; });
  while (!gone) {
    const state = await readState(stateDir).catch(() => null);
    if (state?.ok) return;
    if (state?.ok === false) throw new Error(`app failed to start: ${state.error}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('app exited before it was ready');
}

const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-window-rules-'));
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('AGENTIFY_')));
const mcp = new Client({ name: 'window-rules', version: '1.0.0' });
let pages;
let app;
let exited;
let observed;
try {
  pages = await startPageServer(stateDir);
  app = spawn(electron, [
    `--host-resolver-rules=MAP * 127.0.0.1:${pages.port}`,
    '--ignore-certificate-errors',
    // So the run uses neither the person's keychain nor their camera.
    '--use-mock-keychain',
    '--use-fake-device-for-media-stream',
    repoDir, '--state-dir', stateDir, '--start-minimized'
  ], { cwd: repoDir, env, stdio: 'ignore' });
  exited = new Promise((resolve) => {
    app.once('exit', (code, signal) => resolve(signal ?? code));
    app.once('error', (error) => resolve(error.code));
  });
  await within(waitForApp(stateDir, exited), START_LIMIT_MS, 'app start');
  await mcp.connect(new StdioClientTransport({
    command: process.execPath,
    args: [path.join(repoDir, 'mcp-server.mjs'), '--tool-profile', 'full'],
    // The MCP server starts an app when it finds none. That one would have no
    // loopback rule and would reach the real sites, so it is pointed at a folder
    // with no Electron in it (ELECTRON_OVERRIDE_DIST_PATH, electron 39.8.10).
    env: { ...env, AGENTIFY_DESKTOP_STATE_DIR: stateDir, ELECTRON_OVERRIDE_DIST_PATH: path.join(stateDir, 'no-electron') }
  }));
  const navigate = (url) => mcp.callTool({ name: 'agentify_navigate', arguments: { url } }, undefined, { timeout: PAGE_LIMIT_MS });
  const pageUrl = 'https://chatgpt.com/window-rules';
  assert.equal((await navigate(pageUrl)).structuredContent?.url, pageUrl);
  observed = { ...await within(pages.report, PAGE_LIMIT_MS, 'page report'), refusedAddresses: {} };
  for (const url of Object.keys(EXPECTED.refusedAddresses)) {
    const result = await navigate(url);
    observed.refusedAddresses[url] = result.isError ? result.content[0].text.split(':')[0] : 'opened';
  }
  await mcp.callTool({ name: 'agentify_shutdown', arguments: {} });
  assert.equal(await within(exited, PAGE_LIMIT_MS, 'app exit'), 0, 'app exit code');
} finally {
  process.stdout.write(`${JSON.stringify(observed ?? null, null, 2)}\n`);
  await mcp.close();
  if (app?.exitCode === null && app.signalCode === null) {
    app.kill('SIGKILL');
    await exited;
  }
  pages?.server.closeAllConnections();
  pages?.server.close();
  await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

assert.deepEqual(observed, EXPECTED);
process.stdout.write('window rules: verified\n');
