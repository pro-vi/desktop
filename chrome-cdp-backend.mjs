import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { readChatGptResponseMode } from './chatgpt-response-mode.mjs';
import { rendererEvaluationError } from './browser-backend.mjs';
import { captureNetworkJsonOverCdp } from './network-json-capture.mjs';

import {
  DEEP_RESEARCH_IFRAME_SELECTOR,
  selectDeepResearchTargetForPage
} from './deep-research-target.mjs';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function settleWithin(promise, timeoutMs) {
  let timeoutId = null;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve) => {
        timeoutId = setTimeout(() => resolve(false), timeoutMs);
      })
    ]);
  } finally {
    if (timeoutId !== null) clearTimeout(timeoutId);
  }
}

function modifierMask(modifiers = []) {
  let mask = 0;
  for (const modifier of modifiers) {
    const key = String(modifier || '').toLowerCase();
    if (key === 'alt') mask |= 1;
    else if (key === 'control') mask |= 2;
    else if (key === 'meta') mask |= 4;
    else if (key === 'shift') mask |= 8;
  }
  return mask;
}

function mouseButtonsMask(button) {
  const normalized = String(button || '').trim().toLowerCase();
  if (normalized === 'left') return 1;
  if (normalized === 'right') return 2;
  if (normalized === 'middle') return 4;
  if (normalized === 'back') return 8;
  if (normalized === 'forward') return 16;
  return 0;
}

function keyDescriptor(key) {
  const raw = String(key || '');
  if (/^[a-z]$/i.test(raw)) {
    const upper = raw.toUpperCase();
    return {
      key: upper,
      code: `Key${upper}`,
      windowsVirtualKeyCode: upper.charCodeAt(0),
      nativeVirtualKeyCode: upper.charCodeAt(0)
    };
  }

  const known = {
    Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 },
    Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 },
    Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 },
    Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 },
    End: { key: 'End', code: 'End', windowsVirtualKeyCode: 35, nativeVirtualKeyCode: 35 },
    Home: { key: 'Home', code: 'Home', windowsVirtualKeyCode: 36, nativeVirtualKeyCode: 36 },
    ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37, nativeVirtualKeyCode: 37 },
    ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38, nativeVirtualKeyCode: 38 },
    ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39, nativeVirtualKeyCode: 39 },
    ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40, nativeVirtualKeyCode: 40 }
  };
  return known[raw] || {
    key: raw,
    code: raw,
    windowsVirtualKeyCode: 0,
    nativeVirtualKeyCode: 0
  };
}

export function unwrapChromeCdpEvaluationResult(response) {
  if (response?.exceptionDetails) {
    const error = new Error('chrome_cdp_evaluation_exception');
    error.code = 'chrome_cdp_evaluation_exception';
    throw error;
  }
  if (!response?.result || typeof response.result !== 'object') {
    const error = new Error('chrome_cdp_evaluation_malformed');
    error.code = 'chrome_cdp_evaluation_malformed';
    throw error;
  }
  return response.result.value;
}

async function pathExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function pathCandidatesFromEnv() {
  return String(process.env.PATH || '')
    .split(path.delimiter)
    .filter(Boolean);
}

async function findExecutableInPath(names) {
  for (const dir of pathCandidatesFromEnv()) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (await pathExists(candidate)) return candidate;
    }
  }
  return null;
}

async function findChromeExecutable(explicitPath = null) {
  const userPath = String(explicitPath || '').trim();
  if (userPath) {
    if (await pathExists(userPath)) return userPath;
    throw new Error(`chrome_binary_not_found:${userPath}`);
  }

  const platform = process.platform;
  const macCandidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
  ];
  const winCandidates = [
    path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData\\Local'), 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Chromium\\Application\\chrome.exe'),
    path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'BraveSoftware\\Brave-Browser\\Application\\brave.exe'),
    path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Microsoft\\Edge\\Application\\msedge.exe')
  ];

  const absoluteCandidates =
    platform === 'darwin' ? macCandidates : platform === 'win32' ? winCandidates : [];
  for (const candidate of absoluteCandidates) {
    if (await pathExists(candidate)) return candidate;
  }

  const pathNames =
    platform === 'win32'
      ? ['chrome.exe', 'msedge.exe', 'brave.exe']
      : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'brave-browser', 'microsoft-edge'];
  const fromPath = await findExecutableInPath(pathNames);
  if (fromPath) return fromPath;
  throw new Error('chrome_binary_not_found');
}

export function defaultChromeUserDataDir() {
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'Google', 'Chrome');
  if (process.platform === 'win32') return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Google', 'Chrome', 'User Data');
  return path.join(os.homedir(), '.config', 'google-chrome');
}

// A Chrome window behind other windows stops taking clicks and drawing pages
// unless these flags are set: without them a run's model menu never opened and
// its Send click never landed (Chrome 158.0.8127.108, 2026-12-08); with them
// both worked.
// They hold for every tab of the process, so only Agentify's own profile gets
// them, never the user's everyday one.
const KEEP_BACKGROUND_WINDOWS_LIVE = [
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-background-timer-throttling'
];

