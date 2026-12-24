import test from 'node:test';
import assert from 'node:assert/strict';

import { TabManager } from '../tab-manager.mjs';

function stubBrowserBackend() {
  return {
    async createSession() {
      return {
        page: {},
        presenter: {},
        isClosed: () => false,
        close: async () => {}
      };
    }
  };
}

test('tab-manager: Dot recipient reaches the factory and cannot become implicit Chat', async () => {
  let seen;
  let initialUrl;
  const backend = stubBrowserBackend();
  const createSession = backend.createSession;
  backend.createSession = async (options) => { initialUrl = options.url; return createSession(options); };
  const manager = new TabManager({ browserBackend: backend, createController: async (args) => { seen = args; return {}; } });
  const recipient = { kind: 'dot', dotUrl: 'https://chatgpt.com/fixture-dot' };
  const id = await manager.createTab({ key: 'dot-key', vendorId: 'chatgpt', url: recipient.dotUrl, recipient });
  assert.deepEqual(seen.recipient, recipient);
  assert.deepEqual(manager.listTabs()[0].recipient, recipient);
  assert.equal(initialUrl, 'about:blank');
  assert.equal(manager.listTabs()[0].url, 'about:blank');
  await assert.rejects(manager.ensureTab({ key: 'dot-key', vendorId: 'chatgpt', recipient: { kind: 'chat' } }), /recipient_conflict/);
  await assert.rejects(manager.createTab({ key: 'dot-key', vendorId: 'chatgpt', recipient: { kind: 'chat' } }), /recipient_conflict/);
  assert.equal(await manager.ensureTab({ key: 'dot-key' }), id);
});

test('tab-manager: setMaxTabs raises the live creation cap', async () => {
  const manager = new TabManager({
    browserBackend: stubBrowserBackend(),
    maxTabs: 1,
    createController: async () => ({})
  });

  await manager.createTab({ key: 'one' });
  await assert.rejects(async () => await manager.createTab({ key: 'two' }), /max_tabs_reached/);

  assert.equal(manager.setMaxTabs(2), 2);
  await manager.createTab({ key: 'two' });
  assert.equal(manager.listTabs().length, 2);
});

test('tab-manager: ensureTab rejects vendor mismatch using URL fallback when stored vendorId is missing', async () => {
  const sessions = new Map();
  const browserBackend = {
    async createSession({ tabId, url }) {
      const session = {
        page: {},
        presenter: {},
        isClosed: () => false,
        close: async () => {
          sessions.delete(tabId);
        }
      };
      sessions.set(tabId, { url, session });
      return session;
    }
  };

  const manager = new TabManager({
    browserBackend,
    createController: async () => ({})
  });

  const tabId = await manager.createTab({ key: 'projA', url: 'https://chatgpt.com/' });
  assert.ok(tabId);

  await assert.rejects(
    async () =>
      await manager.ensureTab({
        key: 'projA',
        vendorId: 'claude',
        vendorName: 'Claude',
        url: 'https://claude.ai/'
      }),
    /key_vendor_mismatch/
  );
});

test('tab-manager: two calls opening one new key for different sites do not share a tab', async () => {
  const manager = new TabManager({ browserBackend: stubBrowserBackend(), createController: async () => ({}) });
  const [claude, chatgpt] = await Promise.allSettled([
    manager.ensureTab({ key: 'notes', vendorId: 'claude', url: 'https://claude.ai/' }),
    manager.ensureTab({ key: 'notes', vendorId: 'chatgpt', url: 'https://chatgpt.com/' })
  ]);
  assert.equal(claude.status, 'fulfilled');
  assert.equal(chatgpt.reason?.message, 'key_vendor_mismatch');
  assert.deepEqual(manager.listTabs().map(({ id, vendorId }) => [id, vendorId]), [[claude.value, 'claude']]);
});

