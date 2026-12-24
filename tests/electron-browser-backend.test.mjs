import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

import { createBrowserBackend } from '../browser-backend.mjs';
import { ElectronBrowserBackend } from '../electron-browser-backend.mjs';
import { isRetryableModeReadFailure, readChatGptResponseMetadataFromPage } from '../providers/chatgpt/response-metadata.mjs';

class MockBrowserWindow {
  constructor() {
    this.destroyed = false;
    this.closed = false;
    this.minimized = false;
    this.currentUrl = 'https://chatgpt.com/';
    this.debuggerAttached = false;
    this.backgroundThrottling = null;
    this.listeners = new Map();
    this.webContentsListeners = new Map();
    this.sessionListeners = new Map();
    this.webContents = {
      isDestroyed: () => this.destroyed,
      setUserAgent: () => {},
      setBackgroundThrottling: (enabled) => {
        this.backgroundThrottling = enabled;
      },
      insertText: async () => {},
      executeJavaScript: async () => null,
      getURL: () => this.currentUrl,
      debugger: {
        isAttached: () => this.debuggerAttached,
        attach: () => {
          this.debuggerAttached = true;
        },
        detach: () => {
          this.debuggerAttached = false;
        },
        sendCommand: async () => ({})
      },
      session: {
        setPermissionRequestHandler: (handler) => {
          this.permissionRequestHandler = handler;
        },
        setPermissionCheckHandler: (handler) => {
          this.permissionCheckHandler = handler;
        },
        on: (event, handler) => {
          const list = this.sessionListeners.get(event) || [];
          list.push(handler);
          this.sessionListeners.set(event, list);
        },
        removeListener: (event, handler) => {
          const list = this.sessionListeners.get(event) || [];
          this.sessionListeners.set(event, list.filter((item) => item !== handler));
        }
      },
      on: (event, handler) => {
        const list = this.webContentsListeners.get(event) || [];
        list.push(handler);
        this.webContentsListeners.set(event, list);
      },
      removeListener: (event, handler) => {
        const list = this.webContentsListeners.get(event) || [];
        this.webContentsListeners.set(event, list.filter((item) => item !== handler));
      },
      setWindowOpenHandler: (handler) => {
        this.windowOpenHandler = handler;
      }
    };
  }

  on(event, handler) {
    const list = this.listeners.get(event) || [];
    list.push(handler);
    this.listeners.set(event, list);
  }

  async loadURL() {
    throw new Error('load_failed');
  }

  isDestroyed() {
    return this.destroyed;
  }

  destroy() {
    this.destroyed = true;
  }

  close() {
    const closeHandlers = this.listeners.get('close') || [];
    let prevented = false;
    const event = {
      preventDefault() {
        prevented = true;
      }
    };
    for (const handler of closeHandlers) handler(event);
    if (prevented) return;
    this.closed = true;
    this.destroyed = true;
    const closedHandlers = this.listeners.get('closed') || [];
    for (const handler of closedHandlers) handler();
  }

  isMinimized() {
    return this.minimized;
  }

  minimize() {
    this.minimized = true;
  }

  setTitle() {}

  emitWebContents(event, ...args) {
    const handlers = this.webContentsListeners.get(event) || [];
    for (const handler of handlers) handler(...args);
  }

  emitSession(event, ...args) {
    const handlers = this.sessionListeners.get(event) || [];
    for (const handler of handlers) handler(...args);
  }
}

class MockDownloadItem {
  constructor({ filename = 'report.md', mime = 'text/markdown', url = 'https://chatgpt.com/report.md' } = {}) {
    this.filename = filename;
    this.mime = mime;
    this.url = url;
    this.doneHandlers = [];
    this.listeners = new Map();
    this.savePath = null;
    this.receivedBytes = 0;
    this.cancelled = false;
  }

  getFilename() {
    return this.filename;
  }

  getMimeType() {
    return this.mime;
  }

  getURL() {
    return this.url;
  }

  setSavePath(filePath) {
    this.savePath = filePath;
  }

  getReceivedBytes() {
    return this.receivedBytes;
  }

  cancel() {
    this.cancelled = true;
  }

  on(event, handler) {
    const handlers = this.listeners.get(event) || [];
    handlers.push(handler);
    this.listeners.set(event, handlers);
  }

  removeListener(event, handler) {
    const handlers = this.listeners.get(event) || [];
    this.listeners.set(event, handlers.filter((candidate) => candidate !== handler));
  }

  emitUpdated(receivedBytes) {
    this.receivedBytes = receivedBytes;
    for (const handler of this.listeners.get('updated') || []) handler({}, 'progressing');
  }

  once(event, handler) {
    if (event === 'done') this.doneHandlers.push(handler);
  }

  emitDone(state = 'completed') {
    for (const handler of this.doneHandlers.splice(0)) handler({}, state);
  }
}