export function buildChromeLaunchArgs({ debugPort, userDataDir, profileName = null, startUrl = 'about:blank', ownProfile = false } = {}) {
  const args = [
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-default-apps',
    '--disable-background-networking',
    '--disable-sync',
    ...(ownProfile ? KEEP_BACKGROUND_WINDOWS_LIVE : []),
    startUrl
  ];
  const trimmedProfile = String(profileName || '').trim();
  if (trimmedProfile) args.splice(2, 0, `--profile-directory=${trimmedProfile}`);
  return args;
}

export function chromeSpawnOptions() {
  return { stdio: 'ignore' };
}

async function readJson(url) {
  const response = await fetch(url, { headers: { accept: 'application/json' } });
  if (!response.ok) {
    throw new Error(`cdp_http_${response.status}`);
  }
  return await response.json();
}

export class ChromeCdpConnection {
  constructor(wsUrl, { wsFactory } = {}) {
    this.wsUrl = wsUrl;
    this.wsFactory = typeof wsFactory === 'function' ? wsFactory : (url) => new WebSocket(url);
    this.ws = null;
    this.connectPromise = null;
    this.connectReject = null;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.connected = false;
  }

  async connect() {
    if (this.connected && this.ws) return;
    if (this.connectPromise) {
      await this.connectPromise;
      return;
    }
    let syncFailed = false;
    const pendingConnect = new Promise((resolve, reject) => {
      let ws;
      try {
        ws = this.wsFactory(this.wsUrl);
        this.ws = ws;
      } catch (error) {
        syncFailed = true;
        this.connectPromise = null;
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      let settled = false;
      const settleResolve = () => {
        if (settled) return;
        settled = true;
        this.connectPromise = null;
        this.connectReject = null;
        resolve();
      };
      const settleReject = (error) => {
        if (settled) return;
        settled = true;
        this.connectPromise = null;
        this.connectReject = null;
        reject(error instanceof Error ? error : new Error(String(error)));
      };
      this.connectReject = settleReject;
      const onOpen = () => {
        if (this.ws !== ws) return;
        this.connected = true;
        settleResolve();
      };
      const onError = (error) => {
        this.connected = false;
        if (this.ws === ws) this.ws = null;
        settleReject(error);
      };
      ws.addEventListener('open', onOpen, { once: true });
      ws.addEventListener('error', onError, { once: true });
      ws.addEventListener('message', (event) => this.#handleMessage(event));
      ws.addEventListener('close', () => {
        if (this.ws !== ws) return;
        this.connected = false;
        this.ws = null;
        this.#rejectPending(new Error('chrome_cdp_disconnected'));
        settleReject(new Error('chrome_cdp_disconnected'));
      });
    });
    this.connectPromise = syncFailed ? null : pendingConnect;
    await pendingConnect;
  }

  async close() {
    this.connectPromise = null;
    if (!this.ws) return;
    const rejectConnect = this.connectReject;
    try {
      this.ws.close();
    } catch {}
    this.ws = null;
    this.connected = false;
    rejectConnect?.(new Error('chrome_cdp_disconnected'));
    this.#rejectPending(new Error('chrome_cdp_disconnected'));
  }

  on(method, handler) {
    const list = this.listeners.get(method) || [];
    list.push(handler);
    this.listeners.set(method, list);
    return () => {
      const next = (this.listeners.get(method) || []).filter((item) => item !== handler);
      if (next.length) this.listeners.set(method, next);
      else this.listeners.delete(method);
    };
  }

  async send(method, params = {}, sessionId = undefined) {
    await this.connect();
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    const response = await new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
    return response;
  }

  #handleMessage(event) {
    let msg;
    try {
      msg = JSON.parse(String(event.data || '{}'));
    } catch {
      return;
    }

    if (typeof msg.id === 'number') {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      if (msg.error) {
        const error = new Error(String(msg.error.message || 'cdp_error'));
        error.data = msg.error;
        pending.reject(error);
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    const handlers = this.listeners.get(String(msg.method || '')) || [];
    for (const handler of handlers) {
      try {
        handler(msg.params || {}, msg.sessionId || null);
      } catch {}
    }
  }

  #rejectPending(error) {
    const pending = Array.from(this.pending.values());
    this.pending.clear();
    for (const item of pending) {
      try {
        item.reject(error);
      } catch {}
    }
  }
}

// Chrome keeps one download folder for the whole browser
// (Browser.setDownloadBehavior): a file lands in the folder the last capture
// set, whichever tab started it, and every tab's download events reach every
// capture. Captures in one browser therefore take turns, and each drops the
// downloads another of our tabs started (#downloadEventsNotFromOtherTabs). A
// capture waits at most its own time limit for its turn, and that limit
// starts again with the turn.
class DownloadTurns {
  #last = Promise.resolve();

  async take(timeoutMs) {
    const previous = this.#last;
    let release;
    const mine = new Promise((resolve) => { release = resolve; });
    this.#last = previous.then(() => mine);
    if (await settleWithin(previous.then(() => true), timeoutMs)) return release;
    release();
    return null;
  }
}

class ChromeCdpPageAdapter {
  constructor({ client, targetId, sessionId, windowId = null, downloadTurns, downloadTab }) {
    this.client = client;
    this.targetId = targetId;
    this.sessionId = sessionId;
    this.windowId = windowId;
    this.downloadTurns = downloadTurns;
    this.downloadTab = downloadTab;
    this.closed = false;
    this.minimized = false;
  }

  async #withDeepResearchTarget(fn) {
    const frameTargetIds = new Set();
    const documentNode = await this.client.send(
      'DOM.getDocument',
      { depth: -1, pierce: true },
      this.sessionId
    ).catch(() => null);
    const iframeNodes = documentNode?.root?.nodeId
      ? await this.client.send(
          'DOM.querySelectorAll',
          {
            nodeId: documentNode.root.nodeId,
            selector: DEEP_RESEARCH_IFRAME_SELECTOR
          },
          this.sessionId
        ).catch(() => null)
      : null;
    const iframeNodeIds = Array.isArray(iframeNodes?.nodeIds) ? iframeNodes.nodeIds : [];
    for (const nodeId of iframeNodeIds) {
      const described = await this.client.send(
        'DOM.describeNode',
        { nodeId, depth: 1, pierce: true },
        this.sessionId
      ).catch(() => null);
      const frameId = String(described?.node?.frameId || '').trim();
      if (frameId) frameTargetIds.add(frameId);
    }
    const targets = await this.client.send('Target.getTargets').catch(() => null);
    const deepResearchTarget = selectDeepResearchTargetForPage(targets?.targetInfos, {
      frameTargetIds,
      parentTargetId: this.targetId
    });
    const targetId = String(deepResearchTarget?.targetId || '').trim();
    if (!targetId) return null;

    const attach = await this.client.send('Target.attachToTarget', { targetId, flatten: true }).catch(() => null);
    const childSessionId = String(attach?.sessionId || '').trim();
    if (!childSessionId) return null;
    try {
      await this.client.send('Page.enable', {}, childSessionId).catch(() => {});
      await this.client.send('Runtime.enable', {}, childSessionId).catch(() => {});
      return await fn(childSessionId, deepResearchTarget);
    } finally {
      await this.client.send('Target.detachFromTarget', { sessionId: childSessionId }).catch(() => {});
    }
  }

  markClosed() {
    this.closed = true;
  }

  isClosed() {
    return this.closed;
  }

  async readResponseMode(options) {
    return await readChatGptResponseMode({
      ...options,
      sendCommand: (method, params) => this.client.send(method, params, this.sessionId),
      subscribe: (method, handler) => this.client.on(method, (params, sessionId) => {
        if (sessionId === this.sessionId) handler(params);
      })
    });
  }

  async captureNetworkJson(options) {
    return await captureNetworkJsonOverCdp({
      ...options,
      sendCommand: (method, params) => this.client.send(method, params, this.sessionId),
      subscribe: (method, handler) => this.client.on(method, (params, sessionId) => {
        if (sessionId === this.sessionId) handler(params);
      })
    });
  }

  async initialize({ userAgent } = {}) {
    await this.client.send('Page.enable', {}, this.sessionId);
    await this.client.send('Runtime.enable', {}, this.sessionId);
    await this.client.send('DOM.enable', {}, this.sessionId);
    await this.client.send(
      'Page.addScriptToEvaluateOnNewDocument',
      {
        source: `
          try {
            Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
          } catch {}
        `
      },
      this.sessionId
    );
    if (userAgent) {
      await this.client.send('Network.setUserAgentOverride', { userAgent }, this.sessionId).catch(() => {});
    }
  }

  async navigate(url) {
    await this.client.send('Page.navigate', { url }, this.sessionId);
  }

  async evaluate(js, { captureExceptions = false } = {}) {
    const result = await this.client.send(
      'Runtime.evaluate',
      {
        expression: String(js || ''),
        awaitPromise: true,
        returnByValue: true
      },
      this.sessionId
    );
    if (captureExceptions && result?.exceptionDetails) throw rendererEvaluationError(result.exceptionDetails);
    return unwrapChromeCdpEvaluationResult(result);
  }

  async terminateEvaluation() {
    try {
      const terminated = await settleWithin(
        this.client.send('Runtime.terminateExecution', {}, this.sessionId).then(() => true, () => false),
        2_000
      );
      if (terminated) return true;
    } catch {}
    // A capture runs inside the same provider tab used by normal queries. Closing
    // that target is not a safe cancellation primitive: it destroys user-visible
    // state and turns a bounded read failure into data loss at the browser seam.
    return false;
  }

  async evaluateDeepResearch(js) {
    return await this.#withDeepResearchTarget(async (childSessionId) => {
      const result = await this.client.send(
        'Runtime.evaluate',
        {
          expression: String(js || ''),
          awaitPromise: true,
          returnByValue: true
        },
        childSessionId
      );
      return unwrapChromeCdpEvaluationResult(result);
    });
  }

  async getUrl() {
    const value = await this.evaluate('location.href');
    return String(value || '');
  }

  async beginNavigationGuard(matchesUrl) {
    if (typeof matchesUrl !== 'function') throw new Error('navigation_guard_matcher_required');
    const frameTree = await this.client.send('Page.getFrameTree', {}, this.sessionId);
    const mainFrame = frameTree?.frameTree?.frame;
    const mainFrameId = String(mainFrame?.id || '').trim();
    if (!mainFrameId) throw new Error('navigation_guard_unavailable');
    let stable = true;
    let disposed = false;
    const observe = (url) => {
      if (!stable) return;
      try {
        if (!matchesUrl(String(url || ''))) stable = false;
      } catch {
        stable = false;
      }
    };
    const forOwnedSession = (sessionId) => !sessionId || sessionId === this.sessionId;
    const onFrameNavigated = ({ frame } = {}, sessionId) => {
      if (!forOwnedSession(sessionId)) return;
      if (String(frame?.id || '') !== mainFrameId || frame?.parentId) return;
      observe(frame?.url);
    };
    const onWithinDocument = ({ frameId, url } = {}, sessionId) => {
      if (forOwnedSession(sessionId) && String(frameId || '') === mainFrameId) observe(url);
    };
    const onFrameStartedNavigating = ({ frameId, url } = {}, sessionId) => {
      if (forOwnedSession(sessionId) && String(frameId || '') === mainFrameId) observe(url);
    };
    const onTargetInfoChanged = ({ targetInfo } = {}) => {
      if (String(targetInfo?.targetId || '') === this.targetId) observe(targetInfo?.url);
    };
    observe(mainFrame.url);
    const removeListeners = [
      this.client.on('Page.frameNavigated', onFrameNavigated),
      this.client.on('Page.navigatedWithinDocument', onWithinDocument),
      this.client.on('Page.frameStartedNavigating', onFrameStartedNavigating),
      this.client.on('Target.targetInfoChanged', onTargetInfoChanged)
    ];
    return {
      isStable: () => !disposed && !this.closed && stable,
      dispose: async () => {
        if (disposed) return;
        disposed = true;
        for (const remove of removeListeners) {
          try {
            remove?.();
          } catch {}
        }
      }
    };
  }

  async sendKey(key, { modifiers = [] } = {}) {
    const desc = keyDescriptor(key);
    const mask = modifierMask(modifiers);
    await this.client.send(
      'Input.dispatchKeyEvent',
      {
        type: 'keyDown',
        modifiers: mask,
        key: desc.key,
        code: desc.code,
        windowsVirtualKeyCode: desc.windowsVirtualKeyCode,
        nativeVirtualKeyCode: desc.nativeVirtualKeyCode
      },
      this.sessionId
    );
    await this.client.send(
      'Input.dispatchKeyEvent',
      {
        type: 'keyUp',
        modifiers: mask,
        key: desc.key,
        code: desc.code,
        windowsVirtualKeyCode: desc.windowsVirtualKeyCode,
        nativeVirtualKeyCode: desc.nativeVirtualKeyCode
      },
      this.sessionId
    );
  }

  async insertText(text) {
    await this.client.send('Input.insertText', { text: String(text || '') }, this.sessionId);
  }

  async moveMouse(x, y) {
    await this.client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 }, this.sessionId);
  }

  async mouseDown(x, y, { button = 'left', clickCount = 1 } = {}) {
    await this.client.send(
      'Input.dispatchMouseEvent',
      { type: 'mousePressed', x, y, button, buttons: mouseButtonsMask(button), clickCount },
      this.sessionId
    );
  }

  async mouseUp(x, y, { button = 'left', clickCount = 1 } = {}) {
    await this.client.send(
      'Input.dispatchMouseEvent',
      { type: 'mouseReleased', x, y, button, buttons: 0, clickCount },
      this.sessionId
    );
  }

  // Passes a capture the download events of every download except those
  // another of our tabs started, even after that tab's own capture ended; a
  // download whose owner is not one of our open tabs passes. Finding the
  // owner can take a CDP call, so a download's events wait for the answer and
  // then follow in order. A progress event whose start this capture did not
  // see passes at once.
  #downloadEventsNotFromOtherTabs({ onBegin, onProgress }) {
    const passes = new Map();
    let closed = false;
    const offBegin = this.client.on('Browser.downloadWillBegin', (params) => {
      const pass = this.downloadTab(params?.frameId).catch(() => null).then((tab) => !tab || tab === this.targetId);
      passes.set(String(params?.guid || '').trim(), pass);
      void pass.then((ok) => ok && !closed && onBegin(params));
    });
    const offProgress = this.client.on('Browser.downloadProgress', (params) => {
      const pass = passes.get(String(params?.guid || '').trim());
      if (!pass) onProgress(params);
      else void pass.then((ok) => ok && !closed && onProgress(params));
    });
    return () => {
      closed = true;
      offBegin();
      offProgress();
    };
  }

  async waitForDownload({ timeoutMs = 15_000, outDir } = {}) {
    const targetDir = String(outDir || '').trim();
    if (!targetDir) return null;
    const releaseTurn = await this.downloadTurns.take(timeoutMs);
    if (!releaseTurn) return null;
    try {
      return await this.#waitForDownloadInTurn({ timeoutMs, targetDir });
    } finally {
      releaseTurn();
    }
  }

  async #waitForDownloadInTurn({ timeoutMs, targetDir }) {
    await fs.mkdir(targetDir, { recursive: true });

    const startedAt = Date.now();
    const beforeNames = new Set(await fs.readdir(targetDir).catch(() => []));
    const findDownloadedFile = async (suggestedName = null) => {
      if (suggestedName) {
        const exactPath = path.join(targetDir, suggestedName);
        try {
          await fs.access(exactPath);
          return exactPath;
        } catch {}
      }

      const rows = await fs.readdir(targetDir, { withFileTypes: true }).catch(() => []);
      const candidates = [];
      for (const row of rows) {
        if (!row?.isFile?.()) continue;
        const filePath = path.join(targetDir, row.name);
        let stat = null;
        try {
          stat = await fs.stat(filePath);
        } catch {
          continue;
        }
        if (!beforeNames.has(row.name) || Number(stat?.mtimeMs || 0) >= startedAt - 1_000) {
          candidates.push({ filePath, mtimeMs: Number(stat?.mtimeMs || 0) });
        }
      }
      candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
      return candidates[0]?.filePath || null;
    };

    let behaviorConfigured = true;
    try {
      await this.client.send('Browser.setDownloadBehavior', {
        behavior: 'allow',
        downloadPath: targetDir,
        eventsEnabled: true
      });
    } catch {
      behaviorConfigured = false;
      try {
        await this.client.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: targetDir }, this.sessionId);
      } catch {}
    }

    if (!behaviorConfigured) {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        const filePath = await findDownloadedFile(null);
        if (filePath) {
          return {
            path: filePath,
            name: path.basename(filePath),
            mime: null,
            source: null
          };
        }
        await sleep(200);
      }
      return null;
    }

    return await new Promise((resolve) => {
      let guid = null;
      let suggestedFilename = null;
      let sourceUrl = null;
      let timer = null;

      const cleanup = () => {
        try { offEvents?.(); } catch {}
        if (timer) clearTimeout(timer);
      };

      const finish = async (state) => {
        cleanup();
        if (state && state !== 'completed') {
          resolve(null);
          return;
        }
        await sleep(150);
        const filePath = await findDownloadedFile(suggestedFilename);
        if (!filePath) {
          resolve(null);
          return;
        }
        resolve({
          path: filePath,
          name: path.basename(filePath),
          mime: null,
          source: sourceUrl
        });
      };

      const offEvents = this.#downloadEventsNotFromOtherTabs({
        onBegin: (params) => {
          if (guid) return;
          guid = String(params?.guid || '').trim() || guid;
          suggestedFilename = String(params?.suggestedFilename || '').trim() || suggestedFilename;
          sourceUrl = String(params?.url || '').trim() || sourceUrl;
        },
        onProgress: (params) => {
          const eventGuid = String(params?.guid || '').trim();
          if (guid && eventGuid && eventGuid !== guid) return;
          if (!guid && eventGuid) guid = eventGuid;
          const state = String(params?.state || '').trim().toLowerCase();
          if (state === 'completed') {
            void finish('completed');
          } else if (state === 'canceled' || state === 'interrupted') {
            void finish(state);
          }
        }
      });

      timer = setTimeout(() => {
        void finish('timeout');
      }, Math.max(1, Number(timeoutMs) || 0));
    });
  }

  beginDownloadCapture({ timeoutMs = 15_000, outDir, maxBytes = null } = {}) {
    const targetDir = String(outDir || '').trim();
    const byteLimit = Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : null;
    let resolveReady;
    let resolveOutcome;
    const ready = new Promise((resolve) => { resolveReady = resolve; });
    const outcome = new Promise((resolve) => { resolveOutcome = resolve; });
    let settled = false;
    let guid = null;
    let suggestedFilename = null;
    let sourceUrl = null;
    let timer = null;
    let offEvents = null;
    let beforeNames = new Set();
    let releaseTurn = null;
    const startedAt = Date.now();

    const cleanup = () => {
      try { offEvents?.(); } catch {}
      if (timer) clearTimeout(timer);
    };
    const removePartial = async () => {
      if (!targetDir) return;
      const names = await fs.readdir(targetDir).catch(() => []);
      for (const name of names) {
        if (beforeNames.has(name)) continue;
        if (suggestedFilename && name !== suggestedFilename && name !== `${suggestedFilename}.crdownload`) continue;
        const filePath = path.join(targetDir, name);
        let stat = null;
        try { stat = await fs.stat(filePath); } catch { continue; }
        if (Number(stat.mtimeMs || 0) < startedAt - 1_000) continue;
        await fs.rm(filePath, { force: true }).catch(() => {});
      }
    };
    const cancel = async () => {
      if (!guid) return;
      await this.client.send('Browser.cancelDownload', { guid }).catch(() => {});
    };
    const finish = async (value, { cancelDownload = false, discard = false } = {}) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (cancelDownload) await cancel();
      if (discard) await removePartial();
      releaseTurn?.();
      resolveOutcome(value || { status: 'unavailable' });
    };
    const notReady = async (status) => {
      resolveReady(false);
      await finish({ status });
    };
    const cancelCapture = () => {
      void finish({ status: 'cancelled' }, { cancelDownload: true, discard: true });
    };
    const findDownloadedFile = async () => {
      if (suggestedFilename) {
        const exactPath = path.join(targetDir, suggestedFilename);
        try {
          await fs.access(exactPath);
          return exactPath;
        } catch {}
      }
      const rows = await fs.readdir(targetDir, { withFileTypes: true }).catch(() => []);
      const candidates = [];
      for (const row of rows) {
        if (!row?.isFile?.() || beforeNames.has(row.name)) continue;
        const filePath = path.join(targetDir, row.name);
        let stat = null;
        try { stat = await fs.stat(filePath); } catch { continue; }
        if (Number(stat.mtimeMs || 0) < startedAt - 1_000) continue;
        candidates.push({ filePath, mtimeMs: Number(stat.mtimeMs || 0) });
      }
      candidates.sort((left, right) => right.mtimeMs - left.mtimeMs);
      return candidates[0]?.filePath || null;
    };

    void (async () => {
      if (!targetDir) {
        await notReady('unavailable');
        return;
      }
      try {
        // Read before the wait, so a cancel while waiting keeps the folder's
        // earlier files.
        await fs.mkdir(targetDir, { recursive: true });
        beforeNames = new Set(await fs.readdir(targetDir).catch(() => []));
        releaseTurn = await this.downloadTurns.take(timeoutMs);
        if (!releaseTurn) {
          await notReady('busy');
          return;
        }
        // Cancelled while it waited: finish ran before the turn came.
        if (settled) {
          releaseTurn();
          resolveReady(false);
          return;
        }
        await this.client.send('Browser.setDownloadBehavior', {
          behavior: 'allow',
          downloadPath: targetDir,
          eventsEnabled: true
        });
      } catch {
        await notReady('unavailable');
        return;
      }

      // The caller clicks only once the capture is ready, so its own download
      // always shows its start here; only a start this capture saw is taken.
      offEvents = this.#downloadEventsNotFromOtherTabs({
        onBegin: (params) => {
          if (guid || settled) return;
          guid = String(params?.guid || '').trim() || null;
          suggestedFilename = String(params?.suggestedFilename || '').trim() || null;
          sourceUrl = String(params?.url || '').trim() || null;
        },
        onProgress: (params) => {
          if (settled) return;
          const eventGuid = String(params?.guid || '').trim();
          if (!guid || (eventGuid && eventGuid !== guid)) return;
          const receivedBytes = Number(params?.receivedBytes || 0);
          if (byteLimit !== null && Number.isFinite(receivedBytes) && receivedBytes > byteLimit) {
            void finish(
              { status: 'size_limit_exceeded', maxBytes: byteLimit },
              { cancelDownload: true, discard: true }
            );
            return;
          }
          const state = String(params?.state || '').trim().toLowerCase();
          if (state === 'completed') {
            void (async () => {
              await sleep(150);
              const filePath = await findDownloadedFile();
              if (!filePath) {
                await finish({ status: 'interrupted' }, { discard: true });
                return;
              }
              if (byteLimit !== null) {
                const stat = await fs.stat(filePath).catch(() => null);
                if (Number(stat?.size || 0) > byteLimit) {
                  suggestedFilename = path.basename(filePath);
                  await finish(
                    { status: 'size_limit_exceeded', maxBytes: byteLimit },
                    { discard: true }
                  );
                  return;
                }
              }
              await finish({
                status: 'completed',
                path: filePath,
                name: path.basename(filePath),
                suggestedName: suggestedFilename || path.basename(filePath),
                mime: null,
                source: sourceUrl
              });
            })();
          } else if (state === 'canceled' || state === 'interrupted') {
            void finish({ status: state }, { discard: true });
          }
        }
      });
      timer = setTimeout(() => {
        void finish({ status: 'timeout' }, { cancelDownload: true, discard: true });
      }, Math.max(1, Number(timeoutMs) || 0));
      resolveReady(true);
    })();

    return { ready, outcome, cancel: cancelCapture };
  }

  async setFileInputFiles(files) {
    let lastNodeIds = [];
    for (let attempt = 0; attempt < 10; attempt++) {
      const { root } = await this.client.send('DOM.getDocument', { depth: 12, pierce: true }, this.sessionId);
      const q = await this.client.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: 'input[type="file"]' }, this.sessionId);
      const nodeIds = Array.isArray(q?.nodeIds) ? q.nodeIds : [];
      lastNodeIds = nodeIds;
      if (!nodeIds.length) {
        await sleep(180);
        continue;
      }

      let lastErr = null;
      for (const nodeId of [...nodeIds].reverse()) {
        try {
          await this.client.send('DOM.setFileInputFiles', { nodeId, files }, this.sessionId);
          // Dispatch change event to trigger React's synthetic event handlers.
          try {
            const { object } = await this.client.send('DOM.resolveNode', { nodeId }, this.sessionId);
            if (object?.objectId) {
              await this.client.send('Runtime.callFunctionOn', {
                objectId: object.objectId,
                functionDeclaration: `function() {
                  const ev = new Event('change', { bubbles: true });
                  this.dispatchEvent(ev);
                  const inputEv = new Event('input', { bubbles: true });
                  this.dispatchEvent(inputEv);
                }`,
                returnByValue: true
              }, this.sessionId);
            }
          } catch {}
          lastErr = null;
          break;
        } catch (error) {
          lastErr = error;
        }
      }
      if (!lastErr) return;
      await sleep(180);
    }

    const err = new Error('missing_file_input');
    err.data = { selector: 'input[type=file]', found: lastNodeIds.length };
    throw err;
  }

  async bringToFront() {
    await this.client.send('Page.bringToFront', {}, this.sessionId).catch(() => {});
    if (this.windowId != null) {
      await this.client.send('Browser.setWindowBounds', { windowId: this.windowId, bounds: { windowState: 'normal' } }).catch(() => {});
      this.minimized = false;
    }
  }

  async minimize() {
    if (this.windowId == null) return false;
    await this.client.send('Browser.setWindowBounds', { windowId: this.windowId, bounds: { windowState: 'minimized' } }).catch(() => {});
    this.minimized = true;
    return true;
  }

  isMinimized() {
    return this.minimized;
  }

  async close() {
    if (this.closed) return;
    try {
      await this.client.send('Target.closeTarget', { targetId: this.targetId });
    } catch {}
    this.closed = true;
  }
}