test('tab-manager: createTab closes session if controller creation fails', async () => {
  let closeCalls = 0;
  const browserBackend = {
    async createSession() {
      return {
        page: {},
        presenter: {},
        isClosed: () => false,
        close: async () => {
          closeCalls += 1;
        }
      };
    }
  };

  const manager = new TabManager({
    browserBackend,
    createController: async () => {
      throw new Error('controller_init_failed');
    }
  });

  await assert.rejects(async () => await manager.createTab({ key: 'projB', url: 'https://chatgpt.com/' }), /controller_init_failed/);
  assert.equal(closeCalls, 1);
  assert.deepEqual(manager.listTabs(), []);
});

test('tab-manager: controller factory receives vendor identity byte-for-byte and preserves codomain', async () => {
  const calls = [];
  const controller = { kind: 'controller-codomain' };
  const manager = new TabManager({
    browserBackend: stubBrowserBackend(),
    createController: async (input) => {
      calls.push(input);
      return controller;
    }
  });

  const tabId = await manager.createTab({
    key: 'vendor-aware',
    vendorId: 'chatgpt',
    vendorName: 'ChatGPT Preview'
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].vendorId, 'chatgpt');
  assert.equal(calls[0].vendorName, 'ChatGPT Preview');
  assert.equal(manager.getControllerById(tabId), controller);
});

test('tab-manager: idleTabIds lists only unused tabs that nobody is looking at', async () => {
  const presenters = new Map();
  const browserBackend = {
    async createSession({ tabId }) {
      const presenter = { visible: false, minimized: false, isVisible() { return this.visible; }, isMinimized() { return this.minimized; } };
      presenters.set(tabId, presenter);
      return { page: {}, presenter, isClosed: () => false, close: async () => {} };
    }
  };
  const manager = new TabManager({ browserBackend, createController: async () => ({}) });

  const idle = await manager.createTab({ key: 'idle' });
  const recent = await manager.createTab({ key: 'recent' });
  const shown = await manager.createTab({ key: 'shown' });
  const parked = await manager.createTab({ key: 'parked' });
  const attention = await manager.createTab({ key: 'attention' });
  const protectedTab = await manager.createTab({ key: 'default', protectedTab: true });
  presenters.get(shown).visible = true;
  presenters.get(parked).minimized = true;
  manager.forcedFocusTabs.add(attention);

  const later = Date.now() + 60_000;
  for (const id of [idle, recent, shown, parked, attention, protectedTab]) manager.tabs.get(id).lastUsedAt = later - 60_000;
  manager.tabs.get(recent).lastUsedAt = later - 1_000;

  assert.deepEqual(manager.idleTabIds({ idleMs: 30_000, now: later }), [idle]);

  manager.touchTab(idle);
  assert.deepEqual(manager.idleTabIds({ idleMs: 30_000, now: Date.now() + 1_000 }), []);
});

test('tab-manager: onClosed fires once per tab, whether closeTab or the tab\'s own window closes it', async () => {
  // The Chrome backend reports a closed window from session.close itself;
  // Electron reports it later, from the window's closed event.
  const reportsAtOnce = new Set();
  const reportClosed = new Map();
  const closed = [];
  const manager = new TabManager({
    browserBackend: {
      async createSession({ tabId, onClosed }) {
        reportClosed.set(tabId, onClosed);
        return {
          page: {},
          presenter: {},
          isClosed: () => false,
          close: async () => {
            if (reportsAtOnce.has(tabId)) onClosed();
          }
        };
      }
    },
    createController: async () => ({}),
    onClosed: (tabId) => closed.push(tabId)
  });
  const reportedAtOnce = await manager.createTab({ key: 'reported-at-once' });
  reportsAtOnce.add(reportedAtOnce);
  const reportedLater = await manager.createTab({ key: 'reported-later' });
  const closedByWindow = await manager.createTab({ key: 'closed-by-window' });

  await manager.closeTab(reportedAtOnce);
  await manager.closeTab(reportedLater);
  assert.deepEqual(closed, [reportedAtOnce, reportedLater]);
  reportClosed.get(reportedLater)();

  reportClosed.get(closedByWindow)();
  reportClosed.get(closedByWindow)();
  await assert.rejects(manager.closeTab(closedByWindow), /tab_not_found/);
  assert.deepEqual(closed, [reportedAtOnce, reportedLater, closedByWindow]);
  assert.deepEqual(manager.listTabs(), []);
});