test('electron-browser-backend: response metadata is scoped to the window and debugger listeners are released', async () => {
  let window;
  let bodyReads = 0;
  const listeners = new Set();
  class ResponseWindow extends MockBrowserWindow {
    constructor() {
      super();
      window = this;
      this.webContents.debugger.on = (_name, handler) => listeners.add(handler);
      this.webContents.debugger.removeListener = (_name, handler) => listeners.delete(handler);
      this.webContents.debugger.sendCommand = async (method) => {
        if (method === 'Page.reload') {
          for (const sessionId of ['foreign-window', undefined]) {
            for (const handler of listeners) handler({}, 'Network.responseReceived', { requestId: sessionId || 'owned', response: { status: 200, url: 'https://chatgpt.com/backend-api/conversations/response' } }, sessionId);
            for (const handler of listeners) handler({}, 'Network.loadingFinished', { requestId: sessionId || 'owned' }, sessionId);
          }
        }
        if (method === 'Network.getResponseBody') {
          bodyReads++;
          return { body: JSON.stringify({ conversation_id: 'response', messages: [{ id: 'answer', author: { role: 'assistant' }, metadata: { model_slug: 'gpt-5-6-pro' } }] }) };
        }
        return {};
      };
    }
    async loadURL(url) { this.currentUrl = url; }
  }
  const backend = new ElectronBrowserBackend({ BrowserWindowClass: ResponseWindow });
  const { page } = await backend.createSession({ url: 'https://chatgpt.com/c/response' });
  const evidence = await readChatGptResponseMetadataFromPage(page, { conversationUrl: 'https://chatgpt.com/c/response', providerMessageId: 'answer' });
  assert.equal(evidence.modelSlug, 'gpt-5-6-pro');
  assert.equal(bodyReads, 1);
  assert.equal(listeners.size, 0);
  assert.equal(window.debuggerAttached, false);
  await backend.dispose();
});

test('electron-browser-backend: response metadata names a debugger that cannot attach', async () => {
  let commands = 0;
  class BusyWindow extends MockBrowserWindow {
    constructor() {
      super();
      this.webContents.debugger.attach = () => { throw new Error('Another debugger is already attached'); };
      this.webContents.debugger.sendCommand = async () => { commands++; return {}; };
    }
    async loadURL(url) { this.currentUrl = url; }
  }
  const backend = new ElectronBrowserBackend({ BrowserWindowClass: BusyWindow });
  const { page } = await backend.createSession({ url: 'https://chatgpt.com/c/response' });
  assert.deepEqual(
    await readChatGptResponseMetadataFromPage(page, { conversationUrl: 'https://chatgpt.com/c/response', providerMessageId: 'answer' }),
    { unavailable: 'debugger_unavailable' }
  );
  // The adapter names this reason and the reader module decides that it is read again.
  assert.equal(isRetryableModeReadFailure('debugger_unavailable'), true);
  assert.equal(commands, 0);
  await backend.dispose();
});

test('electron-browser-backend: createSession destroys window if loadURL fails', async () => {
  let createdWindow = null;
  class TestBrowserWindow extends MockBrowserWindow {
    constructor(...args) {
      super(...args);
      createdWindow = this;
    }
  }

  const backend = new ElectronBrowserBackend({
    BrowserWindowClass: TestBrowserWindow
  });

  await assert.rejects(
    async () => await backend.createSession({ url: 'https://chatgpt.com/' }),
    /load_failed/
  );
  assert.equal(createdWindow?.destroyed, true);
});

test('electron-browser-backend: createSession keeps managed tabs responsive while unfocused', async () => {
  let createdWindow = null;
  class OkBrowserWindow extends MockBrowserWindow {
    constructor(...args) {
      super(...args);
      createdWindow = this;
    }

    async loadURL() {
      return true;
    }
  }

  const backend = new ElectronBrowserBackend({ BrowserWindowClass: OkBrowserWindow });
  await backend.createSession({ url: 'https://chatgpt.com/', show: false });
  assert.equal(createdWindow?.backgroundThrottling, false);
});

// The backend as main.mjs creates it, with one open window. `opens` asks that
// window's own handler, with the details Electron 45.8.2 gives for each popup.
async function openAppWindow({ allowAuthPopups = () => true } = {}) {
  const windows = [];
  const backend = await createBrowserBackend({
    kind: 'electron',
    allowAuthPopups,
    BrowserWindowClass: class extends MockBrowserWindow {
      constructor(...args) {
        super(...args);
        windows.push(this);
      }

      async loadURL(url) {
        this.currentUrl = url;
      }
    }
  });
  await backend.createSession({ url: 'https://chatgpt.com/', vendorId: 'chatgpt' });
  return { backend, win: windows[0] };
}

function opens(win, { url = 'about:blank', frameName = '', disposition = 'new-window' } = {}) {
  return win.windowOpenHandler({ url, frameName, disposition, features: '', referrer: { url: '', policy: '' } }).action === 'allow';
}

// Outside Electron the package downloads a missing binary as soon as it is loaded.
test('electron-browser-backend: the backend does not load the electron package', async () => {
  const { backend } = await openAppWindow();
  await backend.dispose();
  const electronPackage = path.join('node_modules', 'electron', path.sep);
  assert.deepEqual(Object.keys(createRequire(import.meta.url).cache).filter((file) => file.includes(electronPackage)), []);
});

test('electron-browser-backend: a blank sign-in popup opens and an ordinary blank popup does not', async () => {
  const { backend, win } = await openAppWindow();
  assert.equal(opens(win, { frameName: 'auth0:authorize:popup' }), true);
  assert.equal(opens(win, { frameName: 'preview' }), false);
  assert.equal(opens(win, { disposition: 'foreground-tab' }), false);
  assert.equal(opens(win, { disposition: 'background-tab' }), false);
  assert.equal(opens(win), false);
  await backend.dispose();
});