class ChromeCdpPresenter {
  constructor(page) {
    this.page = page;
  }

  isClosed() {
    return this.page.isClosed();
  }

  isMinimized() {
    return this.page.isMinimized();
  }

  restore() {
    return this.page.bringToFront();
  }

  show() {
    return this.page.bringToFront();
  }

  focus() {
    return this.page.bringToFront();
  }

  minimize() {
    return this.page.minimize();
  }

  isVisible() {
    return !this.page.isClosed();
  }

  close() {
    return this.page.close();
  }
}

export class ChromeCdpBrowserBackend {
  constructor({ stateDir, userAgent, onChanged, executablePath = null, debugPort = 9222, profileMode = 'isolated', profileName = 'Default' } = {}) {
    this.stateDir = stateDir;
    this.userAgent = typeof userAgent === 'string' && userAgent.trim() ? userAgent.trim() : null;
    this.onChanged = typeof onChanged === 'function' ? onChanged : null;
    this.executablePath = executablePath;
    this.debugPort = Math.floor(Number(debugPort)) || 9222;
    this.profileMode = String(profileMode || '').trim().toLowerCase() === 'existing' ? 'existing' : 'isolated';
    this.profileName = String(profileName || '').trim() || 'Default';
    this.chromeProcess = null;
    this.client = null;
    this.started = false;
    this.tabClosers = new Map();
    this.downloadTurns = new DownloadTurns();
    // Every tab this backend opened (never shrinks), and the open ones'
    // sessions, for downloadTab.
    this.tabTargetIds = new Set();
    this.tabSessions = new Map();
    this.chromeUserDataDir =
      this.profileMode === 'existing' ? defaultChromeUserDataDir() : path.join(this.stateDir, 'chrome-user-data');
    this.boundTargetDestroyed = null;
  }

