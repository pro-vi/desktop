import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import vm from 'node:vm';

import { ChatGPTController } from '../chatgpt-controller.mjs';
import { readyState, surfaceSnapshot } from './fixtures/chatgpt-controller.mjs';

test('chatgpt-controller: Dot-bound stop is local even without a current run', async () => {
  let evaluations = 0;
  const recipient = { kind: 'dot', dotUrl: 'https://chatgpt.com/fixture-dot' };
  const controller = new ChatGPTController({ vendorId: 'chatgpt', recipient, stateDir: os.tmpdir(), page: { evaluate: async () => { evaluations++; return true; } }, selectors: {} });
  assert.deepEqual(await controller.requestStop(), { ok: true, requested: false, clicked: false });
  controller.currentRun = { requested: false };
  const stopped = await controller.requestStop();
  assert.equal(stopped.requested, true);
  assert.equal(stopped.clicked, false);
  assert.equal(controller.currentRun.requested, true);
  assert.equal(evaluations, 0);
  assert.throws(() => { controller.recipient = { kind: 'chat' }; }, TypeError);
  await assert.rejects(controller.query({ prompt: 'fixture' }), /recipient_conflict/);
  await assert.rejects(controller.research({ prompt: 'fixture' }), /recipient_conflict/);
  await assert.rejects(controller.send({ text: 'fixture' }), /recipient_conflict/);
  await assert.rejects(controller.readConversationText(), /dot_operation_unsupported/);
  assert.equal(evaluations, 0);
});

test('chatgpt-controller: timed-out exclusive work quarantines already queued operations until settlement', async () => {
  const controller = new ChatGPTController({ page: {}, selectors: {} });
  let enterExclusive;
  let installQuarantine;
  let settleProviderWork;
  const entered = new Promise((resolve) => { enterExclusive = resolve; });
  const install = new Promise((resolve) => { installQuarantine = resolve; });
  const providerWork = new Promise((resolve) => { settleProviderWork = resolve; });

  const first = controller.runExclusive(async () => {
    enterExclusive();
    await install;
    controller.quarantineExclusiveUntil(providerWork);
    return 'timed-out';
  });
  await entered;
  const queued = controller.runExclusive(async () => 'unsafe-overlap');
  installQuarantine();

  assert.equal(await first, 'timed-out');
  await assert.rejects(queued, (error) => error?.code === 'tab_busy');
  await assert.rejects(
    controller.runExclusive(async () => 'unsafe-overlap'),
    (error) => error?.code === 'tab_busy'
  );

  settleProviderWork();
  await providerWork;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await controller.runExclusive(async () => 'released'), 'released');
});

test('chatgpt-controller: direct entry waits for the current tab owner', async () => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const events = [];
  const page = {
    getUrl: async () => 'https://chatgpt.com/',
    navigate: async () => { events.push('navigate'); },
    evaluate: async () => readyState()
  };
  const controller = new ChatGPTController({ page, selectors: {} });
  const owner = controller.runExclusive(async () => {
    started.resolve();
    await release.promise;
    events.push('release');
  });
  await started.promise;
  const entry = controller.prepareChatEntry({ chatUrl: 'https://chatgpt.com/c/follow-up' });
  await new Promise((resolve) => setImmediate(resolve));
  release.resolve();
  await Promise.all([owner, entry]);
  assert.deepEqual(events, ['release', 'navigate']);
});

test('chatgpt-controller: timed-out navigation quarantines its tab until navigation settles', async () => {
  let settleNavigation;
  const navigation = new Promise((resolve) => { settleNavigation = resolve; });
  const controller = new ChatGPTController({
    page: { navigate: async () => await navigation },
    selectors: {},
    navigationTimeoutMs: 5
  });

  await assert.rejects(
    controller.runExclusive(async () => await controller.navigate('https://chatgpt.com/g/g-p-test/project')),
    (error) => error?.message === 'timeout_waiting_for_navigation' && error?.data?.timeoutMs === 5
  );
  await assert.rejects(
    controller.runExclusive(async () => 'unsafe-overlap'),
    (error) => error?.code === 'tab_busy'
  );

  settleNavigation();
  await navigation;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await controller.runExclusive(async () => 'released'), 'released');
});