test('electron-browser-backend: a blank sign-in popup needs a page of a supported or sign-in site', async () => {
  const { backend, win } = await openAppWindow();
  win.currentUrl = 'https://unlisted.example.net/';
  assert.equal(opens(win, { frameName: 'oauth_popup' }), false);
  await backend.dispose();
});

test('electron-browser-backend: a blank popup that a frame of an unlisted site opened is closed', async () => {
  const { backend, win } = await openAppWindow();
  const openedBy = (opener, url = 'about:blank') => {
    const popup = new MockBrowserWindow();
    popup.webContents.opener = opener;
    win.emitWebContents('did-create-window', popup, { url });
    return popup;
  };
  assert.equal(openedBy({ origin: 'https://chatgpt.com' }).destroyed, false);
  for (const opener of [{ origin: 'https://unlisted.example.net' }, { origin: 'null' }, null]) {
    assert.equal(openedBy(opener).destroyed, true, JSON.stringify(opener));
  }
  // An address was checked before the window opened, whoever asked for it.
  assert.equal(openedBy({ origin: 'https://unlisted.example.net' }, 'https://accounts.google.com/signin').destroyed, false);
  await backend.dispose();
});

test('electron-browser-backend: turning the sign-in popup setting off closes them in windows already open', async () => {
  let allowed = true;
  const { backend, win } = await openAppWindow({ allowAuthPopups: () => allowed });
  const signIn = { url: 'https://accounts.google.com/o/oauth2/auth', frameName: 'oauth_popup' };
  assert.equal(opens(win, signIn), true);
  allowed = false;
  assert.equal(opens(win, signIn), false);
  assert.equal(opens(win, { frameName: 'oauth_popup' }), false);
  await backend.dispose();
});

test('electron-browser-backend: the windows a popup opens follow the same rule', async () => {
  const { backend, win } = await openAppWindow();
  const popup = new MockBrowserWindow();
  win.emitWebContents('did-create-window', popup);
  const second = new MockBrowserWindow();
  popup.emitWebContents('did-create-window', second);
  for (const child of [popup, second]) {
    assert.equal(opens(child, { url: 'https://unlisted.example.net/' }), false);
    assert.equal(opens(child, { url: 'https://accounts.google.com/signin' }), true);
  }
  await backend.dispose();
  assert.equal(second.closed, true);
});

test('electron-browser-backend: a page is refused every permission but writing to the clipboard', async () => {
  const { backend, win } = await openAppWindow();
  const requested = (permission) => {
    let granted = null;
    win.permissionRequestHandler(win.webContents, permission, (answer) => { granted = answer; }, {});
    return granted;
  };
  const checked = (permission) => win.permissionCheckHandler(win.webContents, permission, 'https://chatgpt.com/', {});
  // The names in Electron 45.8.2's types, and one that does not exist.
  for (const permission of [
    'ar', 'automatic-fullscreen', 'background-fetch', 'background-sync', 'captured-surface-control',
    'clipboard-read', 'deprecated-sync-clipboard-read', 'display-capture', 'fileSystem', 'fullscreen', 'geolocation',
    'geolocation-approximate', 'hand-tracking', 'hid', 'idle-detection', 'keyboardLock', 'local-fonts',
    'local-network', 'local-network-access', 'loopback-network', 'media', 'mediaKeySystem', 'midi', 'midiSysex',
    'nfc', 'notifications', 'openExternal', 'payment-handler', 'periodic-background-sync', 'persistent-storage',
    'pointerLock', 'screen-wake-lock', 'sensors', 'serial', 'smart-card', 'speaker-selection', 'storage-access',
    'system-wake-lock', 'top-level-storage-access', 'usb', 'vr', 'web-app-installation', 'web-printing',
    'window-management', 'unknown', 'not-a-permission'
  ]) {
    assert.equal(requested(permission), false, permission);
    assert.equal(checked(permission), false, permission);
  }
  assert.equal(requested('clipboard-sanitized-write'), true);
  assert.equal(checked('clipboard-sanitized-write'), true);
  await backend.dispose();
});

test('electron-browser-backend: a window has its popup and permission rules before the first page loads', async () => {
  let limitedAtLoad = null;
  const backend = new ElectronBrowserBackend({
    BrowserWindowClass: class extends MockBrowserWindow {
      async loadURL() {
        limitedAtLoad = !!this.permissionRequestHandler && !!this.permissionCheckHandler && !!this.windowOpenHandler;
      }
    }
  });
  await backend.createSession({ url: 'https://chatgpt.com/' });
  assert.equal(limitedAtLoad, true);
  await backend.dispose();
});