  async start() {
    if (this.started && this.client?.connected && this.client?.ws) {
      return this.getState();
    }

    if (this.profileMode === 'isolated') {
      await fs.mkdir(this.chromeUserDataDir, { recursive: true });
    } else if (!(await pathExists(this.chromeUserDataDir))) {
      const err = new Error('existing_chrome_profile_not_found');
      err.data = { userDataDir: this.chromeUserDataDir, profileName: this.profileName };
      throw err;
    }

    let portOccupied = false;
    try {
      await readJson(`http://127.0.0.1:${this.debugPort}/json/version`);
      portOccupied = true;
    } catch {
      portOccupied = false;
    }
    if (portOccupied) {
      const err = new Error('chrome_debug_port_in_use');
      err.data = {
        debugPort: this.debugPort,
        reason: 'refusing_to_attach_to_existing_browser'
      };
      throw err;
    }

    try {
      const executable = await findChromeExecutable(this.executablePath);
      const args = buildChromeLaunchArgs({
        debugPort: this.debugPort,
        userDataDir: this.chromeUserDataDir,
        profileName: this.profileName,
        startUrl: 'about:blank',
        ownProfile: this.profileMode === 'isolated'
      });
      this.chromeProcess = spawn(executable, args, chromeSpawnOptions());
      this.chromeProcess.unref?.();

      let version;
      const start = Date.now();
      while (Date.now() - start < 15_000) {
        try {
          version = await readJson(`http://127.0.0.1:${this.debugPort}/json/version`);
          break;
        } catch {
          await sleep(250);
        }
      }
      if (!version) {
        const err = new Error('chrome_cdp_unavailable');
        err.data =
          this.profileMode === 'existing'
            ? {
                profileMode: this.profileMode,
                profileName: this.profileName,
                userDataDir: this.chromeUserDataDir,
                hint: 'close_regular_chrome_and_retry'
              }
            : { profileMode: this.profileMode, userDataDir: this.chromeUserDataDir };
        throw err;
      }

      const wsUrl = String(version?.webSocketDebuggerUrl || '').trim();
      if (!wsUrl) throw new Error('chrome_cdp_missing_ws_url');
      this.client = new ChromeCdpConnection(wsUrl);
      await this.client.connect();
      this.boundTargetDestroyed = this.client.on('Target.targetDestroyed', ({ targetId }) => {
        this.tabSessions.delete(String(targetId || ''));
        const closer = this.tabClosers.get(String(targetId || ''));
        if (!closer) return;
        this.tabClosers.delete(String(targetId || ''));
        try {
          closer();
        } catch {}
        this.onChanged?.();
      });
      this.started = true;
      return this.getState();
    } catch (error) {
      try {
        this.boundTargetDestroyed?.();
      } catch {}
      this.boundTargetDestroyed = null;
      try {
        await this.client?.close?.();
      } catch {}
      this.client = null;
      this.started = false;
      if (this.chromeProcess && !this.chromeProcess.killed) {
        try {
          this.chromeProcess.kill('SIGTERM');
        } catch {}
      }
      this.chromeProcess = null;
      throw error;
    }
  }

