import test from 'node:test';
import assert from 'node:assert/strict';

import { TabManager } from '../tab-manager.mjs';
import {
  createProviderController,
  registerProviderAdapter,
  unregisterProviderAdapter
} from '../providers/registry.mjs';

function makeFakeBrowserBackend() {
  const sessions = [];
  return {
    sessions,
    setQuitting: () => {},
    createSession: async ({ tabId, url, vendorId, onClosed }) => {
      let closed = false;
      let currentUrl = url;
      const page = {
        navigate: async (next) => { currentUrl = next; },
        getUrl: async () => currentUrl,
        evaluate: async () => null,
        moveMouse: async () => {},
        mouseDown: async () => {},
        mouseUp: async () => {},
        sendKey: async () => {},
        insertText: async () => {}
      };
      const session = {
        tabId,
        vendorId,
        page,
        presenter: { isVisible: () => false, isMinimized: () => false },
        isClosed: () => closed,
        close: async () => {
          closed = true;
          onClosed?.();
        }
      };
      sessions.push(session);
      return session;
    }
  };
}

function makeTestAdapter(id, { onListOptions = null } = {}) {
  return {
    id,
    name: id.toUpperCase(),
    defaultUrl: id === 'gemini' ? 'https://gemini.google.com/app' : 'https://chatgpt.com/',
    timings: { pollMs: 5 },
    location: {
      freshChatUrl: () => (id === 'gemini' ? 'https://gemini.google.com/app' : 'https://chatgpt.com/')
    },
    entry: {
      detectPageState: async (ctx) => ({
        url: await ctx.page.getUrl(),
        readyState: 'complete',
        visibility: 'visible',
        composerVisible: true,
        userTurns: 0,
        assistantTurns: 0
      })
    },
    picker: {
      listOptions: async (ctx) => {
        if (onListOptions) return await onListOptions(ctx);
        return {
          url: await ctx.page.getUrl(),
          current: { model: 'Default', effort: null, sliderIndex: null, surface: 'chat', fast: null },
          models: [{ optionId: 'default', label: 'Default', group: 'primary', selected: true, disabled: false }],
          efforts: [],
          surfaces: [{ id: 'chat', label: 'Chat', active: true, supported: true }],
          tools: []
        };
      },
      applySelection: async () => ({ confirmed: true })
    },
    composer: {
      stagePrompt: async () => ({ attempts: 1 }),
      clickSend: async () => ({ acknowledged: true })
    },
    wait: {
      readBaseline: async () => ({ userTurns: 0, assistantTurns: 0 }),
      pollTurnState: async () => ({ generating: false, stopVisible: false, assistantTurnId: 'm-1' }),
      isNewAssistantTurn: (s) => ({ isNew: Boolean(s.assistantTurnId), turnId: s.assistantTurnId, proof: { id: s.assistantTurnId } }),
      qualifyCompletion: async () => ({ qualified: true, evidence: { kind: 'assistant-node' } })
    },
    capture: {
      captureConversation: async () => ({ complete: true, turns: [] }),
      captureAnswer: async () => ({ markdown: 'OK', text: 'OK', sources: [] })
    },
    capabilities: {}
  };
}

test('real TabManager + ProviderRegistry + ProviderCore enforces exclusivity, listProviderOptions isolation, quarantine, and capability refusal', async (t) => {
  const order = [];
  let releaseFirst;
  const firstLocked = new Promise((resolve) => { releaseFirst = resolve; });

  registerProviderAdapter(makeTestAdapter('gemini', {
    onListOptions: async (ctx) => {
      order.push('listOptions:start');
      await new Promise((resolve) => setTimeout(resolve, 15));
      order.push('listOptions:end');
      return {
        url: await ctx.page.getUrl(),
        current: { model: '4 Neon', effort: 'Medium', sliderIndex: null, surface: 'chat', fast: null },
        models: [{ optionId: '4-neon', label: '4 Neon', group: 'primary', selected: true, disabled: false }],
        efforts: [{ optionId: 'medium', label: 'Medium', selected: true, disabled: false }],
        surfaces: [{ id: 'chat', label: 'Chat', active: true, supported: true }],
        tools: []
      };
    }
  }));
  t.after(() => unregisterProviderAdapter('gemini'));

  const browserBackend = makeFakeBrowserBackend();
  const tabManager = new TabManager({
    browserBackend,
    createController: ({ tabId, page, vendorId, vendorName }) => createProviderController({
      tabId,
      page,
      vendorId,
      vendorName
    })
  });

  const tabId = await tabManager.ensureTab({
    key: 'gemini-main',
    vendorId: 'gemini',
    vendorName: 'Gemini',
    url: 'https://gemini.google.com/app'
  });
  const controller = tabManager.getControllerById(tabId);

  // Exclusive locking serializes listProviderOptions behind an active exclusive section.
  const holdPromise = controller.runExclusive(async () => {
    order.push('hold:start');
    await firstLocked;
    order.push('hold:end');
  });
  const optionsPromise = controller.listProviderOptions({ timeoutMs: 1_000 });
  releaseFirst();

  const [, options] = await Promise.all([holdPromise, optionsPromise]);
  assert.deepEqual(order, ['hold:start', 'hold:end', 'listOptions:start', 'listOptions:end']);
  assert.equal(options.vendorId, 'gemini');
  assert.equal(options.tabId, tabId);
  assert.equal(options.current.model, '4 Neon');

  // Quarantine blocks operations until cleared.
  controller.quarantine('stuck_navigation');
  await assert.rejects(() => controller.listProviderOptions({ timeoutMs: 1_000 }), /tab_quarantined/);
  controller.clearQuarantine();

  // Capability absence fails closed through real TabManager-created controller.
  await assert.rejects(
    () => controller.query({ prompt: 'Run research', research: true }),
    /research_requires_chatgpt/
  );
  await tabManager.closeTab(tabId);
});