test('electron-browser-backend: mouse input carries the pressed-button modifier through mouseDown', async () => {
  const events = [];
  class InputBrowserWindow extends MockBrowserWindow {
    constructor(...args) {
      super(...args);
      this.webContents.sendInputEvent = (event) => events.push(event);
    }

    async loadURL() {
      return true;
    }
  }

  const backend = new ElectronBrowserBackend({ BrowserWindowClass: InputBrowserWindow });
  const session = await backend.createSession({ url: 'https://chatgpt.com/' });
  await session.page.moveMouse(10, 20);
  await session.page.mouseDown(10, 20, { button: 'left', clickCount: 1 });
  await session.page.mouseUp(10, 20, { button: 'left', clickCount: 1 });

  assert.deepEqual(events, [
    { type: 'mouseMove', x: 10, y: 20, movementX: 0, movementY: 0 },
    { type: 'mouseDown', x: 10, y: 20, button: 'left', clickCount: 1, modifiers: ['leftbuttondown'] },
    { type: 'mouseUp', x: 10, y: 20, button: 'left', clickCount: 1 }
  ]);
});

test('electron-browser-backend: terminateEvaluation stops renderer execution through the owned debugger', async () => {
  let createdWindow = null;
  const commands = [];
  class OkBrowserWindow extends MockBrowserWindow {
    constructor(...args) {
      super(...args);
      createdWindow = this;
      this.webContents.debugger.sendCommand = async (method) => {
        commands.push(method);
        return {};
      };
    }

    async loadURL() {
      return true;
    }
  }

  const backend = new ElectronBrowserBackend({ BrowserWindowClass: OkBrowserWindow });
  const session = await backend.createSession({ url: 'https://chatgpt.com/' });

  assert.equal(await session.page.terminateEvaluation(), true);
  assert.deepEqual(commands, ['Runtime.terminateExecution']);
  assert.equal(createdWindow?.debuggerAttached, false);
});

test('electron-browser-backend: failed evaluation termination never crashes the shared renderer', async () => {
  let createdWindow = null;
  let crashCalls = 0;
  class OkBrowserWindow extends MockBrowserWindow {
    constructor(...args) {
      super(...args);
      createdWindow = this;
      this.webContents.debugger.sendCommand = async () => {
        throw new Error('termination_failed');
      };
      this.webContents.forcefullyCrashRenderer = () => {
        crashCalls += 1;
      };
    }

    async loadURL() {
      return true;
    }
  }

  const backend = new ElectronBrowserBackend({ BrowserWindowClass: OkBrowserWindow });
  const session = await backend.createSession({ url: 'https://chatgpt.com/' });

  assert.equal(await session.page.terminateEvaluation(), false);
  assert.equal(crashCalls, 0);
  assert.equal(createdWindow?.destroyed, false);
});

test('electron-browser-backend: navigation guard remembers an in-page route mismatch after returning', async () => {
  let createdWindow = null;
  class OkBrowserWindow extends MockBrowserWindow {
    constructor(...args) {
      super(...args);
      createdWindow = this;
    }

    async loadURL(url) {
      this.currentUrl = url;
      return true;
    }
  }

  const routeA = 'https://chatgpt.com/c/route-a';
  const routeB = 'https://chatgpt.com/c/route-b';
  const backend = new ElectronBrowserBackend({ BrowserWindowClass: OkBrowserWindow });
  const session = await backend.createSession({ url: routeA });

  const guard = await session.page.beginNavigationGuard((url) => url === routeA);
  createdWindow.currentUrl = routeB;
  createdWindow.emitWebContents('did-navigate-in-page', {}, routeB, true);
  createdWindow.currentUrl = routeA;
  createdWindow.emitWebContents('did-navigate-in-page', {}, routeA, true);

  assert.equal(guard.isStable(), false);
  await guard.dispose();
  assert.equal(createdWindow.webContentsListeners.get('did-navigate-in-page')?.length || 0, 0);
});

test('electron-browser-backend: dispose closes tracked windows', async () => {
  const created = [];
  class OkBrowserWindow extends MockBrowserWindow {
    constructor(...args) {
      super(...args);
      created.push(this);
    }

    async loadURL() {
      return true;
    }

    isMinimized() {
      return false;
    }

    minimize() {}
  }

  const backend = new ElectronBrowserBackend({
    BrowserWindowClass: OkBrowserWindow
  });

  await backend.createSession({ url: 'https://chatgpt.com/' });
  await backend.createSession({ url: 'https://claude.ai/' });
  assert.equal(created.length, 2);

  await backend.dispose();

  assert.equal(created.every((win) => win.closed), true);
  assert.equal(backend.windows.size, 0);
});

test('electron-browser-backend: session.close closes protected tabs instead of minimizing them', async () => {
  let createdWindow = null;
  class OkBrowserWindow extends MockBrowserWindow {
    constructor(...args) {
      super(...args);
      createdWindow = this;
    }

    async loadURL() {
      return true;
    }
  }

  const backend = new ElectronBrowserBackend({
    BrowserWindowClass: OkBrowserWindow
  });

  const session = await backend.createSession({ url: 'https://chatgpt.com/', protectedTab: true });
  await session.close();

  assert.equal(createdWindow?.closed, true);
  assert.equal(createdWindow?.destroyed, true);
  assert.equal(createdWindow?.minimized, false);
});