  getState() {
    return {
      kind: 'chrome-cdp',
      debugPort: this.debugPort,
      userDataDir: this.chromeUserDataDir,
      profileMode: this.profileMode,
      profileName: this.profileName,
      managedProfile: this.profileMode !== 'existing',
      launchedByAgentify: !!this.chromeProcess
    };
  }

  setQuitting() {}

  // The tab of ours whose page started a download, from the frame
  // Browser.downloadWillBegin names, or null. A page's main frame has the
  // page's target id; a frame inside a page, in its process or not, has an id
  // of its own that only that page's session finds an owner element for
  // (DOM.getFrameOwner; Chrome 158.0.8127.108, checked 2026-12-09). Gemini's
  // full-size download starts in such an iframe. A closed tab's main frame
  // still counts; its iframes no longer can. The first tab that answers wins,
  // and no answer within 2 s counts as no tab of ours.
  async downloadTab(frameId) {
    const id = String(frameId || '');
    if (!id) return null;
    if (this.tabTargetIds.has(id)) return id;
    const owner = Promise.any([...this.tabSessions].map(([targetId, sessionId]) =>
      this.client.send('DOM.getFrameOwner', { frameId: id }, sessionId).then(() => targetId))).catch(() => null);
    return (await settleWithin(owner, 2_000)) || null;
  }