test('chatgpt-controller: listProviderOptions rejects with tab_busy during exclusiveQuarantine and serializes with runExclusive', async () => {
  let evals = 0;
  const page = {
    async evaluate(js) {
      evals += 1;
      if (String(js || '').includes('const hasTurnstile')) {
        return {
          url: 'https://chatgpt.com/',
          title: 'ChatGPT',
          readyState: 'complete',
          blocked: false,
          promptVisible: true,
          kind: null
        };
      }
      return {
        url: 'https://chatgpt.com/',
        activeMode: 'chatgpt',
        trigger: { text: '6.3 Astra Pro', reasoningAttr: 'ultra', rect: { x: 40, y: 40, w: 100, h: 28 } },
        menuOpen: true,
        slider: { min: 0, max: 5, value: 5, statusText: 'Pro, 6 of 6.', rect: { x: 100, y: 200, w: 250, h: 28 }, thumbRect: { x: 336, y: 200, w: 28, h: 28 } },
        fastToggle: null,
        viewToggle: null,
        olderTrigger: null,
        modelItems: []
      };
    },
    async getUrl() { return 'https://chatgpt.com/'; },
    async moveMouse() {},
    async mouseDown() {},
    async mouseUp() {},
    async sendKey() {}
  };
  const controller = new ChatGPTController({ page, selectors: {} });

  // 1. Active runExclusive holds off listProviderOptions until release.
  let enteredHold;
  let releaseHold;
  const holdStarted = new Promise((resolve) => { enteredHold = resolve; });
  const holdGate = new Promise((resolve) => { releaseHold = resolve; });
  const holdPromise = controller.runExclusive(async () => {
    enteredHold();
    await holdGate;
    return 'held';
  });
  await holdStarted;
  const serializedOptions = controller.listProviderOptions();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(evals, 0, 'listProviderOptions must not run while runExclusive is held');
  releaseHold();
  assert.equal(await holdPromise, 'held');
  const snapshot = await serializedOptions;
  assert.equal(snapshot.vendorId, 'chatgpt');
  assert.equal(evals > 0, true);

  // 2. Reentrant runExclusive -> listProviderOptions does not deadlock.
  const nestedSnapshot = await controller.runExclusive(async () => await controller.listProviderOptions());
  assert.equal(nestedSnapshot.vendorId, 'chatgpt');

  // 3. Active exclusiveQuarantine rejects listProviderOptions immediately with tab_busy.
  const evalsBeforeQuarantine = evals;
  let settleQuarantine;
  const pendingWork = new Promise((resolve) => { settleQuarantine = resolve; });
  controller.quarantineExclusiveUntil(pendingWork);
  await assert.rejects(
    controller.listProviderOptions(),
    (error) => error?.code === 'tab_busy'
  );
  assert.equal(evals, evalsBeforeQuarantine, 'quarantined listProviderOptions must not evaluate the page');

  settleQuarantine();
  await pendingWork;
  await new Promise((resolve) => setImmediate(resolve));
  const afterRelease = await controller.listProviderOptions();
  assert.equal(afterRelease.vendorId, 'chatgpt');
});

function conversationRouteInspectionPage({
  messageSelector = '[data-message-author-role]',
  turnSelector = '[data-testid^="conversation-turn-"]',
  served = true,
  visible = true,
  turnTestId = 'conversation-turn-12'
} = {}) {
  const queriedSelectors = [];
  const turn = {
    isConnected: true,
    getAttribute(name) {
      return name === 'data-testid' ? turnTestId : null;
    },
    getBoundingClientRect() {
      return visible ? { width: 640, height: 72 } : { width: 0, height: 0 };
    },
    closest() {
      return null;
    }
  };
  const message = {
    isConnected: true,
    getAttribute(name) {
      return name === 'data-message-author-role' ? 'assistant' : null;
    },
    getBoundingClientRect() {
      return visible ? { width: 600, height: 48 } : { width: 0, height: 0 };
    },
    closest(selector) {
      return selector === turnSelector ? turn : null;
    }
  };
  const document = {
    querySelectorAll(selector) {
      queriedSelectors.push(selector);
      return selector === messageSelector && served ? [message] : [];
    }
  };
  return {
    queriedSelectors,
    page: {
      async navigate() {},
      async evaluate(js) {
        return await vm.runInNewContext(js, {
          document,
          getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' })
        });
      },
      async getUrl() {
        return 'https://chatgpt.com/c/route-inspection-thread';
      },
      async sendKey() {},
      async insertText() {},
      async moveMouse() {},
      async mouseDown() {},
      async mouseUp() {},
      async setFileInputFiles() {}
    }
  };
}

