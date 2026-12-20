import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';

import { ChromeCdpBrowserBackend, ChromeCdpConnection, chromeSpawnOptions } from '../chrome-cdp-backend.mjs';
import { readChatGptResponseMetadataFromPage } from '../providers/chatgpt/response-metadata.mjs';

class MockWebSocket {
  constructor() {
    this.listeners = new Map();
    queueMicrotask(() => this.#emit('open', {}));
  }

  addEventListener(type, handler, opts = {}) {
    const list = this.listeners.get(type) || [];
    list.push({ handler, once: !!opts?.once });
    this.listeners.set(type, list);
  }

  send(_payload) {}

  close() {
    queueMicrotask(() => this.#emit('close', {}));
  }

  #emit(type, event) {
    const list = [...(this.listeners.get(type) || [])];
    for (const item of list) {
      try {
        item.handler(event);
      } catch {}
    }
    const keep = (this.listeners.get(type) || []).filter((item) => !item.once);
    if (keep.length) this.listeners.set(type, keep);
    else this.listeners.delete(type);
  }
}

class DelayedMockWebSocket {
  constructor() {
    this.listeners = new Map();
  }

  addEventListener(type, handler, opts = {}) {
    const list = this.listeners.get(type) || [];
    list.push({ handler, once: !!opts?.once });
    this.listeners.set(type, list);
  }

  send(_payload) {}