test('electron-browser-backend: dispose closes tracked auth popup child windows too', async () => {
  const created = [];
  class OkBrowserWindow extends MockBrowserWindow {
    constructor(...args) {
      super(...args);
      created.push(this);
    }

    async loadURL() {
      return true;
    }
  }

  const backend = new ElectronBrowserBackend({
    BrowserWindowClass: OkBrowserWindow
  });

  await backend.createSession({ url: 'https://chatgpt.com/' });
  const parent = created[0];
  const child = new OkBrowserWindow();
  parent.emitWebContents('did-create-window', child);

  await backend.dispose();

  assert.equal(parent.closed, true);
  assert.equal(child.closed, true);
  assert.equal(backend.windows.size, 0);
});

test('electron-browser-backend: insertText uses native webContents.insertText when available', async () => {
  let inserted = '';
  class OkBrowserWindow extends MockBrowserWindow {
    constructor(...args) {
      super(...args);
      this.webContents.insertText = async (value) => {
        inserted += value;
      };
    }

    async loadURL() {
      return true;
    }
  }

  const backend = new ElectronBrowserBackend({
    BrowserWindowClass: OkBrowserWindow
  });

  const session = await backend.createSession({ url: 'https://chatgpt.com/' });
  await session.page.insertText('hello');

  assert.equal(inserted, 'hello');
});

test('electron-browser-backend: detailed evaluation never retries after dispatch', async () => {
  let nativeCalls = 0;
  let protocolCalls = 0;
  class Window extends MockBrowserWindow {
    constructor() {
      super();
      this.webContents.executeJavaScript = async () => { nativeCalls++; return 'fallback'; };
      this.webContents.debugger.sendCommand = async () => {
        protocolCalls++;
        return { exceptionDetails: { text: 'Uncaught', exception: { className: 'TypeError', description: 'TypeError: synthetic_failure' } } };
      };
    }
    async loadURL() {}
  }
  const backend = new ElectronBrowserBackend({ BrowserWindowClass: Window });
  const { page } = await backend.createSession({ url: 'https://chatgpt.com/' });
  await assert.rejects(page.evaluate('synthetic', { captureExceptions: true }), error => error.data.rendererError.name === 'TypeError');
  assert.equal(protocolCalls, 1);
  assert.equal(nativeCalls, 0);
  await backend.dispose();
});

test('electron-browser-backend: unavailable exception capture keeps one native evaluation', async () => {
  let nativeCalls = 0;
  class Window extends MockBrowserWindow {
    constructor() {
      super();
      this.webContents.debugger.attach = () => { throw new Error('unavailable'); };
      this.webContents.executeJavaScript = async () => { nativeCalls++; return 'native-result'; };
    }
    async loadURL() {}
  }
  const backend = new ElectronBrowserBackend({ BrowserWindowClass: Window });
  const { page } = await backend.createSession({ url: 'https://chatgpt.com/' });
  assert.equal(await page.evaluate('synthetic', { captureExceptions: true }), 'native-result');
  assert.equal(nativeCalls, 1);
  await backend.dispose();
});

test('electron-browser-backend: select-all shortcut uses the native editing command', async () => {
  const actions = [];
  class OkBrowserWindow extends MockBrowserWindow {
    constructor() {
      super();
      this.webContents.selectAll = () => actions.push('selectAll');
      this.webContents.sendInputEvent = (event) => actions.push(event);
    }
    async loadURL() {}
  }
  const backend = new ElectronBrowserBackend({ BrowserWindowClass: OkBrowserWindow });
  const { page } = await backend.createSession({ url: 'https://chatgpt.com/' });
  await page.sendKey('A', { modifiers: [process.platform === 'darwin' ? 'meta' : 'control'] });
  assert.deepEqual(actions, ['selectAll']);
  await backend.dispose();
});

test('electron-browser-backend: Shift+Return inserts a textarea newline but preserves rich-editor key events', async (t) => {
  for (const tagName of ['TEXTAREA', 'DIV', 'INPUT']) {
    await t.test(tagName, async () => {
      const events = [];
      const inserted = [];
      class OkBrowserWindow extends MockBrowserWindow {
        constructor() {
          super();
          this.webContents.executeJavaScript = async (script) => vm.runInNewContext(script, {
            document: { activeElement: { tagName } }
          });
          this.webContents.insertText = async (text) => inserted.push(text);
          this.webContents.sendInputEvent = (event) => events.push(event);
        }
        async loadURL() {}
      }
      const backend = new ElectronBrowserBackend({ BrowserWindowClass: OkBrowserWindow });
      const { page } = await backend.createSession({ url: 'https://chatgpt.com/' });
      await page.sendKey('Return', { modifiers: ['shift'] });
      assert.deepEqual(inserted, tagName === 'TEXTAREA' ? ['\n'] : []);
      assert.deepEqual(events, tagName === 'TEXTAREA' ? [] : [
        { type: 'keyDown', keyCode: 'Return', modifiers: ['shift'] },
        { type: 'keyUp', keyCode: 'Return', modifiers: ['shift'] }
      ]);
      await backend.dispose();
    });
  }
});