function projectPageContext(gizmoResponseStatus) {
  const projectId = `g-p-${'a'.repeat(32)}`;
  const pathname = `/g/${projectId}-agentify/project`;
  return {
    document: {
      body: { innerText: 'Loading project' },
      title: 'ChatGPT',
      readyState: 'complete',
      querySelectorAll: () => [],
      querySelector: () => null
    },
    location: { href: `https://chatgpt.com${pathname}`, hostname: 'chatgpt.com', pathname },
    window: { getComputedStyle: () => ({}) },
    performance: {
      getEntriesByType: (type) => type === 'resource'
        ? [{ name: `https://chatgpt.com/backend-api/gizmos/${projectId}?include_file_limits=true`, responseStatus: gizmoResponseStatus }]
        : []
    },
    URL
  };
}

test('chatgpt-controller: readiness fails at once on a project the provider refuses', async () => {
  const blocked = [];
  const controller = new ChatGPTController({
    page: { evaluate: async (js) => vm.runInNewContext(js, projectPageContext(403)) },
    selectors: { promptTextarea: '#prompt-textarea', sendButton: 'button[data-testid="send-button"]' },
    onBlocked: async (st) => blocked.push(st)
  });
  const startedAt = Date.now();
  await assert.rejects(controller.ensureReady({ timeoutMs: 60_000 }), (error) => {
    assert.equal(error.message, 'project_unavailable');
    assert.deepEqual(error.data, {
      url: `https://chatgpt.com/g/g-p-${'a'.repeat(32)}-agentify/project`,
      projectId: `g-p-${'a'.repeat(32)}`,
      status: 403
    });
    return true;
  });
  assert.ok(Date.now() - startedAt < 5_000);
  assert.deepEqual(blocked, []);
});

test('chatgpt-controller: a project the provider served keeps the ordinary readiness wait', async () => {
  const controller = new ChatGPTController({
    page: { evaluate: async (js) => vm.runInNewContext(js, projectPageContext(200)) },
    selectors: { promptTextarea: '#prompt-textarea', sendButton: 'button[data-testid="send-button"]' }
  });
  await assert.rejects(controller.ensureReady({ timeoutMs: 50 }), (error) => error.message === 'timeout_waiting_for_prompt');
});

test('chatgpt-controller: readiness finds no ChatGPT surface on another site with the same composer', async () => {
  const composer = { composerLabel: 'Ask anything', headerMode: 'ChatGPT' };
  assert.equal((await surfaceSnapshot(composer)).active, true);
  const elsewhere = await surfaceSnapshot({ ...composer, hostname: 'grok.com' });
  assert.deepEqual([elsewhere.active, elsewhere.reason], [false, 'page_not_on_chatgpt']);
});

test('chatgpt-controller: readiness identifies a Work homepage and its Chat switch', async () => {
  const snap = await surfaceSnapshot({ composerMode: 'work', surfaceSwitcher: true, slider: true });
  assert.equal(snap.active, false);
  assert.equal(snap.action, 'pointer_chat_surface');
  assert.equal(snap.reason, 'chat_surface_switch_required');
  assert.equal(snap.rect.x, 200);
});

test('chatgpt-controller: readiness identifies an existing Work conversation', async () => {
  const snap = await surfaceSnapshot({ composerMode: 'work', slider: true });
  assert.equal(snap.active, false);
  assert.equal(snap.action, 'none');
  assert.equal(snap.reason, 'chat_surface_required');
});

test('chatgpt-controller: readiness confirms Chat on a new project chat from the header mode', async () => {
  const snap = await surfaceSnapshot({ composerLabel: 'New chat in Agentify', headerMode: 'ChatGPT', slider: true });
  assert.equal(snap.active, true);
  assert.equal(snap.reason, 'chat_surface_confirmed');
  assert.equal(snap.mode, 'chatgpt');
});