  close() {
    queueMicrotask(() => this.#emit('close', {}));
  }

  open() {
    queueMicrotask(() => this.#emit('open', {}));
  }

  #emit(type, event) {
    const list = [...(this.listeners.get(type) || [])];
    for (const item of list) {
      try {
        item.handler(event);
      } catch {}
    }
    const keep = (this.listeners.get(type) || []).filter((item) => !item.once);
    if (keep.length) this.listeners.set(type, keep);
    else this.listeners.delete(type);
  }
}

async function createDownloadTestPage() {
  const calls = [];
  const listeners = new Map();
  const client = {
    connected: true,
    ws: {},
    async send(method, params = {}, sessionId) {
      calls.push({ method, params, sessionId });
      if (method === 'Target.createTarget') return { targetId: 'target-download' };
      if (method === 'Target.attachToTarget') return { sessionId: 'session-download' };
      if (method === 'Browser.getWindowForTarget') return { windowId: 7 };
      return {};
    },
    on(method, handler) {
      const handlers = listeners.get(method) || [];
      handlers.push(handler);
      listeners.set(method, handlers);
      return () => {
        listeners.set(method, (listeners.get(method) || []).filter((candidate) => candidate !== handler));
      };
    }
  };
  const emit = (method, params) => {
    for (const handler of listeners.get(method) || []) handler(params);
  };
  const backend = new ChromeCdpBrowserBackend({ stateDir: '/tmp/agentify-download-test' });
  backend.started = true;
  backend.client = client;
  const session = await backend.createSession({ url: 'https://chatgpt.com/' });
  return { page: session.page, calls, listeners, emit, client };
}

test('show and minimize follow a Chrome tab to its current window', async () => {
  const { page, client } = await createDownloadTestPage();
  const changed = [];
  let windowId = 31;
  client.send = async (method, params, sessionId) => {
    if (method === 'Page.bringToFront') assert.equal(sessionId, 'session-download');
    if (method === 'Browser.getWindowForTarget') {
      assert.equal(params.targetId, 'target-download');
      return { windowId };
    }
    if (method === 'Browser.setWindowBounds') changed.push([params.windowId, params.bounds.windowState]);
    return {};
  };
  await page.bringToFront();
  windowId = 42;
  await page.minimize();
  assert.deepEqual(changed, [[31, 'normal'], [42, 'minimized']]);
});

test('a failed Chrome activation never restores a window or marks the tab visible', async () => {
  for (const failure of ['Page.bringToFront', 'Browser.getWindowForTarget', 'Browser.setWindowBounds']) {
    const { page, client } = await createDownloadTestPage();
    const commands = [];
    client.send = async method => {
      commands.push(method);
      if (method === failure) throw new Error('command_failed');
      return { windowId: 9 };
    };
    assert.equal(page.isMinimized(), true);
    assert.equal(await page.bringToFront(), false);
    assert.equal(page.isMinimized(), true);
    assert.equal(commands.at(-1), failure);
    if (failure !== 'Browser.setWindowBounds') assert.ok(!commands.includes('Browser.setWindowBounds'));
  }
});

test('chrome-cdp-backend: attachment evaluations retain native exception details', async () => {
  const { page, client } = await createDownloadTestPage();
  client.send = async () => ({ exceptionDetails: { text: 'Uncaught', exception: { className: 'TypeError', description: 'TypeError: synthetic_failure' } } });
  await assert.rejects(page.evaluate('synthetic', { captureExceptions: true }), error => error.data.rendererError.message === 'TypeError: synthetic_failure');
  await assert.rejects(page.evaluate('synthetic'), /chrome_cdp_evaluation_exception/);
});

test('chrome-cdp-backend: response metadata ignores other page sessions and removes its listeners', async () => {
  const listeners = new Map();
  let bodyReads = 0;
  const client = {
    connected: true,
    ws: {},
    on(method, handler) {
      listeners.set(method, [...(listeners.get(method) || []), handler]);
      return () => listeners.set(method, listeners.get(method).filter((item) => item !== handler));
    },
    async send(method) {
      if (method === 'Target.createTarget') return { targetId: 'target-response' };
      if (method === 'Target.attachToTarget') return { sessionId: 'session-response' };
      if (method === 'Browser.getWindowForTarget') return { windowId: 1 };
      if (method === 'Page.reload') {
        for (const sessionId of ['foreign', 'session-response']) {
          for (const handler of listeners.get('Network.responseReceived')) handler({ requestId: sessionId, response: { status: 200, url: 'https://chatgpt.com/backend-api/conversations/response' } }, sessionId);
          for (const handler of listeners.get('Network.loadingFinished')) handler({ requestId: sessionId }, sessionId);
        }
      }
      if (method === 'Network.getResponseBody') {
        bodyReads++;
        return { body: JSON.stringify({ conversation_id: 'response', messages: [{ id: 'answer', author: { role: 'assistant' }, metadata: { model_slug: 'gpt-5-6-pro' } }] }) };
      }
      return {};
    }
  };
  const backend = new ChromeCdpBrowserBackend({ stateDir: os.tmpdir() });
  backend.started = true;
  backend.client = client;
  const { page } = await backend.createSession({ url: 'https://chatgpt.com/c/response' });
  const evidence = await readChatGptResponseMetadataFromPage(page, { conversationUrl: 'https://chatgpt.com/c/response', providerMessageId: 'answer' });
  assert.equal(evidence.modelSlug, 'gpt-5-6-pro');
  assert.equal(bodyReads, 1);
  assert.ok([...listeners.values()].every((group) => group.length === 0));
});

test('chrome-cdp-backend: pending commands reject when websocket closes', async () => {
  const ws = new MockWebSocket();
  const conn = new ChromeCdpConnection('ws://example.test/devtools/browser/1', {
    wsFactory: () => ws
  });

  await conn.connect();
  const pending = conn.send('Runtime.evaluate', { expression: '1+1' });
  ws.close();

  await assert.rejects(async () => await pending, /chrome_cdp_disconnected/);
});

test('chrome-cdp-backend: Chrome spawn does not use shell on any platform', () => {
  const opts = chromeSpawnOptions();
  assert.equal(opts.stdio, 'ignore');
  assert.equal(Object.hasOwn(opts, 'shell'), false);
});

test('chrome-cdp-backend: connect rejects if websocket closes before open', async () => {
  const conn = new ChromeCdpConnection('ws://example.test/devtools/browser/1', {
    wsFactory: () => ({
      addEventListener(type, handler) {
        if (type === 'close') queueMicrotask(() => handler({}));
      },
      close() {}
    })
  });

  await assert.rejects(async () => await conn.connect(), /chrome_cdp_disconnected/);
});

test('chrome-cdp-backend: async connect error clears stale websocket before retry', async () => {
  let calls = 0;
  const conn = new ChromeCdpConnection('ws://example.test/devtools/browser/1', {
    wsFactory: () => {
      calls += 1;
      if (calls === 1) {
        return {
          addEventListener(type, handler) {
            if (type === 'error') queueMicrotask(() => handler(new Error('ws_async_failed')));
          },
          close() {}
        };
      }
      return new MockWebSocket();
    }
  });

  await assert.rejects(async () => await conn.connect(), /ws_async_failed/);
  assert.equal(conn.ws, null);
  await conn.connect();
  assert.equal(calls, 2);
});

test('chrome-cdp-backend: concurrent connect calls share one websocket', async () => {
  let created = 0;
  const conn = new ChromeCdpConnection('ws://example.test/devtools/browser/1', {
    wsFactory: () => {
      created += 1;
      return new MockWebSocket();
    }
  });

  await Promise.all([conn.connect(), conn.connect(), conn.connect()]);
  assert.equal(created, 1);
});

test('chrome-cdp-backend: synchronous websocket constructor failure does not poison future retries', async () => {
  let calls = 0;
  const conn = new ChromeCdpConnection('ws://example.test/devtools/browser/1', {
    wsFactory: () => {
      calls += 1;
      if (calls === 1) throw new Error('ws_ctor_failed');
      return new MockWebSocket();
    }
  });

  await (async () => {
    try {
      await conn.connect();
      assert.fail('expected first connect to fail');
    } catch (error) {
      assert.match(String(error?.message || error), /ws_ctor_failed/);
    }
  })();
  await conn.connect();
  assert.equal(calls, 2);
});

test('chrome-cdp-backend: close cancels an in-flight connect before open', async () => {
  const ws = new DelayedMockWebSocket();
  const conn = new ChromeCdpConnection('ws://example.test/devtools/browser/1', {
    wsFactory: () => ws
  });

  const pending = conn.connect();
  await conn.close();
  await assert.rejects(async () => await pending, /chrome_cdp_disconnected/);
});

test('chrome-cdp-backend: late open after cancel does not resurrect connection state', async () => {
  const ws = new DelayedMockWebSocket();
  const conn = new ChromeCdpConnection('ws://example.test/devtools/browser/1', {
    wsFactory: () => ws
  });

  const pending = conn.connect();
  await conn.close();
  ws.open();
  await assert.rejects(async () => await pending, /chrome_cdp_disconnected/);
  assert.equal(conn.connected, false);
  assert.equal(conn.ws, null);
});

test('chrome-cdp-backend: capture closes before asynchronous cleanup finishes', async (t) => {
  const { page } = await createDownloadTestPage();
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-cdp-download-'));
  t.after(() => fs.rm(outDir, { recursive: true }));
  const capture = page.beginDownloadCapture({ outDir, timeoutMs: 2_000 });
  assert.equal(await capture.ready, true);
  capture.cancel();
  assert.equal(capture.closed, true);
  assert.equal((await capture.outcome).status, 'cancelled');
});

test('chrome-cdp-backend: beginDownloadCapture waits for CDP setup before declaring readiness', async (t) => {
  const { page, calls, listeners, emit } = await createDownloadTestPage();
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-chrome-capture-'));
  t.after(async () => await fs.rm(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  const capture = page.beginDownloadCapture({ outDir, timeoutMs: 2_000, maxBytes: 1_024 });

  assert.equal(await capture.ready, true);
  assert.equal(calls.some(({ method }) => method === 'Browser.setDownloadBehavior'), true);
  assert.equal(listeners.get('Browser.downloadWillBegin')?.length, 1);
  assert.equal(listeners.get('Browser.downloadProgress')?.length, 1);
  emit('Browser.downloadWillBegin', {
    guid: 'download-1',
    suggestedFilename: 'report.md',
    url: 'https://chatgpt.com/signed'
  });
  await fs.writeFile(path.join(outDir, 'report.md'), '# report\n', 'utf8');
  emit('Browser.downloadProgress', { guid: 'download-1', state: 'completed', receivedBytes: 9 });
  const outcome = await capture.outcome;
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.name, 'report.md');
});

test('chrome-cdp-backend: beginDownloadCapture cancels oversized files and removes partial output', async (t) => {
  const { page, calls, emit } = await createDownloadTestPage();
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-chrome-capture-limit-'));
  t.after(async () => await fs.rm(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  const capture = page.beginDownloadCapture({ outDir, timeoutMs: 2_000, maxBytes: 8 });
  assert.equal(await capture.ready, true);
  emit('Browser.downloadWillBegin', {
    guid: 'download-2',
    suggestedFilename: 'large.bin',
    url: 'https://chatgpt.com/signed'
  });
  const partialPath = path.join(outDir, 'large.bin.crdownload');
  await fs.writeFile(partialPath, 'too many bytes', 'utf8');
  emit('Browser.downloadProgress', { guid: 'download-2', state: 'inProgress', receivedBytes: 9 });

  assert.deepEqual(await capture.outcome, { status: 'size_limit_exceeded', maxBytes: 8 });
  assert.equal(calls.some(({ method, params }) =>
    method === 'Browser.cancelDownload' && params.guid === 'download-2'), true);
  await assert.rejects(fs.access(partialPath));
});

// Two tabs on one fake Chrome that, like Chrome, keeps one download folder for
// the whole browser: the folder the latest Browser.setDownloadBehavior named.
// A frame inside a tab has an id of its own, and only that tab's session finds
// its owner (DOM.getFrameOwner), a little later, as a CDP call does.
const FRAMES_IN_TABS = new Map([
  ['IFRAME-IN-A', 'session-1'],
  ['DOWNLOADER-IN-A', 'session-1'],
  ['DOWNLOADER-IN-B', 'session-2'],
  ['REPORT-IFRAME-IN-B', 'session-2']
]);

async function createSharedDownloadBrowser(t) {
  const listeners = new Map();
  let folder = null;
  let targets = 0;
  const client = {
    connected: true,
    ws: {},
    async send(method, params = {}, sessionId) {
      if (method === 'Target.createTarget') return { targetId: `target-${++targets}` };
      if (method === 'Target.attachToTarget') return { sessionId: `session-${targets}` };
      if (method === 'Browser.getWindowForTarget') return { windowId: targets };
      if (method === 'Browser.setDownloadBehavior') folder = params.downloadPath;
      if (method === 'DOM.getFrameOwner') {
        if (params.frameId === 'FRAME-NO-ANSWER') return await new Promise(() => {});
        await tick(15);
        if (FRAMES_IN_TABS.get(params.frameId) !== sessionId) throw new Error('Frame with the given id was not found.');
        return { backendNodeId: 1 };
      }
      return {};
    },
    on(method, handler) {
      listeners.set(method, [...(listeners.get(method) || []), handler]);
      return () => listeners.set(method, (listeners.get(method) || []).filter((h) => h !== handler));
    }
  };
  const backend = new ChromeCdpBrowserBackend({ stateDir: '/tmp/agentify-download-turns-test' });
  backend.started = true;
  backend.client = client;
  const sessionA = await backend.createSession({ url: 'https://gemini.google.com/app' });
  const tabA = sessionA.page;
  const tabB = (await backend.createSession({ url: 'https://chatgpt.com/' })).page;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-download-turns-'));
  t.after(async () => await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  // A download Chrome starts: it lands in the browser's folder of the moment.
  // frameId is the frame that started it; a tab's main frame has the tab's
  // target id, as in Chrome.
  const download = async (guid, name, frameId = undefined) => {
    for (const handler of listeners.get('Browser.downloadWillBegin') || []) handler({ guid, frameId, suggestedFilename: name, url: `blob:${guid}` });
    await fs.writeFile(path.join(folder, name), name, 'utf8');
    for (const handler of listeners.get('Browser.downloadProgress') || []) handler({ guid, state: 'completed', receivedBytes: name.length });
  };
  // Only the progress of a download whose start no capture saw.
  const progressOnly = async (guid, name) => {
    await fs.writeFile(path.join(folder, name), name, 'utf8');
    for (const handler of listeners.get('Browser.downloadProgress') || []) handler({ guid, state: 'completed', receivedBytes: name.length });
  };
  return { tabA, tabB, closeTabA: sessionA.close, download, progressOnly, folder: () => folder, dir: (name) => path.join(root, name) };
}

const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('chrome-cdp-backend: download captures in two tabs take turns, and each keeps its own tab\'s file', async (t) => {
  const { tabA, tabB, download, folder, dir } = await createSharedDownloadBrowser(t);
  const captureA = tabA.beginDownloadCapture({ outDir: dir('a'), timeoutMs: 2_000 });
  assert.equal(await captureA.ready, true);
  const captureB = tabB.beginDownloadCapture({ outDir: dir('b'), timeoutMs: 2_000 });
  let bReady = false;
  void captureB.ready.then(() => { bReady = true; });
  await tick(50);
  assert.equal(bReady, false, 'B waits while A holds the browser\'s download folder');
  assert.equal(folder(), dir('a'));

  await download('dl-a', 'image-a.jpeg');
  const outcomeA = await captureA.outcome;
  assert.equal(outcomeA.status, 'completed');
  assert.equal(outcomeA.path, path.join(dir('a'), 'image-a.jpeg'));

  assert.equal(await captureB.ready, true);
  assert.equal(folder(), dir('b'));
  await download('dl-b', 'image-b.jpeg');
  const outcomeB = await captureB.outcome;
  assert.equal(outcomeB.status, 'completed');
  assert.equal(outcomeB.path, path.join(dir('b'), 'image-b.jpeg'));
});

test('chrome-cdp-backend: a capture that gets no turn within its limit ends busy, and the next capture still gets its turn', async (t) => {
  const { tabA, tabB, download, folder, dir } = await createSharedDownloadBrowser(t);
  const captureA = tabA.beginDownloadCapture({ outDir: dir('a'), timeoutMs: 2_000 });
  assert.equal(await captureA.ready, true);
  const busy = tabB.beginDownloadCapture({ outDir: dir('busy'), timeoutMs: 100 });
  assert.equal(await busy.ready, false);
  assert.deepEqual(await busy.outcome, { status: 'busy' });
  assert.equal(folder(), dir('a'));

  const captureC = tabB.beginDownloadCapture({ outDir: dir('c'), timeoutMs: 2_000 });
  await download('dl-a', 'image-a.jpeg');
  assert.equal((await captureA.outcome).status, 'completed');
  const startedWaiting = Date.now();
  assert.equal(await captureC.ready, true);
  assert.ok(Date.now() - startedWaiting < 1_000, 'C was not held up by the capture that gave up');
  await download('dl-c', 'image-c.jpeg');
  assert.equal((await captureC.outcome).path, path.join(dir('c'), 'image-c.jpeg'));
});

test('chrome-cdp-backend: a capture\'s time limit starts with its turn, not with the call', async (t) => {
  const { tabA, tabB, download, dir } = await createSharedDownloadBrowser(t);
  const captureA = tabA.beginDownloadCapture({ outDir: dir('a'), timeoutMs: 2_000 });
  assert.equal(await captureA.ready, true);
  const captureB = tabB.beginDownloadCapture({ outDir: dir('b'), timeoutMs: 1_000 });
  // Each leg (B's wait for its turn, then its capture) takes about 550 ms: a
  // 400 ms pause, then the 150 ms a capture holds a completed download. Each
  // fits B's 1,000 ms limit with room for a slow machine; both together,
  // 1,100 ms after B was asked for, fit only if the limit counts from the turn.
  await tick(400);
  await download('dl-a', 'image-a.jpeg');
  assert.equal(await captureB.ready, true);
  await tick(400);
  await download('dl-b', 'image-b.jpeg');
  const outcomeB = await captureB.outcome;
  assert.equal(outcomeB.status, 'completed');
  assert.equal(outcomeB.path, path.join(dir('b'), 'image-b.jpeg'));
});

test('chrome-cdp-backend: a report download waits for an open capture and keeps its own file', async (t) => {
  const { tabA, tabB, download, folder, dir } = await createSharedDownloadBrowser(t);
  const captureA = tabA.beginDownloadCapture({ outDir: dir('a'), timeoutMs: 2_000 });
  assert.equal(await captureA.ready, true);
  const report = tabB.waitForDownload({ outDir: dir('report'), timeoutMs: 2_000 });
  await tick(50);
  assert.equal(folder(), dir('a'), 'the report download did not move the browser\'s folder under the open capture');
  await download('dl-a', 'image-a.jpeg');
  assert.equal((await captureA.outcome).path, path.join(dir('a'), 'image-a.jpeg'));
  while (folder() !== dir('report')) await tick(5);
  await tick(10);
  await download('dl-report', 'report.md');
  assert.equal((await report)?.path, path.join(dir('report'), 'report.md'));
});

test('chrome-cdp-backend: a download another tab started after its own capture ended is not taken by the next capture', async (t) => {
  const { tabA, tabB, download, folder, dir } = await createSharedDownloadBrowser(t);
  const captureA = tabA.beginDownloadCapture({ outDir: dir('a'), timeoutMs: 200 });
  assert.equal(await captureA.ready, true);
  const captureB = tabB.beginDownloadCapture({ outDir: dir('b'), timeoutMs: 2_000 });
  assert.equal((await captureA.outcome).status, 'timeout');
  assert.equal(await captureB.ready, true);
  assert.equal(folder(), dir('b'));
  // A's download begins late, in B's folder; B's own comes after it.
  await download('dl-a', 'image-a.jpeg', tabA.targetId);
  await download('dl-b', 'image-b.jpeg', tabB.targetId);
  const outcomeB = await captureB.outcome;
  assert.equal(outcomeB.status, 'completed');
  assert.equal(outcomeB.path, path.join(dir('b'), 'image-b.jpeg'));
});

test('chrome-cdp-backend: a download another tab\'s iframe started after its capture ended is not taken by the next capture', async (t) => {
  const { tabA, tabB, download, dir } = await createSharedDownloadBrowser(t);
  const captureA = tabA.beginDownloadCapture({ outDir: dir('a'), timeoutMs: 200 });
  assert.equal(await captureA.ready, true);
  const captureB = tabB.beginDownloadCapture({ outDir: dir('b'), timeoutMs: 2_000 });
  assert.equal((await captureA.outcome).status, 'timeout');
  assert.equal(await captureB.ready, true);
  // Gemini starts its full-size download in an iframe of its page.
  await download('dl-a', 'image-a.jpeg', 'DOWNLOADER-IN-A');
  await download('dl-b', 'image-b.jpeg', 'DOWNLOADER-IN-B');
  const outcomeB = await captureB.outcome;
  assert.equal(outcomeB.status, 'completed');
  assert.equal(outcomeB.path, path.join(dir('b'), 'image-b.jpeg'));
});

test('chrome-cdp-backend: a download from a frame no tab of ours owns is taken', async (t) => {
  const { tabA, download, dir } = await createSharedDownloadBrowser(t);
  const captureA = tabA.beginDownloadCapture({ outDir: dir('a'), timeoutMs: 2_000 });
  assert.equal(await captureA.ready, true);
  await download('dl-x', 'unowned.txt', 'FRAME-NO-TAB-OWNS');
  assert.equal((await captureA.outcome).path, path.join(dir('a'), 'unowned.txt'));
});

test('chrome-cdp-backend: a download whose frame owner never answers passes after the lookup limit', { timeout: 6_000 }, async (t) => {
  const { tabA, download, dir } = await createSharedDownloadBrowser(t);
  const captureA = tabA.beginDownloadCapture({ outDir: dir('a'), timeoutMs: 4_000 });
  assert.equal(await captureA.ready, true);
  await download('dl-x', 'slow-owner.txt', 'FRAME-NO-ANSWER');
  const outcomeA = await captureA.outcome;
  assert.equal(outcomeA.status, 'completed');
  assert.equal(outcomeA.path, path.join(dir('a'), 'slow-owner.txt'));
});

test('chrome-cdp-backend: a download from a tab that has closed since is still not taken', async (t) => {
  const { tabA, tabB, closeTabA, download, dir } = await createSharedDownloadBrowser(t);
  await closeTabA();
  const captureB = tabB.beginDownloadCapture({ outDir: dir('b'), timeoutMs: 2_000 });
  assert.equal(await captureB.ready, true);
  await download('dl-a', 'image-a.jpeg', tabA.targetId);
  // Let the owner lookup of A's download finish before B's own begins.
  await tick(100);
  await download('dl-b', 'image-b.jpeg', tabB.targetId);
  assert.equal((await captureB.outcome).path, path.join(dir('b'), 'image-b.jpeg'));
});

test('chrome-cdp-backend: a capture does not take a download whose start it did not see', async (t) => {
  const { tabB, download, progressOnly, dir } = await createSharedDownloadBrowser(t);
  const captureB = tabB.beginDownloadCapture({ outDir: dir('b'), timeoutMs: 2_000 });
  assert.equal(await captureB.ready, true);
  // A download that began before B listened: B sees only its progress. B's
  // own download comes after the time a capture takes to settle on a file.
  await progressOnly('dl-earlier', 'earlier.jpeg');
  await tick(400);
  await download('dl-b', 'image-b.jpeg', tabB.targetId);
  const outcomeB = await captureB.outcome;
  assert.equal(outcomeB.status, 'completed');
  assert.equal(outcomeB.path, path.join(dir('b'), 'image-b.jpeg'));
});

test('chrome-cdp-backend: a capture that skipped another tab\'s download and saw none of its own ends at its own limit', async (t) => {
  const { tabA, tabB, download, dir } = await createSharedDownloadBrowser(t);
  const captureB = tabB.beginDownloadCapture({ outDir: dir('b'), timeoutMs: 300 });
  assert.equal(await captureB.ready, true);
  await download('dl-a', 'image-a.jpeg', tabA.targetId);
  const outcome = await Promise.race([captureB.outcome, tick(1_500).then(() => 'still open')]);
  assert.deepEqual(outcome, { status: 'timeout' });
});

test('chrome-cdp-backend: a download from a frame inside the capture\'s own tab is taken', async (t) => {
  const { tabA, download, dir } = await createSharedDownloadBrowser(t);
  const captureA = tabA.beginDownloadCapture({ outDir: dir('a'), timeoutMs: 2_000 });
  assert.equal(await captureA.ready, true);
  // A cross-site iframe's download carries the iframe's own id.
  await download('dl-frame', 'from-iframe.txt', 'IFRAME-IN-A');
  assert.equal((await captureA.outcome).path, path.join(dir('a'), 'from-iframe.txt'));
});

test('chrome-cdp-backend: a report download skips another tab\'s late download and keeps its own iframe\'s', async (t) => {
  const { tabA, tabB, download, dir } = await createSharedDownloadBrowser(t);
  const report = tabB.waitForDownload({ outDir: dir('report'), timeoutMs: 2_000 });
  await tick(50);
  await download('dl-a', 'image-a.jpeg', tabA.targetId);
  await download('dl-report', 'report.md', 'REPORT-IFRAME-IN-B');
  assert.equal((await report)?.path, path.join(dir('report'), 'report.md'));
});

test('chrome-cdp-backend: an open capture does not take a download another tab\'s page started while it waited for its turn', async (t) => {
  const { tabA, tabB, download, dir } = await createSharedDownloadBrowser(t);
  const captureA = tabA.beginDownloadCapture({ outDir: dir('a'), timeoutMs: 300 });
  assert.equal(await captureA.ready, true);
  const report = tabB.waitForDownload({ outDir: dir('report'), timeoutMs: 300 });
  // The report's caller clicks at once; its download begins in A's turn.
  await download('dl-report', 'report.md', tabB.targetId);
  assert.deepEqual(await captureA.outcome, { status: 'timeout' });
  assert.equal(await report, null);
});

test('chrome-cdp-backend: stale socket close does not tear down a newer healthy connection', async () => {
  const first = new DelayedMockWebSocket();
  let second = null;
  let calls = 0;
  const conn = new ChromeCdpConnection('ws://example.test/devtools/browser/1', {
    wsFactory: () => {
      calls += 1;
      if (calls === 1) return first;
      second = new MockWebSocket();
      return second;
    }
  });

  const pendingFirst = conn.connect();
  await conn.close();
  await assert.rejects(async () => await pendingFirst, /chrome_cdp_disconnected/);

  await conn.connect();
  assert.equal(conn.connected, true);
  assert.equal(conn.ws, second);

  first.close();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(conn.connected, true);
  assert.equal(conn.ws, second);
});

test('chrome-cdp-backend: createSession closes target if initialization fails', async () => {
  const calls = [];
  const backend = new ChromeCdpBrowserBackend({ stateDir: '/tmp/agentify-test-state' });
  backend.started = true;
  backend.client = {
    connected: true,
    ws: {},
    send: async (method, params = {}, sessionId) => {
      calls.push({ method, params, sessionId });
      if (method === 'Target.createTarget') return { targetId: 'target-1' };
      if (method === 'Target.attachToTarget') return { sessionId: 'session-1' };
      if (method === 'Browser.getWindowForTarget') return { windowId: 7 };
      if (method === 'Page.enable') throw new Error('page_enable_failed');
      if (method === 'Target.closeTarget') return { success: true };
      return {};
    }
  };

  await assert.rejects(
    async () => await backend.createSession({ url: 'https://chatgpt.com/' }),
    /page_enable_failed/
  );

  assert.equal(calls.some((item) => item.method === 'Target.closeTarget' && item.params?.targetId === 'target-1'), true);
});

test('chrome-cdp-backend: terminateEvaluation stops the owned renderer session', async () => {
  const calls = [];
  const backend = new ChromeCdpBrowserBackend({ stateDir: '/tmp/agentify-test-state' });
  backend.started = true;
  backend.client = {
    connected: true,
    ws: {},
    send: async (method, params = {}, sessionId) => {
      calls.push({ method, params, sessionId });
      if (method === 'Target.createTarget') return { targetId: 'target-1' };
      if (method === 'Target.attachToTarget') return { sessionId: 'session-1' };
      if (method === 'Browser.getWindowForTarget') return { windowId: 7 };
      return {};
    }
  };
  const session = await backend.createSession({ url: 'https://chatgpt.com/' });

  assert.equal(await session.page.terminateEvaluation(), true);
  assert.equal(calls.some((item) =>
    item.method === 'Runtime.terminateExecution' && item.sessionId === 'session-1'), true);
});

test('chrome-cdp-backend: mouse input carries the pressed-button bitmask through mouseDown', async () => {
  const calls = [];
  const backend = new ChromeCdpBrowserBackend({ stateDir: '/tmp/agentify-test-state' });
  backend.started = true;
  backend.client = {
    connected: true,
    ws: {},
    send: async (method, params = {}, sessionId) => {
      calls.push({ method, params, sessionId });
      if (method === 'Target.createTarget') return { targetId: 'target-1' };
      if (method === 'Target.attachToTarget') return { sessionId: 'session-1' };
      if (method === 'Browser.getWindowForTarget') return { windowId: 7 };
      return {};
    }
  };
  const session = await backend.createSession({ url: 'https://chatgpt.com/' });
  calls.length = 0;

  await session.page.moveMouse(10, 20);
  await session.page.mouseDown(10, 20, { button: 'left', clickCount: 1 });
  await session.page.mouseUp(10, 20, { button: 'left', clickCount: 1 });

  assert.deepEqual(calls, [
    {
      method: 'Input.dispatchMouseEvent',
      params: { type: 'mouseMoved', x: 10, y: 20, button: 'none', buttons: 0 },
      sessionId: 'session-1'
    },
    {
      method: 'Input.dispatchMouseEvent',
      params: { type: 'mousePressed', x: 10, y: 20, button: 'left', buttons: 1, clickCount: 1 },
      sessionId: 'session-1'
    },
    {
      method: 'Input.dispatchMouseEvent',
      params: { type: 'mouseReleased', x: 10, y: 20, button: 'left', buttons: 0, clickCount: 1 },
      sessionId: 'session-1'
    }
  ]);
});

test('chrome-cdp-backend: evaluateDeepResearch attaches to the observed hyphenated child target', async () => {
  const calls = [];
  const backend = new ChromeCdpBrowserBackend({ stateDir: '/tmp/agentify-test-state' });
  backend.started = true;
  backend.client = {
    connected: true,
    ws: {},
    send: async (method, params = {}, sessionId) => {
      calls.push({ method, params, sessionId });
      if (method === 'Target.createTarget') return { targetId: 'target-root' };
      if (method === 'Target.attachToTarget' && params.targetId === 'target-root') return { sessionId: 'session-root' };
      if (method === 'Browser.getWindowForTarget') return { windowId: 7 };
      if (method === 'DOM.getDocument' && sessionId === 'session-root') return { root: { nodeId: 11 } };
      if (method === 'DOM.querySelectorAll' && sessionId === 'session-root') return { nodeIds: [21] };
      if (method === 'DOM.describeNode' && sessionId === 'session-root') return { node: { frameId: 'deep-target' } };
      if (method === 'Target.getTargets') {
        return {
          targetInfos: [
            {
              targetId: 'deep-other',
              parentId: null,
              url: 'https://connector-openai-deep-research.web-sandbox.oaiusercontent.com/?app=chatgpt'
            },
            {
              targetId: 'deep-target',
              parentId: null,
              url: 'https://connector-openai-deep-research.web-sandbox.oaiusercontent.com/?app=chatgpt'
            }
          ]
        };
      }
      if (method === 'Target.attachToTarget' && params.targetId === 'deep-target') return { sessionId: 'deep-session' };
      if (method === 'Runtime.evaluate' && sessionId === 'deep-session') {
        assert.equal(params.expression, '(() => "nested report")()');
        return { result: { value: 'nested report' } };
      }
      return {};
    }
  };
  const session = await backend.createSession({ url: 'https://chatgpt.com/' });

  const result = await session.page.evaluateDeepResearch('(() => "nested report")()');

  assert.equal(result, 'nested report');
  assert.equal(calls.some((item) =>
    item.method === 'Target.attachToTarget' && item.params?.targetId === 'deep-target'), true);
  assert.equal(calls.some((item) =>
    item.method === 'Target.detachFromTarget' && item.params?.sessionId === 'deep-session'), true);
});

test('chrome-cdp-backend: failed evaluation termination never closes the shared target', async () => {
  const calls = [];
  const backend = new ChromeCdpBrowserBackend({ stateDir: '/tmp/agentify-test-state' });
  backend.started = true;
  backend.client = {
    connected: true,
    ws: {},
    send: async (method, params = {}, sessionId) => {
      calls.push({ method, params, sessionId });
      if (method === 'Target.createTarget') return { targetId: 'target-1' };
      if (method === 'Target.attachToTarget') return { sessionId: 'session-1' };
      if (method === 'Browser.getWindowForTarget') return { windowId: 7 };
      if (method === 'Runtime.terminateExecution') throw new Error('termination_failed');
      return {};
    }
  };
  const session = await backend.createSession({ url: 'https://chatgpt.com/' });

  assert.equal(await session.page.terminateEvaluation(), false);
  assert.equal(calls.some((item) => item.method === 'Target.closeTarget'), false);
  assert.equal(session.page.isClosed(), false);
});

test('chrome-cdp-backend: navigation guard remembers a same-document route mismatch after returning', async () => {
  const routeA = 'https://chatgpt.com/c/route-a';
  const routeB = 'https://chatgpt.com/c/route-b';
  const listeners = new Map();
  const backend = new ChromeCdpBrowserBackend({ stateDir: '/tmp/agentify-test-state' });
  backend.started = true;
  backend.client = {
    connected: true,
    ws: {},
    on(method, handler) {
      const values = listeners.get(method) || [];
      values.push(handler);
      listeners.set(method, values);
      return () => listeners.set(method, (listeners.get(method) || []).filter((item) => item !== handler));
    },
    send: async (method) => {
      if (method === 'Target.createTarget') return { targetId: 'target-1' };
      if (method === 'Target.attachToTarget') return { sessionId: 'session-1' };
      if (method === 'Browser.getWindowForTarget') return { windowId: 7 };
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'frame-1', url: routeA } } };
      }
      return {};
    }
  };
  const session = await backend.createSession({ url: routeA });

  const guard = await session.page.beginNavigationGuard((url) => url === routeA);
  for (const handler of listeners.get('Page.navigatedWithinDocument') || []) {
    handler({ frameId: 'frame-1', url: routeB }, 'session-1');
    handler({ frameId: 'frame-1', url: routeA }, 'session-1');
  }

  assert.equal(guard.isStable(), false);
  await guard.dispose();
  assert.equal(listeners.get('Page.navigatedWithinDocument')?.length || 0, 0);
});

test('chrome-cdp-backend: session close is best-effort when closeTarget fails', async () => {
  let closedCalls = 0;
  const backend = new ChromeCdpBrowserBackend({ stateDir: '/tmp/agentify-test-state' });
  backend.started = true;
  backend.client = {
    connected: true,
    ws: {},
    send: async (method, params = {}, sessionId) => {
      void params;
      void sessionId;
      if (method === 'Target.createTarget') return { targetId: 'target-1' };
      if (method === 'Target.attachToTarget') return { sessionId: 'session-1' };
      if (method === 'Browser.getWindowForTarget') return { windowId: 7 };
      if (method === 'Target.closeTarget') throw new Error('chrome_cdp_disconnected');
      return {};
    }
  };

  const session = await backend.createSession({
    url: 'https://chatgpt.com/',
    onClosed: () => {
      closedCalls += 1;
    }
  });

  await session.close();
  assert.equal(session.isClosed(), true);
  assert.equal(closedCalls, 1);
});

test('chrome-cdp-backend: start cleans up spawned chrome process when CDP connect fails', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-chrome-start-fail-'));
  let executablePath = process.execPath;
  if (process.platform !== 'win32') {
    executablePath = path.join(tmpDir, 'fake-chrome.sh');
    await fs.writeFile(executablePath, '#!/bin/sh\nsleep 30\n', { encoding: 'utf8', mode: 0o755 });
  }

  const backend = new ChromeCdpBrowserBackend({
    stateDir: tmpDir,
    executablePath,
    debugPort: 45999
  });

  const originalFetch = globalThis.fetch;
  const OriginalWebSocket = globalThis.WebSocket;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    if (fetchCalls === 1) throw new Error('port_not_in_use');
    return {
      ok: true,
      async json() {
        return { webSocketDebuggerUrl: 'ws://127.0.0.1:45999/devtools/browser/test' };
      }
    };
  };
  globalThis.WebSocket = class {
    constructor() {
      queueMicrotask(() => {
        this._error?.(new Error('ws_connect_failed'));
      });
    }
    addEventListener(type, handler) {
      if (type === 'error') this._error = handler;
    }
    close() {}
  };