test('electron-browser-backend: text typed after Shift+Return waits until the page saw the key', async () => {
  const typed = [];
  const keyUpListeners = [];
  const pageWindow = {
    addEventListener: (type, listener) => {
      if (type === 'keyup') keyUpListeners.push(listener);
    }
  };
  class OkBrowserWindow extends MockBrowserWindow {
    constructor() {
      super();
      this.webContents.executeJavaScript = async (script) => vm.runInNewContext(script, {
        window: pageWindow,
        document: { activeElement: { tagName: 'DIV' } }
      });
      this.webContents.insertText = async (text) => typed.push(text);
      // Queued key events reach the page after text committed through insertText.
      this.webContents.sendInputEvent = (event) => setTimeout(() => {
        if (event.type === 'keyDown' && event.keyCode === 'Return') typed.push('\n');
        if (event.type === 'keyUp') keyUpListeners.splice(0).forEach((listener) => listener());
      }, 20);
    }
    async loadURL() {}
  }
  const backend = new ElectronBrowserBackend({ BrowserWindowClass: OkBrowserWindow });
  const { page } = await backend.createSession({ url: 'https://chatgpt.com/' });
  await page.insertText('first');
  await page.sendKey('Return', { modifiers: ['shift'] });
  await page.insertText('second');
  assert.equal(typed.join(''), 'first\nsecond');
  await backend.dispose();
});