  async createSession({ url, show = false, onClosed } = {}) {
    await this.start();

    let target;
    try {
      target = await this.client.send('Target.createTarget', { url, newWindow: true });
    } catch {
      target = await this.client.send('Target.createTarget', { url, newWindow: true });
    }
    const targetId = String(target?.targetId || '').trim();
    if (!targetId) throw new Error('chrome_cdp_target_create_failed');
    this.tabTargetIds.add(targetId);
    try {
      const attach = await this.client.send('Target.attachToTarget', { targetId, flatten: true });
      const sessionId = String(attach?.sessionId || '').trim();
      if (!sessionId) throw new Error('chrome_cdp_attach_failed');

      let windowId = null;
      try {
        const browserWindow = await this.client.send('Browser.getWindowForTarget', { targetId });
        if (browserWindow && Number.isFinite(browserWindow.windowId)) windowId = browserWindow.windowId;
      } catch {}

      const page = new ChromeCdpPageAdapter({
        client: this.client,
        targetId,
        sessionId,
        windowId,
        downloadTurns: this.downloadTurns,
        downloadTab: (frameId) => this.downloadTab(frameId)
      });
      await page.initialize({ userAgent: this.userAgent });
      if (show) await page.bringToFront().catch(() => {});
      else await page.minimize().catch(() => {});

      this.tabClosers.set(targetId, () => {
        page.markClosed();
        onClosed?.();
      });
      this.tabSessions.set(targetId, sessionId);
      this.onChanged?.();

      return {
        page,
        presenter: new ChromeCdpPresenter(page),
        close: async () => {
          this.tabClosers.delete(targetId);
          this.tabSessions.delete(targetId);
          try {
            await page.close();
          } catch {}
          onClosed?.();
        },
        isClosed: () => page.isClosed()
      };
    } catch (error) {
      try {
        await this.client.send('Target.closeTarget', { targetId });
      } catch {}
      throw error;
    }
  }

  async dispose() {
    try {
      this.boundTargetDestroyed?.();
    } catch {}
    this.boundTargetDestroyed = null;
    try {
      await this.client?.close?.();
    } catch {}
    this.client = null;

    if (this.chromeProcess && !this.chromeProcess.killed) {
      try {
        this.chromeProcess.kill('SIGTERM');
      } catch {}
    }
    this.chromeProcess = null;
    this.started = false;
    this.tabClosers.clear();
    this.tabSessions.clear();
  }
}