  try {
    await assert.rejects(async () => await backend.start(), /ws_connect_failed/);
    assert.equal(backend.client, null);
    assert.equal(backend.started, false);
    assert.equal(backend.chromeProcess, null);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.WebSocket = OriginalWebSocket;
  }
});

test('chrome-cdp-backend: dispose resets started state and clears stale tab closers', async () => {
  let clientClosed = 0;
  let processKilled = 0;
  const backend = new ChromeCdpBrowserBackend({ stateDir: '/tmp/agentify-test-state' });
  backend.started = true;
  backend.client = {
    close: async () => {
      clientClosed += 1;
    }
  };
  backend.chromeProcess = {
    killed: false,
    kill: () => {
      processKilled += 1;
    }
  };
  backend.tabClosers.set('tab-1', () => {});
  backend.boundTargetDestroyed = () => {};

  await backend.dispose();

  assert.equal(clientClosed, 1);
  assert.equal(processKilled, 1);
  assert.equal(backend.started, false);
  assert.equal(backend.tabClosers.size, 0);
  assert.equal(backend.client, null);
  assert.equal(backend.chromeProcess, null);
  assert.equal(backend.boundTargetDestroyed, null);
});

test('chrome-cdp-backend: start does not reuse a disconnected client as healthy state', async () => {
  let connectCalls = 0;
  // This test stubs fetch and WebSocket and never talks to a real browser;
  // pin a universally-present executable so the launch step does not depend
  // on a host Chrome install (absent on headless Linux CI).
  const backend = new ChromeCdpBrowserBackend({ stateDir: '/tmp/agentify-test-state', executablePath: '/usr/bin/true' });
  backend.started = true;
  backend.client = {
    connected: false,
    ws: null,
    close: async () => {}
  };
  backend.chromeProcess = {
    killed: false,
    kill: () => {}
  };
  backend.boundTargetDestroyed = () => {};

  const originalFetch = globalThis.fetch;
  const OriginalWebSocket = globalThis.WebSocket;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    if (fetchCalls === 1) throw new Error('port_not_in_use');
    return {
      ok: true,
      async json() {
        return { webSocketDebuggerUrl: 'ws://127.0.0.1:45998/devtools/browser/test' };
      }
    };
  };
  globalThis.WebSocket = class {
    constructor() {}
    addEventListener(type, handler) {
      if (type === 'open') {
        connectCalls += 1;
        queueMicrotask(() => handler({}));
      }
    }
    close() {}
  };

  try {
    await backend.start();
    assert.equal(connectCalls, 1);
    assert.equal(backend.started, true);
    assert.equal(backend.client?.connected, true);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.WebSocket = OriginalWebSocket;
    await backend.dispose();
  }
});