test('chatgpt-controller: readiness rejects a header mode other than ChatGPT', async () => {
  const snap = await surfaceSnapshot({ composerLabel: 'Ask Codex', headerMode: 'Codex', slider: true });
  assert.equal(snap.active, false);
  assert.equal(snap.action, 'none');
  assert.equal(snap.reason, 'chat_surface_required');
  assert.equal(snap.mode, 'codex');
});

test('chatgpt-controller: forced chat entry navigation reloads an already-exact route', async () => {
  const navigations = [];
  let documentEpoch = 100;
  let replacementReads = 0;
  const page = {
    async navigate(url) {
      navigations.push(url);
    },
    async evaluate(js) {
      if (js.includes('timeOrigin')) {
        replacementReads += 1;
        if (navigations.length && replacementReads >= 3) documentEpoch = 200;
        return documentEpoch;
      }
      if (js.includes('const hasTurnstile')) {
        assert.equal(documentEpoch, 200);
        return { ...readyState(), url: 'https://chatgpt.com/c/route-inspection-thread' };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() {
      return 'https://chatgpt.com/c/route-inspection-thread';
    },
    async sendKey() {},
    async insertText() {},
    async moveMouse() {},
    async mouseDown() {},
    async mouseUp() {},
    async setFileInputFiles() {}
  };
  const controller = new ChatGPTController({
    page,
    selectors: {
      promptTextarea: '#prompt-textarea',
      sendButton: 'button[data-testid="send-button"]'
    }
  });

  await controller.prepareChatEntry({
    chatUrl: 'https://chatgpt.com/c/route-inspection-thread',
    timeoutMs: 5_000,
    forceNavigation: true
  });

  assert.deepEqual(navigations, ['https://chatgpt.com/c/route-inspection-thread']);
  assert.ok(replacementReads >= 3);
});

test('chatgpt-controller: ordinary chat entry keeps a full readiness window after navigation', async () => {
  const readinessTimeouts = [];
  const page = {
    async navigate() {
      await new Promise((resolve) => setTimeout(resolve, 20));
    },
    async getUrl() {
      return 'https://chatgpt.com/';
    }
  };
  const controller = new ChatGPTController({ page, selectors: {} });
  controller.ensureReady = async ({ timeoutMs }) => {
    readinessTimeouts.push(timeoutMs);
  };

  await controller.prepareChatEntry({
    chatUrl: 'https://chatgpt.com/c/readiness-budget-thread',
    timeoutMs: 25
  });

  assert.deepEqual(readinessTimeouts, [25]);
});

test('chatgpt-controller: served route inspection requires a visible mapped message and positive turn ordinal', async () => {
  const messageSelector = '[data-route-message="mapped"]';
  const turnSelector = '[data-route-turn="mapped"]';
  const fixture = conversationRouteInspectionPage({ messageSelector, turnSelector });
  const controller = new ChatGPTController({
    page: fixture.page,
    selectors: {},
    uiContract: {
      kind: 'chatgpt',
      profile: {
        exemptions: [
          { dependency: 'transcript-message', selector: messageSelector },
          { dependency: 'transcript-turn-ordinal', selector: turnSelector }
        ]
      }
    }
  });

  const result = await controller.inspectConversationRoute();

  assert.deepEqual(result, { status: 'served', visibleTurnCount: 1 });
  assert.deepEqual(fixture.queriedSelectors, [messageSelector]);
  assert.deepEqual(Object.keys(result).sort(), ['status', 'visibleTurnCount']);
});

test('chatgpt-controller: a generic-ready route without mapped served-turn evidence is unavailable', async () => {
  const fixture = conversationRouteInspectionPage({ served: false });
  const controller = new ChatGPTController({ page: fixture.page, selectors: {}, timings: { servedTurnsWaitMs: 60 } });

  assert.deepEqual(await controller.inspectConversationRoute(), {
    status: 'unavailable',
    reason: 'not-found'
  });
});

test('chatgpt-controller: hidden and malformed provider turns cannot serve route verification', async (t) => {
  for (const [name, options] of [
    ['hidden', { visible: false }],
    ['zero ordinal', { turnTestId: 'conversation-turn-0' }],
    ['malformed ordinal', { turnTestId: 'conversation-turn-private' }]
  ]) {
    await t.test(name, async () => {
      const fixture = conversationRouteInspectionPage(options);
      const controller = new ChatGPTController({ page: fixture.page, selectors: {}, timings: { servedTurnsWaitMs: 60 } });
      assert.deepEqual(await controller.inspectConversationRoute(), {
        status: 'unavailable',
        reason: 'not-found'
      });
    });
  }
});

test('chatgpt-controller: production route inspection fails closed without either map-owned dependency', async (t) => {
  for (const omittedDependency of ['transcript-message', 'transcript-turn-ordinal']) {
    await t.test(omittedDependency, async () => {
      let evaluations = 0;
      const fixture = conversationRouteInspectionPage();
      const page = {
        ...fixture.page,
        async evaluate(js) {
          evaluations += 1;
          return await fixture.page.evaluate(js);
        }
      };
      const exemptions = [
        { dependency: 'transcript-message', selector: '[data-route-message]' },
        { dependency: 'transcript-turn-ordinal', selector: '[data-route-turn]' }
      ].filter(({ dependency }) => dependency !== omittedDependency);
      const controller = new ChatGPTController({
        page,
        selectors: {},
        uiContract: { kind: 'chatgpt', profile: { exemptions } }
      });

      assert.deepEqual(await controller.inspectConversationRoute(), {
        status: 'failed',
        reason: 'compatibility-drift'
      });
      assert.equal(evaluations, 0);
    });
  }
});

test('chatgpt-controller: unconfirmed capture termination quarantines later exclusive work', async () => {
  let settleEvaluation;
  const evaluation = new Promise((resolve) => { settleEvaluation = resolve; });
  const page = {
    async evaluate() {
      return await evaluation;
    },
    async terminateEvaluation() {
      return false;
    },
    async getUrl() {
      return 'https://chatgpt.com/c/unconfirmed-capture-termination';
    }
  };
  const controller = new ChatGPTController({
    page,
    selectors: {},
    captureHostTimeoutMs: 5
  });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });
  assert.equal(capture.status, 'partial');
  assert.equal(capture.reason, 'conversation_capture_timeout');
  await assert.rejects(
    controller.runExclusive(async () => 'unsafe-overlap'),
    (error) => error?.code === 'tab_busy'
  );

  settleEvaluation({
    status: 'partial',
    reason: 'conversation_messages_not_found',
    rawTurns: [],
    evidence: {
      topBoundary: false,
      bottomBoundary: false,
      orderedWindowStitching: false,
      scrollPasses: 0,
      windowCount: 1,
      messageCount: 0,
      providerIdCount: 0,
      byteCount: 0
    }
  });
  await evaluation;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await controller.runExclusive(async () => 'released'), 'released');
});