test('electron-browser-backend: waitForDownload resolves completed will-download items', async (t) => {
  let createdWindow = null;
  class OkBrowserWindow extends MockBrowserWindow {
    constructor(...args) {
      super(...args);
      createdWindow = this;
    }

    async loadURL() {
      return true;
    }
  }

  const backend = new ElectronBrowserBackend({
    BrowserWindowClass: OkBrowserWindow
  });

  const session = await backend.createSession({ url: 'https://chatgpt.com/' });
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-electron-download-'));
  t.after(async () => {
    await fs.rm(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const pending = session.page.waitForDownload({ outDir, timeoutMs: 2_000 });
  const item = new MockDownloadItem();
  createdWindow.emitSession('will-download', {}, item, createdWindow.webContents);
  await new Promise((resolve) => setTimeout(resolve, 0));
  item.emitDone('completed');

  const file = await pending;
  assert.ok(file);
  assert.equal(path.basename(file.path), 'report.md');
  assert.equal(item.savePath, file.path);
});

test('electron-browser-backend: beginDownloadCapture is ready before the provider click', async (t) => {
  let createdWindow = null;
  class OkBrowserWindow extends MockBrowserWindow {
    constructor(...args) {
      super(...args);
      createdWindow = this;
    }

    async loadURL() {
      return true;
    }
  }
  const backend = new ElectronBrowserBackend({ BrowserWindowClass: OkBrowserWindow });
  const session = await backend.createSession({ url: 'https://chatgpt.com/' });
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-electron-capture-'));
  t.after(async () => await fs.rm(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  const capture = session.page.beginDownloadCapture({ outDir, timeoutMs: 2_000, maxBytes: 1_024 });
  assert.equal(capture.closed, false);

  assert.equal(await capture.ready, true);
  assert.equal(createdWindow.sessionListeners.get('will-download')?.length, 1);
  const item = new MockDownloadItem();
  createdWindow.emitSession('will-download', {}, item, createdWindow.webContents);
  await fs.writeFile(item.savePath, '# report\n', 'utf8');
  item.receivedBytes = 9;
  item.emitDone('completed');
  assert.equal((await capture.outcome).status, 'completed');
  assert.equal(capture.closed, true);
});

test('electron-browser-backend: beginDownloadCapture cancels oversized files and removes partial output', async (t) => {
  let createdWindow = null;
  class OkBrowserWindow extends MockBrowserWindow {
    constructor(...args) {
      super(...args);
      createdWindow = this;
    }

    async loadURL() {
      return true;
    }
  }
  const backend = new ElectronBrowserBackend({ BrowserWindowClass: OkBrowserWindow });
  const session = await backend.createSession({ url: 'https://chatgpt.com/' });
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-electron-capture-limit-'));
  t.after(async () => await fs.rm(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  const capture = session.page.beginDownloadCapture({ outDir, timeoutMs: 2_000, maxBytes: 8 });
  assert.equal(await capture.ready, true);
  const item = new MockDownloadItem();
  createdWindow.emitSession('will-download', {}, item, createdWindow.webContents);
  await fs.writeFile(item.savePath, 'too many bytes', 'utf8');
  item.emitUpdated(9);

  assert.deepEqual(await capture.outcome, { status: 'size_limit_exceeded', maxBytes: 8 });
  assert.equal(item.cancelled, true);
  await assert.rejects(fs.access(item.savePath));
  assert.equal(createdWindow.sessionListeners.get('will-download')?.length, 0);
});

test('electron-browser-backend: overlapping captures in two windows of one session each keep their own window\'s download', async (t) => {
  // Electron's tabs share the default session, whose will-download fires for
  // every window's download; each capture takes only its own window's.
  const shared = new Map();
  const windows = [];
  class SharedSessionWindow extends MockBrowserWindow {
    constructor(...args) {
      super(...args);
      this.sessionListeners = shared;
      windows.push(this);
    }

    async loadURL() {
      return true;
    }
  }
  const backend = new ElectronBrowserBackend({ BrowserWindowClass: SharedSessionWindow });
  const tabA = (await backend.createSession({ url: 'https://gemini.google.com/app' })).page;
  const tabB = (await backend.createSession({ url: 'https://chatgpt.com/' })).page;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-electron-shared-session-'));
  t.after(async () => await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  const captureA = tabA.beginDownloadCapture({ outDir: path.join(root, 'a'), timeoutMs: 2_000 });
  const captureB = tabB.beginDownloadCapture({ outDir: path.join(root, 'b'), timeoutMs: 2_000 });
  assert.deepEqual([await captureA.ready, await captureB.ready], [true, true]);
  const itemA = new MockDownloadItem({ filename: 'image-a.jpeg', mime: 'image/jpeg' });
  const itemB = new MockDownloadItem({ filename: 'image-b.jpeg', mime: 'image/jpeg' });
  windows[0].emitSession('will-download', {}, itemA, windows[0].webContents);
  windows[1].emitSession('will-download', {}, itemB, windows[1].webContents);
  assert.equal(itemA.savePath, path.join(root, 'a', 'image-a.jpeg'));
  assert.equal(itemB.savePath, path.join(root, 'b', 'image-b.jpeg'));
  for (const item of [itemB, itemA]) {
    await fs.writeFile(item.savePath, item.filename, 'utf8');
    item.emitDone('completed');
  }
  assert.equal((await captureA.outcome).path, path.join(root, 'a', 'image-a.jpeg'));
  assert.equal((await captureB.outcome).path, path.join(root, 'b', 'image-b.jpeg'));
});

test('electron-browser-backend: waitForDownload reserves a suffixed filename when the target already exists', async (t) => {
  let createdWindow = null;
  class OkBrowserWindow extends MockBrowserWindow {
    constructor(...args) {
      super(...args);
      createdWindow = this;
    }

    async loadURL() {
      return true;
    }
  }

  const backend = new ElectronBrowserBackend({
    BrowserWindowClass: OkBrowserWindow
  });

  const session = await backend.createSession({ url: 'https://chatgpt.com/' });
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-electron-download-collision-'));
  const existingPath = path.join(outDir, 'report.md');
  await fs.writeFile(existingPath, '# existing\n', 'utf8');
  const oldTime = new Date(Date.now() - 60_000);
  await fs.utimes(existingPath, oldTime, oldTime);
  t.after(async () => {
    await fs.rm(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const pending = session.page.waitForDownload({ outDir, timeoutMs: 2_000 });
  const item = new MockDownloadItem();
  createdWindow.emitSession('will-download', {}, item, createdWindow.webContents);
  await new Promise((resolve) => setTimeout(resolve, 0));
  item.emitDone('completed');

  const file = await pending;
  assert.ok(file);
  assert.equal(path.basename(file.path), 'report-1.md');
  assert.equal(item.savePath, file.path);
});

test('electron-browser-backend: waitForDownload falls back to the newest matching file when Electron ignores the reserved suffix', async (t) => {
  let createdWindow = null;
  class OkBrowserWindow extends MockBrowserWindow {
    constructor(...args) {
      super(...args);
      createdWindow = this;
    }

    async loadURL() {
      return true;
    }
  }

  const backend = new ElectronBrowserBackend({
    BrowserWindowClass: OkBrowserWindow
  });

  const session = await backend.createSession({ url: 'https://chatgpt.com/' });
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-electron-download-recover-'));
  const existingPath = path.join(outDir, 'report.md');
  await fs.writeFile(existingPath, '# existing\n', 'utf8');
  const oldTime = new Date(Date.now() - 60_000);
  await fs.utimes(existingPath, oldTime, oldTime);
  t.after(async () => {
    await fs.rm(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const pending = session.page.waitForDownload({ outDir, timeoutMs: 2_000 });
  const item = new MockDownloadItem();
  createdWindow.emitSession('will-download', {}, item, createdWindow.webContents);
  await fs.writeFile(existingPath, '# refreshed\n', 'utf8');
  item.emitDone('completed');

  const file = await pending;
  assert.ok(file);
  assert.equal(path.basename(file.path), 'report.md');
  assert.equal(item.savePath, path.join(outDir, 'report-1.md'));
});

test('electron-browser-backend: setFileInputFiles uses one debugger session and detaches after dispatching change events', async () => {
  let createdWindow = null;
  const calls = [];

  class OkBrowserWindow extends MockBrowserWindow {
    constructor(...args) {
      super(...args);
      createdWindow = this;
      this.webContents.debugger = {
        isAttached: () => this.debuggerAttached,
        attach: (version) => {
          calls.push({ method: 'debugger.attach', version });
          this.debuggerAttached = true;
        },
        detach: () => {
          calls.push({ method: 'debugger.detach' });
          this.debuggerAttached = false;
        },
        sendCommand: async (method, params = {}, sessionId) => {
          calls.push({ method, params, sessionId });
          if (method === 'DOM.getDocument') return { root: { nodeId: 11 } };
          if (method === 'DOM.querySelectorAll') return { nodeIds: [21] };
          if (method === 'DOM.setFileInputFiles') return {};
          if (method === 'DOM.resolveNode') return { object: { objectId: 'node-21' } };
          if (method === 'Runtime.callFunctionOn') return { result: { value: null } };
          throw new Error(`unexpected_command:${method}`);
        }
      };
    }

    async loadURL() {
      return true;
    }
  }

  const backend = new ElectronBrowserBackend({
    BrowserWindowClass: OkBrowserWindow
  });

  const session = await backend.createSession({ url: 'https://chatgpt.com/' });
  await session.page.setFileInputFiles(['/tmp/report.md']);

  assert.equal(createdWindow?.debuggerAttached, false);
  assert.equal(calls.some((item) => item.method === 'DOM.setFileInputFiles' && item.params?.nodeId === 21), true);
  assert.equal(calls.some((item) => item.method === 'Runtime.callFunctionOn' && item.params?.objectId === 'node-21'), true);
  assert.equal(calls.filter((item) => item.method === 'debugger.attach').length, 1);
  assert.equal(calls.filter((item) => item.method === 'debugger.detach').length, 1);
});

test('electron-browser-backend: evaluateDeepResearch prefers the child target for the active window', async () => {
  let createdWindow = null;
  const calls = [];

  class OkBrowserWindow extends MockBrowserWindow {
    constructor(...args) {
      super(...args);
      createdWindow = this;
      this.webContents.debugger = {
        isAttached: () => this.debuggerAttached,
        attach: (version) => {
          calls.push({ method: 'debugger.attach', version });
          this.debuggerAttached = true;
        },
        detach: () => {
          calls.push({ method: 'debugger.detach' });
          this.debuggerAttached = false;
        },
        sendCommand: async (method, params = {}, sessionId) => {
          calls.push({ method, params, sessionId });
          if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'target-root' } };
          if (method === 'DOM.getDocument') return { root: { nodeId: 11 } };
          if (method === 'DOM.querySelectorAll') return { nodeIds: [21] };
          if (method === 'DOM.describeNode') return { node: { frameId: 'deep-here' } };
          if (method === 'Target.getTargets') {
            return {
              targetInfos: [
                {
                  targetId: 'deep-other',
                  parentId: null,
                  url: 'https://connector-openai-deep-research.web-sandbox.oaiusercontent.com/?app=chatgpt'
                },
                {
                  targetId: 'deep-here',
                  parentId: null,
                  url: 'https://connector-openai-deep-research.web-sandbox.oaiusercontent.com/?app=chatgpt'
                }
              ]
            };
          }
          if (method === 'Target.attachToTarget') return { sessionId: 'deep-session' };
          if (method === 'Page.enable') return {};
          if (method === 'Runtime.enable') return {};
          if (method === 'Runtime.evaluate') {
            assert.equal(sessionId, 'deep-session');
            assert.equal(params.expression, '(() => "nested report")()');
            return { result: { value: 'nested report' } };
          }
          if (method === 'Target.detachFromTarget') return {};
          throw new Error(`unexpected_command:${method}`);
        }
      };
    }

    async loadURL() {
      return true;
    }
  }

  const backend = new ElectronBrowserBackend({
    BrowserWindowClass: OkBrowserWindow
  });

  const session = await backend.createSession({ url: 'https://chatgpt.com/' });
  const result = await session.page.evaluateDeepResearch('(() => "nested report")()');

  assert.equal(result, 'nested report');
  assert.equal(createdWindow?.debuggerAttached, false);
  assert.equal(calls.some((item) => item.method === 'Target.attachToTarget' && item.params?.targetId === 'deep-here'), true);
  assert.equal(calls.some((item) => item.method === 'Target.detachFromTarget' && item.params?.sessionId === 'deep-session'), true);
});

test('electron-browser-backend: evaluateDeepResearch falls back to the only matching target when parentId is absent', async () => {
  let createdWindow = null;
  const calls = [];

  class OkBrowserWindow extends MockBrowserWindow {
    constructor(...args) {
      super(...args);
      createdWindow = this;
      this.webContents.debugger = {
        isAttached: () => this.debuggerAttached,
        attach: () => {
          calls.push({ method: 'debugger.attach' });
          this.debuggerAttached = true;
        },
        detach: () => {
          calls.push({ method: 'debugger.detach' });
          this.debuggerAttached = false;
        },
        sendCommand: async (method, params = {}, sessionId) => {
          calls.push({ method, params, sessionId });
          if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'target-root' } };
          if (method === 'Target.getTargets') {
            return {
              targetInfos: [
                {
                  targetId: 'deep-only',
                  parentId: null,
                  url: 'https://connector-openai-deep-research.web-sandbox.oaiusercontent.com/?app=chatgpt'
                }
              ]
            };
          }
          if (method === 'Target.attachToTarget') return { sessionId: 'deep-session' };
          if (method === 'Page.enable') return {};
          if (method === 'Runtime.enable') return {};
          if (method === 'Runtime.evaluate') {
            assert.equal(sessionId, 'deep-session');
            return { result: { value: { ok: true } } };
          }
          if (method === 'Target.detachFromTarget') return {};
          throw new Error(`unexpected_command:${method}`);
        }
      };
    }

    async loadURL() {
      return true;
    }
  }

  const backend = new ElectronBrowserBackend({
    BrowserWindowClass: OkBrowserWindow
  });

  const session = await backend.createSession({ url: 'https://chatgpt.com/' });
  const result = await session.page.evaluateDeepResearch('({ ok: true })');

  assert.deepEqual(result, { ok: true });
  assert.equal(createdWindow?.debuggerAttached, false);
  assert.equal(calls.some((item) => item.method === 'Target.attachToTarget' && item.params?.targetId === 'deep-only'), true);
});