test('chatgpt-controller: research fails closed with tab_busy on a quarantined tab and is reentrant inside runExclusive', async () => {
  let evals = 0;
  const page = {
    async evaluate(js) {
      evals += 1;
      if (String(js || '').includes('const hasTurnstile')) return readyState();
      throw new Error('unexpected_eval');
    },
    async getUrl() { return 'https://chatgpt.com/'; },
    async navigate() {}
  };
  const controller = new ChatGPTController({ page, selectors: {} });

  // 1. Quarantined tab refuses research() with tab_busy before evaluating the page.
  let settleQuarantine;
  const pending = new Promise((resolve) => { settleQuarantine = resolve; });
  controller.quarantineExclusiveUntil(pending);
  await assert.rejects(
    controller.research({ prompt: 'Investigate quarantine behavior.', outDir: os.tmpdir() }),
    (error) => error?.code === 'tab_busy'
  );
  assert.equal(evals, 0);

  settleQuarantine();
  await pending;
  await new Promise((resolve) => setImmediate(resolve));

  // 2. Calling research() inside runExclusive() does not deadlock (reentrant AsyncLocalStorage lock).
  await assert.rejects(
    controller.runExclusive(async () => await controller.research({
      prompt: 'Reentrant research check.',
      surface: 'work',
      outDir: os.tmpdir()
    })),
    (error) => error?.code === 'surface_incompatible_with_model'
  );
  assert.ok(evals > 0);
});
