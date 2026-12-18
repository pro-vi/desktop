import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';

import {
  ChatGPTController,
  chatgptMessageId,
  chatgptMessageRole,
  defaultReconcileGraceMs,
  freshStopCountScript,
  recordPreSendStopControlsScript
} from '../chatgpt-controller.mjs';
import { normalizeLiveCapture } from '../transcript-contract.mjs';
import { createConversationArtifactDescriptor } from '../conversation-artifact-contract.mjs';
import { createProviderCompatibilityBridge, loadChatGptCompatibilityProfile } from '../chatgpt-compatibility.mjs';
import { captureNetworkJsonOverCdp } from '../network-json-capture.mjs';
import { rendererEvaluationError } from '../browser-backend.mjs';

function readyState() {
  return {
    url: 'https://chatgpt.com/',
    title: 'ChatGPT',
    readyState: 'complete',
    blocked: false,
    promptVisible: true,
    chatSurface: { active: true, action: 'none', reason: 'chat_surface_confirmed' },
    kind: null,
    indicators: {
      hasTurnstile: false,
      hasArkose: false,
      hasVerifyButton: false,
      looks403: false,
      loginLike: false,
      rawPromptVisible: true,
      sendVisible: true
    }
  };
}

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

function virtualizedConversationPage(messages, {
  initialStart = 0,
  initialEnd = messages.length,
  initialScrollTop = 100,
  loadDelayMs = null,
  trailingLoadDelayMs = null,
  loadOnMessageScroll = true,
  scrollerMovable = true,
  providerIds = true,
  providerOrdinals = true,
  generationSignal = null
} = {}) {
  let loadedStart = initialStart;
  let visibleEnd = initialEnd;
  let extentEnd = initialEnd;
  let scrollTop = initialScrollTop;
  let now = 0;
  let earlierLoadAt = null;
  let trailingLoadAt = null;
  let generationIndicatorReads = 0;
  let scroller;

  const scheduleEarlierMessages = () => {
    if (loadedStart <= 0 || loadDelayMs === null || earlierLoadAt !== null) return;
    earlierLoadAt = now + loadDelayMs;
  };
  const advanceClock = (ms) => {
    now += ms;
    if (earlierLoadAt !== null && now >= earlierLoadAt) {
      loadedStart -= 1;
      earlierLoadAt = null;
    }
    if (trailingLoadAt !== null && now >= trailingLoadAt) {
      extentEnd = Math.min(messages.length, extentEnd + 1);
      if (!scrollerMovable) visibleEnd = extentEnd;
      trailingLoadAt = null;
    }
  };

  const nodes = messages.map(({ role, text, artifacts = [] }, index) => {
    const node = {
      innerText: text,
      textContent: text,
      get isConnected() {
        return index >= loadedStart && index < visibleEnd;
      },
      get parentElement() {
        return scroller;
      },
      getAttribute(name) {
        if (name === 'data-message-author-role') return role;
        if (name === 'data-message-id') return providerIds ? `message-${index}` : null;
        if (name === 'data-testid') return providerOrdinals ? `conversation-turn-${index + 1}` : null;
        return null;
      },
      closest(selector) {
        if (selector === '[data-message-id]') return providerIds ? this : null;
        if (selector === '[data-testid^="conversation-turn-"]') return providerOrdinals ? this : null;
        return null;
      },
      getBoundingClientRect() {
        return { top: (index - loadedStart) * 80 };
      },
      scrollIntoView({ block } = {}) {
        if (block === 'start') {
          if (!loadOnMessageScroll || index !== visibleEnd - 1 || visibleEnd >= messages.length) return;
          if (trailingLoadDelayMs === null) visibleEnd += 1;
          else if (trailingLoadAt === null) trailingLoadAt = now + trailingLoadDelayMs;
          return;
        }
        scrollTop = 0;
        if (!loadOnMessageScroll || index !== loadedStart || loadedStart <= 0) return;
        if (loadDelayMs === null) loadedStart -= 1;
        else scheduleEarlierMessages();
      }
    };
    const rows = artifacts.map((name) => {
      const row = {
        parentElement: node,
        querySelectorAll(selector) {
          return selector === 'button[aria-label]' ? [nameButton, downloadButton] : [];
        }
      };
      const makeButton = (ariaLabel) => ({
        parentElement: row,
        get isConnected() {
          return node.isConnected;
        },
        getAttribute(attribute) {
          return attribute === 'aria-label' ? ariaLabel : null;
        },
        getClientRects() {
          return [{}];
        },
        checkVisibility() {
          return true;
        },
        closest() {
          return null;
        }
      });
      const nameButton = makeButton(name);
      const downloadButton = makeButton('Download file');
      return { nameButton, downloadButton };
    });
    node.querySelectorAll = (selector) => {
      if (selector === 'button[aria-label="Download file"]') {
        return rows.map((row) => row.downloadButton);
      }
      if (selector === 'button[aria-label]') {
        return rows.flatMap((row) => [row.nameButton, row.downloadButton]);
      }
      return [];
    };
    return node;
  });
  const generationNode = {
    textContent: generationSignal === 'thinking' ? 'Thinking' : 'Stop generating',
    getAttribute(name) {
      return name === 'aria-label' ? this.textContent : null;
    },
    getBoundingClientRect() {
      return { top: 0, width: 24, height: 24 };
    }
  };
  const queryNodes = (selector) => {
    if (selector === '[data-message-author-role]') return nodes.slice(loadedStart, visibleEnd);
    if (generationSignal === 'stop' && String(selector).includes('stop-button')) return [generationNode];
    if (String(selector).includes('[role="status"]')) {
      generationIndicatorReads += 1;
      const thinkingActive = generationSignal === 'thinking' ||
        (generationSignal === 'thinking-before' && generationIndicatorReads === 1) ||
        (generationSignal === 'thinking-after' && generationIndicatorReads >= 2);
      if (thinkingActive) return [generationNode];
    }
    return [];
  };

  const documentElement = {
    clientHeight: 100,
    scrollHeight: 100,
    scrollTop: 0,
    parentElement: null,
    contains: () => true,
    querySelectorAll: queryNodes
  };
  scroller = {
    clientHeight: 100,
    get scrollHeight() {
      const height = trailingLoadDelayMs === null ? 300 : Math.max(300, extentEnd * 100);
      if (
        trailingLoadDelayMs !== null && extentEnd < messages.length && trailingLoadAt === null &&
        scrollTop >= height - this.clientHeight - 1
      ) {
        trailingLoadAt = now + trailingLoadDelayMs;
      }
      return height;
    },
    parentElement: documentElement,
    contains: () => true,
    querySelectorAll: queryNodes,
    get scrollTop() {
      return scrollTop;
    },
    set scrollTop(value) {
      if (!scrollerMovable) return;
      const maximum = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      scrollTop = Math.max(0, Math.min(maximum, Number(value) || 0));
      if (scrollTop >= maximum - 1 && visibleEnd < extentEnd) visibleEnd = extentEnd;
      if (scrollTop === 0) scheduleEarlierMessages();
    }
  };
  const body = {
    clientHeight: 100,
    scrollHeight: 100,
    scrollTop: 0,
    parentElement: documentElement,
    contains: () => true,
    querySelectorAll: queryNodes
  };
  const document = {
    documentElement,
    scrollingElement: documentElement,
    body,
    querySelector: (selector) => selector === 'main' ? scroller : null,
    querySelectorAll: queryNodes
  };
  const window = {
    innerHeight: 100,
    scrollY: 0,
    scrollTo(_x, value) {
      this.scrollY = value;
    }
  };

  return {
    async navigate() {},
    async evaluate(js) {
      return await vm.runInNewContext(js, {
        document,
        window,
        getComputedStyle: (node) => ({ overflowY: node === scroller ? 'auto' : 'visible' }),
        performance: { now: () => now },
        setTimeout: (callback, ms) => {
          advanceClock(Number(ms) || 0);
          callback();
        }
      });
    },
    async getUrl() {
      return 'https://chatgpt.com/c/virtualized-thread';
    },
    async sendKey() {},
    async insertText() {},
    async moveMouse() {},
    async mouseDown() {},
    async mouseUp() {},
    async setFileInputFiles() {}
  };
}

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

function slidingConversationPage(messages, {
  windowSize = 4,
  rowHeight = 80,
  clientHeight = 240,
  initialStart = 4,
  anchorScroll = true,
  providerIds = true,
  providerIdForMessage = (_message, index) => `sliding-${index}`,
  providerOrdinals = true,
  providerOrdinalForMessage = (_message, index) => index + 1,
  turnOwnerForMessage = null,
  visibleIndicesForTop = null,
  scrollTopForRequest = null,
  textForMessage = (message) => message.text,
  lazyTextForMessage = false,
  rectangleForMessage = null,
  childNodesForMessage = null,
  computedStyleForNode = null,
  turnOwnerNodesForTop = null,
  onAnimationFrame = null,
  scrollTopAfterAnimationFrame = null,
  performanceNow = () => 0,
  buttonsForMessage = () => []
} = {}) {
  let scrollTop = initialStart * rowHeight;
  let visibleStart = initialStart;
  let scroller;
  const visibleIndices = () => typeof visibleIndicesForTop === 'function'
    ? visibleIndicesForTop({ scrollTop, visibleStart, messages }).filter((index) => index >= 0 && index < messages.length)
    : Array.from({ length: Math.min(windowSize, messages.length - visibleStart) }, (_, offset) => visibleStart + offset);
  const visibleNodes = () => visibleIndices()
    .map((index, offset) => {
      const message = messages[index];
      const eagerText = lazyTextForMessage
        ? null
        : textForMessage(message, index, visibleStart);
      const readText = () => lazyTextForMessage
        ? textForMessage(message, index, visibleStart)
        : eagerText;
      return {
        get innerText() {
          return readText();
        },
        get textContent() {
          return readText();
        },
        nodeType: 1,
        tagName: 'ARTICLE',
        get childNodes() {
          return typeof childNodesForMessage === 'function'
            ? childNodesForMessage(message, index, visibleStart)
            : undefined;
        },
        get isConnected() {
          return visibleIndices().includes(index);
        },
        matches(selector) {
          return selector === '[data-message-author-role]';
        },
        querySelectorAll(selector) {
          return selector.startsWith('button') ? buttonsForMessage(message, index) : [];
        },
        get parentElement() {
          return scroller;
        },
        getAttribute(name) {
          if (name === 'data-message-author-role') return message.role;
          if (name === 'data-message-id') return providerIds
            ? providerIdForMessage(message, index, visibleStart)
            : null;
          if (name === 'data-testid') {
            const ordinal = providerOrdinalForMessage(message, index, visibleStart);
            return providerOrdinals && ordinal !== null && ordinal !== undefined
              ? `conversation-turn-${ordinal}`
              : null;
          }
          return null;
        },
        closest(selector) {
          if (selector === '[data-message-id]') return providerIds ? this : null;
          if (selector === '[data-testid^="conversation-turn-"]') {
            if (!providerOrdinals) return null;
            return typeof turnOwnerForMessage === 'function'
              ? turnOwnerForMessage(message, index, visibleStart, { scrollTop, rowHeight, clientHeight }) || this
              : this;
          }
          return null;
        },
        getBoundingClientRect() {
          if (typeof rectangleForMessage === 'function') {
            return rectangleForMessage({ index, offset, scrollTop, visibleStart, rowHeight, clientHeight });
          }
          return { top: offset * rowHeight };
        },
        scrollIntoView({ block } = {}) {
          if (!anchorScroll) {
            if (index === 0) scrollTop = 0;
            return;
          }
          scroller.scrollTop = block === 'end'
            ? ((index + 1) * rowHeight) - clientHeight
            : index * rowHeight;
        }
      };
    });
  const queryVisibleNodes = (selector) => {
    if (selector === '[data-message-author-role]') return visibleNodes();
    if (
      selector === '[data-testid^="conversation-turn-"]' &&
      typeof turnOwnerNodesForTop === 'function'
    ) {
      const messageNodes = visibleNodes();
      return turnOwnerNodesForTop({
        scrollTop,
        visibleStart,
        messages,
        messageNodes,
        rowHeight,
        clientHeight
      });
    }
    return [];
  };
  const documentElement = {
    clientHeight,
    scrollHeight: messages.length * rowHeight,
    scrollTop: 0,
    parentElement: null,
    contains: () => true,
    querySelectorAll: queryVisibleNodes
  };
  scroller = {
    clientHeight,
    scrollHeight: messages.length * rowHeight,
    parentElement: documentElement,
    contains: () => true,
    querySelectorAll: queryVisibleNodes,
    get scrollTop() {
      return scrollTop;
    },
    set scrollTop(value) {
      const maximum = Math.max(0, this.scrollHeight - this.clientHeight);
      const requested = Math.max(0, Math.min(maximum, Number(value) || 0));
      const adjusted = typeof scrollTopForRequest === 'function'
        ? scrollTopForRequest({ requested, previous: scrollTop, maximum })
        : requested;
      scrollTop = Math.max(0, Math.min(maximum, Number(adjusted) || 0));
      visibleStart = Math.min(Math.max(0, messages.length - windowSize), Math.floor(scrollTop / rowHeight));
    }
  };
  const body = {
    clientHeight,
    scrollHeight: messages.length * rowHeight,
    scrollTop: 0,
    parentElement: documentElement,
    contains: () => true,
    querySelectorAll: queryVisibleNodes
  };
  const document = {
    documentElement,
    scrollingElement: documentElement,
    body,
    querySelector: (selector) => selector === 'main' ? scroller : null,
    querySelectorAll: queryVisibleNodes
  };
  const window = {
    innerHeight: clientHeight,
    scrollY: 0,
    scrollTo(_x, value) {
      scroller.scrollTop = value;
      this.scrollY = scroller.scrollTop;
    }
  };
  const getComputedStyleForTest = (node) => ({
    overflowY: node === scroller ? 'auto' : 'visible',
    ...(typeof computedStyleForNode === 'function' ? computedStyleForNode(node) : {})
  });
  window.getComputedStyle = getComputedStyleForTest;
  return {
    async navigate() {},
    async evaluate(js) {
      return await vm.runInNewContext(js, {
        document,
        window,
        getComputedStyle: getComputedStyleForTest,
        performance: { now: performanceNow },
        setTimeout: (callback) => callback(),
        requestAnimationFrame: typeof onAnimationFrame === 'function'
          ? (callback) => {
              onAnimationFrame({ scrollTop });
              if (typeof scrollTopAfterAnimationFrame === 'function') {
                const maximum = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
                const adjusted = scrollTopAfterAnimationFrame({ scrollTop, maximum });
                scrollTop = Math.max(0, Math.min(maximum, Number(adjusted) || 0));
                visibleStart = Math.min(
                  Math.max(0, messages.length - windowSize),
                  Math.floor(scrollTop / rowHeight)
                );
              }
              callback();
            }
          : undefined
      });
    },
    async getUrl() {
      return 'https://chatgpt.com/c/sliding-thread';
    },
    async sendKey() {},
    async insertText() {},
    async moveMouse() {},
    async mouseDown() {},
    async mouseUp() {},
    async setFileInputFiles() {}
  };
}

test('chatgpt-controller: send falls back to requestSubmit on the active composer before Enter', async () => {
  const events = [];
  let waitForSendChecks = 0;

  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 200, h: 40 } };
      if (js.includes("form.requestSubmit")) {
        events.push('requestSubmit');
        return true;
      }
      if (js.includes('already_generating')) return { ok: true, requestSubmit: true, host: 'chatgpt.com', promptLen: 7 };
      if (js.includes('promptLen')) {
        waitForSendChecks += 1;
        return waitForSendChecks >= 2
          ? { stopVisible: false, sendDisabled: true, promptLen: 0 }
          : { stopVisible: false, sendDisabled: false, promptLen: 7 };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() {
      return 'https://chatgpt.com/';
    },
    async sendKey(key) {
      events.push(`key:${key}`);
    },
    async insertText(text) {
      events.push(`text:${text}`);
    },
    async moveMouse() {},
    async mouseDown() {},
    async mouseUp() {},
    async setFileInputFiles() {}
  };

  const controller = new ChatGPTController({
    page,
    selectors: {
      promptTextarea: '#prompt-textarea',
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    }
  });

  const result = await controller.send({ text: 'agentify', timeoutMs: 5_000 });
  assert.deepEqual(result, { ok: true });
  assert.equal(events.includes('requestSubmit'), true);
  assert.equal(events.includes('key:Enter'), false);
});

test('chatgpt-controller: shared reply materializes a canonical private conversation', async () => {
  let currentUrl = 'https://chatgpt.com/share/shared-source';
  let waitForSendChecks = 0;
  const progress = [];
  const page = {
    async navigate(url) { currentUrl = url; },
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return { ...readyState(), url: currentUrl };
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 200, h: 40 } };
      if (js.includes('form.requestSubmit')) return true;
      if (js.includes('already_generating')) {
        currentUrl = 'https://chatgpt.com/c/materialized-copy';
        return { ok: true, requestSubmit: true, host: 'chatgpt.com', promptLen: 5 };
      }
      if (js.includes('promptLen')) {
        waitForSendChecks += 1;
        return waitForSendChecks >= 2
          ? { stopVisible: false, sendDisabled: true, promptLen: 0 }
          : { stopVisible: false, sendDisabled: false, promptLen: 5 };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() { return currentUrl; },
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
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    }
  });

  const result = await controller.send({
    text: 'reply',
    timeoutMs: 5_000,
    onProgress: (patch) => progress.push(patch)
  });
  assert.deepEqual(result, { ok: true, conversationUrl: 'https://chatgpt.com/c/materialized-copy' });
  assert.equal(progress.some((patch) => patch.phase === 'conversation_materialized'), true);
});

test('chatgpt-controller: send avoids requestSubmit when no explicit send submitter is available', async () => {
  const events = [];
  let waitForSendChecks = 0;

  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 200, h: 40 } };
      if (js.includes("form.requestSubmit")) {
        events.push('requestSubmit');
        return false;
      }
      if (js.includes('prompt?.focus?.()')) return true;
      if (js.includes('already_generating')) return { ok: true, fallbackEnter: true, requestSubmit: false, host: 'chatgpt.com', promptLen: 8 };
      if (js.includes('promptLen')) {
        waitForSendChecks += 1;
        return waitForSendChecks >= 2
          ? { stopVisible: false, sendDisabled: true, promptLen: 0 }
          : { stopVisible: false, sendDisabled: false, promptLen: 8 };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() {
      return 'https://chatgpt.com/';
    },
    async sendKey(key) {
      events.push(`key:${key}`);
    },
    async insertText(text) {
      events.push(`text:${text}`);
    },
    async moveMouse() {},
    async mouseDown() {},
    async mouseUp() {},
    async setFileInputFiles() {}
  };

  const controller = new ChatGPTController({
    page,
    selectors: {
      promptTextarea: '#prompt-textarea',
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    }
  });

  const result = await controller.send({ text: 'agentify', timeoutMs: 5_000 });
  assert.deepEqual(result, { ok: true });
  assert.equal(events.includes('requestSubmit'), false);
  assert.equal(events.includes('key:Enter'), true);
});

test('chatgpt-controller: send ignores pre-existing global stop controls when the composer can send', async () => {
  const events = [];
  let waitForSendChecks = 0;

  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes('preExistingStopVisible')) {
        return {
          ok: true,
          rect: { x: 320, y: 320, w: 30, h: 30 },
          host: 'chatgpt.com',
          promptLen: 8,
          stopCount: 1,
          preExistingStopVisible: true,
          button: { label: 'send prompt', testId: 'send-button' },
          candidateCount: 1
        };
      }
      if (js.includes('already_generating')) return { ok: false, error: 'already_generating' };
      if (js.includes('promptLen')) {
        waitForSendChecks += 1;
        return waitForSendChecks >= 2
          ? { stopVisible: true, stopCount: 1, sendDisabled: true, promptLen: 0 }
          : { stopVisible: true, stopCount: 1, sendDisabled: false, promptLen: 8 };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() {
      return 'https://chatgpt.com/';
    },
    async sendKey(key) {
      events.push(`key:${key}`);
    },
    async insertText(text) {
      events.push(`text:${text}`);
    },
    async moveMouse() {
      events.push('moveMouse');
    },
    async mouseDown() {
      events.push('mouseDown');
    },
    async mouseUp() {
      events.push('mouseUp');
    },
    async setFileInputFiles() {}
  };

  const controller = new ChatGPTController({
    page,
    selectors: {
      promptTextarea: '#prompt-textarea',
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    }
  });

  const result = await controller.send({ text: 'agentify', timeoutMs: 5_000 });
  assert.deepEqual(result, { ok: true });
  assert.equal(events.includes('mouseDown'), true);
  assert.equal(waitForSendChecks, 2);
});

test('chatgpt-controller: query does not accept unchanged fallback page text from an existing conversation', async () => {
  let waitForAssistantChecks = 0;
  const realNow = Date.now;
  let fakeNow = 1_000_000;
  Date.now = () => {
    fakeNow += 500;
    return fakeNow;
  };

  try {
    const page = {
      async navigate() {},
      async evaluate(js) {
        if (js.includes('const hasTurnstile')) return readyState();
        if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
        if (js.includes("already_generating")) {
          return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
        }
        if (js.includes('return { count: nodes.length')) {
          return { count: 0, lastText: '', pageText: 'Existing assistant reply' };
        }
        if (js.includes('promptLen')) {
          return { stopVisible: false, sendDisabled: true, promptLen: 0 };
        }
        if (js.includes('fallbackMainText')) {
          waitForAssistantChecks += 1;
          return {
            stop: false,
            sendEnabled: true,
            sendFound: true,
            txt: 'Existing assistant reply',
            count: 0,
            usedFallback: true,
            hasError: false,
            hasContinue: false,
            hasRegenerate: false,
            isThinking: false,
            pageText: 'Existing assistant reply'
          };
        }
        throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
      },
      async getUrl() {
        return 'https://chatgpt.com/g/g-p-test/c/existing';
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
        sendButton: 'button[data-testid="send-button"]',
        stopButton: 'button[data-testid="stop-button"]',
        assistantMessage: '[data-message-author-role="assistant"]'
      }
    });

    await assert.rejects(
      controller.query({ prompt: 'agentify', timeoutMs: 20_000 }),
      /timeout_waiting_for_response/
    );
    assert.equal(waitForAssistantChecks >= 1, true);
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: durable query does not accept fallback progress chrome as the final answer', async () => {
  let responseChecks = 0;
  const realNow = Date.now;
  let fakeNow = 1_250_000;
  Date.now = () => {
    fakeNow += 1_000;
    return fakeNow;
  };

  try {
    const page = {
      async navigate() {},
      async evaluate(js) {
        if (js.includes('const hasTurnstile')) return readyState();
        if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
        if (js.includes("already_generating")) {
          return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
        }
        if (js.includes('return { count: nodes.length')) {
          return { count: 0, lastText: '', pageText: 'Project workspace', providerMessageId: null };
        }
        if (js.includes('promptLen')) return { stopVisible: false, sendDisabled: true, promptLen: 0 };
        if (js.includes('publishedCaptureWindow')) {
          return {
            captureWindow: {
              status: 'partial',
              reason: 'conversation_capture_invalid',
              rawTurns: [{ ordinal: 0, providerMessageId: 'prompt-1', role: 'user', text: 'agentify' }],
              evidence: {
                topBoundary: true,
                bottomBoundary: true,
                orderedWindowStitching: true,
                scrollPasses: 1,
                windowCount: 1,
                messageCount: 1,
                providerIdCount: 1,
                byteCount: 24
              }
            },
            artifactInventory: { status: 'complete', items: [] }
          };
        }
        if (js.includes('fallbackMainText')) {
          assert.match(js, /composerRoot && composerRoot\.contains\(el\)/);
          assert.match(js, /\[data-composer-body\]/);
          responseChecks += 1;
          const thinking = responseChecks === 1;
          const progressText = thinking
            ? 'I’m tracing the lifecycle changes.'
            : 'I’m tracing the lifecycle changes.\nReviewed Agentify lifecycle and run-store calls.';
          return {
            stop: thinking,
            stopCount: thinking ? 1 : 0,
            sendEnabled: !thinking,
            sendFound: true,
            txt: progressText,
            count: 0,
            usedFallback: true,
            hasError: false,
            hasContinue: false,
            hasRegenerate: false,
            isThinking: thinking,
            imageCandidateCount: 0,
            pageText: `Project workspace\n${progressText}`,
            currentUrl: 'https://chatgpt.com/c/fallback-progress'
          };
        }
        if (js.includes('const codes = Array.from')) return { codeBlocks: [] };
        throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
      },
      async getUrl() { return 'https://chatgpt.com/c/fallback-progress'; },
      async sendKey() {},
      async insertText() {},
      async moveMouse() {},
      async mouseDown() {},
      async mouseUp() {},
      async setFileInputFiles() {}
    };
    const controller = new ChatGPTController({ page, selectors: {
      promptTextarea: '#prompt-textarea',
      composerRoot: 'form, main, [data-composer-body], [data-composer-grid]',
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    } });

    await assert.rejects(
      controller.query({
        prompt: 'agentify',
        timeoutMs: 20_000,
        durableObservation: true,
        reconcileGraceMs: 1_000,
        recoveryTimeoutMs: 1_000
      }),
      (error) => {
        assert.equal(error?.message, 'response_reconcile_timeout');
        assert.notEqual(error?.data?.recovery?.advanced, true);
        return true;
      }
    );
    assert.equal(responseChecks > 1, true);
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: query does not accept composer clearing as assistant progress', async () => {
  let waitForAssistantChecks = 0;
  let typed = false;
  const realNow = Date.now;
  let fakeNow = 1_500_000;
  Date.now = () => {
    fakeNow += 500;
    return fakeNow;
  };

  try {
    const page = {
      async navigate() {},
      async evaluate(js) {
        if (js.includes('const hasTurnstile')) return readyState();
        if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
        if (js.includes("already_generating")) {
          return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
        }
        if (js.includes('return { count: nodes.length')) {
          return {
            count: 1,
            lastText: typed ? 'Existing assistant reply agentify' : 'Existing assistant reply',
            pageText: typed ? 'Existing assistant reply agentify' : 'Existing assistant reply'
          };
        }
        if (js.includes('promptLen')) {
          return { stopVisible: false, sendDisabled: true, promptLen: 0 };
        }
        if (js.includes('fallbackMainText')) {
          waitForAssistantChecks += 1;
          return {
            stop: false,
            sendEnabled: true,
            sendFound: true,
            txt: 'Existing assistant reply',
            count: 1,
            usedFallback: false,
            hasError: false,
            hasContinue: false,
            hasRegenerate: false,
            isThinking: false,
            pageText: 'Existing assistant reply'
          };
        }
        throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
      },
      async getUrl() {
        return 'https://chatgpt.com/g/g-p-test/c/existing';
      },
      async sendKey() {},
      async insertText() {
        typed = true;
      },
      async moveMouse() {},
      async mouseDown() {},
      async mouseUp() {},
      async setFileInputFiles() {}
    };

    const controller = new ChatGPTController({
      page,
      selectors: {
        promptTextarea: '#prompt-textarea',
        sendButton: 'button[data-testid="send-button"]',
        stopButton: 'button[data-testid="stop-button"]',
        assistantMessage: '[data-message-author-role="assistant"]'
      }
    });

    await assert.rejects(
      controller.query({ prompt: 'agentify', timeoutMs: 20_000 }),
      /timeout_waiting_for_response/
    );
    assert.equal(waitForAssistantChecks >= 1, true);
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: durable reconciliation reaches a hard terminal with final diagnostics', async () => {
  const realNow = Date.now;
  let fakeNow = 2_000_000;
  Date.now = () => {
    fakeNow += 50;
    return fakeNow;
  };
  const progress = [];
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes("already_generating")) return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      if (js.includes('return { count: nodes.length')) return { count: 0, lastText: '', pageText: '' };
      if (js.includes('promptLen')) return { stopVisible: false, sendDisabled: true, promptLen: 0 };
      if (js.includes('publishedCaptureWindow')) {
        return {
          captureWindow: {
            status: 'partial',
            reason: 'conversation_generation_active',
            rawTurns: [{ ordinal: 0, providerMessageId: 'prompt-1', role: 'user', text: 'agentify' }],
            evidence: {
              topBoundary: true,
              bottomBoundary: true,
              orderedWindowStitching: true,
              scrollPasses: 1,
              windowCount: 1,
              messageCount: 1,
              providerIdCount: 1,
              byteCount: 20
            }
          },
          artifactInventory: { status: 'partial', reason: 'conversation_generation_active', items: [] }
        };
      }
      if (js.includes('fallbackMainText')) {
        return {
          stop: true,
          stopCount: 1,
          sendEnabled: false,
          sendFound: false,
          txt: '',
          count: 0,
          usedFallback: true,
          hasError: false,
          hasContinue: false,
          hasRegenerate: false,
          isThinking: false,
          pageText: '',
          currentUrl: 'https://chatgpt.com/c/reconcile-timeout'
        };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() { return 'https://chatgpt.com/c/reconcile-timeout'; },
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
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    }
  });

  try {
    await assert.rejects(
      controller.query({
        prompt: 'agentify',
        timeoutMs: 1_000,
        durableObservation: true,
        reconcileGraceMs: 1_000,
        onProgress: (patch) => progress.push(patch)
      }),
      (error) => {
        assert.equal(error?.message, 'response_reconcile_timeout');
        assert.equal(error?.data?.responseDebug?.count, 0);
        assert.equal(error?.data?.responseDebug?.hardDeadlineMs, 2_000);
        assert.equal(error?.data?.recovery?.status, 'partial');
        return true;
      }
    );
  } finally {
    Date.now = realNow;
  }
  assert.equal(progress.some((patch) => patch.phase === 'reconciling_response'), true);
});

test('chatgpt-controller: durable text query does not complete on page-chrome image candidates before an assistant node exists', async () => {
  const realNow = Date.now;
  let fakeNow = 3_000_000;
  Date.now = () => {
    fakeNow += 400;
    return fakeNow;
  };

  // Phase 1 reproduces the reauth-smoke-mirror capture: stop visible while the
  // send button is still found-and-enabled, no assistant node matched, page
  // text is the prompt echo, and a ≥96px image in main chrome (empty-state
  // art) reports imageCandidateCount: 1. The done condition must not fire on
  // that snapshot. Phase 2 mounts the real assistant node.
  let waitForAssistantPolls = 0;
  const progress = [];
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes("already_generating")) return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      if (js.includes('return { count: nodes.length')) return { count: 0, lastText: '', pageText: '' };
      if (js.includes('promptLen')) return { stopVisible: false, sendDisabled: true, promptLen: 0 };
      if (js.includes('codeBlocks')) return { codeBlocks: [] };
      if (js.includes('fallbackMainText') && js.includes('imageCandidateCount')) {
        waitForAssistantPolls += 1;
        if (waitForAssistantPolls <= 4) {
          return {
            stop: true,
            stopCount: 1,
            sendEnabled: true,
            sendFound: true,
            txt: 'Echo of the prompt with page chrome',
            count: 0,
            usedFallback: true,
            hasError: false,
            hasContinue: false,
            hasRegenerate: false,
            isThinking: false,
            imageCandidateCount: 1,
            pageText: 'Echo of the prompt with page chrome',
            currentUrl: 'https://chatgpt.com/c/chrome-image-early-done'
          };
        }
        return {
          stop: false,
          stopCount: 0,
          sendEnabled: true,
          sendFound: true,
          txt: 'Real assistant answer text',
          count: 1,
          usedFallback: false,
          hasError: false,
          hasContinue: false,
          hasRegenerate: false,
          isThinking: false,
          imageCandidateCount: 0,
          pageText: 'Echo of the prompt with page chrome Real assistant answer text',
          currentUrl: 'https://chatgpt.com/c/chrome-image-early-done'
        };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() { return 'https://chatgpt.com/c/chrome-image-early-done'; },
    async sendKey() {},
    async insertText() {},
    async moveMouse() {},
    async mouseDown() {},
    async mouseUp() {},
    async setFileInputFiles() {}
  };
  const controller = new ChatGPTController({ page, selectors: {
    promptTextarea: '#prompt-textarea',
    sendButton: 'button[data-testid="send-button"]',
    stopButton: 'button[data-testid="stop-button"]',
    assistantMessage: '[data-message-author-role="assistant"]'
  } });

  try {
    const result = await controller.query({
      prompt: 'agentify',
      timeoutMs: 60_000,
      durableObservation: true,
      onProgress: (patch) => progress.push(patch)
    });
    assert.equal(result.text, 'Real assistant answer text');
    assert.equal(result.meta.count, 1);
    assert.equal(result.meta.completionEvidence?.source, 'assistant-node');
    // The wait survived the four chrome-image snapshots before the node mounted.
    assert.equal(waitForAssistantPolls >= 5, true);
    assert.equal(progress.some((patch) => patch.phase === 'response_received'), true);
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: a stabilized progress-only assistant label stays transient until the real answer arrives', async () => {
  const realNow = Date.now;
  let fakeNow = 3_000_000;
  Date.now = () => {
    fakeNow += 400;
    return fakeNow;
  };

  // Reproduces the reported Extended Pro shape: the last assistant node's
  // entire text is the "Pro thinking" progress label, every settle signal is
  // quiet (no stop, send found and enabled), and the stability window elapses.
  // The old done condition fired on that snapshot and saved the label as the
  // final answer. Qualification must keep the run live until the node carries
  // real output — here an answer that itself mentions thinking, which stays
  // final because only exact progress-only labels are transient.
  let waitForAssistantPolls = 0;
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes("already_generating")) return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      if (js.includes('return { count: nodes.length')) return { count: 1, lastText: 'prior answer', pageText: 'prior answer', providerMessageId: 'prior-answer' };
      if (js.includes('promptLen')) return { stopVisible: false, sendDisabled: true, promptLen: 0 };
      if (js.includes('codeBlocks')) return { codeBlocks: [] };
      if (js.includes('fallbackMainText') && js.includes('imageCandidateCount')) {
        waitForAssistantPolls += 1;
        const labelPhase = waitForAssistantPolls <= 4;
        const txt = labelPhase
          ? 'Pro thinking...'
          : 'I did some thinking about your question; the answer is 42.';
        return {
          stop: false,
          stopCount: 0,
          sendEnabled: true,
          sendFound: true,
          txt,
          count: 1,
          usedFallback: false,
          hasError: false,
          hasContinue: false,
          hasRegenerate: false,
          isThinking: false,
          imageCandidateCount: 0,
          pageText: labelPhase ? 'prior answer' : txt,
          providerMessageId: 'new-answer',
          currentUrl: 'https://chatgpt.com/c/pro-thinking-label'
        };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() { return 'https://chatgpt.com/c/pro-thinking-label'; },
    async sendKey() {},
    async insertText() {},
    async moveMouse() {},
    async mouseDown() {},
    async mouseUp() {},
    async setFileInputFiles() {}
  };
  const controller = new ChatGPTController({ page, selectors: {
    promptTextarea: '#prompt-textarea',
    sendButton: 'button[data-testid="send-button"]',
    stopButton: 'button[data-testid="stop-button"]',
    assistantMessage: '[data-message-author-role="assistant"]'
  } });

  try {
    const result = await controller.query({
      prompt: 'agentify',
      timeoutMs: 60_000,
      durableObservation: true
    });
    assert.equal(result.text, 'I did some thinking about your question; the answer is 42.');
    assert.equal(waitForAssistantPolls >= 5, true);
    assert.equal(result.meta.completionEvidence?.source, 'assistant-node');
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: a completing node without a provider message id cannot finish an id-bearing page', async () => {
  // Fail-closed pole of the turn-identity gate: the page exposed the pre-send
  // tail's id, a new node mounted, but its id attribute has not landed yet —
  // the run must keep observing until the id appears, never complete on the
  // unidentified node.
  const realNow = Date.now;
  let fakeNow = 3_000_000;
  Date.now = () => {
    fakeNow += 400;
    return fakeNow;
  };

  let waitForAssistantPolls = 0;
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes('already_generating')) return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      if (js.includes('return { count: nodes.length')) return { count: 1, lastText: '4', pageText: '2+2?\n4', providerMessageId: 'msg-old' };
      if (js.includes('promptLen')) return { stopVisible: false, sendDisabled: true, promptLen: 0 };
      if (js.includes('codeBlocks')) return { codeBlocks: [] };
      if (js.includes('fallbackMainText') && js.includes('imageCandidateCount')) {
        waitForAssistantPolls += 1;
        const idLanded = waitForAssistantPolls >= 6;
        return {
          stop: waitForAssistantPolls <= 2,
          stopCount: 0,
          sendEnabled: waitForAssistantPolls > 2,
          sendFound: true,
          txt: '6',
          count: 2,
          usedFallback: false,
          hasError: false,
          hasContinue: false,
          hasRegenerate: false,
          isThinking: false,
          imageCandidateCount: 0,
          pageText: '3+3?\n6',
          providerMessageId: idLanded ? 'msg-new' : null,
          currentUrl: 'https://chatgpt.com/g/g-p-agentify/c/idless'
        };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() { return 'https://chatgpt.com/g/g-p-agentify/c/idless'; },
    async sendKey() {},
    async insertText() {},
    async moveMouse() {},
    async mouseDown() {},
    async mouseUp() {},
    async setFileInputFiles() {}
  };
  const controller = new ChatGPTController({ page, selectors: {
    promptTextarea: '#prompt-textarea',
    sendButton: 'button[data-testid="send-button"]',
    stopButton: 'button[data-testid="stop-button"]',
    assistantMessage: '[data-message-author-role="assistant"]'
  } });

  try {
    const result = await controller.query({ prompt: '3+3?', timeoutMs: 60_000 });
    assert.equal(result.text, '6');
    assert.equal(result.meta.providerMessageId, 'msg-new');
    assert.equal(waitForAssistantPolls >= 6, true);
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: a page without provider message ids completes on positional advancement and records the absence', async () => {
  // Degradation pole: neither the pre-send tail nor the polls expose an id
  // (vendor or page without data-message-id). The gate is off; today's
  // count-growth advancement completes the run, and the meta records that no
  // provider id was available.
  const realNow = Date.now;
  let fakeNow = 3_000_000;
  Date.now = () => {
    fakeNow += 400;
    return fakeNow;
  };

  let waitForAssistantPolls = 0;
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes('already_generating')) return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      if (js.includes('return { count: nodes.length')) return { count: 1, lastText: 'old reply', pageText: 'old reply' };
      if (js.includes('promptLen')) return { stopVisible: false, sendDisabled: true, promptLen: 0 };
      if (js.includes('codeBlocks')) return { codeBlocks: [] };
      if (js.includes('fallbackMainText') && js.includes('imageCandidateCount')) {
        waitForAssistantPolls += 1;
        const mounted = waitForAssistantPolls >= 5;
        return {
          stop: false,
          stopCount: 0,
          sendEnabled: true,
          sendFound: true,
          txt: mounted ? 'fresh answer' : 'old reply',
          count: mounted ? 2 : 1,
          usedFallback: false,
          hasError: false,
          hasContinue: false,
          hasRegenerate: false,
          isThinking: false,
          imageCandidateCount: 0,
          pageText: mounted ? 'fresh answer' : 'old reply',
          currentUrl: 'https://chatgpt.com/g/other-vendor/c/degraded'
        };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() { return 'https://chatgpt.com/g/other-vendor/c/degraded'; },
    async sendKey() {},
    async insertText() {},
    async moveMouse() {},
    async mouseDown() {},
    async mouseUp() {},
    async setFileInputFiles() {}
  };
  const controller = new ChatGPTController({ page, selectors: {
    promptTextarea: '#prompt-textarea',
    sendButton: 'button[data-testid="send-button"]',
    stopButton: 'button[data-testid="stop-button"]',
    assistantMessage: '[data-message-author-role="assistant"]'
  } });

  try {
    const result = await controller.query({ prompt: 'ask', timeoutMs: 60_000 });
    assert.equal(result.text, 'fresh answer');
    assert.equal(result.meta.providerMessageId, null);
    assert.equal(result.meta.completionEvidence?.source, 'assistant-node');
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: stop-gone timing never starts while a stop control is visible', async () => {
  // The 2026-09-17 probe run 1 completing snapshot: stop visible AND send
  // found-and-enabled simultaneously (a hydration remnant). generating is
  // false under that combination, so stop-gone timing must still be held by
  // the visible stop itself — completion only after the stop disappears.
  const realNow = Date.now;
  let fakeNow = 3_000_000;
  Date.now = () => {
    fakeNow += 400;
    return fakeNow;
  };

  let waitForAssistantPolls = 0;
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes('already_generating')) return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      if (js.includes('return { count: nodes.length')) return { count: 0, lastText: '', pageText: '' };
      if (js.includes('promptLen')) return { stopVisible: false, sendDisabled: true, promptLen: 0 };
      if (js.includes('codeBlocks')) return { codeBlocks: [] };
      if (js.includes('fallbackMainText') && js.includes('imageCandidateCount')) {
        waitForAssistantPolls += 1;
        const stopStillVisible = waitForAssistantPolls <= 6;
        return {
          stop: stopStillVisible,
          stopCount: stopStillVisible ? 1 : 0,
          sendEnabled: true,
          sendFound: true,
          txt: '6',
          count: 1,
          usedFallback: false,
          hasError: false,
          hasContinue: false,
          hasRegenerate: false,
          isThinking: false,
          imageCandidateCount: 0,
          pageText: '6',
          providerMessageId: 'msg-new',
          currentUrl: 'https://chatgpt.com/c/stop-contradiction'
        };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() { return 'https://chatgpt.com/c/stop-contradiction'; },
    async sendKey() {},
    async insertText() {},
    async moveMouse() {},
    async mouseDown() {},
    async mouseUp() {},
    async setFileInputFiles() {}
  };
  const controller = new ChatGPTController({ page, selectors: {
    promptTextarea: '#prompt-textarea',
    sendButton: 'button[data-testid="send-button"]',
    stopButton: 'button[data-testid="stop-button"]',
    assistantMessage: '[data-message-author-role="assistant"]'
  } });

  try {
    const result = await controller.query({ prompt: '3+3?', timeoutMs: 60_000 });
    assert.equal(result.text, '6');
    assert.equal(waitForAssistantPolls > 6, true);
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: the wait loop cannot complete on a broad container while hydrating', async () => {
  // Reproduces the 2026-09-17 probe run 1 (docs/probes/2026-09-17-turn-identity-
  // gate-probe.md): on a hydrating chatgpt-contract page only the broad
  // container matches (count 1, zero role-qualified nodes) and its innerText
  // is the whole page section — prompt echo, timing, footer, the answer. The
  // loop must wait for the role-attributed node instead of capturing the
  // container, then complete on it.
  const realNow = Date.now;
  let fakeNow = 3_000_000;
  Date.now = () => {
    fakeNow += 400;
    return fakeNow;
  };

  const chromeSoup = '3+3? Answer with the number only.\nWorked for 9s\n\nChatGPT can make mistakes. Check important info.\n\n6\nPro';
  let waitForAssistantPolls = 0;
  const containerSnapshot = () => ({
    stop: waitForAssistantPolls <= 2,
    stopCount: 0,
    sendEnabled: waitForAssistantPolls > 2,
    sendFound: true,
    txt: chromeSoup,
    count: 1,
    usedFallback: false,
    hasError: false,
    hasContinue: false,
    hasRegenerate: false,
    isThinking: false,
    imageCandidateCount: 0,
    pageText: chromeSoup,
    providerMessageId: 'cont-1',
    qualifiedCount: 0,
    qualifiedTxt: '',
    qualifiedProviderMessageId: null,
    currentUrl: 'https://chatgpt.com/g/g-p-agentify/c/cold'
  });
  const qualifiedSnapshot = () => ({
    stop: false,
    stopCount: 0,
    sendEnabled: true,
    sendFound: true,
    txt: '6 fresh section text',
    count: 2,
    usedFallback: false,
    hasError: false,
    hasContinue: false,
    hasRegenerate: false,
    isThinking: false,
    imageCandidateCount: 0,
    pageText: '6 fresh section text',
    providerMessageId: 'cont-2',
    qualifiedCount: 1,
    qualifiedTxt: '6',
    qualifiedProviderMessageId: 'msg-new',
    currentUrl: 'https://chatgpt.com/g/g-p-agentify/c/cold'
  });
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes('already_generating')) return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      if (js.includes('return { count: nodes.length')) {
        return {
          count: 1,
          lastText: 'previous answer section',
          pageText: 'previous answer section',
          providerMessageId: 'cont-0',
          qualifiedCount: 0,
          qualifiedTxt: '',
          qualifiedProviderMessageId: null
        };
      }
      if (js.includes('promptLen')) return { stopVisible: false, sendDisabled: true, promptLen: 0 };
      if (js.includes('codeBlocks')) return { codeBlocks: [] };
      if (js.includes('fallbackMainText') && js.includes('imageCandidateCount')) {
        waitForAssistantPolls += 1;
        return waitForAssistantPolls >= 6 ? qualifiedSnapshot() : containerSnapshot();
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() { return 'https://chatgpt.com/g/g-p-agentify/c/cold'; },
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
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    },
    uiContract: {
      kind: 'chatgpt',
      profile: {
        exemptions: [
          { dependency: 'transcript-message', selector: '[data-message-author-role]' },
          { dependency: 'transcript-message-id', selector: '[data-message-id]' }
        ]
      }
    }
  });

  try {
    const result = await controller.query({ prompt: '3+3? Answer with the number only.', timeoutMs: 60_000 });
    assert.equal(result.text, '6');
    assert.equal(waitForAssistantPolls >= 6, true);
    assert.equal(result.meta.providerMessageId, 'msg-new');
    assert.equal(result.meta.nodeBasis, 'role-qualified');
    assert.equal(result.meta.completionEvidence?.source, 'assistant-node');
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: a page whose qualified nodes never mount runs to timeout, not a container capture', async () => {
  const realNow = Date.now;
  let fakeNow = 3_000_000;
  Date.now = () => {
    fakeNow += 500;
    return fakeNow;
  };

  const chromeSoup = 'section text that stays forever';
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes('already_generating')) return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      if (js.includes('return { count: nodes.length')) {
        return { count: 0, lastText: '', pageText: '' };
      }
      if (js.includes('promptLen')) return { stopVisible: false, sendDisabled: true, promptLen: 0 };
      if (js.includes('codeBlocks')) return { codeBlocks: [] };
      if (js.includes('fallbackMainText') && js.includes('imageCandidateCount')) {
        return {
          stop: false,
          stopCount: 0,
          sendEnabled: true,
          sendFound: true,
          txt: chromeSoup,
          count: 1,
          usedFallback: false,
          hasError: false,
          hasContinue: false,
          hasRegenerate: false,
          isThinking: false,
          imageCandidateCount: 0,
          pageText: chromeSoup,
          providerMessageId: 'cont-1',
          qualifiedCount: 0,
          qualifiedTxt: '',
          qualifiedProviderMessageId: null,
          currentUrl: 'https://chatgpt.com/g/g-p-agentify/c/cold'
        };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() { return 'https://chatgpt.com/g/g-p-agentify/c/cold'; },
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
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    },
    uiContract: {
      kind: 'chatgpt',
      profile: {
        exemptions: [{ dependency: 'transcript-message', selector: '[data-message-author-role]' }]
      }
    }
  });

  try {
    await assert.rejects(
      controller.query({ prompt: 'ask', timeoutMs: 20_000 }),
      /timeout_waiting_for_response/
    );
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: a vendor page without the role attribute keeps the verbatim node basis', async () => {
  const realNow = Date.now;
  let fakeNow = 3_000_000;
  Date.now = () => {
    fakeNow += 400;
    return fakeNow;
  };

  let waitForAssistantPolls = 0;
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes('already_generating')) return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      if (js.includes('return { count: nodes.length')) return { count: 1, lastText: 'old vendor reply', pageText: 'old vendor reply' };
      if (js.includes('promptLen')) return { stopVisible: false, sendDisabled: true, promptLen: 0 };
      if (js.includes('codeBlocks')) return { codeBlocks: [] };
      if (js.includes('fallbackMainText') && js.includes('imageCandidateCount')) {
        waitForAssistantPolls += 1;
        const mounted = waitForAssistantPolls >= 4;
        return {
          stop: false,
          stopCount: 0,
          sendEnabled: true,
          sendFound: true,
          txt: mounted ? 'vendor answer' : 'old vendor reply',
          count: mounted ? 2 : 1,
          usedFallback: false,
          hasError: false,
          hasContinue: false,
          hasRegenerate: false,
          isThinking: false,
          imageCandidateCount: 0,
          pageText: mounted ? 'vendor answer' : 'old vendor reply',
          currentUrl: 'https://other-vendor.example/c/degraded'
        };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() { return 'https://other-vendor.example/c/degraded'; },
    async sendKey() {},
    async insertText() {},
    async moveMouse() {},
    async mouseDown() {},
    async mouseUp() {},
    async setFileInputFiles() {}
  };
  const controller = new ChatGPTController({ page, selectors: {
    promptTextarea: '#prompt-textarea',
    sendButton: 'button[data-testid="send-button"]',
    stopButton: 'button[data-testid="stop-button"]',
    assistantMessage: '[data-message-author-role="assistant"]'
  } });

  try {
    const result = await controller.query({ prompt: 'ask', timeoutMs: 60_000 });
    assert.equal(result.text, 'vendor answer');
    assert.equal(result.meta.nodeBasis, 'verbatim');
    assert.equal(result.meta.completionEvidence?.source, 'assistant-node');
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: the wait loop cannot complete on the previous assistant reply', async () => {
  // Reproduces the 2026-09-14 probe (docs/probes/2026-09-14-completion-qualification-
  // probe.md): after send on a project-routed conversation, the stop control alone
  // establishes newResponseSeen, the stop disappears, and the PREVIOUS reply's text
  // is stable — the done condition fired on that snapshot and saved the previous
  // turn's answer as receipt-backed success before the new node mounted (observed
  // mount latency: seconds). The completing node must be one that did not exist at
  // send time; turn identity, not finality.
  const realNow = Date.now;
  let fakeNow = 3_000_000;
  Date.now = () => {
    fakeNow += 400;
    return fakeNow;
  };

  let waitForAssistantPolls = 0;
  const raceSnapshot = () => ({
    stop: waitForAssistantPolls <= 2,
    stopCount: 0,
    sendEnabled: waitForAssistantPolls > 2,
    sendFound: true,
    txt: '4',
    count: 1,
    usedFallback: false,
    hasError: false,
    hasContinue: false,
    hasRegenerate: false,
    isThinking: false,
    imageCandidateCount: 0,
    pageText: '2+2?\n4',
    providerMessageId: 'msg-old',
    currentUrl: 'https://chatgpt.com/g/g-p-agentify/c/race'
  });
  const mountedSnapshot = () => ({
    stop: false,
    stopCount: 0,
    sendEnabled: true,
    sendFound: true,
    txt: '6',
    count: 2,
    usedFallback: false,
    hasError: false,
    hasContinue: false,
    hasRegenerate: false,
    isThinking: false,
    imageCandidateCount: 0,
    pageText: '3+3?\n6',
    providerMessageId: 'msg-new',
    currentUrl: 'https://chatgpt.com/g/g-p-agentify/c/race'
  });
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes('already_generating')) return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      if (js.includes('return { count: nodes.length')) return { count: 1, lastText: '4', pageText: '2+2?\n4', providerMessageId: 'msg-old' };
      if (js.includes('promptLen')) return { stopVisible: false, sendDisabled: true, promptLen: 0 };
      if (js.includes('codeBlocks')) return { codeBlocks: [] };
      if (js.includes('fallbackMainText') && js.includes('imageCandidateCount')) {
        waitForAssistantPolls += 1;
        return waitForAssistantPolls >= 8 ? mountedSnapshot() : raceSnapshot();
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() { return 'https://chatgpt.com/g/g-p-agentify/c/race'; },
    async sendKey() {},
    async insertText() {},
    async moveMouse() {},
    async mouseDown() {},
    async mouseUp() {},
    async setFileInputFiles() {}
  };
  const controller = new ChatGPTController({ page, selectors: {
    promptTextarea: '#prompt-textarea',
    sendButton: 'button[data-testid="send-button"]',
    stopButton: 'button[data-testid="stop-button"]',
    assistantMessage: '[data-message-author-role="assistant"]'
  } });

  try {
    const result = await controller.query({
      prompt: '3+3? Answer with the number only.',
      timeoutMs: 60_000,
      durableObservation: true
    });
    assert.equal(result.text, '6');
    assert.equal(result.meta.providerMessageId, 'msg-new');
    assert.equal(result.meta.completionEvidence?.source, 'assistant-node');
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: a previous reply that is never replaced times out instead of completing', async () => {
  // The race's negative pole: the new turn never mounts, so the only stable
  // assistant node is the pre-send tail. No completion may fire on it.
  const realNow = Date.now;
  let fakeNow = 3_000_000;
  Date.now = () => {
    fakeNow += 500;
    return fakeNow;
  };

  let waitForAssistantPolls = 0;
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes('already_generating')) return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      if (js.includes('return { count: nodes.length')) return { count: 1, lastText: '4', pageText: '2+2?\n4', providerMessageId: 'msg-old' };
      if (js.includes('promptLen')) return { stopVisible: false, sendDisabled: true, promptLen: 0 };
      if (js.includes('codeBlocks')) return { codeBlocks: [] };
      if (js.includes('fallbackMainText') && js.includes('imageCandidateCount')) {
        waitForAssistantPolls += 1;
        return {
          stop: waitForAssistantPolls <= 2,
          stopCount: 0,
          sendEnabled: waitForAssistantPolls > 2,
          sendFound: true,
          txt: '4',
          count: 1,
          usedFallback: false,
          hasError: false,
          hasContinue: false,
          hasRegenerate: false,
          isThinking: false,
          imageCandidateCount: 0,
          pageText: '2+2?\n4',
          providerMessageId: 'msg-old',
          currentUrl: 'https://chatgpt.com/g/g-p-agentify/c/race'
        };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() { return 'https://chatgpt.com/g/g-p-agentify/c/race'; },
    async sendKey() {},
    async insertText() {},
    async moveMouse() {},
    async mouseDown() {},
    async mouseUp() {},
    async setFileInputFiles() {}
  };
  const controller = new ChatGPTController({ page, selectors: {
    promptTextarea: '#prompt-textarea',
    sendButton: 'button[data-testid="send-button"]',
    stopButton: 'button[data-testid="stop-button"]',
    assistantMessage: '[data-message-author-role="assistant"]'
  } });

  try {
    await assert.rejects(
      controller.query({ prompt: '5+5? Answer with the number only.', timeoutMs: 20_000 }),
      /timeout_waiting_for_response/
    );
  } finally {
    Date.now = realNow;
  }
});

// A conversation page for the response-wait tests. It answers the page
// scripts a follow-up query runs, records navigations, and takes each poll's
// reply from replyFor({ polls, reloaded }); after a reload, a read of the
// last reply comes from tailFor(), and code blocks always from codeBlocksFor.
function scriptedConversationPage({
  conversationUrl,
  navigationFails = false,
  navigationTimeoutMs,
  replyFor,
  tailFor = null,
  codeBlocksFor = () => []
}) {
  const navigations = [];
  let documentEpoch = 1;
  let polls = 0;
  const reloaded = () => documentEpoch > 1;
  const page = {
    async navigate(url) {
      navigations.push(url);
      if (navigationFails) throw new Error('navigation_failed_in_test');
      documentEpoch += 1;
    },
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('performance?.timeOrigin')) return documentEpoch;
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes('already_generating')) return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      if (js.includes('return { count: nodes.length')) {
        if (reloaded() && tailFor) return tailFor();
        return { count: 2, lastText: 'The previous answer', pageText: 'Q1\nThe previous answer', providerMessageId: 'msg-old' };
      }
      if (js.includes('promptLen')) return { stopVisible: false, sendDisabled: true, promptLen: 0 };
      if (js.includes('codeBlocks')) return { codeBlocks: codeBlocksFor(reloaded()) };
      if (js.includes('fallbackMainText') && js.includes('imageCandidateCount')) {
        polls += 1;
        const { generating, txt, providerMessageId, pageText } = replyFor({ polls, reloaded: reloaded() });
        return {
          stop: generating,
          stopCount: generating ? 1 : 0,
          sendEnabled: false,
          sendFound: false,
          txt,
          count: 2,
          usedFallback: false,
          hasError: false,
          hasContinue: false,
          hasRegenerate: false,
          isThinking: false,
          imageCandidateCount: 0,
          pageText: pageText ?? `Q1\nThe previous answer\nQ2\n${txt}`,
          providerMessageId,
          currentUrl: conversationUrl
        };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() { return conversationUrl; },
    async sendKey() {},
    async insertText() {},
    async moveMouse() {},
    async mouseDown() {},
    async mouseUp() {},
    async setFileInputFiles() {}
  };
  const controller = new ChatGPTController({ page, navigationTimeoutMs, selectors: {
    promptTextarea: '#prompt-textarea',
    sendButton: 'button[data-testid="send-button"]',
    stopButton: 'button[data-testid="stop-button"]',
    assistantMessage: '[data-message-author-role="assistant"]'
  } });
  return { controller, navigations, conversationUrl };
}

// Live 2026-12-13: ChatGPT finished a follow-up ("Worked for 1m 16s") but the
// tab never rendered the answer; the stop control was gone and the last reply
// on the page stayed the pre-send one. A fresh load of the conversation showed
// the answer. The page below renders the new reply only once it has been
// reloaded, when the reload recovers at all.
function stalledRenderPage({
  recoversOnReload = true,
  navigationFails = false,
  unrenderedText = 'The previous answer',
  unrenderedId = 'msg-old'
} = {}) {
  return scriptedConversationPage({
    conversationUrl: 'https://chatgpt.com/c/stalled-render',
    navigationFails,
    replyFor: ({ polls, reloaded }) => {
      const rendered = recoversOnReload && reloaded;
      return {
        generating: polls <= 2,
        txt: rendered ? 'The new answer' : unrenderedText,
        providerMessageId: rendered ? 'msg-new' : unrenderedId,
        pageText: rendered ? 'Q1\nThe previous answer\nQ2\nThe new answer' : 'Q1\nThe previous answer\nQ2'
      };
    }
  });
}

test('chatgpt-controller: a finished reply that never renders is read after reloading the conversation', async () => {
  const page = stalledRenderPage();
  const { result, progress } = await queryWithFakeClock(page);
  assert.equal(result.text, 'The new answer');
  assert.equal(result.meta.providerMessageId, 'msg-new');
  assert.deepEqual(page.navigations, [page.conversationUrl]);
  assert.equal(progress.some((patch) => patch?.responseDebug?.renderReloads === 1), true);
});

test('chatgpt-controller: a durable wait reloads an unrendered reply the same way', async () => {
  const page = stalledRenderPage();
  const { result } = await queryWithFakeClock(page, { durableObservation: true });
  assert.equal(result.text, 'The new answer');
  assert.equal(result.meta.completionEvidence?.source, 'assistant-node');
  assert.deepEqual(page.navigations, [page.conversationUrl]);
});

test('chatgpt-controller: a reply showing only a progress label is not reloaded', async () => {
  // "Pro thinking" with no stop control matched is still generating; a
  // reload mid-generation is not known to be safe.
  const realNow = Date.now;
  let fakeNow = 7_400_000;
  Date.now = () => {
    fakeNow += 1_000;
    return fakeNow;
  };
  const { controller, navigations } = stalledRenderPage({ unrenderedText: 'Pro thinking' });
  try {
    await assert.rejects(
      controller.query({ prompt: 'Follow-up question', timeoutMs: 150_000 }),
      /timeout_waiting_for_response/
    );
    assert.equal(navigations.length, 0);
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: a failed reload is recorded and leaves the run unblocked', async () => {
  const realNow = Date.now;
  let fakeNow = 7_800_000;
  Date.now = () => {
    fakeNow += 1_000;
    return fakeNow;
  };
  const progress = [];
  const { controller, navigations } = stalledRenderPage({ recoversOnReload: false, navigationFails: true });
  try {
    await assert.rejects(
      controller.query({ prompt: 'Follow-up question', timeoutMs: 150_000, onProgress: (patch) => progress.push(patch) }),
      /timeout_waiting_for_response/
    );
    assert.equal(navigations.length, 2);
    assert.equal(progress.some((patch) => patch?.responseDebug?.renderReloadFailure === 'navigation_failed_in_test'), true);
    const firstReload = progress.findIndex((patch) => patch?.responseDebug?.renderReloads === 1);
    assert.equal(progress.slice(firstReload).some((patch) => patch?.blocked === true), false);
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: a reply that stays unrendered stops reloading after two reloads', async () => {
  const realNow = Date.now;
  let fakeNow = 7_500_000;
  Date.now = () => {
    fakeNow += 1_000;
    return fakeNow;
  };
  const { controller, navigations } = stalledRenderPage({ recoversOnReload: false });
  try {
    await assert.rejects(
      controller.query({ prompt: 'Follow-up question', timeoutMs: 150_000 }),
      /timeout_waiting_for_response/
    );
    assert.equal(navigations.length, 2);
  } finally {
    Date.now = realNow;
  }
});

// Live 2026-12-14: the reply's message id changed mid-generation, the tab
// kept the first message's cut text above the final message, and a fresh load
// showed only the final message. The page below shows the reply that way, and
// after a reload its last reply reads reloadedTail.
function replacedReplyPage({ replaced = true, navigationFails = false, navigationTimeoutMs, reloadedTail = 'The full answer' } = {}) {
  return scriptedConversationPage({
    conversationUrl: 'https://chatgpt.com/c/replaced-reply',
    navigationFails,
    navigationTimeoutMs,
    replyFor: ({ polls }) => ({
      generating: polls <= 4,
      providerMessageId: polls <= 1 ? null : replaced && polls === 2 ? 'msg-draft' : 'msg-final',
      txt: !replaced ? 'The full answer' : polls <= 2 ? 'A first answer cut' : 'A first answer cut\n\nThe full answer'
    }),
    tailFor: () => ({
      count: 2,
      lastText: reloadedTail,
      pageText: `Q1\nThe previous answer\nQ2\n${reloadedTail}`,
      providerMessageId: 'msg-final'
    }),
    codeBlocksFor: (reloaded) => [{ language: null, text: reloaded ? 'reloaded code' : 'live code' }]
  });
}

// Each Date.now() call moves the clock one second, so waits measured in
// seconds pass in a few polls.
async function queryWithFakeClock(page, options = {}) {
  const realNow = Date.now;
  let fakeNow = 3_000_000;
  Date.now = () => {
    fakeNow += 1_000;
    return fakeNow;
  };
  const progress = [];
  try {
    const result = await page.controller.query({
      prompt: 'Follow-up question',
      timeoutMs: 600_000,
      onProgress: (patch) => progress.push(patch),
      ...options
    });
    const completing = progress.filter((patch) => patch?.phase === 'response_received').at(-1);
    return { result, progress, completingDebug: completing?.responseDebug || {} };
  } finally {
    Date.now = realNow;
  }
}

test('chatgpt-controller: a reply whose message was replaced is read again from a reloaded page', async () => {
  const page = replacedReplyPage();
  const { result, completingDebug } = await queryWithFakeClock(page, { durableObservation: true });
  assert.equal(result.text, 'The full answer');
  assert.deepEqual(result.codeBlocks.map((block) => block.text), ['reloaded code']);
  assert.equal(result.meta.providerMessageId, 'msg-final');
  assert.equal(result.meta.completionEvidence?.source, 'assistant-node');
  assert.deepEqual(page.navigations, [page.conversationUrl]);
  assert.deepEqual(completingDebug.replyMessageIds, ['msg-draft', 'msg-final']);
  assert.equal(completingDebug.replacedReplyReload, 'reloaded');
});

test('chatgpt-controller: a replaced reply keeps the text it showed when the reloaded page shows another reply', async () => {
  // The cut first message alone, or nothing: neither is the end of what the
  // tab showed, so the answer stays as shown, with the live page's code.
  for (const reloadedTail of ['A first answer cut', '']) {
    const page = replacedReplyPage({ reloadedTail });
    const { result, completingDebug } = await queryWithFakeClock(page);
    assert.equal(result.text, 'A first answer cut\n\nThe full answer', reloadedTail);
    assert.deepEqual(result.codeBlocks.map((block) => block.text), ['live code']);
    assert.equal(page.navigations.length, 1);
    assert.equal(completingDebug.replacedReplyReload, 'reloaded_reply_not_matched', reloadedTail);
  }
});

test('chatgpt-controller: a replaced reply whose reload fails is saved as shown, with the failure recorded', async () => {
  const page = replacedReplyPage({ navigationFails: true });
  const { result, completingDebug } = await queryWithFakeClock(page);
  assert.equal(result.text, 'A first answer cut\n\nThe full answer');
  assert.equal(page.navigations.length, 1);
  assert.deepEqual(completingDebug.replyMessageIds, ['msg-draft', 'msg-final']);
  assert.equal(completingDebug.replacedReplyReload, 'navigation_failed_in_test');
});

test('chatgpt-controller: a replaced reply too close to the deadline for a reload is saved as shown', async () => {
  // A wait of 5 minutes never has room for a 5-minute navigation plus 5 s.
  const page = replacedReplyPage({ navigationTimeoutMs: 5 * 60_000 });
  const { result, completingDebug } = await queryWithFakeClock(page, { timeoutMs: 5 * 60_000 });
  assert.equal(result.text, 'A first answer cut\n\nThe full answer');
  assert.deepEqual(page.navigations, []);
  assert.equal(completingDebug.replacedReplyReload, 'no_time_for_reload');
});

test('chatgpt-controller: a reply that keeps one message id is not reloaded', async () => {
  const page = replacedReplyPage({ replaced: false });
  const { result, progress } = await queryWithFakeClock(page);
  assert.equal(result.text, 'The full answer');
  assert.deepEqual(page.navigations, []);
  assert.equal(progress.some((patch) => 'replyMessageIds' in (patch?.responseDebug || {})), false);
});

test('chatgpt-controller: message ids seen after a render-stall reload do not count as a replaced reply', async () => {
  // The stalled tab shows a message id with no text; the reloaded page shows
  // the reply under another id. The reloaded page is already a fresh load.
  const page = stalledRenderPage({ unrenderedText: '', unrenderedId: 'msg-empty' });
  const { result, progress } = await queryWithFakeClock(page);
  assert.equal(result.text, 'The new answer');
  assert.deepEqual(page.navigations, [page.conversationUrl]);
  assert.equal(progress.some((patch) => 'replyMessageIds' in (patch?.responseDebug || {})), false);
});

test('chatgpt-controller: only transient text through the deadline keeps the existing non-success terminal', async () => {
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes("already_generating")) return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      if (js.includes('return { count: nodes.length')) return { count: 0, lastText: '', pageText: '' };
      if (js.includes('promptLen')) return { stopVisible: false, sendDisabled: true, promptLen: 0 };
      if (js.includes('fallbackMainText') && js.includes('imageCandidateCount')) {
        return {
          stop: false,
          stopCount: 0,
          sendEnabled: true,
          sendFound: true,
          txt: 'Pro thinking',
          count: 1,
          usedFallback: false,
          hasError: false,
          hasContinue: false,
          hasRegenerate: false,
          isThinking: false,
          imageCandidateCount: 0,
          pageText: 'Pro thinking',
          currentUrl: 'https://chatgpt.com/'
        };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() { return 'https://chatgpt.com/'; },
    async sendKey() {},
    async insertText() {},
    async moveMouse() {},
    async mouseDown() {},
    async mouseUp() {},
    async setFileInputFiles() {}
  };
  const controller = new ChatGPTController({ page, selectors: {
    promptTextarea: '#prompt-textarea',
    sendButton: 'button[data-testid="send-button"]',
    stopButton: 'button[data-testid="stop-button"]',
    assistantMessage: '[data-message-author-role="assistant"]'
  } });

  await assert.rejects(
    controller.query({
      prompt: 'agentify',
      timeoutMs: 400,
      durableObservation: true,
      reconcileGraceMs: 400,
      recoveryTimeoutMs: 100
    }),
    (error) => {
      assert.equal(error?.message, 'response_reconcile_timeout');
      assert.equal(error?.data?.recovery?.status, 'unavailable');
      return true;
    }
  );
});

test('chatgpt-controller: hard reconciliation deadline bounds a hung response evaluation', async () => {
  let sent = false;
  let terminationCalls = 0;
  let settleHungEvaluation = null;
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes("already_generating")) return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      if (js.includes('return { count: nodes.length')) return { count: 0, lastText: '', pageText: '' };
      if (js.includes('promptLen')) return { stopVisible: false, sendDisabled: true, promptLen: 0 };
      if (js.includes('publishedCaptureWindow')) {
        return {
          captureWindow: {
            status: 'partial',
            reason: 'conversation_capture_timeout',
            rawTurns: [],
            evidence: {
              topBoundary: false,
              bottomBoundary: false,
              orderedWindowStitching: true,
              scrollPasses: 0,
              windowCount: 1,
              messageCount: 0,
              providerIdCount: 0,
              byteCount: 0
            }
          },
          artifactInventory: { status: 'partial', reason: 'conversation_capture_timeout', items: [] }
        };
      }
      if (js.includes('fallbackMainText') && js.includes('imageCandidateCount')) {
        return await new Promise((resolve) => { settleHungEvaluation = resolve; });
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async terminateEvaluation() {
      terminationCalls += 1;
      settleHungEvaluation?.(null);
      return true;
    },
    async getUrl() { return sent ? 'https://chatgpt.com/c/hung-response' : 'https://chatgpt.com/'; },
    async sendKey() {},
    async insertText() {},
    async moveMouse() {},
    async mouseDown(x) { if (x > 300) sent = true; },
    async mouseUp() {},
    async setFileInputFiles() {}
  };
  const controller = new ChatGPTController({ page, selectors: {
    promptTextarea: '#prompt-textarea',
    sendButton: 'button[data-testid="send-button"]',
    stopButton: 'button[data-testid="stop-button"]',
    assistantMessage: '[data-message-author-role="assistant"]'
  } });

  const startedAt = Date.now();
  await assert.rejects(
    controller.query({
      prompt: 'agentify',
      timeoutMs: 30,
      durableObservation: true,
      reconcileGraceMs: 30,
      recoveryTimeoutMs: 50
    }),
    (error) => error?.message === 'response_reconcile_timeout'
  );
  assert.equal(Date.now() - startedAt < 1_000, true);
  assert.equal(terminationCalls, 1);
  assert.equal(await controller.runExclusive(async () => 'settled'), 'settled');
});

test('chatgpt-controller: failed evaluation termination cannot make a durable run immortal', async () => {
  let terminationCalls = 0;
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes("already_generating")) return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      if (js.includes('return { count: nodes.length')) return { count: 0, lastText: '', pageText: '', providerMessageId: null };
      if (js.includes('promptLen')) return { stopVisible: false, sendDisabled: true, promptLen: 0 };
      if (js.includes('fallbackMainText') && js.includes('imageCandidateCount')) return await new Promise(() => {});
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async terminateEvaluation() { terminationCalls += 1; return false; },
    async getUrl() { return 'https://chatgpt.com/'; },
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
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    },
    responseSettlementTimeoutMs: 20
  });

  const startedAt = Date.now();
  await assert.rejects(
    controller.query({
      prompt: 'agentify',
      timeoutMs: 30,
      durableObservation: true,
      reconcileGraceMs: 30,
      recoveryTimeoutMs: 50
    }),
    (error) => error?.message === 'response_reconcile_timeout'
  );
  assert.equal(Date.now() - startedAt < 1_000, true);
  assert.equal(terminationCalls >= 1, true);
  await assert.rejects(
    controller.runExclusive(async () => 'unsafe'),
    (error) => error?.code === 'tab_busy'
  );
});

test('chatgpt-controller: outer backstop records measured elapsed time', async () => {
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes("already_generating")) return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      if (js.includes('return { count: nodes.length')) return { count: 0, lastText: '', pageText: '', providerMessageId: null };
      if (js.includes('promptLen')) return { stopVisible: false, sendDisabled: true, promptLen: 0 };
      return await new Promise(() => {});
    },
    async terminateEvaluation() { return false; },
    async getUrl() { return 'https://chatgpt.com/'; },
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
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    },
    responseSettlementTimeoutMs: 100
  });

  const startedAt = Date.now();
  let reportedElapsedMs = null;
  await assert.rejects(
    controller.query({
      prompt: 'agentify',
      timeoutMs: 30,
      durableObservation: true,
      reconcileGraceMs: 30,
      recoveryTimeoutMs: 30,
      backstopSlackMs: 10
    }),
    (error) => {
      assert.equal(error?.message, 'response_reconcile_timeout');
      assert.equal(error?.data?.recovery?.reason, 'response_capability_deadline');
      reportedElapsedMs = error?.data?.responseDebug?.elapsedMs;
      return true;
    }
  );
  assert.equal(Date.now() - startedAt < 1_500, true);
  assert.equal(reportedElapsedMs > 95 && reportedElapsedMs < 500, true);
});

test('chatgpt-controller: recovery timeout preserves the inner terminal diagnostics', async () => {
  let sent = false;
  let settleCapture = null;
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes("already_generating")) return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      if (js.includes('return { count: nodes.length')) return { count: 0, lastText: '', pageText: '', providerMessageId: null };
      if (js.includes('promptLen')) return { stopVisible: false, sendDisabled: true, promptLen: 0 };
      if (js.includes('publishedCaptureWindow')) {
        return await new Promise((resolve) => { settleCapture = resolve; });
      }
      if (js.includes('fallbackMainText') && js.includes('imageCandidateCount')) {
        return {
          stop: true,
          stopCount: 1,
          sendEnabled: false,
          sendFound: false,
          txt: '',
          count: 0,
          usedFallback: true,
          hasError: false,
          hasContinue: false,
          hasRegenerate: false,
          isThinking: false,
          pageText: '',
          currentUrl: 'https://chatgpt.com/c/recovery-timeout'
        };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async terminateEvaluation() { settleCapture?.(null); return true; },
    async getUrl() { return sent ? 'https://chatgpt.com/c/recovery-timeout' : 'https://chatgpt.com/'; },
    async sendKey() {},
    async insertText() {},
    async moveMouse() {},
    async mouseDown(x) { if (x > 300) sent = true; },
    async mouseUp() {},
    async setFileInputFiles() {}
  };
  const controller = new ChatGPTController({ page, selectors: {
    promptTextarea: '#prompt-textarea',
    sendButton: 'button[data-testid="send-button"]',
    stopButton: 'button[data-testid="stop-button"]',
    assistantMessage: '[data-message-author-role="assistant"]'
  } });

  await assert.rejects(
    controller.query({
      prompt: 'agentify',
      timeoutMs: 30,
      durableObservation: true,
      reconcileGraceMs: 30,
      recoveryTimeoutMs: 50
    }),
    (error) => {
      assert.equal(error?.message, 'response_reconcile_timeout');
      assert.equal(error?.data?.conversationUrl, 'https://chatgpt.com/c/recovery-timeout');
      assert.equal(error?.data?.responseDebug?.count, 0);
      assert.equal(error?.data?.recovery?.reason, 'response_observation_deadline');
      return true;
    }
  );
});

test('chatgpt-controller: final structured reconciliation recovers a selector-missed assistant turn', async () => {
  const realNow = Date.now;
  let fakeNow = 3_000_000;
  Date.now = () => {
    fakeNow += 250;
    return fakeNow;
  };
  const recoveredText = 'Recovered exact assistant response';
  const rawTurns = [
    { ordinal: 0, providerMessageId: 'old-prompt', role: 'user', text: 'old question' },
    { ordinal: 1, providerMessageId: 'old-answer', role: 'assistant', text: 'old answer' },
    { ordinal: 2, providerMessageId: 'prompt-1', role: 'user', text: 'agentify' },
    { ordinal: 3, providerMessageId: 'answer-1', role: 'assistant', text: recoveredText }
  ];
  const byteCount = rawTurns.reduce((total, turn) =>
    total + Buffer.byteLength(turn.role) + Buffer.byteLength(turn.text) + Buffer.byteLength(turn.providerMessageId), 0);
  let captureCalls = 0;
  const page = {
    async captureNetworkJson({ matchUrl, trigger }) {
      assert.equal(trigger, 'reload');
      assert.equal(matchUrl('https://chatgpt.com/backend-api/conversations/reconcile-recovered'), true);
      return {
        ok: true,
        status: 200,
        body: {
          conversation_id: 'reconcile-recovered',
          messages: [
            {
              id: 'answer-1',
              author: { role: 'assistant' },
              metadata: { model_slug: 'gpt-5-6-pro', requested_model_slug: 'gpt-5-6-pro' }
            }
          ]
        }
      };
    },
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('mode_controls_not_found') && js.includes('clicked_mode_trigger')) {
        return {
          active: true,
          action: 'none',
          reason: 'mode_power_active',
          targetIntent: 'extended-pro',
          activeIntent: 'extended-pro',
          label: 'Pro'
        };
      }
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes("already_generating")) return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      if (js.includes('return { count: nodes.length')) {
        return { count: 1, lastText: 'old answer', pageText: 'old question\nold answer', providerMessageId: 'old-answer' };
      }
      if (js.includes('promptLen')) return { stopVisible: false, sendDisabled: true, promptLen: 0 };
      if (js.includes('publishedCaptureWindow')) {
        captureCalls += 1;
        return {
          captureWindow: {
            status: 'complete',
            rawTurns,
            evidence: {
              topBoundary: true,
              bottomBoundary: true,
              orderedWindowStitching: true,
              scrollPasses: 2,
              windowCount: 4,
              messageCount: 4,
              providerIdCount: 4,
              byteCount
            }
          },
          artifactInventory: { status: 'complete', items: [] }
        };
      }
      if (js.includes('fallbackMainText')) {
        return {
          stop: true,
          stopCount: 1,
          sendEnabled: false,
          sendFound: false,
          txt: '',
          count: 0,
          usedFallback: true,
          hasError: false,
          hasContinue: false,
          hasRegenerate: false,
          isThinking: false,
          pageText: '',
          currentUrl: 'https://chatgpt.com/c/reconcile-recovered'
        };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() { return 'https://chatgpt.com/c/reconcile-recovered'; },
    async sendKey() {},
    async insertText() {},
    async moveMouse() {},
    async mouseDown() {},
    async mouseUp() {},
    async setFileInputFiles() {}
  };
  const controller = new ChatGPTController({
    page,
    vendorId: 'chatgpt',
    selectors: {
      promptTextarea: '#prompt-textarea',
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    }
  });

  try {
    const result = await controller.query({
      prompt: 'agentify',
      timeoutMs: 1_000,
      durableObservation: true,
      reconcileGraceMs: 1_000,
      modeIntent: 'extended-pro'
    });
    assert.equal(result.text, recoveredText);
    assert.equal(result.meta.recoveredBy, 'structured_conversation_capture');
    assert.equal(result.meta.count, 2);
    assert.equal(result.meta.modeUsed, 'extended-pro');
    assert.equal(result.meta.modeVerification, 'observed');
    assert.equal(result.meta.responseModeEvidence.providerMessageId, 'answer-1');
    assert.equal(result.meta.completionEvidence?.source, 'structured-recovery');
    assert.deepEqual(result.recovery, {
      status: 'complete',
      reason: 'structured_conversation_capture',
      assistantCount: 2,
      advanced: true
    });
    assert.equal(captureCalls, 1);
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: a progress-only recovered tail cannot bypass final-output qualification', async () => {
  const realNow = Date.now;
  let fakeNow = 3_000_000;
  Date.now = () => {
    fakeNow += 250;
    return fakeNow;
  };
  // Structured capture advances past the baseline, but the recovered final
  // assistant turn is itself a progress-only label. Recovery must keep the
  // run on its non-success terminal path instead of returning the label as
  // qualified output.
  const rawTurns = [
    { ordinal: 0, providerMessageId: 'old-prompt', role: 'user', text: 'old question' },
    { ordinal: 1, providerMessageId: 'old-answer', role: 'assistant', text: 'old answer' },
    { ordinal: 2, providerMessageId: 'prompt-1', role: 'user', text: 'agentify' },
    { ordinal: 3, providerMessageId: 'answer-1', role: 'assistant', text: 'Pro thinking' }
  ];
  const byteCount = rawTurns.reduce((total, turn) =>
    total + Buffer.byteLength(turn.role) + Buffer.byteLength(turn.text) + Buffer.byteLength(turn.providerMessageId), 0);
  let captureCalls = 0;
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes("already_generating")) return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      if (js.includes('return { count: nodes.length')) {
        return { count: 1, lastText: 'old answer', pageText: 'old question\nold answer', providerMessageId: 'old-answer' };
      }
      if (js.includes('promptLen')) return { stopVisible: false, sendDisabled: true, promptLen: 0 };
      if (js.includes('publishedCaptureWindow')) {
        captureCalls += 1;
        return {
          captureWindow: {
            status: 'complete',
            rawTurns,
            evidence: {
              topBoundary: true,
              bottomBoundary: true,
              orderedWindowStitching: true,
              scrollPasses: 2,
              windowCount: 4,
              messageCount: 4,
              providerIdCount: 4,
              byteCount
            }
          },
          artifactInventory: { status: 'complete', items: [] }
        };
      }
      if (js.includes('fallbackMainText')) {
        return {
          stop: true,
          stopCount: 1,
          sendEnabled: false,
          sendFound: false,
          txt: '',
          count: 0,
          usedFallback: true,
          hasError: false,
          hasContinue: false,
          hasRegenerate: false,
          isThinking: false,
          pageText: '',
          currentUrl: 'https://chatgpt.com/c/reconcile-progress-only'
        };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() { return 'https://chatgpt.com/c/reconcile-progress-only'; },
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
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    }
  });

  try {
    await assert.rejects(
      controller.query({
        prompt: 'agentify',
        timeoutMs: 1_000,
        durableObservation: true,
        reconcileGraceMs: 1_000
      }),
      (error) => {
        assert.equal(error?.message, 'response_reconcile_timeout');
        assert.deepEqual(error?.data?.recovery, {
          status: 'complete',
          reason: 'final_assistant_progress_only',
          assistantCount: 2,
          advanced: true
        });
        return true;
      }
    );
    assert.equal(captureCalls, 1);
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: final reconciliation rejects a baseline-only virtualized conversation', async () => {
  const realNow = Date.now;
  let fakeNow = 3_500_000;
  Date.now = () => {
    fakeNow += 100;
    return fakeNow;
  };
  const rawTurns = [
    { ordinal: 0, providerMessageId: 'old-prompt', role: 'user', text: 'old question' },
    { ordinal: 1, providerMessageId: 'old-answer', role: 'assistant', text: 'old answer' }
  ];
  const byteCount = rawTurns.reduce((total, turn) =>
    total + Buffer.byteLength(turn.role) + Buffer.byteLength(turn.text) + Buffer.byteLength(turn.providerMessageId), 0);
  const completeCapture = {
    captureWindow: {
      status: 'complete',
      rawTurns,
      evidence: {
        topBoundary: true,
        bottomBoundary: true,
        orderedWindowStitching: true,
        scrollPasses: 2,
        windowCount: 2,
        messageCount: 2,
        providerIdCount: 2,
        byteCount
      }
    },
    artifactInventory: { status: 'complete', items: [] }
  };
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('publishedCaptureWindow')) return completeCapture;
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes("already_generating")) return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      if (js.includes('return { count: nodes.length')) {
        return { count: 1, lastText: 'old answer', pageText: 'old question\nold answer', providerMessageId: 'old-answer' };
      }
      if (js.includes('promptLen')) return { stopVisible: false, sendDisabled: true, promptLen: 0 };
      if (js.includes('fallbackMainText')) {
        return {
          stop: true,
          stopCount: 1,
          sendEnabled: false,
          sendFound: false,
          txt: '',
          count: 0,
          usedFallback: true,
          hasError: false,
          hasContinue: false,
          hasRegenerate: false,
          isThinking: false,
          pageText: '',
          currentUrl: 'https://chatgpt.com/c/baseline-only'
        };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() { return 'https://chatgpt.com/c/baseline-only'; },
    async sendKey() {},
    async insertText() {},
    async moveMouse() {},
    async mouseDown() {},
    async mouseUp() {},
    async setFileInputFiles() {}
  };
  const controller = new ChatGPTController({ page, selectors: {
    promptTextarea: '#prompt-textarea',
    sendButton: 'button[data-testid="send-button"]',
    stopButton: 'button[data-testid="stop-button"]',
    assistantMessage: '[data-message-author-role="assistant"]'
  } });

  try {
    await assert.rejects(
      controller.query({
        prompt: 'new question',
        timeoutMs: 1_000,
        durableObservation: true,
        reconcileGraceMs: 1_000
      }),
      (error) => {
        assert.equal(error?.message, 'response_reconcile_timeout');
        assert.equal(error?.data?.recovery?.advanced, false);
        return true;
      }
    );
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: query emits conversationUrl progress when a new thread URL appears', async () => {
  const progress = [];
  let waitForAssistantChecks = 0;
  const realNow = Date.now;
  let fakeNow = 2_000_000;
  Date.now = () => {
    fakeNow += 500;
    return fakeNow;
  };

  try {
    const page = {
      async navigate() {},
      async evaluate(js) {
        if (js.includes('const hasTurnstile')) return readyState();
        if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
        if (js.includes("already_generating")) {
          return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
        }
        if (js.includes('return { count: nodes.length')) {
          return { count: 0, lastText: '', pageText: '' };
        }
        if (js.includes('promptLen')) {
          return { stopVisible: false, sendDisabled: true, promptLen: 0 };
        }
        if (js.includes('fallbackMainText')) {
          waitForAssistantChecks += 1;
          if (waitForAssistantChecks === 1) {
            return {
              stop: true,
              sendEnabled: false,
              sendFound: true,
              txt: 'Thinking',
              count: 1,
              usedFallback: false,
              hasError: false,
              hasContinue: false,
              hasRegenerate: false,
              isThinking: false,
              pageText: 'Thinking',
              currentUrl: 'https://chatgpt.com/g/g-p-test/c/new-thread'
            };
          }
          return {
            stop: false,
            sendEnabled: true,
            sendFound: true,
            txt: 'Final answer',
            count: 1,
            usedFallback: false,
            hasError: false,
            hasContinue: false,
            hasRegenerate: false,
            isThinking: false,
            pageText: 'Final answer',
            currentUrl: 'https://chatgpt.com/g/g-p-test/c/new-thread'
          };
        }
        if (js.includes('const codes = Array.from')) {
          return { codeBlocks: [] };
        }
        throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
      },
      async getUrl() {
        return 'https://chatgpt.com/g/g-p-test/c/new-thread';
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
        sendButton: 'button[data-testid="send-button"]',
        stopButton: 'button[data-testid="stop-button"]',
        assistantMessage: '[data-message-author-role="assistant"]'
      }
    });

    const result = await controller.query({
      prompt: 'agentify',
      timeoutMs: 20_000,
      onProgress: async (patch) => {
        progress.push(patch);
      }
    });

    assert.equal(result.text, 'Final answer');
    assert.equal(waitForAssistantChecks >= 2, true);
    assert.equal(
      progress.some((patch) => patch?.conversationUrl === 'https://chatgpt.com/g/g-p-test/c/new-thread'),
      true
    );
  } finally {
    Date.now = realNow;
  }
});

function stopControlNode(testId, label = '') {
  const attrs = { 'data-testid': testId, 'aria-label': label };
  return { attrs, getAttribute: (name) => attrs[name] ?? null };
}

test('chatgpt-controller: a stop control counts as the reply\'s own only when the send did not find it', () => {
  const window = {};
  const run = (js, stopNodes, context = { window }) => vm.runInNewContext(js, { ...context, stopNodes });
  const stale = stopControlNode('', 'Cancel');
  run(recordPreSendStopControlsScript('send-1'), [stale]);

  // The control seen before the send stays on screen: not the reply's.
  assert.equal(run(freshStopCountScript('send-1'), [stale]), 0);
  // It leaves and the reply's stop control appears: one count, but a new element.
  const replyStop = stopControlNode('stop-button', 'Stop streaming');
  assert.equal(run(freshStopCountScript('send-1'), [replyStop]), 1);
  // The same element is relabelled into the reply's stop control.
  stale.attrs['data-testid'] = 'stop-button';
  assert.equal(run(freshStopCountScript('send-1'), [stale]), 1);
  // No record for this send (another send's record, or a replaced document): every visible control counts.
  assert.equal(run(freshStopCountScript('send-2'), [stopControlNode('x'), stopControlNode('y')]), 2);
  assert.equal(run(freshStopCountScript('send-1'), [replyStop], { window: {} }), 1);
  assert.equal(run(freshStopCountScript(null), [replyStop]), 1);
});

test('chatgpt-controller: query keeps waiting while the reply\'s stop control replaces one seen before the send', async () => {
  // The project-page behavior described at PRE_SEND_STOP_CONTROLS_KEY: the
  // pre-send control is gone after the route change, and the reply's own stop
  // control brings the count back to one while the answer streams.
  const partial = 'Direct answers\n1. What breaks H1–H4?';
  const final = `${partial}\nEverything after the first answer.`;
  let waitChecks = 0;
  let recordedToken = null;
  let waitToken = null;
  const realNow = Date.now;
  let fakeNow = 3_500_000;
  Date.now = () => {
    fakeNow += 500;
    return fakeNow;
  };

  try {
    const page = {
      async navigate() {},
      async evaluate(js) {
        if (js.includes('const hasTurnstile')) return readyState();
        if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
        if (js.includes('already_generating')) {
          recordedToken = js.match(/__agentifyPreSendStopControls"\] = \{ token: "([^"]+)"/)?.[1] || null;
          return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8, stopCount: 1, preExistingStopVisible: true };
        }
        if (js.includes('return { count: nodes.length')) return { count: 0, lastText: '', pageText: 'Project page' };
        if (js.includes('promptLen')) return { freshStopCount: 1, sendDisabled: false, promptLen: 0 };
        if (js.includes('fallbackMainText')) {
          waitChecks += 1;
          waitToken = js.match(/baseline\.token === "([^"]+)"/)?.[1] || null;
          const streaming = waitChecks <= 4;
          return {
            stop: streaming,
            stopCount: streaming ? 1 : 0,
            freshStopCount: streaming ? 1 : 0,
            sendEnabled: false,
            sendFound: false,
            txt: streaming ? partial : final,
            count: 1,
            usedFallback: false,
            hasError: false,
            hasContinue: false,
            hasRegenerate: false,
            isThinking: false,
            imageCandidateCount: 0,
            pageText: streaming ? partial : final,
            currentUrl: 'https://chatgpt.com/g/g-p-test/c/reply-stop'
          };
        }
        if (js.includes('const codes = Array.from')) return { codeBlocks: [] };
        throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
      },
      async getUrl() {
        return 'https://chatgpt.com/g/g-p-test/c/reply-stop';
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
        sendButton: 'button[data-testid="send-button"]',
        stopButton: 'button[data-testid="stop-button"]',
        assistantMessage: '[data-message-author-role="assistant"]'
      }
    });

    const result = await controller.query({ prompt: 'agentify', timeoutMs: 600_000 });

    assert.equal(result.text, final);
    assert.equal(waitChecks > 4, true);
    assert.equal(typeof recordedToken, 'string');
    assert.equal(waitToken, recordedToken);
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: query does not block completion on a pre-existing stop control', async () => {
  const progress = [];
  let waitForAssistantChecks = 0;
  const realNow = Date.now;
  let fakeNow = 2_500_000;
  Date.now = () => {
    fakeNow += 500;
    return fakeNow;
  };

  try {
    const page = {
      async navigate() {},
      async evaluate(js) {
        if (js.includes('const hasTurnstile')) return readyState();
        if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
        if (js.includes("already_generating")) {
          return {
            ok: true,
            rect: { x: 320, y: 320, w: 30, h: 30 },
            host: 'chatgpt.com',
            promptLen: 8,
            stopCount: 1,
            preExistingStopVisible: true
          };
        }
        if (js.includes('return { count: nodes.length')) {
          return { count: 1, lastText: 'Previous answer', pageText: 'Previous answer' };
        }
        if (js.includes('promptLen')) {
          return { stopVisible: true, stopCount: 1, sendDisabled: false, promptLen: 0 };
        }
        if (js.includes('fallbackMainText')) {
          waitForAssistantChecks += 1;
          return {
            stop: true,
            stopCount: 1,
            freshStopCount: 0,
            sendEnabled: false,
            sendFound: false,
            txt: 'Final answer with enough substance to be the response.',
            count: 2,
            usedFallback: false,
            hasError: false,
            hasContinue: false,
            hasRegenerate: false,
            isThinking: false,
            imageCandidateCount: 0,
            pageText: 'Previous answer\\nFinal answer with enough substance to be the response.',
            currentUrl: 'https://chatgpt.com/g/g-p-test/c/preexisting-stop'
          };
        }
        if (js.includes('const codes = Array.from')) {
          return { codeBlocks: [] };
        }
        throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
      },
      async getUrl() {
        return 'https://chatgpt.com/g/g-p-test/c/preexisting-stop';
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
        sendButton: 'button[data-testid="send-button"]',
        stopButton: 'button[data-testid="stop-button"]',
        assistantMessage: '[data-message-author-role="assistant"]'
      }
    });

    const result = await controller.query({
      prompt: 'agentify',
      timeoutMs: 20_000,
      onProgress: async (patch) => {
        progress.push(patch);
      }
    });

    assert.equal(result.text, 'Final answer with enough substance to be the response.');
    assert.equal(waitForAssistantChecks >= 2, true);
    assert.equal(
      progress.some((patch) =>
        patch?.responseDebug?.rawStop === true &&
        patch.responseDebug.stop === false &&
        patch.responseDebug.baselineStopCount === 1
      ),
      true
    );
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: query applies the requested mode intent before sending', async () => {
  const progress = [];
  const pointerEvents = [];
  const events = [];
  let modeChecks = 0;

  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('mode_controls_not_found') && js.includes('clicked_mode_trigger') && js.includes('clicked_mode_option')) {
        modeChecks += 1;
        if (modeChecks === 1) {
          return {
            active: false,
            action: 'pointer_trigger',
            reason: 'clicked_mode_trigger',
            targetIntent: 'extended-pro',
            activeIntent: 'thinking',
            label: 'Thinking',
            rect: { x: 40, y: 40, w: 100, h: 28 },
            menuOpen: false
          };
        }
        if (modeChecks === 2) {
          return {
            active: false,
            action: 'pointer_option',
            reason: 'clicked_mode_option',
            targetIntent: 'extended-pro',
            activeIntent: 'thinking',
            label: 'Extended Pro',
            rect: { x: 60, y: 80, w: 120, h: 28 },
            menuOpen: true
          };
        }
        return {
          active: true,
          action: 'none',
          reason: 'mode_already_active',
          targetIntent: 'extended-pro',
          activeIntent: 'extended-pro',
          label: 'Extended Pro'
        };
      }
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes("already_generating")) {
        return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      }
      if (js.includes('return { count: nodes.length')) {
        return { count: 0, lastText: '', pageText: '' };
      }
      if (js.includes('promptLen')) {
        return { stopVisible: false, sendDisabled: true, promptLen: 0 };
      }
      if (js.includes('fallbackMainText')) {
        return {
          stop: false,
          sendEnabled: true,
          sendFound: true,
          txt: 'Final answer',
          count: 1,
          usedFallback: false,
          hasError: false,
          hasContinue: false,
          hasRegenerate: false,
          isThinking: false,
          pageText: 'Final answer'
        };
      }
      if (js.includes('const codes = Array.from')) {
        return { codeBlocks: [] };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() {
      return 'https://chatgpt.com/g/g-p-test/c/mode-thread';
    },
    async sendKey() {},
    async insertText() {},
    async moveMouse(x, y) {
      pointerEvents.push(`move:${x},${y}`);
    },
    async mouseDown(x, y) {
      pointerEvents.push(`down:${x},${y}`);
      events.push(x > 300 ? 'mouseDown:send' : 'mouseDown:mode');
    },
    async mouseUp(x, y) {
      pointerEvents.push(`up:${x},${y}`);
    },
    async setFileInputFiles() {}
  };

  const controller = new ChatGPTController({
    page,
    selectors: {
      promptTextarea: '#prompt-textarea',
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]',
      chatModeButton: '[data-testid="mode-trigger"]',
      chatModeMenu: '[role="menu"]',
      chatModeOption: '[role="menuitem"]',
      chatModeActive: '[aria-pressed="true"]'
    }
  });

  const result = await controller.query({
    prompt: 'agentify',
    timeoutMs: 20_000,
    modeIntent: 'extended-pro',
    onProgress: async (patch) => {
      progress.push(patch);
      if (patch?.phase) events.push(`progress:${patch.phase}`);
    }
  });

  assert.equal(result.text, 'Final answer');
  assert.equal(modeChecks >= 3, true);
  assert.equal(pointerEvents.filter((item) => item.startsWith('down:')).length, 4);
  assert.equal(progress.some((patch) => patch?.phase === 'activating_mode_intent' && patch?.modeIntent === 'extended-pro'), true);
  const provenancePatch = progress.find((patch) => patch?.phase === 'mode_intent_confirmed');
  assert.equal(provenancePatch?.modeIntent, 'extended-pro');
  assert.equal(provenancePatch?.modeIntentProvenance?.confirmed, true);
  assert.equal(provenancePatch?.modeIntentProvenance?.clicked, true);
  assert.equal(provenancePatch?.modeIntentProvenance?.stage, 'before_send');
  assert.equal(provenancePatch?.modeIntentProvenance?.attempts?.length, 2);
  assert.equal(
    events.indexOf('progress:mode_intent_confirmed') > -1 &&
      events.indexOf('progress:mode_intent_confirmed') < events.indexOf('progress:sending_prompt') &&
      events.indexOf('progress:mode_intent_confirmed') < events.indexOf('mouseDown:send'),
    true
  );
});

test('chatgpt-controller: query selects Pro through the compact power picker', async () => {
  const realNow = Date.now;
  let fakeNow = 5_500_000;
  Date.now = () => {
    fakeNow += 1_000;
    return fakeNow;
  };

  const progress = [];
  const pointerEvents = [];
  let pickerPhase = 'closed';

  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('mode_controls_not_found') && js.includes('clicked_mode_trigger') && js.includes('clicked_mode_option')) {
        if (pickerPhase === 'closed') {
          return {
            active: false,
            action: 'pointer_trigger',
            reason: 'clicked_mode_trigger',
            targetIntent: 'extended-pro',
            activeIntent: 'instant',
            label: 'Instant',
            rect: { x: 40, y: 40, w: 100, h: 28 },
            signature: '40:40:100:28:instant',
            menuOpen: false
          };
        }
        if (pickerPhase === 'instant') {
          return {
            active: false,
            action: 'pointer_power',
            reason: 'clicked_mode_power',
            targetIntent: 'extended-pro',
            activeIntent: 'instant',
            label: 'Instant',
            rect: { x: 174, y: 74, w: 12, h: 12 },
            menuOpen: true,
            powerIndex: 0,
            targetPowerIndex: 4
          };
        }
        return {
          active: true,
          action: 'none',
          reason: 'mode_power_active',
          targetIntent: 'extended-pro',
          activeIntent: 'extended-pro',
          label: 'Pro',
          menuOpen: true,
          powerIndex: 4
        };
      }
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes("already_generating")) {
        return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      }
      if (js.includes('return { count: nodes.length')) return { count: 0, lastText: '', pageText: '' };
      if (js.includes('promptLen')) return { stopVisible: false, sendDisabled: true, promptLen: 0 };
      if (js.includes('fallbackMainText')) {
        return {
          stop: false,
          sendEnabled: true,
          sendFound: true,
          txt: 'Final answer',
          count: 1,
          usedFallback: false,
          hasError: false,
          hasContinue: false,
          isThinking: false,
          pageText: 'Final answer\nPro\nChatGPT can make mistakes. Check important info.'
        };
      }
      if (js.includes('const codes = Array.from')) return { codeBlocks: [] };
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() {
      return 'https://chatgpt.com/g/g-p-test/c/power-picker-thread';
    },
    async sendKey() {},
    async insertText() {},
    async moveMouse(x, y) {
      pointerEvents.push(`move:${x},${y}`);
    },
    async mouseDown(x, y) {
      pointerEvents.push(`down:${x},${y}`);
      if (pickerPhase === 'closed' && x < 150) pickerPhase = 'instant';
      else if (pickerPhase === 'instant' && x >= 150 && x < 300) pickerPhase = 'pro';
    },
    async mouseUp(x, y) {
      pointerEvents.push(`up:${x},${y}`);
    },
    async setFileInputFiles() {}
  };

  const controller = new ChatGPTController({
    page,
    selectors: {
      promptTextarea: '#prompt-textarea',
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]',
      chatModeButton: '[data-testid="model-switcher-dropdown-button"]',
      chatModeMenu: '[role="menu"]',
      chatModeOption: '[role="menuitem"]'
    }
  });

  try {
    const result = await controller.query({
      prompt: 'agentify',
      timeoutMs: 20_000,
      modeIntent: 'extended-pro',
      onProgress: async (patch) => progress.push(patch)
    });

    assert.equal(result.text, 'Final answer');
    assert.equal(pickerPhase, 'pro');
    assert.equal(pointerEvents.some((item) => item === 'down:180,80'), true);
    const provenancePatch = progress.find((patch) => patch?.phase === 'mode_intent_confirmed');
    assert.equal(provenancePatch?.modeIntentProvenance?.activeIntent, 'extended-pro');
    assert.deepEqual(
      provenancePatch?.modeIntentProvenance?.attempts?.map((item) => item.action),
      ['pointer_trigger', 'pointer_power']
    );
  } finally {
    Date.now = realNow;
  }
});

function freshTabPowerPage({
  escapeRoute,
  targetIntent = 'extended-pro',
  startIntent = 'instant',
  startLabel = 'Instant',
  startIndex = 0,
  targetLabel = 'Pro',
  targetIndex = 4
}) {
  // Fresh tab: trigger opens the menu, the power slider sits on Instant
  // (index 0) and only the chosen escape route moves it to Pro.
  const progress = [];
  const pointerEvents = [];
  const keys = [];
  let pickerPhase = 'closed';
  let dragArmed = false;
  let menuShowsOptions = false;
  const powerSnap = () => ({
    active: false,
    action: 'pointer_power',
    reason: 'clicked_mode_power',
    targetIntent,
    activeIntent: startIntent,
    label: startLabel,
    rect: { x: 174, y: 74, w: 12, h: 12 },
    thumbRect: { x: 90, y: 74, w: 12, h: 12 },
    trackRect: { x: 60, y: 74, w: 240, h: 12 },
    menuOpen: true,
    powerIndex: startIndex,
    powerMin: 0,
    powerMax: 4,
    targetPowerIndex: targetIndex
  });
  const optionSnap = {
    active: false,
    action: 'pointer_option',
    reason: 'clicked_mode_option',
    targetIntent,
    activeIntent: null,
    label: targetLabel,
    rect: { x: 200, y: 140, w: 120, h: 32 },
    menuOpen: true
  };
  const activeSnap = {
    active: true,
    action: 'none',
    reason: 'mode_power_active',
    targetIntent,
    activeIntent: targetIntent,
    label: targetLabel,
    evidenceKind: 'supported_power_slider',
    menuOpen: true,
    powerIndex: targetIndex
  };
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('mode_controls_not_found') && js.includes('clicked_mode_trigger') && js.includes('clicked_mode_option')) {
        if (pickerPhase === 'closed') {
          return {
            active: false,
            action: 'pointer_trigger',
            reason: 'clicked_mode_trigger',
            targetIntent,
            activeIntent: startIntent,
            label: startLabel,
            rect: { x: 40, y: 40, w: 100, h: 28 },
            signature: '40:40:100:28:instant',
            menuOpen: false
          };
        }
        if (pickerPhase === 'instant') {
          if (escapeRoute === 'options' && js.includes('powerPathDismissed = true')) {
            menuShowsOptions = true;
            return optionSnap;
          }
          return powerSnap();
        }
        return activeSnap;
      }
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes("already_generating")) {
        return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      }
      if (js.includes('return { count: nodes.length')) return { count: 0, lastText: '', pageText: '' };
      if (js.includes('promptLen')) return { stopVisible: false, sendDisabled: true, promptLen: 0 };
      if (js.includes('fallbackMainText')) {
        return {
          stop: false,
          sendEnabled: true,
          sendFound: true,
          txt: 'Final answer',
          count: 1,
          usedFallback: false,
          hasError: false,
          hasContinue: false,
          isThinking: false,
          pageText: `Final answer\n${targetLabel}\nChatGPT can make mistakes. Check important info.`
        };
      }
      if (js.includes('const codes = Array.from')) return { codeBlocks: [] };
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() { return 'https://chatgpt.com/c/fresh-tab-power'; },
    async sendKey(key) { keys.push(key); },
    async insertText() {},
    async moveMouse(x, y) { pointerEvents.push(`move:${x},${y}`); },
    async mouseDown(x, y) {
      pointerEvents.push(`down:${x},${y}`);
      if (pickerPhase === 'closed' && x < 150) pickerPhase = 'instant';
      else if (pickerPhase === 'instant' && x < 150 && !menuShowsOptions) dragArmed = true;
      else if (menuShowsOptions && x >= 150) pickerPhase = 'pro';
    },
    async mouseUp(x, y) {
      pointerEvents.push(`up:${x},${y}`);
      if (pickerPhase === 'instant' && dragArmed && x >= 150) {
        if (escapeRoute === 'drag') pickerPhase = 'pro';
        dragArmed = false;
      }
    },
    async setFileInputFiles() {}
  };
  return {
    page,
    progress,
    pointerEvents,
    keys,
    setPickerPhase(phase) { pickerPhase = phase; },
    setSendKeyHandler(handler) { page.sendKey = handler; }
  };
}

test('chatgpt-controller: a fresh-tab power slider that ignores track clicks is dragged to Pro', async () => {
  const realNow = Date.now;
  let fakeNow = 6_100_000;
  Date.now = () => {
    fakeNow += 1_000;
    return fakeNow;
  };
  const harness = freshTabPowerPage({ escapeRoute: 'drag' });
  const controller = new ChatGPTController({
    page: harness.page,
    selectors: {
      promptTextarea: '#prompt-textarea',
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    }
  });

  try {
    const result = await controller.query({
      prompt: 'agentify',
      timeoutMs: 60_000,
      modeIntent: 'extended-pro',
      onProgress: (patch) => harness.progress.push(patch)
    });
    assert.equal(result.text, 'Final answer');
    // Rung 1 clicked the track target (180,80) and it did not move; rung 2
    // pressed the thumb (96,80) and released at the target.
    assert.equal(harness.pointerEvents.some((item) => item === 'down:180,80'), true);
    assert.equal(harness.pointerEvents.some((item) => item === 'down:96,80'), true);
    assert.equal(harness.pointerEvents.some((item) => item === 'up:180,80'), true);
    const provenancePatch = harness.progress.find((patch) => patch?.phase === 'mode_intent_confirmed');
    assert.equal(provenancePatch?.modeIntentProvenance?.activeIntent, 'extended-pro');
    assert.deepEqual(
      provenancePatch?.modeIntentProvenance?.attempts?.map((item) => item.action),
      ['pointer_trigger', 'pointer_power', 'pointer_power']
    );
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: a power slider immune to pointer input is set by keyboard', async () => {
  const realNow = Date.now;
  let fakeNow = 6_350_000;
  Date.now = () => {
    fakeNow += 1_000;
    return fakeNow;
  };
  const harness = freshTabPowerPage({ escapeRoute: 'keyboard' });
  harness.setPickerPhase('instant');
  // ChatGPT's current slider (live 2026-12-13) moves one level per arrow key
  // and ignores End.
  let rights = 0;
  harness.setSendKeyHandler(async (key) => {
    harness.keys.push(key);
    if (key === 'ArrowRight') rights += 1;
    if (rights === 4) harness.setPickerPhase('pro');
  });
  const controller = new ChatGPTController({
    page: harness.page,
    selectors: {
      promptTextarea: '#prompt-textarea',
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    }
  });

  try {
    const result = await controller.query({
      prompt: 'agentify',
      timeoutMs: 60_000,
      modeIntent: 'extended-pro',
      onProgress: (patch) => harness.progress.push(patch)
    });
    assert.equal(result.text, 'Final answer');
    assert.deepEqual(
      harness.keys.filter((key) => /^Arrow|^Home$|^End$/.test(key)),
      ['ArrowRight', 'ArrowRight', 'ArrowRight', 'ArrowRight']
    );
    const provenancePatch = harness.progress.find((patch) => patch?.phase === 'mode_intent_confirmed');
    assert.deepEqual(
      provenancePatch?.modeIntentProvenance?.attempts?.map((item) => item.action),
      ['pointer_power', 'pointer_power', 'pointer_power']
    );
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: a power slider at Pro is moved down to Medium by keyboard', async () => {
  // Live 2026-09-26: an image request needing Thinking found the slider on
  // Pro; the keyboard step only ever pressed keys toward the right.
  const realNow = Date.now;
  let fakeNow = 6_375_000;
  Date.now = () => {
    fakeNow += 1_000;
    return fakeNow;
  };
  const harness = freshTabPowerPage({
    escapeRoute: 'keyboard',
    targetIntent: 'thinking',
    startIntent: 'extended-pro',
    startLabel: 'Pro',
    startIndex: 4,
    targetLabel: 'Medium',
    targetIndex: 1
  });
  harness.setPickerPhase('instant');
  let lefts = 0;
  harness.setSendKeyHandler(async (key) => {
    harness.keys.push(key);
    if (key === 'ArrowLeft') lefts += 1;
    if (lefts === 3) harness.setPickerPhase('pro');
  });
  const controller = new ChatGPTController({
    page: harness.page,
    selectors: {
      promptTextarea: '#prompt-textarea',
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    }
  });

  try {
    const result = await controller.query({ prompt: 'agentify', timeoutMs: 60_000, modeIntent: 'thinking' });
    assert.equal(result.text, 'Final answer');
    assert.deepEqual(harness.keys.filter((key) => /^Arrow|^Home$|^End$/.test(key)), ['ArrowLeft', 'ArrowLeft', 'ArrowLeft']);
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: an unmovable power slider falls back to the menu option', async () => {
  const realNow = Date.now;
  let fakeNow = 6_600_000;
  Date.now = () => {
    fakeNow += 1_000;
    return fakeNow;
  };
  const harness = freshTabPowerPage({ escapeRoute: 'options' });
  harness.setPickerPhase('instant');
  const controller = new ChatGPTController({
    page: harness.page,
    selectors: {
      promptTextarea: '#prompt-textarea',
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    }
  });

  try {
    const result = await controller.query({
      prompt: 'agentify',
      timeoutMs: 90_000,
      modeIntent: 'extended-pro',
      onProgress: (patch) => harness.progress.push(patch)
    });
    assert.equal(result.text, 'Final answer');
    // After the dismiss, the option row was clicked and the menu dismissed.
    assert.equal(harness.pointerEvents.some((item) => item === 'down:260,156'), true);
    assert.equal(harness.keys.includes('Escape'), true);
    const provenancePatch = harness.progress.find((patch) => patch?.phase === 'mode_intent_confirmed');
    assert.deepEqual(
      provenancePatch?.modeIntentProvenance?.attempts?.map((item) => item.action),
      ['pointer_power', 'pointer_power', 'pointer_power', 'pointer_option']
    );
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: a slider that will not move fails as the slider, not as the last menu click', async () => {
  // Live 2026-12-13: after the power path gave up, the current menu offered
  // no Pro option row, the fallback clicked the composer trigger until the
  // window ended, and the error named clicked_mode_trigger.
  const realNow = Date.now;
  let fakeNow = 6_700_000;
  Date.now = () => {
    fakeNow += 1_000;
    return fakeNow;
  };
  const harness = freshTabPowerPage({ escapeRoute: 'none' });
  harness.setPickerPhase('instant');
  const originalEvaluate = harness.page.evaluate;
  harness.page.evaluate = async (js) => {
    if (js.includes('mode_controls_not_found') && js.includes('powerPathDismissed = true')) {
      return {
        active: false,
        action: 'pointer_trigger',
        reason: 'clicked_mode_trigger',
        targetIntent: 'extended-pro',
        activeIntent: 'thinking',
        label: 'select chatgpt model thinking effort',
        rect: { x: 40, y: 40, w: 100, h: 28 },
        signature: '40:40:100:28:effort',
        menuOpen: true
      };
    }
    return await originalEvaluate(js);
  };
  const controller = new ChatGPTController({
    page: harness.page,
    selectors: {
      promptTextarea: '#prompt-textarea',
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    }
  });
  try {
    await assert.rejects(
      controller.query({ prompt: 'agentify', timeoutMs: 60_000, modeIntent: 'extended-pro' }),
      (error) => {
        assert.equal(error?.data?.reason, 'mode_power_click_ineffective');
        return true;
      }
    );
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: already-selected supported Pro slider confirms without a trigger candidate', async () => {
  const realNow = Date.now;
  let fakeNow = 5_750_000;
  Date.now = () => {
    fakeNow += 1_000;
    return fakeNow;
  };
  const progress = [];
  const pointerDown = [];
  let modeChecks = 0;
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('mode_controls_not_found') && js.includes('clicked_mode_trigger') && js.includes('clicked_mode_option')) {
        modeChecks += 1;
        return {
          active: true,
          action: 'none',
          reason: 'mode_power_active',
          targetIntent: 'extended-pro',
          activeIntent: 'extended-pro',
          label: 'Pro',
          evidenceKind: 'supported_power_slider',
          menuOpen: true,
          powerMin: 0,
          powerMax: 4,
          powerIndex: 4,
          targetPowerIndex: 4
        };
      }
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes("already_generating")) return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      if (js.includes('return { count: nodes.length')) return { count: 0, lastText: '', pageText: '' };
      if (js.includes('promptLen')) return { stopVisible: false, sendDisabled: true, promptLen: 0 };
      if (js.includes('fallbackMainText')) {
        return {
          stop: false,
          sendEnabled: true,
          sendFound: true,
          txt: 'Confirmed without a second slider click',
          count: 1,
          usedFallback: false,
          hasError: false,
          hasContinue: false,
          hasRegenerate: false,
          isThinking: false,
          pageText: 'Confirmed without a second slider click\nPro\nChatGPT can make mistakes. Check important info.'
        };
      }
      if (js.includes('const codes = Array.from')) return { codeBlocks: [] };
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() { return 'https://chatgpt.com/c/already-pro'; },
    async sendKey() {},
    async insertText() {},
    async moveMouse() {},
    async mouseDown(x, y) { pointerDown.push({ x, y }); },
    async mouseUp() {},
    async setFileInputFiles() {}
  };
  const controller = new ChatGPTController({
    page,
    selectors: {
      promptTextarea: '#prompt-textarea',
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    }
  });

  try {
    const result = await controller.query({
      prompt: 'agentify',
      timeoutMs: 20_000,
      modeIntent: 'extended-pro',
      onProgress: (patch) => progress.push(patch)
    });
    assert.equal(result.text, 'Confirmed without a second slider click');
  } finally {
    Date.now = realNow;
  }
  assert.equal(modeChecks, 1);
  assert.equal(pointerDown.some((event) => event.y === 74), false);
  assert.equal(pointerDown.some((event) => event.x > 300), true);
  const provenance = progress.find((patch) => patch.phase === 'mode_intent_confirmed')?.modeIntentProvenance;
  assert.equal(provenance?.evidenceKind, 'supported_power_slider');
  assert.equal(provenance?.powerMin, 0);
  assert.equal(provenance?.powerMax, 4);
  assert.equal(provenance?.powerIndex, 4);
  assert.equal(provenance?.targetPowerIndex, 4);
});

test('chatgpt-controller: mode option clicks that never take effect fail fast after dismissing the menu', async () => {
  // Observed on chatgpt.com 2026-09-25: the mode menu (renamed Pro option,
  // usage meter, in-menu slider) stayed open while the option was clicked for
  // the whole 20s timeout, failing as clicked_mode_option. The loop must stop
  // clicking, dismiss the menu once, and name the real failure.
  const realNow = Date.now;
  let fakeNow = 8_250_000;
  Date.now = () => {
    fakeNow += 1_000;
    return fakeNow;
  };

  const keysSent = [];
  const pointerDown = [];
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes('mode_controls_not_found') && js.includes('clicked_mode_trigger') && js.includes('clicked_mode_option')) {
        return {
          active: false,
          action: 'pointer_option',
          reason: 'clicked_mode_option',
          targetIntent: 'extended-pro',
          activeIntent: null,
          label: '6 Pro',
          rect: { x: 40, y: 40, w: 200, h: 48 },
          menuOpen: true,
          menuText: '6 Pro Consumes usage limits faster Pro, 5 of 5',
          optionHints: ['6 pro', 'instant', 'thinking']
        };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() {
      return 'https://chatgpt.com/c/menu-never-closes';
    },
    async sendKey(key) {
      keysSent.push(key);
    },
    async insertText() {},
    async moveMouse() {},
    async mouseDown(x, y) {
      pointerDown.push({ x, y });
    },
    async mouseUp() {},
    async setFileInputFiles() {}
  };

  const controller = new ChatGPTController({
    page,
    selectors: {
      promptTextarea: '#prompt-textarea',
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    }
  });

  try {
    await assert.rejects(
      controller.query({ prompt: 'agentify', timeoutMs: 20_000, modeIntent: 'extended-pro' }),
      (error) => {
        assert.equal(error?.message, 'mode_intent_activation_failed');
        assert.equal(error?.data?.reason, 'mode_option_click_ineffective');
        assert.equal(error?.data?.targetIntent, 'extended-pro');
        assert.equal(error?.data?.attempts.length, 2);
        assert.equal(error?.data?.attempts.every((item) => item.action === 'pointer_option'), true);
        return true;
      }
    );
  } finally {
    Date.now = realNow;
  }
  assert.deepEqual(keysSent, ['Escape']);
  assert.equal(pointerDown.length, 2);
});

test('chatgpt-controller: escaping the stuck mode menu lets the closed-menu trigger confirm', async () => {
  const realNow = Date.now;
  let fakeNow = 8_500_000;
  Date.now = () => {
    fakeNow += 1_000;
    return fakeNow;
  };

  const progress = [];
  const keysSent = [];
  let modeSnaps = 0;
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('mode_controls_not_found') && js.includes('clicked_mode_trigger') && js.includes('clicked_mode_option')) {
        modeSnaps += 1;
        if (modeSnaps <= 3) {
          return {
            active: false,
            action: 'pointer_option',
            reason: 'clicked_mode_option',
            targetIntent: 'extended-pro',
            activeIntent: null,
            label: '6 Pro',
            rect: { x: 40, y: 40, w: 200, h: 48 },
            menuOpen: true,
            menuText: '6 Pro Consumes usage limits faster Pro, 5 of 5'
          };
        }
        return {
          active: true,
          action: 'none',
          reason: 'mode_visible_trigger_active',
          targetIntent: 'extended-pro',
          activeIntent: 'extended-pro',
          label: '6 Pro'
        };
      }
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes("already_generating")) return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      if (js.includes('return { count: nodes.length')) return { count: 0, lastText: '', pageText: '' };
      if (js.includes('promptLen')) return { stopVisible: false, sendDisabled: true, promptLen: 0 };
      if (js.includes('fallbackMainText')) {
        return {
          stop: false,
          sendEnabled: true,
          sendFound: true,
          txt: 'Final answer',
          count: 1,
          usedFallback: false,
          hasError: false,
          hasContinue: false,
          hasRegenerate: false,
          isThinking: false,
          pageText: 'Final answer\n6 Pro\nChatGPT can make mistakes. Check important info.'
        };
      }
      if (js.includes('const codes = Array.from')) return { codeBlocks: [] };
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() {
      return 'https://chatgpt.com/c/escape-recovers';
    },
    async sendKey(key) {
      keysSent.push(key);
    },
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
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    }
  });

  try {
    const result = await controller.query({
      prompt: 'agentify',
      timeoutMs: 20_000,
      modeIntent: 'extended-pro',
      onProgress: (patch) => progress.push(patch)
    });
    assert.equal(result.text, 'Final answer');
  } finally {
    Date.now = realNow;
  }
  assert.equal(keysSent[0], 'Escape');
  assert.equal(keysSent.filter((key) => key === 'Escape').length, 1);
  const provenancePatch = progress.find((patch) => patch?.phase === 'mode_intent_confirmed');
  assert.equal(provenancePatch?.modeIntentProvenance?.confirmed, true);
  assert.equal(provenancePatch?.modeIntentProvenance?.label, '6 Pro');
  assert.equal(provenancePatch?.modeIntentProvenance?.attempts.length, 2);
});

test('chatgpt-controller: the mode picker browser eval stays parseable', async () => {
  // The mode loop's DOM logic lives in a template string executed in the page;
  // the stubbed-suite tests never parse it, so a syntax error there would reach
  // production unnoticed. Capture the string and parse it.
  const realNow = Date.now;
  let fakeNow = 8_750_000;
  Date.now = () => {
    fakeNow += 5_000;
    return fakeNow;
  };

  let modeEvalJs = null;
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes('mode_controls_not_found') && js.includes('clicked_mode_trigger') && js.includes('clicked_mode_option')) {
        modeEvalJs = js;
        return {
          active: false,
          action: 'none',
          reason: 'mode_controls_not_found',
          targetIntent: 'extended-pro',
          menuOpen: false
        };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() {
      return 'https://chatgpt.com/c/eval-parse-check';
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
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    }
  });

  try {
    await assert.rejects(controller.query({ prompt: 'agentify', timeoutMs: 20_000, modeIntent: 'extended-pro' }));
  } finally {
    Date.now = realNow;
  }
  assert.equal(typeof modeEvalJs, 'string');
  assert.doesNotThrow(() => {
    new Function(modeEvalJs);
  });
  assert.match(modeEvalJs, /modeOptionLooksSelected/);
});

// Two trigger clicks that never open the menu, then no mode control at all, as
// a ChatGPT conversation behaved on 2026-12-14. The failure carries the same
// provenance record a confirmed selection leaves, plus the picker's last state,
// so a failed run keeps at least the evidence a confirmed one does.
test('chatgpt-controller: a failed mode selection keeps its attempts and the picker state', async () => {
  const realNow = Date.now;
  let fakeNow = 9_100_000;
  const script = [
    { signature: 'S1', y: 600 },
    { signature: 'S1', y: 600 },
    { signature: 'S2', y: 604 },
    { signature: 'S2', y: 604 }
  ];
  let served = 0;
  Date.now = () => {
    fakeNow += served > script.length ? 30_000 : 1;
    return fakeNow;
  };
  const composerHints = ['project sidebar options', 'add new project', 'project actions for alpha'];
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes('mode_controls_not_found') && js.includes('clicked_mode_trigger') && js.includes('clicked_mode_option')) {
        const step = script[served];
        served += 1;
        if (step) {
          return {
            active: false,
            action: 'pointer_trigger',
            reason: 'clicked_mode_trigger',
            targetIntent: 'extended-pro',
            label: 'select chatgpt model medium',
            rect: { x: 400, y: step.y, w: 90, h: 32 },
            signature: step.signature,
            menuOpen: false,
            menuText: '',
            optionHints: []
          };
        }
        return {
          active: false,
          action: 'none',
          reason: 'mode_controls_not_found',
          targetIntent: 'extended-pro',
          menuOpen: false,
          menuText: '',
          optionHints: [],
          composerHints
        };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() {
      return 'https://chatgpt.com/c/failed-mode-selection';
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
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    }
  });

  let failure = null;
  try {
    await controller.query({ prompt: 'agentify', timeoutMs: 20_000, modeIntent: 'extended-pro' });
  } catch (error) {
    failure = error;
  } finally {
    Date.now = realNow;
  }
  assert.equal(failure?.message, 'mode_intent_activation_failed');
  assert.equal(failure.data.stage, 'before_send');
  const provenance = failure.data?.modeIntentProvenance;
  assert.equal(provenance?.requestedIntent, 'extended-pro');
  assert.equal(provenance.confirmed, false);
  assert.equal(provenance.reason, 'mode_controls_not_found');
  assert.equal(provenance.stage, 'before_send');
  assert.equal(provenance.clicked, true);
  assert.deepEqual(provenance.attempts.map((item) => item.label), ['select chatgpt model medium', 'select chatgpt model medium']);
  assert.equal(typeof provenance.failedAt, 'string');
  assert.equal('confirmedAt' in provenance, false);
  assert.deepEqual(provenance.lastState, { action: 'none', menuOpen: false, menuText: null, composerHints });
});

const modePickerEvalJsCache = new Map();
async function modePickerEvalJs(modeIntent = 'extended-pro') {
  if (modePickerEvalJsCache.has(modeIntent)) return modePickerEvalJsCache.get(modeIntent);
  const realNow = Date.now;
  let fakeNow = 8_900_000;
  Date.now = () => {
    fakeNow += 10_000;
    return fakeNow;
  };
  let captured = null;
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes('mode_controls_not_found') && js.includes('clicked_mode_trigger') && js.includes('clicked_mode_option')) {
        captured = js;
        return {
          active: false,
          action: 'none',
          reason: 'mode_controls_not_found',
          targetIntent: modeIntent,
          menuOpen: false
        };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() {
      return 'https://chatgpt.com/c/mode-eval-capture';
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
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]',
      chatModeButton: '[data-testid="mode-trigger"]',
      chatModeMenu: '[role="menu"]',
      chatModeOption: '[role="menuitem"]',
      chatModeActive: '[aria-pressed="true"]'
    }
  });
  try {
    await assert.rejects(controller.query({ prompt: 'agentify', timeoutMs: 20_000, modeIntent }));
  } finally {
    Date.now = realNow;
  }
  assert.equal(typeof captured, 'string');
  modePickerEvalJsCache.set(modeIntent, captured);
  return captured;
}

function modePickerPartMatches(node, part) {
  if (!part) return false;
  if (/^[a-zA-Z]+$/.test(part)) return node.tagName.toLowerCase() === part.toLowerCase();
  const attr = /^\[([a-zA-Z-]+)(?:="([^"]*)")?\]$/.exec(part);
  if (!attr) return false;
  const value = node.getAttribute(attr[1]);
  if (value == null) return false;
  return attr[2] === undefined || value === attr[2];
}

function makeModePickerNode({ tag = 'div', text = '', attrs = {}, rect = { x: 0, y: 0, w: 0, h: 0 }, tokens = [], parent = null } = {}) {
  const node = {
    tagName: tag,
    textContent: text,
    innerText: text,
    className: '',
    attrs,
    parent,
    tokens,
    isContentEditable: false,
    disabled: false,
    readOnly: false,
    get localName() { return this.tagName.toLowerCase(); },
    get parentElement() { return this.parent; },
    get type() {
      const type = String(this.attrs.type || '').toLowerCase();
      if (this.tagName === 'button') return ['button', 'reset', 'submit'].includes(type) ? type : 'submit';
      return type || 'text';
    },
    get form() { return this.closest('form'); },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? String(this.attrs[name]) : null;
    },
    getBoundingClientRect() {
      return { x: rect.x, y: rect.y, width: rect.w, height: rect.h };
    },
    matches(part) {
      return modePickerPartMatches(this, String(part).trim());
    },
    closest(selectorList) {
      let current = this;
      while (current) {
        for (const part of String(selectorList).split(',')) {
          if (modePickerPartMatches(current, part.trim())) return current;
        }
        current = current.parent || null;
      }
      return null;
    },
    contains(other) {
      let current = other || null;
      while (current) {
        if (current === this) return true;
        current = current.parent || null;
      }
      return false;
    },
    querySelectorAll(selectorList) {
      const sel = String(selectorList);
      return modePickerNodes.filter((candidate) => {
        let current = candidate;
        let inside = false;
        while (current) {
          if (current === this) {
            inside = true;
            break;
          }
          current = current.parent || null;
        }
        return inside && candidate.tokens.some((token) => sel.includes(token));
      });
    }
  };
  return node;
}

function buildModePickerDom({
  checked = false, slider = false, composerMode = null, surfaceSwitcher = false, composerLabel = null, headerMode = null, headerHidden = false,
  promptRect = { x: 400, y: 800, w: 600, h: 48 }
} = {}) {
  const body = makeModePickerNode({ tag: 'body', rect: { x: 0, y: 0, w: 1280, h: 900 } });
  const prompt = makeModePickerNode({
    tag: 'textarea',
    attrs: composerLabel ? { 'aria-label': composerLabel }
      : composerMode ? { 'aria-label': composerMode === 'work' ? 'Work with ChatGPT' : 'Ask ChatGPT' } : {},
    rect: promptRect,
    tokens: ['#prompt-textarea', 'textarea'],
    parent: body
  });
  // Shaped like the 2026-09-25 surface: a mode popover that shows the Pro
  // option ("6" is the remaining-run badge), a usage meter, and slider help.
  const menu = makeModePickerNode({
    tag: 'div',
    text: '6 Pro\nConsumes usage limits faster\nPro, 5 of 5',
    attrs: { role: 'menu' },
    rect: { x: 380, y: 520, w: 320, h: 300 },
    tokens: ['[role="menu"]'],
    parent: body
  });
  modePickerNodes.push(body, prompt, menu);
  if (headerMode) {
    // Shaped like the 2026-12-14 -> 2026-12-16 sidebar mode button; when the
    // sidebar is collapsed it remains attached in the DOM with a 0x0 rect.
    modePickerNodes.push(makeModePickerNode({
      tag: 'button', text: headerMode,
      attrs: { 'aria-label': `Switch mode, current mode: ${headerMode}`, 'aria-haspopup': 'menu' },
      rect: headerHidden ? { x: 0, y: 0, w: 0, h: 0 } : { x: 10, y: 10, w: 112, h: 32 },
      tokens: ['button[aria-label^="Switch mode, current mode:"]'],
      parent: body
    }));
  }
  if (surfaceSwitcher) {
    const group = makeModePickerNode({
      attrs: { 'aria-label': 'Composer mode' },
      rect: surfaceSwitcher === 'hidden' ? { x: 0, y: 0, w: 0, h: 0 } : { x: 200, y: 20, w: 200, h: 40 },
      tokens: ['[aria-label="Composer mode"]'],
      parent: body
    });
    const chat = makeModePickerNode({
      tag: 'button', text: 'Chat',
      attrs: { 'aria-pressed': composerMode === 'chat' ? 'true' : 'false' },
      rect: { x: 200, y: 20, w: 100, h: 40 },
      tokens: ['button'], parent: group
    });
    const work = makeModePickerNode({
      tag: 'button', text: 'Work',
      attrs: { 'aria-pressed': composerMode === 'work' ? 'true' : 'false' },
      rect: { x: 300, y: 20, w: 100, h: 40 },
      tokens: ['button'], parent: group
    });
    modePickerNodes.push(group, chat, work);
  }
  if (slider && typeof slider === 'object') {
    // Shaped like the 2026-12-14 menu: a Power row around the thumb, pointing
    // with aria-describedby at a status line that names the level.
    const row = makeModePickerNode({
      tag: 'div',
      attrs: { role: 'menuitem', 'aria-label': 'Power', 'aria-describedby': 'power-status power-help' },
      rect: { x: 676, y: 458, w: 256, h: 24 },
      tokens: ['[role="menuitem"][aria-label="Power"]'],
      parent: menu
    });
    // The live row holds no data-model-reasoning-effort-slider wrapper.
    row.querySelector = () => null;
    const thumb = makeModePickerNode({
      tag: 'span',
      attrs: {
        role: 'slider', 'aria-hidden': 'true', 'data-orientation': 'horizontal',
        'aria-valuemin': '0', 'aria-valuemax': String(slider.max), 'aria-valuenow': String(slider.now)
      },
      rect: { x: 690 + (slider.now / slider.max) * 228 - 14, y: 456, w: 28, h: 28 },
      tokens: ['[role="slider"]', '[aria-valuenow]'],
      parent: row
    });
    const help = makeModePickerNode({ tag: 'span', text: 'Use Left and Right arrow keys to adjust power', attrs: { id: 'power-help' }, rect: { x: 667, y: 470, w: 1, h: 1 }, parent: menu });
    modePickerNodes.push(row, thumb, help);
    if (slider.status !== null) {
      modePickerNodes.push(makeModePickerNode({ tag: 'span', text: slider.status, attrs: { id: 'power-status', role: 'status' }, rect: { x: 667, y: 470, w: 1, h: 1 }, parent: menu }));
    }
  } else if (slider) {
    const track = makeModePickerNode({
      tag: 'div',
      attrs: { 'data-orientation': 'horizontal' },
      rect: { x: 390, y: 700, w: 300, h: 20 },
      parent: menu
    });
    const thumb = makeModePickerNode({
      tag: 'div',
      text: 'Pro',
      attrs: {
        role: 'slider',
        'aria-label': 'Power',
        'aria-valuemin': '0',
        'aria-valuemax': '4',
        'aria-valuenow': '4',
        'aria-describedby': 'power-status'
      },
      rect: { x: 600, y: 706, w: 12, h: 24 },
      tokens: ['[role="slider"]', '[aria-valuenow]'],
      parent: track
    });
    const status = makeModePickerNode({ tag: 'span', text: 'Pro, 5 of 5.', attrs: { id: 'power-status' }, rect: { x: 390, y: 700, w: 1, h: 1 }, parent: menu });
    modePickerNodes.push(track, thumb, status);
  } else {
    const row = makeModePickerNode({
      tag: 'div',
      text: '6 Pro',
      attrs: { role: 'menuitemradio', 'aria-checked': checked ? 'true' : 'false' },
      rect: { x: 390, y: 540, w: 300, h: 130 },
      tokens: ['[role="menuitemradio"]', '[aria-checked]', 'div'],
      parent: menu
    });
    const label = makeModePickerNode({
      tag: 'span',
      text: '6 Pro',
      rect: { x: 398, y: 548, w: 64, h: 18 },
      tokens: ['span'],
      parent: row
    });
    modePickerNodes.push(row, label);
  }
  const document = {
    body,
    title: 'ChatGPT',
    readyState: 'complete',
    querySelectorAll(selectorList) {
      const sel = String(selectorList);
      return modePickerNodes.filter((node) => node.tokens.some((token) => sel.includes(token)));
    },
    querySelector(selectorList) {
      return this.querySelectorAll(selectorList)[0] || null;
    },
    getElementById(id) {
      return modePickerNodes.find((node) => node.attrs.id === id) || null;
    }
  };
  return {
    document,
    location: { href: 'https://chatgpt.com/', hostname: 'chatgpt.com' },
    window: { getComputedStyle: () => ({}) }
  };
}

let modePickerNodes = [];

for (const operation of ['query', 'research', 'send']) {
  test(`chatgpt-controller: ${operation} rejects an existing Work conversation before preparing a send`, async () => {
    const harness = freshTabPowerPage({ escapeRoute: 'drag' });
    const originalEvaluate = harness.page.evaluate;
    let insertions = 0;
    let researchActions = 0;
    harness.page.evaluate = async (js) => {
      if (js.includes('const hasTurnstile')) return {
        ...readyState(),
        chatSurface: { active: false, action: 'none', reason: 'chat_surface_required' }
      };
      if (js.includes('clicked_deep_research_option')) researchActions += 1;
      return await originalEvaluate(js);
    };
    harness.page.insertText = async () => { insertions += 1; };
    const controller = new ChatGPTController({ page: harness.page, selectors: {
      promptTextarea: '#prompt-textarea', sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]', assistantMessage: '[data-message-author-role="assistant"]'
    } });
    const request = operation === 'query'
      ? controller.query({ prompt: 'probe', modeIntent: 'none', timeoutMs: 100 })
      : operation === 'research' ? controller.research({ prompt: 'probe', timeoutMs: 100, outDir: os.tmpdir() })
        : controller.send({ text: 'probe', timeoutMs: 100 });
    await assert.rejects(request, (error) => error.message === 'chat_surface_activation_failed');
    assert.equal(insertions, 0);
    assert.equal(researchActions, 0);
    assert.equal(harness.pointerEvents.includes('down:335,335'), false);
  });
}

test('chatgpt-controller: no reasoning intent still switches a new Work page to Chat', async () => {
  modePickerNodes = [];
  const dom = buildModePickerDom({ composerMode: 'work', surfaceSwitcher: true });
  const chat = modePickerNodes.find((node) => node.textContent === 'Chat');
  const work = modePickerNodes.find((node) => node.textContent === 'Work');
  const prompt = modePickerNodes.find((node) => node.tagName === 'textarea');
  const harness = freshTabPowerPage({ escapeRoute: 'drag' });
  const originalEvaluate = harness.page.evaluate;
  const originalMouseDown = harness.page.mouseDown;
  let reasoningEvaluations = 0;
  harness.page.evaluate = async (js) => {
    if (js.includes('const hasTurnstile')) return vm.runInNewContext(js, dom);
    if (js.includes('mode_controls_not_found')) reasoningEvaluations += 1;
    return await originalEvaluate(js);
  };
  harness.page.mouseDown = async (x, y) => {
    await originalMouseDown(x, y);
    if (x === 250 && y === 40) {
      chat.attrs['aria-pressed'] = 'true';
      work.attrs['aria-pressed'] = 'false';
      prompt.attrs['aria-label'] = 'Ask ChatGPT';
    }
  };
  const controller = new ChatGPTController({ page: harness.page, selectors: {
    promptTextarea: '#prompt-textarea', sendButton: 'button[data-testid="send-button"]',
    stopButton: 'button[data-testid="stop-button"]', assistantMessage: '[data-message-author-role="assistant"]'
  } });
  const result = await controller.query({ prompt: 'probe', modeIntent: 'none', timeoutMs: 10_000 });
  assert.equal(result.text, 'Final answer');
  assert.equal(reasoningEvaluations, 0);
  const switchIndex = harness.pointerEvents.indexOf('down:250,40');
  const sendIndex = harness.pointerEvents.indexOf('down:335,335');
  assert.ok(switchIndex >= 0 && sendIndex > switchIndex);
});

test('chatgpt-controller: a surface changed to Work after prompt entry is rejected at the send decision', async () => {
  modePickerNodes = [];
  const dom = buildModePickerDom({ composerMode: 'work' });
  const harness = freshTabPowerPage({ escapeRoute: 'drag' });
  const originalEvaluate = harness.page.evaluate;
  let insertions = 0;
  harness.page.evaluate = async (js) => {
    if (js.includes('already_generating')) return vm.runInNewContext(js, dom);
    return await originalEvaluate(js);
  };
  harness.page.insertText = async () => { insertions += 1; };
  const controller = new ChatGPTController({ page: harness.page, selectors: {
    promptTextarea: '#prompt-textarea', sendButton: 'button[data-testid="send-button"]',
    stopButton: 'button[data-testid="stop-button"]', assistantMessage: '[data-message-author-role="assistant"]'
  } });
  await assert.rejects(controller.send({ text: 'probe', timeoutMs: 100 }),
    (error) => error.message === 'chat_surface_activation_failed');
  assert.ok(insertions > 0);
  assert.equal(harness.pointerEvents.includes('down:335,335'), false);
});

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

async function surfaceSnapshot(options) {
  modePickerNodes = [];
  const dom = buildModePickerDom(options);
  const controller = new ChatGPTController({
    page: { evaluate: async (js) => vm.runInNewContext(js, dom) },
    selectors: { promptTextarea: '#prompt-textarea', sendButton: 'button[data-testid="send-button"]' }
  });
  return (await controller.detectChallenge()).chatSurface;
}

for (const changedAt of ['choose_action', 'click_button', 'click_result', 'keypress', 'pointer_move', 'pointer_down']) {
  test(`chatgpt-controller: a surface changed at ${changedAt} blocks all subsequent submission attempts`, async () => {
    const realNow = Date.now;
    let fakeNow = 12_000_000;
    Date.now = () => { fakeNow += 1_000; return fakeNow; };
    modePickerNodes = [];
    const dom = buildModePickerDom({ composerMode: 'chat', surfaceSwitcher: true });
    const prompt = modePickerNodes.find((node) => node.tagName === 'textarea');
    const chat = modePickerNodes.find((node) => node.textContent === 'Chat');
    const work = modePickerNodes.find((node) => node.textContent === 'Work');
    const form = makeModePickerNode({ tag: 'form', rect: { x: 390, y: 790, w: 700, h: 70 }, parent: dom.document.body });
    prompt.parent = form;
    const button = makeModePickerNode({
      tag: 'button', text: 'Send', attrs: { 'data-testid': 'send-button', type: 'submit' },
      tokens: ['button[data-testid="send-button"]', 'button'],
      rect: { x: 1000, y: 800, w: 40, h: 40 }, parent: form
    });
    modePickerNodes.push(form, button);
    const writes = [];
    const record = () => writes.push({ composer: prompt.attrs['aria-label'], chat: chat.attrs['aria-pressed'], work: work.attrs['aria-pressed'] });
    form.requestSubmit = record;
    button.click = record;
    const harness = freshTabPowerPage({ escapeRoute: 'drag' });
    const originalEvaluate = harness.page.evaluate;
    const originalMouseDown = harness.page.mouseDown;
    const originalMouseUp = harness.page.mouseUp;
    const originalMoveMouse = harness.page.moveMouse;
    let changed = false;
    let currentStage = null;
    let pressedSend = false;
    const changeSurface = () => {
      changed = true;
      prompt.attrs['aria-label'] = 'Work with ChatGPT';
      chat.attrs['aria-pressed'] = 'false';
      work.attrs['aria-pressed'] = 'true';
    };
    harness.page.evaluate = async (js) => {
      if (js.includes('const hasTurnstile') || js.includes('already_generating') || js.includes('form.requestSubmit(submitBtn);') || js.includes('prompt?.focus?.();')) {
        return vm.runInNewContext(js, dom);
      }
      if (js.includes('promptLen') && js.includes('freshStopCount')) return { freshStopCount: 0, sendDisabled: false, promptLen: 1 };
      return await originalEvaluate(js);
    };
    harness.page.insertText = async (text) => { prompt.value = text; prompt.innerText = text; prompt.textContent = text; };
    harness.page.mouseDown = async (x, y) => {
      await originalMouseDown(x, y);
      if (x === 1020 && y === 820) {
        pressedSend = true;
        if (changedAt === 'pointer_down') changeSurface();
      }
    };
    harness.page.mouseUp = async (x, y) => {
      await originalMouseUp(x, y);
      if (pressedSend && x === 1020 && y === 820) record();
      pressedSend = false;
    };
    harness.page.moveMouse = async (x, y) => {
      await originalMoveMouse(x, y);
      if (changedAt === 'pointer_move' && currentStage === 'click_button' && !changed) changeSurface();
    };
    harness.page.sendKey = async (key) => { if (key === 'Enter') record(); };
    const controller = new ChatGPTController({ page: harness.page, vendorId: 'chatgpt', selectors: {
      promptTextarea: '#prompt-textarea', sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]', assistantMessage: '[data-message-author-role="assistant"]'
    } });
    try {
      let failure;
      try {
        await controller.send({ text: 'probe', timeoutMs: 10_000, onProgress: (patch) => {
          currentStage = patch.sendDebug?.stage || currentStage;
          if (patch.sendDebug?.stage === changedAt) {
            changeSurface();
          }
        } });
      } catch (error) { failure = error; }
      assert.equal(changed, true);
      assert.ok(writes.every((write) => write.composer === 'Ask ChatGPT' && write.chat === 'true' && write.work === 'false'));
      assert.equal(failure?.message, 'chat_surface_activation_failed');
      assert.equal(pressedSend, false);
      if (changedAt === 'choose_action') assert.equal(writes.length, 0);
      else assert.ok(writes.length > 0);
    } finally {
      Date.now = realNow;
    }
  });
}

test('chatgpt-controller: a send never acknowledged records what the page showed: the latest notices, a toast gone by the end, no typed text', async () => {
  const realNow = Date.now;
  let fakeNow = 13_000_000;
  Date.now = () => { fakeNow += 1_000; return fakeNow; };
  modePickerNodes = [];
  // Shaped like the 2026-12-14 project page: a ChatGPT header and a prompt
  // labelled "New chat in <project>", with Send enabled beside it.
  const dom = buildModePickerDom({ headerMode: 'ChatGPT', composerLabel: 'New chat in Agentify' });
  dom.location.pathname = '/g/g-p-x/project';
  const prompt = modePickerNodes.find((node) => node.tagName === 'textarea');
  prompt.matches = (selectorList) => String(selectorList).split(',').some((part) => modePickerPartMatches(prompt, part.trim()));
  const form = makeModePickerNode({ tag: 'form', rect: { x: 390, y: 790, w: 700, h: 70 }, parent: dom.document.body });
  prompt.parent = form;
  const button = makeModePickerNode({
    tag: 'button', text: '', attrs: { 'data-testid': 'send-button', type: 'submit', 'aria-label': 'Send' },
    tokens: ['button[data-testid="send-button"]'],
    rect: { x: 1000, y: 800, w: 40, h: 40 }, parent: form
  });
  let toastShown = false;
  const toast = makeModePickerNode({ tag: 'div', text: 'Something went wrong. Try again.', attrs: { role: 'status' }, tokens: ['[role="status"]'], parent: dom.document.body });
  toast.getBoundingClientRect = () => (toastShown ? { x: 500, y: 40, width: 300, height: 48 } : { x: 0, y: 0, width: 0, height: 0 });
  // A status line whose text changes on every read, and an alert that holds a
  // text field with a draft in it.
  let progressReads = 0;
  const progress = makeModePickerNode({ tag: 'div', attrs: { role: 'status' }, rect: { x: 500, y: 100, w: 300, h: 24 }, tokens: ['[role="status"]'], parent: dom.document.body });
  Object.defineProperty(progress, 'innerText', { get: () => `Working ${++progressReads}` });
  const fieldAlert = makeModePickerNode({ tag: 'div', text: 'Draft words typed elsewhere', attrs: { role: 'alert' }, rect: { x: 500, y: 200, w: 300, h: 80 }, tokens: ['[role="alert"]'], parent: dom.document.body });
  const field = makeModePickerNode({ tag: 'textarea', tokens: ['textarea'], parent: fieldAlert });
  modePickerNodes.push(form, button, toast, progress, fieldAlert, field);
  // The page answers the first Enter with a toast, which the next key press
  // clears, and the composer keeps the prompt throughout.
  const routes = [];
  form.requestSubmit = () => { routes.push('request_submit'); };
  const harness = freshTabPowerPage({ escapeRoute: 'drag' });
  const originalEvaluate = harness.page.evaluate;
  const originalMouseUp = harness.page.mouseUp;
  harness.page.evaluate = async (js) => {
    if (js.includes('const hasTurnstile') || js.includes('already_generating') || js.includes('form.requestSubmit(submitBtn);') || js.includes('prompt?.focus?.();') || js.includes('freshStopCount')) {
      return vm.runInNewContext(js, dom);
    }
    return await originalEvaluate(js);
  };
  harness.page.insertText = async (text) => {
    prompt.value = `${prompt.value || ''}${text}`;
    prompt.innerText = prompt.value;
    prompt.textContent = prompt.value;
  };
  harness.page.mouseUp = async (x, y) => {
    await originalMouseUp(x, y);
    if (x === 1020 && y === 820) routes.push('click');
  };
  harness.page.sendKey = async (key, { modifiers = [] } = {}) => {
    if (key !== 'Enter') return;
    toastShown = routes.every((route) => route !== 'enter') && modifiers.length === 0;
    routes.push('enter');
  };
  const controller = new ChatGPTController({ page: harness.page, vendorId: 'chatgpt', selectors: {
    promptTextarea: '#prompt-textarea', sendButton: 'button[data-testid="send-button"]',
    stopButton: 'button[data-testid="stop-button"]', assistantMessage: '[data-message-author-role="assistant"]'
  } });
  try {
    await assert.rejects(controller.send({ text: 'probe', timeoutMs: 10_000 }), (error) => {
      assert.equal(error.message, 'send_not_triggered');
      assert.equal(error.data.sendDebug.stage, 'keypress_result');
      // The live page returns serialized values; the stub's come from its own realm.
      assert.deepEqual(JSON.parse(JSON.stringify(error.data.sendDebug.page)), {
        path: '/g/g-p-x/project',
        promptLen: 5,
        send: { label: 'Send', disabled: false },
        stopCount: 0
      });
      const { notices } = error.data.sendDebug;
      assert.equal(notices.length, 5);
      assert.ok(notices.includes('Something went wrong. Try again.'));
      assert.equal(notices.at(-1), `Working ${progressReads}`);
      assert.ok(!notices.some((text) => text.includes('Draft words')));
      return true;
    });
    assert.deepEqual(routes.slice(0, 2), ['request_submit', 'click']);
    assert.equal(routes.filter((route) => route === 'enter').length, 3);
    assert.equal(toastShown, false);
    assert.ok(progressReads > 5);
  } finally {
    Date.now = realNow;
  }
});

// Shaped like ChatGPT's ProUsageWarningDialog on 2026-12-14: a dialog whose
// screen-reader title repeats the visible one, with "Adjust effort" and "Got
// it". A submit opens it until it is answered; "Got it" sends unless
// `confirmSends` is false (the page changed under the dialog), and a click
// outside it closes it and cancels the send.
function proUsageWarningPage({ gotItLabel = 'Got it', confirmSends = true } = {}) {
  modePickerNodes = [];
  const dom = buildModePickerDom({ headerMode: 'ChatGPT', composerLabel: 'New chat in Agentify' });
  dom.location.pathname = '/g/g-p-x/project';
  const prompt = modePickerNodes.find((node) => node.tagName === 'textarea');
  prompt.matches = (selectorList) => String(selectorList).split(',').some((part) => modePickerPartMatches(prompt, part.trim()));
  const form = makeModePickerNode({ tag: 'form', rect: { x: 390, y: 790, w: 700, h: 70 }, parent: dom.document.body });
  prompt.parent = form;
  const send = makeModePickerNode({
    tag: 'button', text: '', attrs: { 'data-testid': 'send-button', type: 'submit', 'aria-label': 'Send' },
    tokens: ['button[data-testid="send-button"]'],
    rect: { x: 1000, y: 800, w: 40, h: 40 }, parent: form
  });
  let open = false;
  const shown = (rect) => () => (open ? rect : { x: 0, y: 0, width: 0, height: 0 });
  const dialog = makeModePickerNode({
    tag: 'div',
    text: 'Pro consumes usage faster\nPro consumes usage faster\nPro thinks more to help with challenging tasks, so you may reach your usage limit sooner.\nAdjust effort\nGot it',
    attrs: { role: 'dialog' }, tokens: ['[role="dialog"]'], parent: dom.document.body
  });
  dialog.getBoundingClientRect = shown({ x: 384, y: 300, width: 512, height: 220 });
  const adjust = makeModePickerNode({ tag: 'button', text: 'Adjust effort', tokens: ['[role="button"]'], parent: dialog });
  adjust.getBoundingClientRect = shown({ x: 560, y: 460, width: 140, height: 40 });
  const gotIt = makeModePickerNode({ tag: 'button', text: gotItLabel, tokens: ['[role="button"]'], parent: dialog });
  gotIt.getBoundingClientRect = shown({ x: 710, y: 460, width: 100, height: 40 });
  // The stub matches a selector by substring, so a 'button' token would count
  // these as stop buttons; the page's buttons match no stop selector.
  modePickerNodes.push(form, send, dialog, adjust, gotIt);
  const events = [];
  const submit = (route) => {
    events.push(route);
    if (!open) open = true;
  };
  form.requestSubmit = () => submit('request_submit');
  adjust.click = () => { events.push('adjust_effort'); open = false; };
  gotIt.click = () => {
    events.push('got_it');
    open = false;
    if (confirmSends) prompt.value = prompt.innerText = prompt.textContent = '';
  };
  const harness = freshTabPowerPage({ escapeRoute: 'drag' });
  const originalEvaluate = harness.page.evaluate;
  const originalMouseUp = harness.page.mouseUp;
  harness.page.evaluate = async (js) => {
    if (js.includes('const hasTurnstile') || js.includes('already_generating') || js.includes('form.requestSubmit(submitBtn);') || js.includes('prompt?.focus?.();') || js.includes('freshStopCount')) {
      return vm.runInNewContext(js, dom);
    }
    return await originalEvaluate(js);
  };
  harness.page.insertText = async (text) => {
    prompt.value = `${prompt.value || ''}${text}`;
    prompt.innerText = prompt.value;
    prompt.textContent = prompt.value;
  };
  harness.page.mouseUp = async (x, y) => {
    await originalMouseUp(x, y);
    if (x !== 1020 || y !== 820) return;
    if (open) {
      events.push('click_outside');
      open = false;
    } else {
      submit('click');
    }
  };
  harness.page.sendKey = async (key, { modifiers = [] } = {}) => {
    if (key === 'Enter') events.push(modifiers.length ? `enter+${modifiers.join('+')}` : 'enter');
  };
  const controller = new ChatGPTController({ page: harness.page, vendorId: 'chatgpt', selectors: {
    promptTextarea: '#prompt-textarea', sendButton: 'button[data-testid="send-button"]',
    stopButton: 'button[data-testid="stop-button"]', assistantMessage: '[data-message-author-role="assistant"]'
  } });
  return { controller, events, isOpen: () => open };
}

test('chatgpt-controller: a Pro send held by ChatGPT\'s usage notice goes through its "Got it", never "Adjust effort"', async () => {
  const realNow = Date.now;
  let fakeNow = 14_000_000;
  Date.now = () => { fakeNow += 1_000; return fakeNow; };
  const { controller, events, isOpen } = proUsageWarningPage();
  const results = [];
  try {
    await controller.send({ text: 'probe', timeoutMs: 10_000, onProgress: async (patch) => {
      if (!/_result$/.test(patch.sendDebug?.stage || '')) return;
      results.push({ stage: patch.sendDebug.stage, acknowledged: patch.sendDebug.acknowledged });
      // The send is what this test is about; stop before the answer wait.
      await controller.requestStop();
    } }).catch(() => {});
    assert.deepEqual(results, [{ stage: 'request_submit_result', acknowledged: true }]);
    assert.deepEqual(events, ['request_submit', 'got_it']);
    assert.equal(isOpen(), false);
  } finally {
    Date.now = realNow;
  }
});

for (const shape of [
  { name: 'a notice with no "Got it" is left for the record', gotItLabel: 'Continue', confirmSends: true, pressed: false, gotIt: 0 },
  { name: '"Got it" is pressed once per send, even when the notice comes back', gotItLabel: 'Got it', confirmSends: false, pressed: true, gotIt: 1 }
]) {
  test(`chatgpt-controller: Pro usage notice: ${shape.name}`, async () => {
    const realNow = Date.now;
    let fakeNow = 15_000_000;
    Date.now = () => { fakeNow += 1_000; return fakeNow; };
    const { controller, events } = proUsageWarningPage(shape);
    try {
      await assert.rejects(controller.send({ text: 'probe', timeoutMs: 10_000 }), (error) => {
        assert.equal(error.message, 'send_not_triggered');
        assert.deepEqual(JSON.parse(JSON.stringify(error.data.sendDebug.proUsageWarning)), { pressed: shape.pressed });
        assert.ok(error.data.sendDebug.notices.some((text) => text.startsWith('Pro consumes usage faster')));
        return true;
      });
      assert.equal(events.filter((event) => event === 'got_it').length, shape.gotIt);
      assert.ok(!events.includes('adjust_effort'));
    } finally {
      Date.now = realNow;
    }
  });
}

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

// Observed live on ChatGPT web 2026-12-16: levels 1-5 on the 6-level Power
// slider (6.2 Sol Medium/High, 6.3 Astra Light/Medium/Pro) use -wm work models
// whose existing conversations label their composer "Work with ChatGPT" under
// "Switch mode, current mode: ChatGPT" with no Composer mode switcher.
test('chatgpt-controller: unified ChatGPT mode confirms Work threads even with a collapsed sidebar, while refusing Codex and legacy Work surfaces', async () => {
  for (const composerLabel of ['Work with ChatGPT', 'Work with ChatGPT in Agentify']) {
    const snap = await surfaceSnapshot({ composerLabel, headerMode: 'ChatGPT', slider: true });
    assert.equal(snap.active, true, composerLabel);
    assert.equal(snap.reason, 'chat_surface_confirmed', composerLabel);
    assert.equal(snap.surface, 'work', composerLabel);
    assert.equal(snap.mode, 'chatgpt', composerLabel);
  }
  for (const [composerLabel, expectedSurface] of [
    ['Work with ChatGPT', 'work'],
    ['New chat in Agentify', 'chat']
  ]) {
    const collapsed = await surfaceSnapshot({ composerLabel, headerMode: 'ChatGPT', headerHidden: true, slider: true });
    assert.equal(collapsed.active, true, `collapsed:${composerLabel}`);
    assert.equal(collapsed.reason, 'chat_surface_confirmed', `collapsed:${composerLabel}`);
    assert.equal(collapsed.surface, expectedSurface, `collapsed:${composerLabel}`);
    assert.equal(collapsed.mode, 'chatgpt', `collapsed:${composerLabel}`);
  }
  const codexWork = await surfaceSnapshot({ composerLabel: 'Work with ChatGPT', headerMode: 'Codex', slider: true });
  assert.equal(codexWork.active, false);
  assert.equal(codexWork.reason, 'chat_surface_required');

  const hiddenSwitcherWork = await surfaceSnapshot({
    composerLabel: 'Work with ChatGPT',
    composerMode: 'work',
    surfaceSwitcher: 'hidden',
    headerMode: 'ChatGPT',
    slider: true
  });
  assert.equal(hiddenSwitcherWork.active, false);
  assert.equal(hiddenSwitcherWork.reason, 'chat_surface_required');
});

test('chatgpt-controller: follow-up query sends on a Work with ChatGPT thread and confirms closed 6.3 Astra Pro without clicking', async () => {
  modePickerNodes = [];
  const dom = buildModePickerDom({ composerLabel: 'Work with ChatGPT', headerMode: 'ChatGPT' });
  // Remove the open menu from buildModePickerDom so the closed composer button
  // itself must confirm Pro.
  modePickerNodes = modePickerNodes.filter((n) => n.attrs?.role !== 'menu');
  const prompt = modePickerNodes.find((n) => n.tagName === 'textarea');
  const form = makeModePickerNode({ tag: 'form', rect: { x: 360, y: 690, w: 420, h: 52 }, parent: dom.document.body });
  prompt.parent = form;
  const modelBtn = makeModePickerNode({
    tag: 'button',
    text: '6.3 Astra Pro',
    attrs: {
      'aria-label': 'Select ChatGPT model',
      'data-composer-navigation-target': 'reasoning',
      'data-selected-reasoning-effort': 'ultra'
    },
    rect: { x: 562, y: 700, w: 122, h: 36 },
    tokens: ['button', 'button[data-composer-navigation-target="reasoning"]'],
    parent: form
  });
  modePickerNodes.push(form, modelBtn);

  const modeJs = await modePickerEvalJs('extended-pro');
  const modeSnap = vm.runInNewContext(modeJs, dom);
  assert.equal(modeSnap.active, true);
  assert.equal(modeSnap.reason, 'mode_visible_trigger_active');
  assert.equal(modeSnap.activeIntent, 'extended-pro');

  const harness = freshTabPowerPage({ escapeRoute: 'drag' });
  const originalEvaluate = harness.page.evaluate;
  harness.page.evaluate = async (js) => {
    if (js.includes('const hasTurnstile')) return vm.runInNewContext(js, dom);
    if (js.includes('mode_controls_not_found')) return vm.runInNewContext(js, dom);
    return await originalEvaluate(js);
  };
  const controller = new ChatGPTController({ page: harness.page, selectors: {
    promptTextarea: '#prompt-textarea',
    chatModeButton: 'button[data-composer-navigation-target="reasoning"]',
    sendButton: 'button[data-testid="send-button"]',
    stopButton: 'button[data-testid="stop-button"]',
    assistantMessage: '[data-message-author-role="assistant"]'
  } });
  const result = await controller.query({ prompt: 'follow up', modeIntent: 'extended-pro', timeoutMs: 10_000 });
  assert.equal(result.text, 'Final answer');
  assert.ok(!harness.pointerEvents.includes('down:623,718'));
});

test('chatgpt-controller: mode picker ignores a prompt holding a draft and selects the model button', async () => {
  const js = await modePickerEvalJs('extended-pro');
  modePickerNodes = [];
  const dom = buildModePickerDom({ composerLabel: 'New chat in Agentify', headerMode: 'ChatGPT' });
  modePickerNodes = modePickerNodes.filter((n) => n.attrs?.role !== 'menu');
  const prompt = modePickerNodes.find((n) => n.tagName === 'textarea');
  const form = makeModePickerNode({ tag: 'form', rect: { x: 400, y: 130, w: 632, h: 52 }, parent: dom.document.body });
  prompt.parent = form;
  prompt.attrs.tabindex = '0';
  prompt.textContent = 'New chat in Agentify ## packed context model thinking pro';
  prompt.innerText = prompt.textContent;
  prompt.tokens.push('[tabindex="0"]');
  const modelBtn = makeModePickerNode({
    tag: 'button',
    text: '6.2 Sol Medium',
    attrs: {
      'aria-label': 'Select ChatGPT model',
      'data-composer-navigation-target': 'reasoning',
      'data-selected-reasoning-effort': 'medium'
    },
    rect: { x: 818, y: 140, w: 140, h: 36 },
    tokens: ['button', 'button[data-composer-navigation-target="reasoning"]'],
    parent: form
  });
  modePickerNodes.push(form, modelBtn);
  const snap = vm.runInNewContext(js, dom);
  assert.equal(snap.action, 'pointer_trigger');
  assert.equal(snap.rect.x, 818);
  assert.equal(snap.rect.y, 140);
});

test('chatgpt-controller: 6.3 Astra Fast checkbox never falsely confirms Instant mode', async () => {
  const js = await modePickerEvalJs('instant');
  modePickerNodes = [];
  const dom = buildModePickerDom({ composerLabel: 'New chat in Agentify', headerMode: 'ChatGPT' });
  const menu = modePickerNodes.find((n) => n.attrs?.role === 'menu');
  const fastCheckbox = makeModePickerNode({
    tag: 'div',
    text: 'Increased usage',
    attrs: { role: 'menuitemcheckbox', 'aria-label': 'Fast', 'aria-checked': 'true' },
    rect: { x: 400, y: 560, w: 260, h: 40 },
    tokens: ['div', '[aria-checked]'],
    parent: menu
  });
  const fastChild = makeModePickerNode({
    tag: 'span',
    text: 'Fast',
    attrs: {},
    rect: { x: 410, y: 568, w: 60, h: 20 },
    tokens: ['span'],
    parent: fastCheckbox
  });
  modePickerNodes.push(fastCheckbox, fastChild);
  const snap = vm.runInNewContext(js, dom);
  assert.equal(snap.active, false);
  assert.notEqual(snap.reason, 'mode_option_marked_selected');
  assert.notEqual(snap.action, 'pointer_option');
});

test('chatgpt-controller: Deep Research on a Work-model tab switches to Instant so the + menu exposes Deep research', async () => {
  const realNow = Date.now;
  let fakeNow = 14_000_000;
  Date.now = () => { fakeNow += 1_000; return fakeNow; };
  modePickerNodes = [];
  const dom = buildModePickerDom({ composerLabel: 'New chat in Agentify', headerMode: 'ChatGPT' });
  modePickerNodes = modePickerNodes.filter((n) => n.attrs?.role !== 'menu');
  const prompt = modePickerNodes.find((n) => n.tagName === 'textarea');
  const form = makeModePickerNode({ tag: 'form', rect: { x: 400, y: 132, w: 632, h: 52 }, parent: dom.document.body });
  prompt.parent = form;
  const plusBtn = makeModePickerNode({
    tag: 'button',
    text: '',
    attrs: { 'aria-label': 'Add files and more', 'data-composer-navigation-target': 'add-context' },
    rect: { x: 412, y: 140, w: 36, h: 36 },
    tokens: ['button', 'button[data-composer-navigation-target="add-context"]'],
    parent: form
  });
  plusBtn.matches = (selectorList) => String(selectorList).split(',').some((part) => modePickerPartMatches(plusBtn, part.trim()));
  let plusMenuOpen = false;
  let isInstant = false;
  let deepResearchActive = false;
  const overlay = makeModePickerNode({
    tag: 'div',
    text: '',
    attrs: { 'data-composer-overlay-floating-ui': 'true' },
    tokens: ['[data-composer-overlay-floating-ui]'],
    parent: dom.document.body
  });
  overlay.getBoundingClientRect = () => (plusMenuOpen ? { x: 413, y: 197, width: 614, height: 340 } : { x: 0, y: 0, width: 0, height: 0 });
  const addFilesItem = makeModePickerNode({
    tag: 'button',
    text: 'Add photos & files Upload from computer',
    attrs: { 'data-list-navigation-item': 'true' },
    tokens: ['button', '[data-list-navigation-item]'],
    parent: overlay
  });
  addFilesItem.getBoundingClientRect = () => (plusMenuOpen ? { x: 413, y: 197, width: 614, height: 36 } : { x: 0, y: 0, width: 0, height: 0 });
  const deepResearchItem = makeModePickerNode({
    tag: 'button',
    text: 'Deep research Get a detailed report',
    attrs: { 'data-list-navigation-item': 'true', 'data-plugin-impression-id': 'connector_openai_deep_research' },
    tokens: ['button', '[data-list-navigation-item]', 'button[data-plugin-impression-id="connector_openai_deep_research"]'],
    parent: overlay
  });
  deepResearchItem.getBoundingClientRect = () => (plusMenuOpen && isInstant ? { x: 413, y: 340, width: 614, height: 36 } : { x: 0, y: 0, width: 0, height: 0 });
  modePickerNodes.push(form, plusBtn, overlay, addFilesItem, deepResearchItem);

  const actions = [];
  const page = {
    async navigate() {},
    async getUrl() { return 'https://chatgpt.com/g/g-p-69c9d0b3c3b88191872d6b59cb5adfb8-agentify/project'; },
    async moveMouse() {},
    async mouseDown(x, y) {
      if (x >= 412 && x <= 448 && y >= 140 && y <= 176) {
        plusMenuOpen = !plusMenuOpen;
        actions.push(`plus:${isInstant ? 'instant' : 'work'}:${plusMenuOpen ? 'open' : 'close'}`);
      } else if (x >= 413 && x <= 1027 && y >= 340 && y <= 376 && plusMenuOpen && isInstant) {
        deepResearchActive = true;
        plusMenuOpen = false;
        actions.push('click_deep_research');
      }
    },
    async mouseUp() {},
    async sendKey(key) {
      actions.push(`key:${key}`);
      if (key === 'Escape') plusMenuOpen = false;
    },
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return vm.runInNewContext(js, dom);
      if (js.includes('research_option_absent_in_menu')) return vm.runInNewContext(js, dom);
      if (js.includes('mode_controls_not_found')) {
        isInstant = true;
        actions.push('switch_to_instant');
        return { active: true, action: 'none', reason: 'mode_power_active', targetIntent: 'instant', activeIntent: 'instant', label: 'Instant', menuOpen: true, powerMin: 0, powerMax: 5, powerIndex: 0 };
      }
      if (js.includes('research_activation_pending')) {
        return deepResearchActive
          ? { active: true, action: 'none', reason: 'active_selector_visible', label: 'deep research', inlinePromptSelection: true }
          : { active: false, action: 'none', reason: 'research_activation_pending', menuOpen: plusMenuOpen };
      }
      return { ok: true };
    }
  };
  const controller = new ChatGPTController({
    page,
    vendorId: 'chatgpt',
    selectors: {
      promptTextarea: '#prompt-textarea',
      composerMenuButton: 'button[data-composer-navigation-target="add-context"]',
      composerMenu: '[data-composer-overlay-floating-ui]',
      composerMenuItem: '[data-list-navigation-item]',
      researchModeOption: 'button[data-plugin-impression-id="connector_openai_deep_research"]',
      chatModeButton: 'button[data-composer-navigation-target="reasoning"]',
      sendButton: 'button[type="submit"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    }
  });
  let researchActivated = false;
  page.insertText = async () => { throw new Error('stop_after_research_activation'); };
  try {
    await assert.rejects(
      controller.research({
        prompt: 'probe research',
        timeoutMs: 10_000,
        outDir: os.tmpdir(),
        onProgress: async (patch) => {
          if (patch?.researchMeta?.activation?.activated) researchActivated = true;
        }
      }),
      /stop_after_research_activation/
    );
    assert.equal(researchActivated, true);
    assert.deepEqual(actions, [
      'plus:work:open',
      'key:Escape',
      'switch_to_instant',
      'key:Escape',
      'plus:instant:open',
      'click_deep_research'
    ]);
  } finally {
    Date.now = realNow;
  }
});

// The header chooses between ChatGPT and Codex, not Chat and Work, so it alone
// does not confirm Chat.
test('chatgpt-controller: a ChatGPT header does not confirm a prompt label that names no Chat', async () => {
  for (const composerLabel of ['Describe a task', null]) {
    const snap = await surfaceSnapshot({ composerLabel, headerMode: 'ChatGPT', slider: true });
    assert.equal(snap.active, false, String(composerLabel));
    assert.equal(snap.reason, 'chat_surface_unconfirmed', String(composerLabel));
  }
});

test('chatgpt-controller: a project chat label is not confirmed while a hidden Chat/Work group is on the page', async () => {
  const snap = await surfaceSnapshot({ composerMode: 'work', composerLabel: 'New chat in Agentify', surfaceSwitcher: 'hidden', headerMode: 'ChatGPT', slider: true });
  assert.equal(snap.active, false);
  assert.equal(snap.reason, 'chat_surface_unconfirmed');
});

test('chatgpt-controller: a new project chat with no mode on the page stays unconfirmed and names its prompt', async () => {
  const snap = await surfaceSnapshot({ composerLabel: 'New chat in Agentify', slider: true });
  assert.equal(snap.active, false);
  assert.equal(snap.reason, 'chat_surface_unconfirmed');
  assert.equal(snap.composerLabel, 'New chat in Agentify');
  assert.equal(snap.mode, null);
});

test('chatgpt-controller: a query sends on a new project chat whose header says ChatGPT', async () => {
  modePickerNodes = [];
  const dom = buildModePickerDom({ composerLabel: 'New chat in Agentify', headerMode: 'ChatGPT' });
  const harness = freshTabPowerPage({ escapeRoute: 'drag' });
  const originalEvaluate = harness.page.evaluate;
  harness.page.evaluate = async (js) => js.includes('const hasTurnstile')
    ? vm.runInNewContext(js, dom)
    : await originalEvaluate(js);
  const controller = new ChatGPTController({ page: harness.page, selectors: {
    promptTextarea: '#prompt-textarea', sendButton: 'button[data-testid="send-button"]',
    stopButton: 'button[data-testid="stop-button"]', assistantMessage: '[data-message-author-role="assistant"]'
  } });
  const result = await controller.query({ prompt: 'probe', modeIntent: 'none', timeoutMs: 10_000 });
  assert.equal(result.text, 'Final answer');
  assert.ok(harness.pointerEvents.includes('down:335,335'));
});

test('chatgpt-controller: selected Chat still confirms Pro on its five-position slider', async () => {
  const js = await modePickerEvalJs();
  modePickerNodes = [];
  const snap = vm.runInNewContext(js, buildModePickerDom({
    composerMode: 'chat', surfaceSwitcher: true, slider: true
  }));
  assert.equal(snap.active, true);
  assert.equal(snap.reason, 'mode_power_active');
  assert.equal(snap.activeIntent, 'extended-pro');
});

for (const scenario of ['ignored Chat click', 'inconsistent surface selection', 'existing Work conversation']) {
  test(`chatgpt-controller: ${scenario} withholds prompt insertion and send`, async () => {
    const realNow = Date.now;
    let fakeNow = 9_000_000;
    Date.now = () => { fakeNow += 1_000; return fakeNow; };
    modePickerNodes = [];
    const dom = buildModePickerDom({
      composerMode: scenario === 'inconsistent surface selection' ? 'chat' : 'work',
      surfaceSwitcher: scenario !== 'existing Work conversation',
      slider: true
    });
    if (scenario === 'inconsistent surface selection') {
      modePickerNodes.find((node) => node.textContent === 'Work').attrs['aria-pressed'] = 'true';
    }
    const harness = freshTabPowerPage({ escapeRoute: 'drag' });
    const originalEvaluate = harness.page.evaluate;
    harness.page.evaluate = async (js) => js.includes('const hasTurnstile')
      ? vm.runInNewContext(js, dom)
      : await originalEvaluate(js);
    let insertions = 0;
    harness.page.insertText = async () => { insertions += 1; };
    const controller = new ChatGPTController({ page: harness.page, selectors: {
      promptTextarea: '#prompt-textarea', sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]', assistantMessage: '[data-message-author-role="assistant"]'
    } });
    try {
      await assert.rejects(controller.query({ prompt: 'probe', timeoutMs: 20_000, modeIntent: 'extended-pro' }), (error) => {
        assert.equal(error.message, 'chat_surface_activation_failed');
        const expected = scenario === 'ignored Chat click' ? 'chat_surface_switch_required'
          : scenario === 'existing Work conversation' ? 'chat_surface_required' : 'chat_surface_unconfirmed';
        assert.equal(error.data.reason, expected);
        if (scenario === 'ignored Chat click') {
          assert.ok(error.data.attempts.length > 0);
          assert.ok(error.data.attempts.every(({ action }) => action === 'pointer_chat_surface'));
        } else assert.equal(error.data.attempts.length, 0);
        return true;
      });
      assert.equal(insertions, 0);
      assert.equal(harness.pointerEvents.includes('down:335,335'), false);
    } finally {
      Date.now = realNow;
    }
  });
}

test('chatgpt-controller: mode picker eval proposes the clickable option row, not its bare label span', async () => {
  const js = await modePickerEvalJs();
  modePickerNodes = [];
  const snap = vm.runInNewContext(js, buildModePickerDom({ checked: false }));
  assert.equal(snap.action, 'pointer_option');
  assert.equal(snap.reason, 'clicked_mode_option');
  assert.equal(snap.label, '6 pro');
  assert.equal(snap.rect.x, 390);
  assert.equal(snap.rect.y, 540);
  assert.equal(snap.rect.w, 300);
  assert.equal(snap.rect.h, 130);
  assert.equal(snap.menuOpen, true);
  assert.equal(snap.active, false);
});

test('chatgpt-controller: mode picker eval confirms a menu-marked selected option with the menu still open', async () => {
  const js = await modePickerEvalJs();
  modePickerNodes = [];
  const snap = vm.runInNewContext(js, buildModePickerDom({ checked: true }));
  assert.equal(snap.active, true);
  assert.equal(snap.reason, 'mode_option_marked_selected');
  assert.equal(snap.activeIntent, 'extended-pro');
  assert.equal(snap.label, '6 pro');
  assert.equal(snap.evidenceKind, 'checked_menu_option');
  assert.equal(snap.menuOpen, true);
});

test('chatgpt-controller: mode picker eval confirms the effort slider found without the legacy Power wrapper', async () => {
  const js = await modePickerEvalJs();
  modePickerNodes = [];
  const snap = vm.runInNewContext(js, buildModePickerDom({ slider: true }));
  assert.equal(snap.active, true);
  assert.equal(snap.reason, 'mode_power_active');
  assert.equal(snap.activeIntent, 'extended-pro');
  assert.equal(snap.evidenceKind, 'supported_power_slider');
  assert.equal(snap.powerMin, 0);
  assert.equal(snap.powerMax, 4);
  assert.equal(snap.powerIndex, 4);
  assert.equal(snap.targetPowerIndex, 4);
  assert.equal(snap.menuOpen, true);
});

test('chatgpt-controller: mode picker eval confirms Pro at the top of the six-level slider', async () => {
  const js = await modePickerEvalJs();
  modePickerNodes = [];
  const snap = vm.runInNewContext(js, buildModePickerDom({ slider: { max: 5, now: 5, status: 'Pro, 6 of 6. Consumes usage faster' } }));
  assert.equal(snap.active, true);
  assert.equal(snap.reason, 'mode_power_active');
  assert.equal(snap.activeIntent, 'extended-pro');
  assert.equal(snap.label, 'Pro');
  assert.equal(snap.powerMax, 5);
  assert.equal(snap.targetPowerIndex, 5);
});

test('chatgpt-controller: mode picker eval aims Pro at the top mark of the six-level slider', async () => {
  const js = await modePickerEvalJs();
  modePickerNodes = [];
  const snap = vm.runInNewContext(js, buildModePickerDom({ slider: { max: 5, now: 1, status: 'Medium, 2 of 6.' } }));
  assert.equal(snap.action, 'pointer_power');
  assert.equal(snap.activeIntent, 'thinking');
  assert.equal(snap.label, 'Medium');
  assert.equal(snap.powerIndex, 1);
  assert.equal(snap.targetPowerIndex, 5);
  // The live Pro mark sits at x 919; the click lands within a pixel of it.
  assert.ok(Math.abs(snap.rect.x + snap.rect.w / 2 - 919) <= 1, String(snap.rect.x));
});

test('chatgpt-controller: the top level is not Pro unless its status names Pro', async () => {
  const js = await modePickerEvalJs();
  for (const [status, settled] of [['Extra High, 6 of 6.', true], ['Medium, 2 of 6.', false]]) {
    modePickerNodes = [];
    const snap = vm.runInNewContext(js, buildModePickerDom({ slider: { max: 5, now: 5, status } }));
    assert.equal(snap.active, false, status);
    assert.equal(snap.action, 'none', status);
    assert.equal(snap.reason, 'mode_power_level_unconfirmed', status);
    assert.equal(snap.settled, settled, status);
  }
});

test('chatgpt-controller: either level named Medium on the six-level slider is thinking, as on the closed button', async () => {
  const js = await modePickerEvalJs('thinking');
  modePickerNodes = [];
  const snap = vm.runInNewContext(js, buildModePickerDom({ slider: { max: 5, now: 4, status: 'Medium, 5 of 6.' } }));
  assert.equal(snap.active, true);
  assert.equal(snap.reason, 'mode_power_active');
  assert.equal(snap.activeIntent, 'thinking');
  assert.equal(snap.powerIndex, 4);
});

test('chatgpt-controller: a slider whose status line names no level is not moved', async () => {
  const js = await modePickerEvalJs();
  for (const status of [null, 'Medium, 2 of 5.']) {
    modePickerNodes = [];
    const snap = vm.runInNewContext(js, buildModePickerDom({ slider: { max: 5, now: 1, status } }));
    assert.notEqual(snap.action, 'pointer_power', String(status));
    assert.equal(snap.active, false, String(status));
  }
});

test('chatgpt-controller: a level that settles on another name fails at once, without a click, and names it', async () => {
  const realNow = Date.now;
  let fakeNow = 7_100_000;
  Date.now = () => { fakeNow += 1_000; return fakeNow; };
  const pointerEvents = [];
  let modeReads = 0;
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes('mode_controls_not_found') && js.includes('clicked_mode_trigger') && js.includes('clicked_mode_option')) {
        modeReads += 1;
        return {
          active: false, action: 'none', reason: 'mode_power_level_unconfirmed', targetIntent: 'extended-pro',
          activeIntent: null, label: 'Extra High', settled: true, menuOpen: true, powerMin: 0, powerMax: 5, powerIndex: 5, targetPowerIndex: 5
        };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() { return 'https://chatgpt.com/c/level-unconfirmed'; },
    async sendKey(key) { pointerEvents.push(`key:${key}`); },
    async insertText() { throw new Error('insert_not_expected'); },
    async moveMouse() {},
    async mouseDown(x, y) { pointerEvents.push(`down:${x},${y}`); },
    async mouseUp() {},
    async setFileInputFiles() {}
  };
  const controller = new ChatGPTController({ page, selectors: {
    promptTextarea: '#prompt-textarea', sendButton: 'button[data-testid="send-button"]',
    stopButton: 'button[data-testid="stop-button"]', assistantMessage: '[data-message-author-role="assistant"]'
  } });
  try {
    await assert.rejects(controller.query({ prompt: 'probe', timeoutMs: 20_000, modeIntent: 'extended-pro' }), (error) => {
      assert.equal(error.message, 'mode_intent_activation_failed');
      assert.equal(error.data.reason, 'mode_power_level_unconfirmed');
      assert.equal(error.data.state.label, 'Extra High');
      assert.deepEqual(error.data.attempts, []);
      return true;
    });
    assert.deepEqual(pointerEvents, []);
    assert.equal(modeReads, 1);
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: mode picker eval opens the model button, not the header switch between ChatGPT and Codex', async () => {
  const js = await modePickerEvalJs();
  modePickerNodes = [];
  const dom = buildModePickerDom({ promptRect: { x: 300, y: 200, w: 600, h: 48 } });
  // Keep only body and prompt: no menu is open.
  modePickerNodes.splice(2);
  const body = modePickerNodes[0];
  modePickerNodes.push(
    makeModePickerNode({
      tag: 'button', text: 'ChatGPT',
      attrs: { 'aria-label': 'Switch mode, current mode: ChatGPT', 'aria-haspopup': 'menu' },
      rect: { x: 10, y: 10, w: 112, h: 32 }, tokens: ['button'], parent: body
    }),
    makeModePickerNode({
      tag: 'button', text: '6.2 Sol Medium',
      attrs: { 'aria-label': 'Select ChatGPT model', 'aria-haspopup': 'menu' },
      rect: { x: 804, y: 256, w: 140, h: 36 }, tokens: ['button'], parent: body
    })
  );
  const snap = vm.runInNewContext(js, dom);
  assert.equal(snap.action, 'pointer_trigger');
  assert.equal(snap.label, 'select chatgpt model 6.2 sol medium');
});

test('chatgpt-controller: the composer slider label does not read as a downgraded mode', async () => {
  // Observed on chatgpt.com 2026-09-05: main's text ends with the composer's own
  // "Thinking effort" slider label, after the footer disclaimer. It names a
  // control, not the mode that answered, so it must not trip the downgrade check.
  const realNow = Date.now;
  let fakeNow = 6_750_000;
  Date.now = () => {
    fakeNow += 1_000;
    return fakeNow;
  };
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('mode_controls_not_found') && js.includes('clicked_mode_trigger') && js.includes('clicked_mode_option')) {
        return {
          active: true,
          action: 'none',
          reason: 'mode_power_active',
          targetIntent: 'extended-pro',
          activeIntent: 'extended-pro',
          label: 'Pro',
          evidenceKind: 'supported_power_slider',
          menuOpen: true,
          powerMin: 0,
          powerMax: 4,
          powerIndex: 4,
          targetPowerIndex: 4
        };
      }
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes("already_generating")) return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      if (js.includes('return { count: nodes.length')) return { count: 0, lastText: '', pageText: '' };
      if (js.includes('promptLen')) return { stopVisible: false, sendDisabled: true, promptLen: 0 };
      if (js.includes('fallbackMainText')) {
        return {
          stop: false,
          sendEnabled: true,
          sendFound: true,
          txt: 'ok',
          count: 1,
          usedFallback: false,
          hasError: false,
          hasContinue: false,
          hasRegenerate: false,
          isThinking: false,
          pageText: 'Reply with exactly one word: ok\nWorked for 9s\nok\nChatGPT can make mistakes. Check important info.\nThinking effort'
        };
      }
      if (js.includes('const codes = Array.from')) return { codeBlocks: [] };
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() { return 'https://chatgpt.com/c/pro-slider-label'; },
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
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    }
  });

  try {
    const result = await controller.query({
      prompt: 'Reply with exactly one word: ok',
      timeoutMs: 20_000,
      modeIntent: 'extended-pro'
    });
    assert.equal(result.text, 'ok');
    assert.notEqual(result.meta?.modeUsed, 'thinking');
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: query applies the requested model intent before sending', async () => {
  const progress = [];
  const pointerEvents = [];
  const events = [];
  let modelChecks = 0;

  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('model_controls_not_found') && js.includes('clicked_model_trigger') && js.includes('clicked_model_option')) {
        modelChecks += 1;
        if (modelChecks === 1) {
          return {
            active: false,
            action: 'pointer_trigger',
            reason: 'clicked_model_trigger',
            targetIntent: 'gpt-5.4-pro',
            activeIntent: 'gpt-5.5-pro',
            label: 'Model selector GPT-5.5 Pro',
            rect: { x: 40, y: 32, w: 140, h: 32 },
            signature: '40:32:140:32:Model selector GPT-5.5 Pro',
            menuOpen: false
          };
        }
        if (modelChecks === 2) {
          return {
            active: false,
            action: 'pointer_option',
            reason: 'clicked_model_option',
            targetIntent: 'gpt-5.4-pro',
            activeIntent: 'gpt-5.5-pro',
            label: 'GPT-5.4 Pro legacy',
            rect: { x: 44, y: 92, w: 180, h: 32 },
            menuOpen: true
          };
        }
        return {
          active: true,
          action: 'none',
          reason: 'model_already_active',
          targetIntent: 'gpt-5.4-pro',
          activeIntent: 'gpt-5.4-pro',
          label: 'GPT-5.4 Pro'
        };
      }
      if (js.includes('mode_controls_not_found') && js.includes('clicked_mode_trigger') && js.includes('clicked_mode_option')) {
        return {
          active: true,
          action: 'none',
          reason: 'mode_already_active',
          targetIntent: 'extended-pro',
          activeIntent: 'extended-pro',
          label: 'Extended Pro'
        };
      }
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes("already_generating")) {
        return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      }
      if (js.includes('return { count: nodes.length')) {
        return { count: 0, lastText: '', pageText: '' };
      }
      if (js.includes('promptLen')) {
        return { stopVisible: false, sendDisabled: true, promptLen: 0 };
      }
      if (js.includes('fallbackMainText')) {
        return {
          stop: false,
          sendEnabled: true,
          sendFound: true,
          txt: 'Final answer',
          count: 1,
          usedFallback: false,
          hasError: false,
          hasContinue: false,
          hasRegenerate: false,
          isThinking: false,
          pageText: 'Final answer'
        };
      }
      if (js.includes('const codes = Array.from')) {
        return { codeBlocks: [] };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() {
      return 'https://chatgpt.com/g/g-p-test/c/model-thread';
    },
    async sendKey() {},
    async insertText() {},
    async moveMouse(x, y) {
      pointerEvents.push(`move:${x},${y}`);
    },
    async mouseDown(x, y) {
      pointerEvents.push(`down:${x},${y}`);
      events.push(x > 300 ? 'mouseDown:send' : 'mouseDown:model');
    },
    async mouseUp(x, y) {
      pointerEvents.push(`up:${x},${y}`);
    },
    async setFileInputFiles() {}
  };

  const controller = new ChatGPTController({
    page,
    selectors: {
      promptTextarea: '#prompt-textarea',
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]',
      chatModeButton: '[data-testid="model-switcher-dropdown-button"], [data-testid="mode-trigger"]',
      chatModeMenu: '[role="menu"]',
      chatModeOption: '[role="menuitem"]',
      chatModeActive: '[aria-pressed="true"]'
    }
  });

  const result = await controller.query({
    prompt: 'agentify',
    timeoutMs: 20_000,
    modeIntent: 'extended-pro',
    modelIntent: 'gpt-5.4-pro',
    onProgress: async (patch) => {
      progress.push(patch);
      if (patch?.phase) events.push(`progress:${patch.phase}`);
    }
  });

  assert.equal(result.text, 'Final answer');
  assert.equal(modelChecks >= 3, true);
  assert.equal(pointerEvents.filter((item) => item.startsWith('down:')).length >= 3, true);
  const provenancePatch = progress.find((patch) => patch?.phase === 'model_intent_confirmed');
  assert.equal(provenancePatch?.modelIntent, 'gpt-5.4-pro');
  assert.equal(provenancePatch?.modelIntentProvenance?.confirmed, true);
  assert.equal(provenancePatch?.modelIntentProvenance?.clicked, true);
  assert.equal(provenancePatch?.modelIntentProvenance?.stage, 'before_prompt');
  assert.equal(
    events.indexOf('progress:model_intent_confirmed') > -1 &&
      events.indexOf('progress:model_intent_confirmed') < events.indexOf('progress:sending_prompt') &&
      events.indexOf('progress:model_intent_confirmed') < events.indexOf('mouseDown:send'),
    true
  );
});

test('chatgpt-controller: an unsupported model intent fails before the composer is touched', async () => {
  let typed = 0;
  let pickerClicks = 0;
  let otherClicks = 0;
  const page = {
    async navigate() {},
    async getUrl() { return 'https://chatgpt.com/'; },
    async insertText() { typed += 1; },
    async moveMouse() {},
    async mouseDown(x, y) {
      if (x >= 10 && x <= 90 && y >= 10 && y <= 40) pickerClicks += 1;
      else otherClicks += 1;
    },
    async mouseUp() {},
    async sendKey() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('prompt-textarea')) return { ok: true };
      return {
        url: 'https://chatgpt.com/',
        trigger: { label: 'Select ChatGPT model 6.3 Astra Pro', effort: 'ultra', rect: { x: 10, y: 10, w: 80, h: 30 } },
        surface: { surface: 'work', isWorkConversation: true, composerLabel: 'Work with ChatGPT' },
        menuOpen: pickerClicks > 0,
        slider: null,
        fastToggle: null,
        viewToggle: null,
        olderTrigger: null,
        modelItems: pickerClicks > 0
          ? [{ rawLabel: 'GPT-6.3 Astra', selected: true, disabled: false, rect: { x: 10, y: 50, w: 120, h: 24 } }]
          : []
      };
    }
  };
  const controller = new ChatGPTController({ page, selectors: { promptTextarea: '#prompt-textarea' } });

  // A generation name not offered by the live picker fails closed with
  // model_intent_unsupported carrying discovered availableOptions before any
  // composer typing or send.
  await assert.rejects(
    controller.query({ prompt: 'agentify', timeoutMs: 5_000, modelIntent: 'gpt-5.6-sol' }),
    (error) => {
      assert.equal(error.message, 'model_intent_unsupported');
      assert.equal(error.data.axis, 'model');
      assert.equal(error.data.requested, 'gpt-5.6-sol');
      assert.ok(error.data.availableOptions);
      return true;
    }
  );

  assert.equal(typed, 0, 'composer must not be typed into when model is unsupported');
  assert.equal(otherClicks, 0, 'no composer or send click may happen when model is unsupported');
});

test('chatgpt-controller: model intent ignores pure Extended Pro mode chips', async () => {
  const realNow = Date.now;
  let fakeNow = 6_250_000;
  Date.now = () => {
    fakeNow += 5_000;
    return fakeNow;
  };

  let modelChecks = 0;
  let pointerClicks = 0;
  let sendAttempted = false;

  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes("already_generating")) {
        sendAttempted = true;
        return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      }
      if (js.includes('model_controls_not_found') && js.includes('clicked_model_trigger') && js.includes('clicked_model_option')) {
        modelChecks += 1;
        return {
          active: false,
          action: 'none',
          reason: 'model_controls_not_found',
          targetIntent: 'gpt-5.4-pro',
          activeIntent: null,
          menuOpen: false,
          optionHints: ['extended pro', 'extended pro, click to remove'],
          composerHints: ['extended pro', 'extended pro, click to remove']
        };
      }
      if (js.includes('mode_controls_not_found') && js.includes('clicked_mode_trigger') && js.includes('clicked_mode_option')) {
        return {
          active: true,
          action: 'none',
          reason: 'mode_already_active',
          targetIntent: 'extended-pro',
          activeIntent: 'extended-pro',
          label: 'Extended Pro'
        };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() {
      return 'https://chatgpt.com/g/g-p-test/c/project-model-thread';
    },
    async sendKey() {},
    async insertText() {},
    async moveMouse() {},
    async mouseDown() {
      pointerClicks += 1;
    },
    async mouseUp() {},
    async setFileInputFiles() {}
  };

  const controller = new ChatGPTController({
    page,
    selectors: {
      promptTextarea: '#prompt-textarea',
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]',
      chatModeButton: '[data-testid="model-switcher-dropdown-button"], [data-testid="mode-trigger"]',
      chatModeMenu: '[role="menu"]',
      chatModeOption: '[role="menuitem"]',
      chatModeActive: '[aria-pressed="true"]'
    }
  });

  try {
    await assert.rejects(
      controller.query({
        prompt: 'agentify',
        timeoutMs: 20_000,
        modeIntent: 'extended-pro',
        modelIntent: 'gpt-5.4-pro'
      }),
      (error) => {
        assert.equal(error?.message, 'model_intent_activation_failed');
        assert.equal(error?.data?.reason, 'model_controls_not_found');
        assert.deepEqual(error?.data?.attempts || [], []);
        return true;
      }
    );
  } finally {
    Date.now = realNow;
  }

  assert.equal(modelChecks >= 1, true);
  assert.equal(pointerClicks, 0);
  assert.equal(sendAttempted, false);
});

test('chatgpt-controller: model intent can traverse Configure and Legacy models before selecting 5.4', async () => {
  const progress = [];
  const events = [];
  let modelChecks = 0;

  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('clicked_model_configure') && js.includes('clicked_legacy_models')) {
        modelChecks += 1;
        if (modelChecks === 1) {
          return {
            active: false,
            action: 'pointer_trigger',
            reason: 'clicked_model_trigger',
            targetIntent: 'gpt-5.4-pro',
            activeIntent: null,
            label: 'ChatGPT model-switcher-dropdown-button',
            rect: { x: 56, y: 30, w: 132, h: 36 },
            signature: '56:30:132:36:ChatGPT model-switcher-dropdown-button',
            menuOpen: false
          };
        }
        if (modelChecks === 2) {
          return {
            active: false,
            action: 'pointer_configure',
            reason: 'clicked_model_configure',
            targetIntent: 'gpt-5.4-pro',
            activeIntent: null,
            label: 'Configure...',
            rect: { x: 60, y: 510, w: 150, h: 40 },
            menuOpen: true,
            menuText: 'Latest Instant For everyday chats Thinking For complex questions Pro Research-grade intelligence Configure...',
            optionHints: ['latest', 'instant', 'thinking', 'pro', 'configure']
          };
        }
        if (modelChecks === 3) {
          return {
            active: false,
            action: 'pointer_legacy_models',
            reason: 'clicked_legacy_models',
            targetIntent: 'gpt-5.4-pro',
            activeIntent: null,
            label: 'Legacy models',
            rect: { x: 64, y: 380, w: 210, h: 38 },
            menuOpen: true,
            menuText: 'Models Auto Latest Legacy models',
            optionHints: ['legacy models']
          };
        }
        if (modelChecks === 4) {
          return {
            active: false,
            action: 'pointer_option',
            reason: 'clicked_model_option',
            targetIntent: 'gpt-5.4-pro',
            activeIntent: null,
            label: 'GPT-5.4 Pro legacy',
            rect: { x: 64, y: 430, w: 220, h: 36 },
            menuOpen: true
          };
        }
        return {
          active: true,
          action: 'none',
          reason: 'model_latched_after_click',
          targetIntent: 'gpt-5.4-pro',
          activeIntent: 'gpt-5.4-pro',
          label: 'GPT-5.4 Pro'
        };
      }
      if (js.includes('mode_controls_not_found') && js.includes('clicked_mode_trigger') && js.includes('clicked_mode_option')) {
        return {
          active: true,
          action: 'none',
          reason: 'mode_already_active',
          targetIntent: 'extended-pro',
          activeIntent: 'extended-pro',
          label: 'Extended Pro'
        };
      }
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes("already_generating")) {
        return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      }
      if (js.includes('return { count: nodes.length')) {
        return { count: 0, lastText: '', pageText: '' };
      }
      if (js.includes('promptLen')) {
        return { stopVisible: false, sendDisabled: true, promptLen: 0 };
      }
      if (js.includes('fallbackMainText')) {
        return {
          stop: false,
          sendEnabled: true,
          sendFound: true,
          txt: 'Final answer',
          count: 1,
          usedFallback: false,
          hasError: false,
          hasContinue: false,
          hasRegenerate: false,
          isThinking: false,
          pageText: 'Final answer'
        };
      }
      if (js.includes('const codes = Array.from')) {
        return { codeBlocks: [] };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() {
      return 'https://chatgpt.com/g/g-p-test/c/configure-legacy-thread';
    },
    async sendKey(key) {
      events.push(`key:${key}`);
    },
    async insertText() {},
    async moveMouse() {},
    async mouseDown(x) {
      events.push(x > 300 ? 'mouseDown:send' : 'mouseDown:model');
    },
    async mouseUp() {},
    async setFileInputFiles() {}
  };

  const controller = new ChatGPTController({
    page,
    selectors: {
      promptTextarea: '#prompt-textarea',
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]',
      chatModeButton: '[data-testid="model-switcher-dropdown-button"]',
      chatModeMenu: '[role="menu"], [role="dialog"]',
      chatModeOption: '[role="menuitem"], button'
    }
  });

  const result = await controller.query({
    prompt: 'agentify',
    timeoutMs: 20_000,
    modeIntent: 'extended-pro',
    modelIntent: 'gpt-5.4-pro',
    onProgress: async (patch) => progress.push(patch)
  });

  assert.equal(result.text, 'Final answer');
  assert.equal(modelChecks >= 5, true);
  assert.equal(events.filter((item) => item === 'mouseDown:model').length >= 4, true);
  const provenancePatch = progress.find((patch) => patch?.phase === 'model_intent_confirmed');
  assert.equal(provenancePatch?.modelIntent, 'gpt-5.4-pro');
  assert.equal(provenancePatch?.modelIntentProvenance?.confirmed, true);
  assert.deepEqual(
    provenancePatch?.modelIntentProvenance?.attempts?.map((item) => item.action).slice(1, 3),
    ['pointer_configure', 'pointer_legacy_models']
  );
});

test('chatgpt-controller: model intent can select 5.4 from the Configure model dropdown', async () => {
  const progress = [];
  const pointerEvents = [];
  let modelChecks = 0;

  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('pointer_model_version_dropdown')) {
        modelChecks += 1;
        if (modelChecks === 1) {
          return {
            active: false,
            action: 'pointer_trigger',
            reason: 'clicked_model_trigger',
            targetIntent: 'gpt-5.4-pro',
            activeIntent: null,
            label: 'ChatGPT model-switcher-dropdown-button',
            rect: { x: 56, y: 30, w: 132, h: 36 },
            signature: '56:30:132:36:ChatGPT model-switcher-dropdown-button',
            menuOpen: false
          };
        }
        if (modelChecks === 2) {
          return {
            active: false,
            action: 'pointer_configure',
            reason: 'clicked_model_configure',
            targetIntent: 'gpt-5.4-pro',
            activeIntent: null,
            label: 'Configure...',
            rect: { x: 60, y: 510, w: 150, h: 40 },
            menuOpen: true,
            menuText: 'Latest Instant For everyday chats Thinking For complex questions Pro Research-grade intelligence Configure...',
            optionHints: ['latest', 'instant', 'thinking', 'pro', 'configure']
          };
        }
        if (modelChecks === 3) {
          return {
            active: false,
            action: 'pointer_model_version_dropdown',
            reason: 'clicked_model_version_dropdown',
            targetIntent: 'gpt-5.4-pro',
            activeIntent: null,
            label: 'Latest',
            rect: { x: 744, y: 176, w: 112, h: 40 },
            menuOpen: true,
            menuText: 'Intelligence Model Latest Instant 5.3 For everyday chats Thinking 5.5 For complex questions Pro 5.5 Research-grade intelligence',
            optionHints: ['latest', 'instant 5.3', 'thinking 5.5', 'pro 5.5']
          };
        }
        if (modelChecks === 4) {
          return {
            active: false,
            action: 'pointer_option',
            reason: 'clicked_model_option',
            targetIntent: 'gpt-5.4-pro',
            activeIntent: null,
            label: '5.4',
            rect: { x: 750, y: 340, w: 220, h: 36 },
            menuOpen: true
          };
        }
        return {
          active: true,
          action: 'none',
          reason: 'model_option_latched_after_click',
          targetIntent: 'gpt-5.4-pro',
          activeIntent: 'gpt-5.4-pro',
          label: '5.4'
        };
      }
      if (js.includes('mode_controls_not_found') && js.includes('clicked_mode_trigger') && js.includes('clicked_mode_option')) {
        return {
          active: true,
          action: 'none',
          reason: 'mode_already_active',
          targetIntent: 'extended-pro',
          activeIntent: 'extended-pro',
          label: 'Extended Pro'
        };
      }
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes("already_generating")) {
        return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      }
      if (js.includes('return { count: nodes.length')) {
        return { count: 0, lastText: '', pageText: '' };
      }
      if (js.includes('promptLen')) {
        return { stopVisible: false, sendDisabled: true, promptLen: 0 };
      }
      if (js.includes('fallbackMainText')) {
        return {
          stop: false,
          sendEnabled: true,
          sendFound: true,
          txt: 'Final answer',
          count: 1,
          usedFallback: false,
          hasError: false,
          hasContinue: false,
          hasRegenerate: false,
          isThinking: false,
          pageText: 'Final answer'
        };
      }
      if (js.includes('const codes = Array.from')) {
        return { codeBlocks: [] };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() {
      return 'https://chatgpt.com/g/g-p-test/c/configure-dropdown-thread';
    },
    async sendKey() {},
    async insertText() {},
    async moveMouse() {},
    async mouseDown(x, y) {
      pointerEvents.push(`mouseDown:${Math.round(x)}:${Math.round(y)}`);
    },
    async mouseUp() {},
    async setFileInputFiles() {}
  };

  const controller = new ChatGPTController({
    page,
    selectors: {
      promptTextarea: '#prompt-textarea',
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]',
      chatModeButton: '[data-testid="model-switcher-dropdown-button"]',
      chatModeMenu: '[role="menu"], [role="dialog"]',
      chatModeOption: '[role="menuitem"], button'
    }
  });

  const result = await controller.query({
    prompt: 'agentify',
    timeoutMs: 20_000,
    modeIntent: 'extended-pro',
    modelIntent: 'gpt-5.4-pro',
    onProgress: async (patch) => progress.push(patch)
  });

  assert.equal(result.text, 'Final answer');
  assert.equal(modelChecks >= 5, true);
  assert.equal(pointerEvents.length >= 4, true);
  const provenancePatch = progress.find((patch) => patch?.phase === 'model_intent_confirmed');
  assert.equal(provenancePatch?.modelIntent, 'gpt-5.4-pro');
  assert.equal(provenancePatch?.modelIntentProvenance?.confirmed, true);
  assert.deepEqual(
    provenancePatch?.modelIntentProvenance?.attempts?.map((item) => item.action).slice(1, 4),
    ['pointer_configure', 'pointer_model_version_dropdown', 'pointer_option']
  );
});

test('chatgpt-controller: query does not click mode controls when the requested intent is already active', async () => {
  let modeChecks = 0;
  const pointerEvents = [];

  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('mode_controls_not_found') && js.includes('clicked_mode_trigger') && js.includes('clicked_mode_option')) {
        modeChecks += 1;
        return {
          active: true,
          action: 'none',
          reason: 'mode_already_active',
          targetIntent: 'thinking',
          activeIntent: 'thinking',
          label: 'Medium'
        };
      }
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes("already_generating")) {
        return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      }
      if (js.includes('return { count: nodes.length')) {
        return { count: 0, lastText: '', pageText: '' };
      }
      if (js.includes('promptLen')) {
        return { stopVisible: false, sendDisabled: true, promptLen: 0 };
      }
      if (js.includes('fallbackMainText')) {
        return {
          stop: false,
          sendEnabled: true,
          sendFound: true,
          txt: 'Done',
          count: 1,
          usedFallback: false,
          hasError: false,
          hasContinue: false,
          hasRegenerate: false,
          isThinking: false,
          pageText: 'Done\nMedium\nChatGPT can make mistakes. Check important info.'
        };
      }
      if (js.includes('const codes = Array.from')) {
        return { codeBlocks: [] };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() {
      return 'https://chatgpt.com/g/g-p-test/c/mode-already-active';
    },
    async sendKey() {},
    async insertText() {},
    async moveMouse(x, y) {
      pointerEvents.push(`move:${x},${y}`);
    },
    async mouseDown(x, y) {
      pointerEvents.push(`down:${x},${y}`);
    },
    async mouseUp(x, y) {
      pointerEvents.push(`up:${x},${y}`);
    },
    async setFileInputFiles() {}
  };

  const controller = new ChatGPTController({
    page,
    vendorId: 'chatgpt',
    selectors: {
      promptTextarea: '#prompt-textarea',
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    }
  });

  const result = await controller.query({
    prompt: 'agentify',
    timeoutMs: 20_000,
    modeIntent: 'thinking'
  });

  assert.equal(result.text, 'Done');
  assert.equal(result.meta?.modeUsed, null);
  assert.equal(result.meta?.modeVerification, 'unverified');
  assert.equal(modeChecks, 1);
  assert.equal(pointerEvents.filter((item) => item.startsWith('down:')).length, 2);
});

test('chatgpt-controller: query fails closed when mode intent cannot be confirmed', async () => {
  const realNow = Date.now;
  let fakeNow = 6_000_000;
  Date.now = () => {
    fakeNow += 5_000;
    return fakeNow;
  };

  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes('mode_controls_not_found') && js.includes('clicked_mode_trigger') && js.includes('clicked_mode_option')) {
        return {
          active: false,
          action: 'none',
          reason: 'mode_controls_not_found',
          targetIntent: 'extended-pro',
          activeIntent: 'thinking',
          menuOpen: false,
          composerHints: ['thinking']
        };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() {
      return 'https://chatgpt.com/';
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
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    }
  });

  try {
    await assert.rejects(
      controller.query({ prompt: 'agentify', timeoutMs: 20_000, modeIntent: 'extended-pro' }),
      (error) => {
        assert.equal(error?.message, 'mode_intent_activation_failed');
        assert.equal(error?.data?.reason, 'mode_controls_not_found');
        assert.equal(error?.data?.targetIntent, 'extended-pro');
        return true;
      }
    );
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: response mode comes from its message metadata rather than the next prompt setting', async (t) => {
  const failed = (reason, detail = null) => ({ reason, detail });
  for (const { modelSlug = null, expectedMode = null, stalledCommand = null, unavailableUrl = false, readerShape = null, expectedReason = null, firstReads = [], stopOnRead = 0, expectedReads = 1, expectedFailures = null } of [
    { modelSlug: 'gpt-5-6-pro', expectedMode: 'extended-pro' },
    { modelSlug: 'gpt-6-thinking', expectedMode: 'thinking' },
    { modelSlug: 'gpt-6-2', expectedMode: 'instant' },
    // A failure another read may cure is read again, up to three reads in all.
    { expectedReason: 'conversation_response_not_seen', expectedReads: 3, expectedFailures: Array(3).fill(failed('conversation_response_not_seen')) },
    { modelSlug: 'gpt-5-6-pro', expectedMode: 'extended-pro', firstReads: [{ unavailable: 'conversation_body_unreadable', detail: 'No resource with given identifier found' }], expectedReads: 2, expectedFailures: [failed('conversation_body_unreadable', 'No resource with given identifier found')] },
    { modelSlug: 'gpt-5-6-pro', expectedMode: 'extended-pro', firstReads: [{ unavailable: 'page_reload_failed' }, { unavailable: 'conversation_response_status_503' }], expectedReads: 3, expectedFailures: [failed('page_reload_failed'), failed('conversation_response_status_503')] },
    // A final reason ends the read at once, although the next read would have named the mode.
    { modelSlug: 'gpt-5-6-pro', firstReads: [{ unavailable: 'answer_metadata_invalid' }], expectedReason: 'answer_metadata_invalid', expectedFailures: [failed('answer_metadata_invalid')] },
    { modelSlug: 'gpt-5-6-pro', firstReads: [{ unavailable: 'conversation_response_status_403' }], expectedReason: 'conversation_response_status_403', expectedFailures: [failed('conversation_response_status_403')] },
    // A stop requested for the query ends the reads, although the next read would have named the mode.
    { modelSlug: 'gpt-5-6-pro', firstReads: [{ unavailable: 'conversation_response_not_seen' }], stopOnRead: 1, expectedReason: 'conversation_response_not_seen', expectedFailures: [failed('conversation_response_not_seen')] },
    { modelSlug: 'gpt-6-mini', expectedReason: 'model_slug_unrecognized' },
    { modelSlug: 'gpt-5-6-pro', expectedMode: 'extended-pro', unavailableUrl: true },
    // A read that ran into the deadline is not repeated while its browser command is still pending.
    ...['Network.enable', 'Page.reload', 'Network.getResponseBody', 'Network.disable'].map((command) => ({ modelSlug: 'gpt-5-6-pro', stalledCommand: command, expectedReason: 'response_metadata_deadline', expectedFailures: [failed('response_metadata_deadline')] })),
    // The same holds when the deadline falls on a repeat read.
    { modelSlug: 'gpt-5-6-pro', stalledCommand: 'Page.reload', firstReads: [{ unavailable: 'conversation_response_not_seen' }], expectedReason: 'response_metadata_deadline', expectedReads: 2, expectedFailures: [failed('conversation_response_not_seen'), failed('response_metadata_deadline')] },
    // The real reader under the controller's deadline: its own timeout reason must reach the record.
    { readerShape: 'silent', expectedReason: 'conversation_response_not_seen', expectedReads: 3, expectedFailures: Array(3).fill(failed('conversation_response_not_seen')) },
    { readerShape: 'unfinished', expectedReason: 'conversation_body_timeout', expectedReads: 3, expectedFailures: Array(3).fill(failed('conversation_body_timeout')) },
    { readerShape: 'throws', expectedReason: 'response_metadata_read_failed', expectedReads: 3, expectedFailures: Array(3).fill(failed('response_metadata_read_failed', 'reader_crashed')) }
  ]) {
    await t.test(unavailableUrl ? 'captured answer does not need another URL read' : stalledCommand ? `stalled ${stalledCommand}${firstReads.length ? ' on a repeat read' : ''}` : readerShape ? `reader ${readerShape}` : firstReads.length ? `${firstReads.map((read) => read.unavailable).join(', ')} first${stopOnRead ? ', then a stop request' : ''}` : modelSlug || 'metadata unavailable', async () => {
  const realNow = Date.now;
  let fakeNow = 7_500_000;
  Date.now = () => {
    fakeNow += 1_000;
    return fakeNow;
  };

  let modeChecks = 0;
  let sendAttempted = false;
  const instantPageText = 'Answer received\nChatGPT can make mistakes. Check important info.\nLatest response\nMedium';
  let metadataRead = false;
  let metadataReads = 0;
  let verifyingPhases = 0;
  let readerStarted;
  let releaseCommand;
  let metadataOperation;
  let terminationCalls = 0;
  let urlReads = 0;
  let verificationStarted;
  const beganVerification = new Promise((resolve) => { verificationStarted = resolve; });
  const enteredReader = new Promise((resolve) => { readerStarted = resolve; });
  const blockedCommand = new Promise((resolve) => { releaseCommand = resolve; });
  const captureFromUnavailable = (entry) => {
    if (entry.unavailable === 'conversation_body_unreadable') {
      return { ok: false, reason: 'response_body_unreadable', ...(entry.detail ? { detail: entry.detail } : {}) };
    }
    if (entry.unavailable === 'page_reload_failed') return { ok: false, reason: 'trigger_failed' };
    if (entry.unavailable === 'conversation_response_not_seen') return { ok: false, reason: 'response_not_seen' };
    const statusMatch = /^conversation_response_status_(\d+)$/.exec(entry.unavailable || '');
    if (statusMatch) return { ok: false, reason: 'http_error', status: Number(statusMatch[1]) };
    if (entry.unavailable === 'answer_metadata_invalid') {
      return {
        ok: true,
        status: 200,
        body: {
          conversation_id: 'wrong-conversation',
          messages: [{ id: 'answer-message', author: { role: 'assistant' }, metadata: { model_slug: 'gpt-5-6-pro' } }]
        }
      };
    }
    return { ok: false, reason: entry.unavailable };
  };
  const page = {
    async captureNetworkJson({ matchUrl, trigger, timeoutMs }) {
      metadataRead = true;
      assert.equal(trigger, 'reload');
      assert.equal(matchUrl('https://chatgpt.com/backend-api/conversations/instant-mode-run'), true);
      readerStarted();
      metadataReads += 1;
      if (metadataReads === stopOnRead) await controller.requestStop();
      if (metadataReads <= firstReads.length) return captureFromUnavailable(firstReads[metadataReads - 1]);
      if (readerShape === 'throws') throw new Error('reader_crashed');
      if (stalledCommand) {
        metadataOperation = (async () => {
          const settled = await blockedCommand;
          const body = settled?.body ? JSON.parse(settled.body) : {};
          return { ok: true, status: 200, body };
        })();
        return await metadataOperation;
      }
      if (readerShape) {
        const handlers = new Map();
        metadataOperation = captureNetworkJsonOverCdp({
          matchUrl,
          trigger,
          timeoutMs,
          subscribe(method, handler) { handlers.set(method, handler); return () => handlers.delete(method); },
          async sendCommand(method) {
            if (method === 'Page.reload' && readerShape !== 'silent') {
              handlers.get('Network.responseReceived')?.({ requestId: 'owned', response: { status: 200, url: 'https://chatgpt.com/backend-api/conversations/instant-mode-run' } });
              if (readerShape !== 'unfinished') handlers.get('Network.loadingFinished')?.({ requestId: 'owned' });
            }
            if (method === 'Network.getResponseBody') return { body: JSON.stringify({ conversation_id: 'instant-mode-run', messages: [{ id: 'answer-message', author: { role: 'assistant' }, metadata: { model_slug: modelSlug } }] }) };
            return {};
          }
        });
        return await metadataOperation;
      }
      return modelSlug
        ? {
            ok: true,
            status: 200,
            body: {
              conversation_id: 'instant-mode-run',
              messages: [{ id: 'answer-message', author: { role: 'assistant' }, metadata: { model_slug: modelSlug, requested_model_slug: 'gpt-5-6-pro' } }]
            }
          }
        : { ok: false, reason: 'response_not_seen' };
    },
    async terminateEvaluation() { terminationCalls++; },
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes('mode_controls_not_found') && js.includes('clicked_mode_trigger') && js.includes('clicked_mode_option')) {
        modeChecks += 1;
        return {
          active: true,
          action: 'none',
          reason: 'mode_already_active',
          targetIntent: 'extended-pro',
          activeIntent: 'extended-pro',
          label: 'Extended Pro'
        };
      }
      if (js.includes("already_generating")) {
        sendAttempted = true;
        return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      }
      if (js.includes('return { count: nodes.length')) {
        return { count: 0, lastText: '', pageText: '' };
      }
      if (js.includes('promptLen')) {
        return { stopVisible: false, sendDisabled: true, promptLen: 0 };
      }
      if (js.includes('fallbackMainText')) {
        return {
          stop: false,
          sendEnabled: true,
          sendFound: true,
          txt: instantPageText,
          count: 1,
          usedFallback: false,
          hasError: false,
          hasContinue: false,
          hasRegenerate: false,
          isThinking: false,
          pageText: instantPageText,
          providerMessageId: 'answer-message',
          currentUrl: 'https://chatgpt.com/c/instant-mode-run'
        };
      }
      if (js.includes('const codes = Array.from')) {
        return { codeBlocks: [] };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() {
      urlReads++;
      if (unavailableUrl) await blockedCommand;
      return 'https://chatgpt.com/c/instant-mode-run';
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
    vendorId: 'chatgpt',
    navigationTimeoutMs: readerShape ? 20 : stalledCommand || unavailableUrl ? 5 : 30_000,
    responseSettlementTimeoutMs: readerShape ? 500 : 1,
    modeReadRetryDelayMs: 0,
    selectors: {
      promptTextarea: '#prompt-textarea',
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    }
  });

  let request;
  let cutoff;
  try {
    request = controller.runExclusive(async () => await controller.query({ prompt: 'agentify', timeoutMs: 20_000, modeIntent: 'extended-pro', onProgress: (progress) => { if (progress.phase === 'verifying_response_mode') { verifyingPhases += 1; verificationStarted(); } } }));
    let queued;
    let queuedEntered = false;
    if (stalledCommand) {
      await enteredReader;
      queued = controller.runExclusive(async () => { queuedEntered = true; });
      queued.catch(() => {});
    }
    if (unavailableUrl) await beganVerification;
    const result = unavailableUrl
      ? await Promise.race([request, new Promise((resolve) => { cutoff = setTimeout(() => resolve(null), 100); })])
      : await request;
    assert.ok(result, 'the captured answer returns without a later browser URL read');
    if (unavailableUrl) assert.equal(urlReads, 0);
    assert.equal(result.meta.modeUsed, expectedMode);
    const evidenceKept = Boolean(expectedMode) || expectedReason === 'model_slug_unrecognized';
    assert.equal(result.meta.actualModeSource, evidenceKept ? 'response_metadata' : null);
    assert.equal(result.meta.responseModeEvidence?.modelSlug || null, evidenceKept ? modelSlug : null);
    assert.equal(result.meta.modeVerification, expectedMode ? 'observed' : 'unverified');
    assert.equal(result.meta.modeVerificationReason, expectedReason || null);
    assert.deepEqual(result.meta.degradedFrom || null, expectedMode && expectedMode !== 'extended-pro' ? { modeIntent: 'extended-pro' } : null);
    assert.equal(result.text, instantPageText);
    assert.equal(metadataRead, true);
    assert.equal(metadataReads, expectedReads);
    assert.equal(verifyingPhases, expectedReads);
    assert.deepEqual(result.meta.modeReadFailures ?? null, expectedFailures);
    if (stalledCommand) {
      await assert.rejects(queued, (error) => error.code === 'tab_busy');
      assert.equal(queuedEntered, false);
      assert.equal(terminationCalls, 0);
      releaseCommand({ body: JSON.stringify({ conversation_id: 'instant-mode-run', messages: [{ id: 'answer-message', author: { role: 'assistant' }, metadata: { model_slug: modelSlug } }] }) });
      await metadataOperation;
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(await controller.runExclusive(async () => 'released'), 'released');
    }
  } finally {
    clearTimeout(cutoff);
    releaseCommand({});
    await request?.catch(() => {});
    Date.now = realNow;
  }

  assert.equal(modeChecks >= 1, true);
  assert.equal(sendAttempted, true);
    });
  }
});

test('chatgpt-controller: query fails closed when model intent cannot be confirmed', async () => {
  const realNow = Date.now;
  let fakeNow = 6_500_000;
  Date.now = () => {
    fakeNow += 5_000;
    return fakeNow;
  };

  let sendAttempted = false;
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes("already_generating")) {
        sendAttempted = true;
        return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      }
      if (js.includes('model_controls_not_found') && js.includes('clicked_model_trigger') && js.includes('clicked_model_option')) {
        return {
          active: false,
          action: 'none',
          reason: 'model_controls_not_found',
          targetIntent: 'gpt-5.4-pro',
          activeIntent: 'gpt-5.5-pro',
          menuOpen: false,
          composerHints: ['gpt-5.5 pro']
        };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() {
      return 'https://chatgpt.com/';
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
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    }
  });

  try {
    await assert.rejects(
      controller.query({ prompt: 'agentify', timeoutMs: 20_000, modelIntent: 'gpt-5.4-pro' }),
      (error) => {
        assert.equal(error?.message, 'model_intent_activation_failed');
        assert.equal(error?.data?.reason, 'model_controls_not_found');
        assert.equal(error?.data?.targetIntent, 'gpt-5.4-pro');
        return true;
      }
    );
    assert.equal(sendAttempted, false);
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: model intent fails fast when no generation or Configure control is actionable', async () => {
  let modelChecks = 0;
  let modelClicks = 0;
  let sendAttempted = false;
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes("already_generating")) {
        sendAttempted = true;
        return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      }
      if (js.includes('model_generation_picker_unavailable') && js.includes('isModeOnlyModelPickerState')) {
        modelChecks += 1;
        if (modelChecks === 1) {
          return {
            active: false,
            action: 'pointer_trigger',
            reason: 'clicked_model_trigger',
            targetIntent: 'gpt-5.4-pro',
            activeIntent: null,
            label: 'ChatGPT model-switcher-dropdown-button',
            rect: { x: 56, y: 30, w: 132, h: 36 },
            signature: '56:30:132:36:ChatGPT model-switcher-dropdown-button',
            menuOpen: false
          };
        }
        return {
          active: false,
          action: 'unavailable',
          reason: 'model_generation_picker_unavailable',
          targetIntent: 'gpt-5.4-pro',
          activeIntent: null,
          menuOpen: true,
          menuText: 'Latest Instant For everyday chats Thinking For complex questions Pro Research-grade intelligence',
          optionHints: ['latest', 'instant for everyday chats', 'thinking for complex questions', 'pro research-grade intelligence']
        };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() {
      return 'https://chatgpt.com/';
    },
    async sendKey() {},
    async insertText() {},
    async moveMouse() {},
    async mouseDown() {
      modelClicks += 1;
    },
    async mouseUp() {},
    async setFileInputFiles() {}
  };

  const controller = new ChatGPTController({
    page,
    selectors: {
      promptTextarea: '#prompt-textarea',
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]',
      chatModeButton: '[data-testid="model-switcher-dropdown-button"]',
      chatModeMenu: '[role="menu"]',
      chatModeOption: '[role="menuitem"]'
    }
  });

  await assert.rejects(
    controller.query({ prompt: 'agentify', timeoutMs: 20_000, modelIntent: 'gpt-5.4-pro' }),
    (error) => {
      assert.equal(error?.message, 'model_intent_activation_failed');
      assert.equal(error?.data?.reason, 'model_generation_picker_unavailable');
      assert.equal(error?.data?.targetIntent, 'gpt-5.4-pro');
      assert.match(error?.data?.state?.menuText || '', /Latest Instant/);
      return true;
    }
  );
  assert.equal(modelChecks, 2);
  assert.equal(modelClicks, 1);
  assert.equal(sendAttempted, false);
});

test('chatgpt-controller: query rejects unrelated Pro-labeled UI as mode confirmation', async () => {
  const realNow = Date.now;
  let fakeNow = 7_000_000;
  Date.now = () => {
    fakeNow += 5_000;
    return fakeNow;
  };

  let sendAttempted = false;
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes("already_generating")) {
        sendAttempted = true;
        return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      }
      if (js.includes('mode_controls_not_found') && js.includes('clicked_mode_trigger') && js.includes('clicked_mode_option')) {
        return {
          active: true,
          action: 'none',
          reason: 'mode_latched_after_click',
          targetIntent: 'extended-pro',
          activeIntent: 'extended-pro',
          label: 'pro feedback'
        };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() {
      return 'https://chatgpt.com/';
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
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    }
  });

  try {
    await assert.rejects(
      controller.query({ prompt: 'agentify', timeoutMs: 20_000, modeIntent: 'extended-pro' }),
      (error) => {
        assert.equal(error?.message, 'mode_intent_activation_failed');
        assert.equal(error?.data?.reason, 'mode_activation_untrusted');
        return true;
      }
    );
    assert.equal(sendAttempted, false);
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: query treats creating-image placeholders as still generating until the final response arrives', async () => {
  let waitForAssistantChecks = 0;
  const realNow = Date.now;
  let fakeNow = 3_000_000;
  Date.now = () => {
    fakeNow += 500;
    return fakeNow;
  };

  try {
    const page = {
      async navigate() {},
      async evaluate(js) {
        if (js.includes('const hasTurnstile')) return readyState();
        if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
        if (js.includes("already_generating")) {
          return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
        }
        if (js.includes('return { count: nodes.length')) {
          return { count: 0, lastText: '', pageText: '' };
        }
        if (js.includes('promptLen')) {
          return { stopVisible: false, sendDisabled: true, promptLen: 0 };
        }
        if (js.includes('fallbackMainText')) {
          waitForAssistantChecks += 1;
          if (waitForAssistantChecks <= 3) {
            return {
              stop: false,
              sendEnabled: true,
              sendFound: true,
              txt: 'Creating image\\n\\nThinking',
              count: 1,
              usedFallback: false,
              hasError: false,
              hasContinue: false,
              hasRegenerate: false,
              isThinking: false,
              pageText: 'Creating image\\n\\nThinking',
              currentUrl: 'https://chatgpt.com/g/g-p-test/c/image-thread'
            };
          }
          return {
            stop: false,
            sendEnabled: true,
            sendFound: true,
            txt: 'Final image ready',
            count: 1,
            usedFallback: false,
            hasError: false,
            hasContinue: false,
            hasRegenerate: false,
            isThinking: false,
            pageText: 'Final image ready',
            currentUrl: 'https://chatgpt.com/g/g-p-test/c/image-thread'
          };
        }
        if (js.includes('const codes = Array.from')) {
          return { codeBlocks: [] };
        }
        throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
      },
      async getUrl() {
        return 'https://chatgpt.com/g/g-p-test/c/image-thread';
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
        sendButton: 'button[data-testid="send-button"]',
        stopButton: 'button[data-testid="stop-button"]',
        assistantMessage: '[data-message-author-role="assistant"]'
      }
    });

    const result = await controller.query({ prompt: 'make image', timeoutMs: 20_000 });
    assert.equal(result.text, 'Final image ready');
    assert.equal(waitForAssistantChecks >= 4, true);
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: image-generation queries keep waiting while fallback text is still thinking without image output', async () => {
  let waitForAssistantChecks = 0;
  const realNow = Date.now;
  let fakeNow = 4_000_000;
  Date.now = () => {
    fakeNow += 500;
    return fakeNow;
  };

  try {
    const page = {
      async navigate() {},
      async evaluate(js) {
        if (js.includes('const hasTurnstile')) return readyState();
        if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
        if (js.includes("already_generating")) {
          return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
        }
        if (js.includes('return { count: nodes.length')) {
          return { count: 0, lastText: '', pageText: '' };
        }
        if (js.includes('promptLen')) {
          return { stopVisible: false, sendDisabled: true, promptLen: 0 };
        }
        if (js.includes('fallbackMainText')) {
          waitForAssistantChecks += 1;
          if (waitForAssistantChecks <= 3) {
            return {
              stop: false,
              sendEnabled: true,
              sendFound: true,
              txt: 'Generate the icon\\n\\nSketching it out\\n\\nThinking',
              count: 1,
              usedFallback: false,
              hasError: false,
              hasContinue: false,
              hasRegenerate: false,
              isThinking: false,
              imageCandidateCount: 0,
              pageText: 'Generate the icon\\n\\nSketching it out\\n\\nThinking',
              currentUrl: 'https://chatgpt.com/g/g-p-test/c/image-thread'
            };
          }
          return {
            stop: false,
            sendEnabled: true,
            sendFound: true,
            txt: 'Final image ready',
            count: 1,
            usedFallback: false,
            hasError: false,
            hasContinue: false,
            hasRegenerate: false,
            isThinking: false,
            imageCandidateCount: 1,
            pageText: 'Final image ready',
            currentUrl: 'https://chatgpt.com/g/g-p-test/c/image-thread'
          };
        }
        if (js.includes('const codes = Array.from')) {
          return { codeBlocks: [] };
        }
        throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
      },
      async getUrl() {
        return 'https://chatgpt.com/g/g-p-test/c/image-thread';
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
        sendButton: 'button[data-testid="send-button"]',
        stopButton: 'button[data-testid="stop-button"]',
        assistantMessage: '[data-message-author-role="assistant"]'
      }
    });

    const result = await controller.query({ prompt: 'make image', timeoutMs: 20_000, imageGeneration: true });
    assert.equal(result.text, 'Final image ready');
    assert.equal(waitForAssistantChecks >= 4, true);
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: image-generation queries do not treat loader canvases as final images', async () => {
  let waitForAssistantChecks = 0;
  const realNow = Date.now;
  let fakeNow = 5_000_000;
  Date.now = () => {
    fakeNow += 500;
    return fakeNow;
  };

  try {
    const page = {
      async navigate() {},
      async evaluate(js) {
        if (js.includes('const hasTurnstile')) return readyState();
        if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
        if (js.includes("already_generating")) {
          return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
        }
        if (js.includes('return { count: nodes.length')) {
          return { count: 0, lastText: '', pageText: '' };
        }
        if (js.includes('promptLen')) {
          return { stopVisible: false, stopCount: 0, sendDisabled: true, promptLen: 0 };
        }
        if (js.includes('fallbackMainText')) {
          waitForAssistantChecks += 1;
          if (waitForAssistantChecks <= 5) {
            return {
              stop: false,
              sendEnabled: true,
              sendFound: true,
              txt: 'Generating a more detailed image — hang tight.\\n\\nThinking',
              count: 1,
              usedFallback: false,
              hasError: false,
              hasContinue: false,
              hasRegenerate: false,
              isThinking: false,
              imageCandidateCount: 1,
              pageText: 'Generating a more detailed image — hang tight.\\n\\nThinking',
              currentUrl: 'https://chatgpt.com/g/g-p-test/c/image-thread'
            };
          }
          return {
            stop: false,
            sendEnabled: true,
            sendFound: true,
            txt: 'Stopped thinking\\nEdit',
            count: 1,
            usedFallback: false,
            hasError: false,
            hasContinue: false,
            hasRegenerate: false,
            isThinking: false,
            imageCandidateCount: 1,
            pageText: 'Stopped thinking\\nEdit',
            currentUrl: 'https://chatgpt.com/g/g-p-test/c/image-thread'
          };
        }
        if (js.includes('const codes = Array.from')) {
          return { codeBlocks: [] };
        }
        throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
      },
      async getUrl() {
        return 'https://chatgpt.com/g/g-p-test/c/image-thread';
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
        sendButton: 'button[data-testid="send-button"]',
        stopButton: 'button[data-testid="stop-button"]',
        assistantMessage: '[data-message-author-role="assistant"]'
      }
    });

    const result = await controller.query({ prompt: 'make image', timeoutMs: 20_000, imageGeneration: true });
    assert.equal(result.text, 'Stopped thinking\\nEdit');
    assert.equal(waitForAssistantChecks >= 6, true);
  } finally {
    Date.now = realNow;
  }
});

function composerInputPage({
  textarea = false,
  remountOnClick = false,
  refuseFocus = false,
  discardInput = false,
  flattenLines = false,
  lateNewlines = false,
  inlineCodeInputRule = false,
  nativeComposer = false,
  transformInput = (text) => text
} = {}) {
  let draft = 'Old draft from another request';
  let selected = false;
  let pendingNewline = false;
  const clicks = [];
  const keyTargets = [];
  const nativeReplacements = [];
  const document = { activeElement: { tagName: 'BODY' } };
  const makeEditor = () => {
    const node = {
      isContentEditable: !textarea,
      disabled: false,
      readOnly: false,
      get value() { return draft; },
      get innerText() { return textarea ? draft : draft.replace(/\n/g, '\n\n'); },
      get textContent() { return draft; },
      getAttribute(name) {
        return { 'aria-label': 'Message ChatGPT', role: 'textbox', contenteditable: textarea ? null : 'true' }[name] ?? null;
      },
      matches(selector) { return textarea && /textarea/.test(selector); },
      contains(node) { return node === this; },
      focus() { if (!refuseFocus) document.activeElement = this; },
      getBoundingClientRect() { return { x: 418, y: -195, width: 553, height: 728 }; }
    };
    if (nativeComposer) node.__reactFiber$fixture = {
      memoizedProps: { composerController: {
        view: { dom: nativeComposer === 'other' ? {} : node },
        updateLiteralText(text) { draft = transformInput(text); nativeReplacements.push(text); }
      } },
      return: null
    };
    return node;
  };
  let editor = makeEditor();
  document.querySelectorAll = () => [editor];
  return {
    clicks,
    keyTargets,
    nativeReplacements,
    get draft() { return draft; },
    async getUrl() { return 'https://chatgpt.com/'; },
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('missing_prompt_textarea')) {
        return vm.runInNewContext(js, {
          document,
          window: {
            innerWidth: 1100,
            innerHeight: 768,
            getComputedStyle: () => ({ display: 'block', visibility: 'visible' })
          }
        });
      }
      if (js.includes('already_generating')) throw new Error('reached_send_boundary');
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async sendKey(key, options = {}) {
      keyTargets.push(document.activeElement === editor);
      if (document.activeElement !== editor || discardInput) return;
      if (key === 'A' && options.modifiers?.some((value) => ['meta', 'control'].includes(value))) selected = true;
      if (key === 'Backspace' && selected) { draft = ''; selected = false; }
      if (key === 'Return' && options.modifiers?.includes('shift')) {
        if (lateNewlines) pendingNewline = true;
        else draft += flattenLines ? ' ' : '\n';
      }
    },
    async insertText(text) {
      if (document.activeElement === editor && !discardInput) draft += transformInput(text);
      if (inlineCodeInputRule && (text === '`' || /^`[^`]+`$/.test(text))) {
        draft = draft.replace(/`([^`]+)`$/, '$1');
      }
      // A newline overtaken by the text typed after it, as an unordered input channel allows.
      if (pendingNewline) { draft += '\n'; pendingNewline = false; }
    },
    async moveMouse() {},
    async mouseDown() {},
    async mouseUp(x, y) {
      clicks.push({ x, y });
      // Closing a mode popup can blur or replace the editor.
      document.activeElement = { tagName: 'BODY' };
      if (remountOnClick) editor = makeEditor();
    }
  };
}

function composerInputController(page) {
  return new ChatGPTController({ page, selectors: { promptTextarea: '[role="textbox"]' } });
}

async function nativeSubmitterFixture(t, { tag = 'button', type = 'submit', foreignForm = false, changeType = false, secondary = false, disabledChecks = 0, submitReadyTimeoutMs, expectError = null } = {}) {
  const realNow = Date.now;
  let now = 15_000_000;
  Date.now = () => now += 1_000;
  t.after(() => { Date.now = realNow; });
  modePickerNodes = [];
  const dom = buildModePickerDom({ composerMode: 'chat', surfaceSwitcher: true });
  const prompt = modePickerNodes.find(node => node.tagName === 'textarea');
  const form = makeModePickerNode({ tag: 'form', parent: dom.document.body });
  prompt.parent = form;
  prompt.focus = () => { dom.document.activeElement = prompt; };
  const file = makeModePickerNode({
    tag: 'button', text: 'review-run2.txt', attrs: { title: 'review-run2.txt', type: foreignForm ? 'submit' : 'button' },
    tokens: ['button[title*="run" i]', 'button'], parent: form,
    rect: { x: 430, y: 700, w: 240, h: 30 }
  });
  if (foreignForm) Object.defineProperty(file, 'form', { get: () => ({}) });
  const send = makeModePickerNode({
    tag, text: 'Send', attrs: { 'data-testid': 'send-button', ...(type === null ? {} : { type }) },
    tokens: ['[data-testid="send-button"]', 'button', 'input'], parent: form,
    rect: { x: 1000, y: 800, w: 40, h: 40 }
  });
  modePickerNodes.push(form, ...(changeType ? [] : [file]), send);
  let sent = false;
  const submissions = [];
  const clicks = [];
  const decisions = [];
  const keys = [];
  file.click = () => { clicks.push(file); };
  form.requestSubmit = candidate => {
    if (candidate.form !== form) throw new Error('submitter_belongs_to_another_form');
    if (candidate.type !== 'submit' && candidate.type !== 'image') throw new TypeError('not_a_submit_button');
    assert.equal(candidate, send, 'Only the message submit control may submit this form');
    submissions.push(candidate);
    if (!secondary || submissions.length === 2) sent = true;
  };
  const page = composerInputPage({ textarea: true });
  const originalEvaluate = page.evaluate.bind(page);
  const originalMouseUp = page.mouseUp.bind(page);
  let phase = null;
  let chooseChecks = 0;
  page.evaluate = async js => {
    if (js.includes('already_generating')) {
      chooseChecks += 1;
      send.disabled = chooseChecks <= disabledChecks;
    }
    if (js.includes('already_generating') || js.includes('form.requestSubmit(submitBtn);') || js.includes('prompt?.focus?.();')) {
      prompt.value = sent ? '' : page.draft;
      prompt.textContent = prompt.value;
      prompt.innerText = prompt.value;
      return vm.runInNewContext(js, dom);
    }
    if (js.includes('promptLen') && js.includes('freshStopCount')) return { promptLen: sent ? 0 : page.draft.length, freshStopCount: sent ? 1 : 0, sendDisabled: sent };
    return await originalEvaluate(js);
  };
  const originalSendKey = page.sendKey.bind(page);
  page.sendKey = async (key, options) => {
    if (phase === 'sending_prompt' && key === 'Enter') {
      assert.equal(dom.document.activeElement, prompt, 'Keyboard retry must target the composer');
      keys.push(key);
      sent = true;
      return;
    }
    return await originalSendKey(key, options);
  };
  page.mouseUp = async (x, y) => {
    if (phase !== 'sending_prompt') return await originalMouseUp(x, y);
    if (x === 1020 && y === 820) {
      clicks.push(send);
      if (!secondary) sent = true;
    } else clicks.push(file);
  };
  const controller = new ChatGPTController({ page, vendorId: 'chatgpt', submitReadyTimeoutMs, selectors: {
    promptTextarea: '#prompt-textarea',
    sendButton: 'button[title*="run" i], [data-testid="send-button"], input[type="submit"], input[type="image"]',
    stopButton: '[data-testid="stop-button"]'
  } });
  const sending = controller.send({ text: 'fixture', onProgress: patch => {
    phase = patch.phase || phase;
    if (patch.sendDebug?.stage === 'choose_action') {
      decisions.push(patch.sendDebug);
      if (changeType) send.attrs.type = 'button';
    }
  } });
  if (expectError) {
    await assert.rejects(sending, { message: expectError });
    return { submissions, clicks, keys, send, chooseChecks };
  }
  const result = await sending;
  assert.equal(result.ok, true);
  assert.equal(sent, true);
  assert.ok(clicks.every(node => node === send), 'The file card must never be clicked to submit');
  assert.equal(decisions[0].requestSubmit, type !== 'button');
  if (type !== 'button') assert.equal(decisions[0].submitter.testId, 'send-button');
  return { submissions, clicks, keys, send, chooseChecks };
}

// A file still uploading keeps ChatGPT's Send disabled; seen 2026-12-09 with nine
// attachments, when the send pressed Enter on the disabled composer instead.
test('chatgpt-controller: send waits for the composer submit control to enable', async t => {
  const { submissions, clicks, keys, chooseChecks } = await nativeSubmitterFixture(t, { disabledChecks: 2 });
  assert.equal(chooseChecks, 3);
  assert.equal(submissions.length, 1);
  assert.equal(clicks.length, 0);
  assert.equal(keys.length, 0);
});

test('chatgpt-controller: send fails closed when the composer submit control stays disabled', async t => {
  const { submissions, clicks, keys } = await nativeSubmitterFixture(t, {
    disabledChecks: Infinity, submitReadyTimeoutMs: 4_000, expectError: 'composer_submit_disabled'
  });
  assert.equal(submissions.length, 0);
  assert.equal(clicks.length, 0);
  assert.equal(keys.length, 0);
});

for (const [name, options] of [
  ['submit button', {}],
  ['implicit submit button', { type: null }],
  ['submit input', { tag: 'input', type: 'submit' }],
  ['image input', { tag: 'input', type: 'image' }],
  ['JavaScript Send button', { type: 'button' }],
  ['control owned by another form', { foreignForm: true }],
  ['control changed after selection', { changeType: true }],
  ['secondary submission', { secondary: true }],
  ['unacknowledged JavaScript Send button', { type: 'button', secondary: true }]
]) {
  test(`chatgpt-controller: native form submission rejects file controls with ${name}`, async t => {
    const { submissions, clicks, keys } = await nativeSubmitterFixture(t, options);
    if (options.type === 'button' || options.changeType) assert.equal(submissions.length, 0);
    else assert.equal(submissions.length, options.secondary ? 2 : 1);
    if (options.type === 'button' || options.changeType) assert.equal(clicks.length, 1);
    assert.equal(keys.length, options.type === 'button' && options.secondary ? 1 : 0);
  });
}

test('chatgpt-controller: prompt replacement clicks inside the viewport and refocuses the current editor', async () => {
  const page = composerInputPage({ remountOnClick: true });
  await assert.rejects(composerInputController(page).send({ text: 'The intended request' }), /reached_send_boundary/);
  assert.equal(page.draft, 'The intended request');
  assert.ok(page.keyTargets.every(Boolean), 'every typing key must reach the current editor');
  assert.ok(page.clicks.every(({ x, y }) => x >= 0 && x < 1100 && y >= 0 && y < 768));
});

test('chatgpt-controller: prompt replacement rejects an editor that refuses focus', async () => {
  const page = composerInputPage({ refuseFocus: true });
  await assert.rejects(composerInputController(page).send({ text: 'The intended request' }), /prompt_focus_failed/);
  assert.equal(page.keyTargets.length, 0);
});

test('chatgpt-controller: prompt replacement rejects a nonempty inherited draft when input is ignored', async () => {
  const page = composerInputPage({ discardInput: true });
  await assert.rejects(composerInputController(page).send({ text: 'The intended request' }), (error) => {
    assert.equal(error.message, 'prompt_staging_failed');
    assert.equal(JSON.stringify(error.data).includes(page.draft), false);
    return true;
  });
});

test('chatgpt-controller: prompt replacement rejects changed punctuation despite identical letters and digits', async () => {
  const page = composerInputPage({ transformInput: (text) => text.replace('+', '-') });
  await assert.rejects(composerInputController(page).send({ text: '1+2' }), (error) => {
    assert.equal(error.message, 'prompt_staging_failed');
    assert.equal(error.data.firstDifference.at, 1);
    assert.equal(error.data.firstDifference.expected, '+2');
    return true;
  });
});

test('chatgpt-controller: prompt replacement accepts rich-editor paragraph spacing', async () => {
  const page = composerInputPage();
  await assert.rejects(composerInputController(page).send({ text: 'First paragraph\n\nSecond paragraph' }), /reached_send_boundary/);
  assert.equal(page.draft.replace(/\s+/gu, ' ').trim(), 'First paragraph Second paragraph');
});

test('chatgpt-controller: short inline code keeps its literal delimiters', async () => {
  const page = composerInputPage({ inlineCodeInputRule: true, nativeComposer: true });
  const prompt = 'Use `value` here.';
  await assert.rejects(composerInputController(page).send({ text: prompt }), /reached_send_boundary/);
  assert.equal(page.draft, prompt);
  assert.deepEqual(page.nativeReplacements, [prompt]);
});

test('chatgpt-controller: a bare inline-code line keeps its literal delimiters', async () => {
  const page = composerInputPage({ inlineCodeInputRule: true, nativeComposer: true });
  const prompt = '`value`';
  await assert.rejects(composerInputController(page).send({ text: prompt }), /reached_send_boundary/);
  assert.equal(page.draft, prompt);
});

test('chatgpt-controller: native composer replacement stays bound to the focused editor', async () => {
  const page = composerInputPage({ inlineCodeInputRule: true, nativeComposer: 'other' });
  await assert.rejects(composerInputController(page).send({ text: '`value`' }), /prompt_staging_failed/);
  assert.equal(page.nativeReplacements.length, 0);
});

test('chatgpt-controller: native composer replacement still rejects changed text', async () => {
  const page = composerInputPage({ nativeComposer: true, transformInput: text => text.replace('+', '-') });
  await assert.rejects(composerInputController(page).send({ text: '1+2' }), /prompt_staging_failed/);
});

test('chatgpt-controller: native composer exceptions do not retry or send a changed draft', async () => {
  const page = composerInputPage({ nativeComposer: true });
  const failure = new Error('native_replacement_failed');
  page.nativeReplacements.push = () => { throw failure; };
  await assert.rejects(composerInputController(page).send({ text: 'New draft' }), error => error === failure);
  assert.equal(page.draft, 'New draft');
  assert.equal(page.keyTargets.length, 0);
});

test('chatgpt-controller: prompt replacement rejects flattened lines', async () => {
  const page = composerInputPage({ textarea: true, flattenLines: true });
  await assert.rejects(composerInputController(page).send({ text: 'First line\nSecond line' }), (error) => {
    assert.equal(error.message, 'prompt_staging_failed');
    assert.deepEqual({ ...error.data.firstDifference }, { at: 10, line: 2, expected: '\nSecond line' });
    return true;
  });
});

test('chatgpt-controller: prompt replacement names the line a late rich-editor newline displaced', async () => {
  const page = composerInputPage({ lateNewlines: true });
  await assert.rejects(composerInputController(page).send({ text: 'Intro\n\nFirst line\nSecond line' }), (error) => {
    assert.equal(error.message, 'prompt_staging_failed');
    // Both newlines wait for "F" and land after it as one; the blank line folds
    // away, so the difference is at the space that stands for the break before line 3.
    assert.deepEqual({ ...error.data.firstDifference }, { at: 5, line: 3, expected: ' First line Second line' });
    return true;
  });
});

test('chatgpt-controller: prompt replacement counts folded line breaks when naming a later line', async () => {
  const page = composerInputPage({ transformInput: (text) => text === 'f' ? 'Ω' : text });
  await assert.rejects(composerInputController(page).send({ text: 'abc\n\ndef\nghi' }), (error) => {
    assert.equal(error.message, 'prompt_staging_failed');
    assert.deepEqual({ ...error.data.firstDifference }, { at: 6, line: 3, expected: 'f ghi' });
    return true;
  });
});

test('chatgpt-controller: prompt replacement rejects missing indentation on the first line', async () => {
  const page = composerInputPage({ textarea: true, transformInput: (text) => text === ' ' ? '' : text });
  await assert.rejects(composerInputController(page).send({ text: '  code' }), /prompt_staging_failed/);
});

test('chatgpt-controller: prompt replacement checks textarea values', async () => {
  const page = composerInputPage({ textarea: true });
  await assert.rejects(composerInputController(page).send({ text: 'The intended request' }), /reached_send_boundary/);
  assert.equal(page.draft, 'The intended request');
});

test('chatgpt-controller: send fails when the prompt never stages in the active composer', async () => {
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes("already_generating")) {
        return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 0 };
      }
      if (js.includes('promptLen')) {
        return { stopVisible: false, sendDisabled: true, promptLen: 0 };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() {
      return 'https://chatgpt.com/';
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
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    }
  });

  await assert.rejects(
    controller.send({ text: 'agentify', timeoutMs: 5_000 }),
    /missing_staged_prompt/
  );
});

for (const failedStage of ['open_picker', 'inject_files', 'wait_upload']) {
  test(`chatgpt-controller: attachment evidence identifies ${failedStage} without submitting`, async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-attachment-stage-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const attachment = path.join(dir, 'fixture.txt');
    const text = 'private synthetic attachment body';
    await fs.writeFile(attachment, text);
    const realNow = Date.now;
    let now = 1_000_000;
    Date.now = () => now += 1_000;
    t.after(() => { Date.now = realNow; });
    let sendEvaluations = 0;
    const page = {
      getUrl: async () => 'https://chatgpt.com/',
      evaluate: async (js, options = {}) => {
        if (js.includes('const hasTurnstile')) return readyState();
        const stage = js.includes('upload_menu_item_visible') ? 'open_picker'
          : js.includes('const fileData =') ? 'inject_files'
          : js.includes('const dialogBtn = Array.from') ? 'wait_upload' : null;
        if (stage) {
          assert.equal(options.captureExceptions, true);
          if (stage === failedStage) throw rendererEvaluationError({
            text: 'Uncaught', exception: { className: 'TypeError', description: 'TypeError: synthetic_failure' }
          });
          if (stage === 'open_picker') return { action: 'file_input_ready' };
          return { ok: true, count: 1 };
        }
        if (js.includes('already_generating')) sendEvaluations++;
        throw new Error('unexpected_attachment_evaluation');
      }
    };
    const controller = new ChatGPTController({ page, selectors: { promptTextarea: '#prompt-textarea', sendButton: '[data-testid="send-button"]' } });
    await assert.rejects(controller.query({ prompt: 'fixture', attachments: [attachment] }), error => {
      assert.equal(error.message, 'attachment_upload_failed');
      assert.equal(error.data.reason, 'renderer_exception');
      assert.equal(error.attachmentDebug.stage, failedStage);
      assert.deepEqual(error.attachmentDebug.inputs, [{ name: 'fixture.txt', bytes: Buffer.byteLength(text), sha256: crypto.createHash('sha256').update(text).digest('hex') }]);
      assert.equal(error.attachmentDebug.exception.source, 'renderer');
      assert.equal(JSON.stringify(error.attachmentDebug).includes(text), false);
      return true;
    });
    assert.equal(sendEvaluations, 0);
  });
}

test('chatgpt-controller: query fails when attachment upload stays pending', async () => {
  const realNow = Date.now;
  let fakeNow = 2_000_000;
  const progress = [];
  const pointerEvents = [];
  Date.now = () => {
    fakeNow += 1_000;
    return fakeNow;
  };
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-attach-pending-'));
  const attachment = path.join(dir, 'PROGRESS.md');
  await fs.writeFile(attachment, '# progress\n', 'utf8');

  try {
    const page = {
      async navigate() {},
      async evaluate(js) {
        if (js.includes('const hasTurnstile')) return readyState();
        if (js.includes('const fileData =')) return { ok: true, count: 1 };
        if (js.includes('upload_menu_item_visible')) return { action: 'upload_menu_item_ready', reason: 'upload_menu_item_visible', label: 'add files' };
        if (js.includes('const dialogBtn = Array.from')) {
          return {
            dismissed: false,
            done: false,
            pending: true,
            pendingText: 'Upload 0%',
            dialogText: '',
            chipCount: 1,
            attachmentControlCount: 0
          };
        }
        throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
      },
      async getUrl() {
        return 'https://chatgpt.com/g/g-p-test/c/existing';
      },
      async sendKey() {},
      async insertText() {},
      async moveMouse(x, y) {
        pointerEvents.push(`move:${x},${y}`);
      },
      async mouseDown(x, y) {
        pointerEvents.push(`down:${x},${y}`);
      },
      async mouseUp() {},
      async setFileInputFiles() {}
    };

    const controller = new ChatGPTController({
      page,
      selectors: {
        promptTextarea: '#prompt-textarea',
        sendButton: 'button[data-testid="send-button"]',
        stopButton: 'button[data-testid="stop-button"]',
        assistantMessage: '[data-message-author-role="assistant"]'
      }
    });

    await assert.rejects(
      controller.query({
        prompt: 'agentify',
        attachments: [attachment],
        timeoutMs: 20_000,
        onProgress: async (patch) => {
          progress.push(patch);
        }
      }),
      /attachment_upload_stalled/
    );
    assert.equal(progress.some((patch) => patch?.attachmentDebug?.stage === 'open_picker' && patch?.attachmentDebug?.source === 'upload_menu_item_ready'), true);
    assert.equal(progress.some((patch) => patch?.attachmentDebug?.stage === 'inject_files'), true);
    assert.equal(progress.some((patch) => patch?.attachmentDebug?.stage === 'wait_upload' && patch?.attachmentDebug?.pendingText === 'Upload 0%'), true);
    assert.equal(pointerEvents.some((event) => event.startsWith('down:')), false);
  } finally {
    Date.now = realNow;
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('chatgpt-controller: query fails fast on direct Add files controls that can open native picker', async () => {
  const realNow = Date.now;
  let fakeNow = 5_000_000;
  Date.now = () => {
    fakeNow += 5_000;
    return fakeNow;
  };
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-attach-direct-add-'));
  const attachment = path.join(dir, 'PROGRESS.md');
  await fs.writeFile(attachment, '# progress\n', 'utf8');
  let clicked = false;
  let fallbackCalled = false;

  try {
    const page = {
      async navigate() {},
      async evaluate(js) {
        if (js.includes('const hasTurnstile')) return readyState();
        if (js.includes('const fileData =')) return { ok: false, error: 'no_file_input' };
        if (js.includes('upload_menu_item_visible')) {
          return {
            action: 'none',
            reason: 'upload_file_input_not_available',
            label: 'add files',
            menuOpen: false
          };
        }
        throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
      },
      async getUrl() {
        return 'https://chatgpt.com/g/g-p-test/c/existing';
      },
      async sendKey() {},
      async insertText() {},
      async moveMouse() {},
      async mouseDown() {
        clicked = true;
      },
      async mouseUp() {},
      async setFileInputFiles() {
        fallbackCalled = true;
        throw new Error('missing_file_input');
      }
    };

    const controller = new ChatGPTController({
      page,
      selectors: {
        promptTextarea: '#prompt-textarea',
        sendButton: 'button[data-testid="send-button"]',
        stopButton: 'button[data-testid="stop-button"]',
        assistantMessage: '[data-message-author-role="assistant"]'
      }
    });

    await assert.rejects(
      controller.query({ prompt: 'agentify', attachments: [attachment], timeoutMs: 20_000 }),
      /attachment_input_unavailable/
    );
    assert.equal(clicked, false);
    assert.equal(fallbackCalled, false);
  } finally {
    Date.now = realNow;
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('chatgpt-controller: query fails when attachment dialog blocks upload', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-attach-dialog-'));
  const attachment = path.join(dir, 'PROGRESS.md');
  await fs.writeFile(attachment, '# progress\n', 'utf8');
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('const fileData =')) return { ok: true, count: 1 };
      if (js.includes('upload_menu_item_visible')) return { action: 'upload_menu_item_ready', reason: 'upload_menu_item_visible', label: 'add files' };
      if (js.includes("const closeBtn = document.querySelector")) return true;
        if (js.includes('const dialogBtn = Array.from')) {
          return {
            dismissed: true,
            done: false,
            pending: false,
            pendingText: '',
            dialogText: "You've already uploaded this file.",
            chipCount: 1,
            attachmentControlCount: 1
          };
        }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() {
      return 'https://chatgpt.com/g/g-p-test/c/existing';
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
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    }
  });

  await assert.rejects(
    controller.query({ prompt: 'agentify', attachments: [attachment], timeoutMs: 20_000 }),
    /attachment_upload_failed/
  );
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('chatgpt-controller: query does not treat generic attachment chrome as a successful upload', async () => {
  const realNow = Date.now;
  let fakeNow = 3_000_000;
  Date.now = () => {
    fakeNow += 1_000;
    return fakeNow;
  };
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-attach-false-positive-'));
  const attachment = path.join(dir, 'PROGRESS.md');
  await fs.writeFile(attachment, '# progress\n', 'utf8');

  try {
    const page = {
      async navigate() {},
      async evaluate(js) {
        if (js.includes('const hasTurnstile')) return readyState();
        if (js.includes('const fileData =')) return { ok: true, count: 1 };
        if (js.includes('upload_menu_item_visible')) return { action: 'upload_menu_item_ready', reason: 'upload_menu_item_visible', label: 'add files' };
        if (js.includes('const dialogBtn = Array.from')) {
          return {
            dismissed: false,
            done: false,
            pending: false,
            pendingText: '',
            dialogText: '',
            chipCount: 1,
            attachmentControlCount: 0,
            matchedNames: []
          };
        }
        throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
      },
      async getUrl() {
        return 'https://chatgpt.com/g/g-p-test/c/existing';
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
        sendButton: 'button[data-testid="send-button"]',
        stopButton: 'button[data-testid="stop-button"]',
        assistantMessage: '[data-message-author-role="assistant"]'
      }
    });

    await assert.rejects(
      controller.query({ prompt: 'agentify', attachments: [attachment], timeoutMs: 20_000 }),
      /attachment_upload_stalled/
    );
  } finally {
    Date.now = realNow;
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('chatgpt-controller: query proceeds when uploaded chip is present without visible filename text', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-attach-chip-success-'));
  const attachment = path.join(dir, 'PROGRESS.md');
  await fs.writeFile(attachment, '# progress\n', 'utf8');
  const events = [];
  let waitForSendChecks = 0;
  const realNow = Date.now;
  let fakeNow = 4_000_000;
  Date.now = () => {
    fakeNow += 500;
    return fakeNow;
  };

  try {
    const page = {
      async navigate() {},
      async evaluate(js) {
        if (js.includes('const hasTurnstile')) return readyState();
        if (js.includes('upload_menu_item_visible')) return { action: 'upload_menu_item_ready', reason: 'upload_menu_item_visible', label: 'add files' };
        if (js.includes('const fileData =')) return { ok: true, count: 1 };
        if (js.includes('const dialogBtn = Array.from')) {
          return {
            dismissed: false,
            done: true,
            pending: false,
            pendingText: '',
            dialogText: '',
            chipCount: 1,
            attachmentControlCount: 1,
            matchedNames: []
          };
        }
        if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
        if (js.includes('return { count: nodes.length')) {
          return { count: 0, lastText: '', pageText: '' };
        }
        if (js.includes("already_generating")) {
          return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
        }
        if (js.includes('promptLen')) {
          waitForSendChecks += 1;
          return waitForSendChecks >= 2
            ? { stopVisible: false, sendDisabled: true, promptLen: 0 }
            : { stopVisible: false, sendDisabled: false, promptLen: 8 };
        }
        if (js.includes('fallbackMainText')) {
          return {
            stop: false,
            sendEnabled: true,
            sendFound: true,
            txt: '',
            count: 0,
            usedFallback: true,
            hasError: false,
            hasContinue: false,
            hasRegenerate: false,
            isThinking: false,
            pageText: ''
          };
        }
        throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
      },
      async getUrl() {
        return 'https://chatgpt.com/g/g-p-test/c/existing';
      },
      async sendKey(key) {
        events.push(`key:${key}`);
      },
      async insertText(text) {
        events.push(`text:${text}`);
      },
      async moveMouse() {},
      async mouseDown() {},
      async mouseUp() {},
      async setFileInputFiles() {}
    };

    const controller = new ChatGPTController({
      page,
      selectors: {
        promptTextarea: '#prompt-textarea',
        sendButton: 'button[data-testid="send-button"]',
        stopButton: 'button[data-testid="stop-button"]',
        assistantMessage: '[data-message-author-role="assistant"]'
      }
    });

    await assert.rejects(
      controller.query({ prompt: 'agentify', attachments: [attachment], timeoutMs: 3_000 }),
      /timeout_waiting_for_response/
    );
    assert.equal(events.filter((event) => event.startsWith('text:')).map((event) => event.slice(5)).join(''), 'agentify');
  } finally {
    Date.now = realNow;
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('chatgpt-controller: research surfaces activation failure and progress metadata', async () => {
  const realNow = Date.now;
  let fakeNow = 5_000_000;
  const progress = [];
  Date.now = () => {
    fakeNow += 5_000;
    return fakeNow;
  };
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('research_controls_not_found') && js.includes('clicked_deep_research_option')) {
        return { action: 'none', reason: 'research_controls_not_found', menuOpen: false };
      }
      if (js.includes('research_activation_pending')) return { active: false, action: 'none', reason: 'research_activation_pending', menuOpen: false };
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() {
      return 'https://chatgpt.com/';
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
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]',
      researchModeButton: '[data-testid="research-button"]',
      researchModeMenu: '[role="menu"]',
      researchModeOption: '[role="menuitem"]',
      researchModeActive: '[aria-pressed="true"]'
    }
  });

  try {
    await assert.rejects(
      controller.research({
        prompt: 'formalize this problem',
        timeoutMs: 5,
        outDir: os.tmpdir(),
        onProgress: async (patch) => {
          progress.push(patch);
        }
      }),
      (error) => {
        assert.equal(error?.message, 'research_mode_activation_failed');
        assert.equal(error?.data?.reason, 'research_controls_not_found');
        return true;
      }
    );

    assert.equal(progress.some((item) => item?.phase === 'activating_research_mode'), true);
    assert.equal(
      progress.some((item) => item?.researchMeta?.activation?.error === 'research_controls_not_found'),
      true
    );
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: research runs under the controller mutex', async (t) => {
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-research-mutex-'));
  t.after(async () => {
    await fs.rm(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const realNow = Date.now;
  let fakeNow = 8_100_000;
  let clockMode = 'default';
  Date.now = () => {
    fakeNow += clockMode === 'wait' ? 10 * 60_000 : clockMode === 'export' ? 500 : 100;
    return fakeNow;
  };

  let sendChecks = 0;
  let waitChecks = 0;
  let exportChecks = 0;
  let typed = false;
  let preSendSnapshotBeforeTyping = false;
  let deepResearchReads = 0;
  const inserted = [];
  const keys = [];

  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('clicked_deep_research_option')) {
        return { action: 'click_item', reason: 'clicked_deep_research_option', label: 'deep research' };
      }
      if (js.includes('research_activation_pending')) {
        return {
          active: true,
          action: 'none',
          reason: 'latched_after_click',
          menuOpen: false,
          composerHints: ['deep research'],
          promptHints: [],
          inlinePromptSelection: true
        };
      }
      if (js.includes('research_inline_selection_missing')) {
        return { ok: true, inlinePromptSelection: true };
      }
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes('return { count: nodes.length')) {
        preSendSnapshotBeforeTyping = !typed;
        return {
          count: 1,
          lastText: 'prior research answer',
          pageText: 'prior research answer',
          providerMessageId: 'prior-research-answer'
        };
      }
      if (js.includes("already_generating")) {
        return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      }
      if (js.includes('promptLen')) {
        sendChecks += 1;
        return sendChecks >= 2
          ? { stopVisible: false, sendDisabled: true, promptLen: 0 }
          : { stopVisible: false, sendDisabled: false, promptLen: 8 };
      }
      if (js.includes('fallbackMainText')) {
        clockMode = 'wait';
        waitChecks += 1;
        if (waitChecks === 1) {
          return {
            stop: true,
            sendEnabled: false,
            sendFound: true,
            txt: '',
            count: 0,
            usedFallback: false,
            hasError: false,
            hasContinue: false,
            hasRegenerate: false,
            isThinking: true,
            pageText: ''
          };
        }
        return {
          stop: false,
          sendEnabled: true,
          sendFound: true,
          txt: 'Deep research Apps Sites ChatGPT can make mistakes. Check important info.',
          count: 0,
          usedFallback: true,
          hasError: false,
          hasContinue: false,
          hasRegenerate: false,
          isThinking: true,
          pageText: 'placeholder'
        };
      }
      if (js.includes('return { codeBlocks: codes }')) {
        clockMode = 'default';
        return { codeBlocks: [] };
      }
      if (js.includes('clicked_markdown_option') && js.includes('clicked_export_trigger')) {
        clockMode = 'export';
        exportChecks += 1;
        return exportChecks === 1
          ? {
              ready: false,
              action: 'pointer_export',
              reason: 'clicked_export_trigger',
              label: 'download report',
              menuOpen: false,
              rect: { x: 500, y: 80, w: 24, h: 24 }
            }
          : {
              ready: false,
              action: 'pointer_markdown',
              reason: 'clicked_markdown_option',
              label: 'export to markdown',
              menuOpen: true,
              rect: { x: 560, y: 140, w: 180, h: 36 }
            };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() {
      return 'https://chatgpt.com/c/research-export';
    },
    async evaluateDeepResearch() {
      deepResearchReads += 1;
      return deepResearchReads === 1
        ? ''
        : 'Research completed in 1m\nNested report: primary-source comparison with exact citations.';
    },
    async sendKey(key) {
      keys.push(key);
    },
    async insertText(text) {
      inserted.push(text);
      typed = true;
    },
    async moveMouse() {},
    async mouseDown() {},
    async mouseUp() {},
    async setFileInputFiles() {},
    async waitForDownload({ outDir: targetDir }) {
      const exportedPath = path.join(targetDir, 'report.md');
      await fs.writeFile(exportedPath, '# report\n\nreal markdown\n', 'utf8');
      return {
        path: exportedPath,
        name: 'report.md',
        mime: 'text/markdown',
        source: 'download://report'
      };
    }
  };

  const controller = new ChatGPTController({
    page,
    selectors: {
      promptTextarea: '#prompt-textarea',
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]',
      researchModeButton: '[data-testid="research-button"]',
      researchModeMenu: '[role="menu"]',
      researchModeOption: '[role="menuitem"]',
      researchModeActive: '[aria-pressed="true"]',
      researchExportButton: '[data-testid="download-button"]',
      researchExportMenu: '[role="menu"]',
      researchExportMarkdownOption: '[role="menuitem"]'
    }
  });

  controller.downloadLastAssistantFiles = async () => [];

  const realMutex = controller.mutex;
  let mutexCalls = 0;
  controller.mutex = {
    run: async (fn) => {
      mutexCalls += 1;
      return await realMutex.run(fn);
    }
  };

  try {
    const result = await controller.research({
      prompt: 'Investigate this.',
      timeoutMs: 10_000,
      outDir
    });

    assert.equal(mutexCalls, 1);
    assert.equal(path.basename(result.research.exportedMarkdownPath), 'report.md');
    assert.equal(result.meta.completionEvidence?.source, 'deep-research-report');
    assert.equal(preSendSnapshotBeforeTyping, true);
    assert.equal(keys.includes('A'), false);
    assert.equal(keys.includes('Backspace'), false);
    assert.equal(inserted.join(''), ' Investigate this.');
  } finally {
    controller.mutex = realMutex;
    Date.now = realNow;
  }
});

test('chatgpt-controller: a changed deep research planning panel without the native completion marker never becomes final', async () => {
  const realNow = Date.now;
  let fakeNow = 8_100_000;
  let clockMode = 'default';
  Date.now = () => {
    fakeNow += clockMode === 'wait' ? 10 * 60_000 : 100;
    return fakeNow;
  };

  // The nested research frame's text changes after generation settles (planning
  // panel rewriting itself), but ChatGPT never shows its "Research completed
  // in" marker. The changed frame is progress, so the observation must exhaust
  // into the existing reconciliation timeout instead of returning the panel.
  let waitChecks = 0;
  let deepResearchReads = 0;
  const progress = [];
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('clicked_deep_research_option')) {
        return { action: 'click_item', reason: 'clicked_deep_research_option', label: 'deep research' };
      }
      if (js.includes('research_activation_pending')) {
        return {
          active: true,
          action: 'none',
          reason: 'latched_after_click',
          menuOpen: false,
          composerHints: ['deep research'],
          promptHints: [],
          inlinePromptSelection: true
        };
      }
      if (js.includes('research_inline_selection_missing')) {
        return { ok: true, inlinePromptSelection: true };
      }
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes('return { count: nodes.length')) {
        return { count: 1, lastText: 'prior research answer', pageText: 'prior research answer', providerMessageId: 'prior-research-answer' };
      }
      if (js.includes("already_generating")) return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      if (js.includes('promptLen')) return { stopVisible: false, sendDisabled: true, promptLen: 0 };
      if (js.includes('publishedCaptureWindow')) {
        return {
          captureWindow: {
            status: 'partial',
            reason: 'conversation_capture_timeout',
            rawTurns: [],
            evidence: {
              topBoundary: false,
              bottomBoundary: false,
              orderedWindowStitching: true,
              scrollPasses: 0,
              windowCount: 1,
              messageCount: 0,
              providerIdCount: 0,
              byteCount: 0
            }
          },
          artifactInventory: { status: 'partial', reason: 'conversation_capture_timeout', items: [] }
        };
      }
      if (js.includes('fallbackMainText')) {
        clockMode = 'wait';
        waitChecks += 1;
        if (waitChecks === 1) {
          return {
            stop: true,
            stopCount: 1,
            sendEnabled: false,
            sendFound: true,
            txt: '',
            count: 0,
            usedFallback: false,
            hasError: false,
            hasContinue: false,
            hasRegenerate: false,
            isThinking: true,
            pageText: ''
          };
        }
        return {
          stop: false,
          stopCount: 0,
          sendEnabled: true,
          sendFound: true,
          txt: 'Deep research planning panel',
          count: 0,
          usedFallback: true,
          hasError: false,
          hasContinue: false,
          hasRegenerate: false,
          isThinking: false,
          pageText: 'planning',
          currentUrl: 'https://chatgpt.com/c/research-planning-timeout'
        };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() { return 'https://chatgpt.com/c/research-planning-timeout'; },
    async evaluateDeepResearch() {
      deepResearchReads += 1;
      return deepResearchReads === 1
        ? ''
        : 'Searching the web\nPlanning: compare primary sources before drafting.';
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
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]',
      researchModeButton: '[data-testid="research-button"]',
      researchModeMenu: '[role="menu"]',
      researchModeOption: '[role="menuitem"]',
      researchModeActive: '[aria-pressed="true"]'
    }
  });

  try {
    await assert.rejects(
      controller.research({
        prompt: 'Investigate this.',
        timeoutMs: 10_000,
        outDir: os.tmpdir(),
        onProgress: (patch) => progress.push(patch)
      }),
      (error) => {
        assert.equal(error?.message, 'response_reconcile_timeout');
        // The changed planning frame never satisfied the report path.
        assert.equal(error?.data?.responseDebug?.deepResearchReport, false);
        return true;
      }
    );
    assert.equal(deepResearchReads >= 2, true);
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: a Deep Research acknowledgement reply does not finish the run while its report frame is incomplete', async () => {
  const realNow = Date.now;
  let fakeNow = 8_100_000;
  let clockMode = 'default';
  Date.now = () => {
    fakeNow += clockMode === 'wait' ? 10 * 60_000 : 100;
    return fakeNow;
  };

  // ChatGPT acknowledges a Deep Research request with an ordinary assistant
  // reply while the report builds in its app frame (live 2026-09-26). The
  // reply is stable and role-qualified, but until the frame shows its
  // "Research completed in" marker it is not the output: the observation must
  // keep waiting, here into the reconciliation timeout.
  let waitChecks = 0;
  let deepResearchReads = 0;
  const progress = [];
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('clicked_deep_research_option')) {
        return { action: 'click_item', reason: 'clicked_deep_research_option', label: 'deep research' };
      }
      if (js.includes('research_activation_pending')) {
        return {
          active: true,
          action: 'none',
          reason: 'latched_after_click',
          menuOpen: false,
          composerHints: ['deep research'],
          promptHints: [],
          inlinePromptSelection: true
        };
      }
      if (js.includes('research_inline_selection_missing')) {
        return { ok: true, inlinePromptSelection: true };
      }
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes('return { count: nodes.length')) {
        return { count: 1, lastText: 'prior research answer', pageText: 'prior research answer', providerMessageId: 'prior-research-answer' };
      }
      if (js.includes("already_generating")) return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      if (js.includes('promptLen')) return { stopVisible: false, sendDisabled: true, promptLen: 0 };
      if (js.includes('publishedCaptureWindow')) {
        return {
          captureWindow: {
            status: 'partial',
            reason: 'conversation_capture_timeout',
            rawTurns: [],
            evidence: {
              topBoundary: false,
              bottomBoundary: false,
              orderedWindowStitching: true,
              scrollPasses: 0,
              windowCount: 1,
              messageCount: 0,
              providerIdCount: 0,
              byteCount: 0
            }
          },
          artifactInventory: { status: 'partial', reason: 'conversation_capture_timeout', items: [] }
        };
      }
      if (js.includes('fallbackMainText')) {
        clockMode = 'wait';
        waitChecks += 1;
        if (waitChecks === 1) {
          return {
            stop: true,
            stopCount: 1,
            sendEnabled: false,
            sendFound: true,
            txt: '',
            count: 0,
            usedFallback: false,
            hasError: false,
            hasContinue: false,
            hasRegenerate: false,
            isThinking: true,
            pageText: ''
          };
        }
        return {
          stop: false,
          stopCount: 0,
          sendEnabled: true,
          sendFound: true,
          txt: 'Deep Research has started working on your question.',
          count: 1,
          usedFallback: false,
          hasError: false,
          hasContinue: false,
          hasRegenerate: false,
          isThinking: false,
          pageText: 'Deep Research has started working on your question.',
          providerMessageId: 'research-ack',
          qualifiedCount: 1,
          qualifiedTxt: 'Deep Research has started working on your question.',
          qualifiedProviderMessageId: 'research-ack',
          deepResearchFramePresent: true,
          currentUrl: 'https://chatgpt.com/c/research-planning-timeout'
        };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() { return 'https://chatgpt.com/c/research-planning-timeout'; },
    async evaluateDeepResearch() {
      deepResearchReads += 1;
      return deepResearchReads === 1
        ? ''
        : 'Searching the web\nPlanning: compare primary sources before drafting.';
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
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]',
      researchModeButton: '[data-testid="research-button"]',
      researchModeMenu: '[role="menu"]',
      researchModeOption: '[role="menuitem"]',
      researchModeActive: '[aria-pressed="true"]'
    }
  });

  try {
    await assert.rejects(
      controller.research({
        prompt: 'Investigate this.',
        timeoutMs: 10_000,
        outDir: os.tmpdir(),
        onProgress: (patch) => progress.push(patch)
      }),
      (error) => {
        assert.equal(error?.message, 'response_reconcile_timeout');
        // The acknowledgement never became the report.
        assert.equal(error?.data?.responseDebug?.deepResearchReport, false);
        return true;
      }
    );
    assert.equal(deepResearchReads >= 2, true);
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: export-mode downloads ignore cited markdown links without download hints', async (t) => {
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-export-filter-'));
  t.after(async () => {
    await fs.rm(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const controller = new ChatGPTController({
    page: {},
    selectors: {
      promptTextarea: '#prompt-textarea',
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    },
    stateDir: outDir
  });

  controller.getLastAssistantDownloads = async () => ([
    {
      href: 'https://example.com/README.md',
      name: 'README.md',
      label: 'README.md',
      title: 'README.md',
      testId: null,
      downloadAttr: false
    },
    {
      href: 'blob:report',
      name: 'report.md',
      label: 'Export markdown',
      title: 'Export markdown',
      testId: 'export-markdown',
      downloadAttr: true,
      mime: 'text/markdown',
      dataUrl: 'data:text/markdown;base64,IyByZXBvcnQK'
    }
  ]);

  const saved = await controller.downloadLastAssistantFiles({ maxFiles: 6, outDir, linkMode: 'export' });
  assert.equal(saved.length, 1);
  assert.equal(saved[0].name, 'report.md');
  assert.equal(saved[0].source, 'blob:report');
});

test('chatgpt-controller: image downloads deduplicate normalized source URLs and retain alt metadata', async (t) => {
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-image-dedupe-'));
  t.after(async () => {
    await fs.rm(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const controller = new ChatGPTController({
    page: {},
    selectors: {
      promptTextarea: '#prompt-textarea',
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    },
    stateDir: outDir
  });

  const dataUrl = 'data:image/png;base64,iVBORw0KGgo=';
  controller.getLastAssistantImages = async () => ([
    {
      src: 'https://CHATGPT.com:443/backend-api/estuary/content?id=file_123#thumbnail',
      alt: '',
      dataUrl
    },
    {
      src: 'https://chatgpt.com/backend-api/estuary/content?id=file_123',
      alt: 'Generated landscape',
      dataUrl
    }
  ]);

  const saved = await controller.downloadLastAssistantImages({ maxImages: 6, outDir });
  assert.equal(saved.length, 1);
  assert.equal(saved[0].source, 'https://chatgpt.com/backend-api/estuary/content?id=file_123');
  assert.equal(saved[0].alt, 'Generated landscape');
  assert.equal((await fs.readdir(outDir)).length, 1);
});

test('chatgpt-controller: generic file download escalates to research export when no links are present', async (t) => {
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-export-generic-'));
  t.after(async () => {
    await fs.rm(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  let exportChecks = 0;
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const nodes = Array.from(document.querySelectorAll') && js.includes('a[href], a[download]')) {
        return [];
      }
      if (js.includes('hasResearchSummary') && js.includes('hasExportButton')) {
        return { hasResearchSummary: true, hasExportButton: true };
      }
      if (js.includes('clicked_markdown_option') && js.includes('clicked_export_trigger')) {
        exportChecks += 1;
        return exportChecks === 1
          ? {
              ready: false,
              action: 'pointer_export',
              reason: 'clicked_export_trigger',
              label: 'export',
              menuOpen: false,
              rect: { x: 520, y: 90, w: 24, h: 24 }
            }
          : {
              ready: false,
              action: 'pointer_markdown',
              reason: 'clicked_markdown_option',
              label: 'export to markdown',
              menuOpen: true,
              rect: { x: 560, y: 140, w: 180, h: 36 }
            };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() {
      return 'https://chatgpt.com/c/research-export-generic';
    },
    async sendKey() {},
    async insertText() {},
    async moveMouse() {},
    async mouseDown() {},
    async mouseUp() {},
    async setFileInputFiles() {},
    async waitForDownload({ outDir: targetDir }) {
      const exportedPath = path.join(targetDir, 'report.md');
      await fs.writeFile(exportedPath, '# report\n\nexported via generic download\n', 'utf8');
      return {
        path: exportedPath,
        name: 'report.md',
        mime: 'text/markdown',
        source: 'download://report'
      };
    }
  };

  const controller = new ChatGPTController({
    page,
    selectors: {
      promptTextarea: '#prompt-textarea',
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]',
      researchExportButton: '[data-testid="download-button"]',
      researchExportMenu: '[role="menu"]',
      researchExportMarkdownOption: '[role="menuitem"]'
    }
  });

  const saved = await controller.downloadLastAssistantFiles({ maxFiles: 3, outDir });
  assert.deepEqual(saved.map((item) => path.basename(item.path)), ['report.md']);
  assert.equal(saved[0].mime, 'text/markdown');
});

test('chatgpt-controller: research export opens the report view before clicking export', async (t) => {
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-research-open-report-'));
  t.after(async () => {
    await fs.rm(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  let exportChecks = 0;
  let clicks = 0;
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('open_research_report') && js.includes('clicked_markdown_option') && js.includes('clicked_export_trigger')) {
        exportChecks += 1;
        if (exportChecks === 1) {
          return {
            ready: false,
            action: 'pointer_open_report',
            reason: 'open_research_report',
            label: 'deep research',
            menuOpen: false,
            rect: { x: 420, y: 220, w: 240, h: 40 }
          };
        }
        if (exportChecks === 2) {
          return {
            ready: false,
            action: 'pointer_export',
            reason: 'clicked_export_trigger',
            label: 'export',
            menuOpen: false,
            rect: { x: 700, y: 80, w: 28, h: 28 }
          };
        }
        return {
          ready: false,
          action: 'pointer_markdown',
          reason: 'clicked_markdown_option',
          label: 'export to markdown',
          menuOpen: true,
          rect: { x: 760, y: 132, w: 180, h: 36 }
        };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() {
      return 'https://chatgpt.com/c/research-report';
    },
    async sendKey() {},
    async insertText() {},
    async moveMouse() {},
    async mouseDown() {
      clicks += 1;
    },
    async mouseUp() {},
    async setFileInputFiles() {},
    async waitForDownload({ outDir: targetDir }) {
      const exportedPath = path.join(targetDir, 'report.md');
      await fs.writeFile(exportedPath, '# report\n', 'utf8');
      return {
        path: exportedPath,
        name: 'report.md',
        mime: 'text/markdown',
        source: 'download://report'
      };
    }
  };

  const controller = new ChatGPTController({
    page,
    selectors: {
      promptTextarea: '#prompt-textarea',
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]',
      researchExportButton: '[data-testid="download-button"]',
      researchExportMenu: '[role="menu"]',
      researchExportMarkdownOption: '[role="menuitem"]'
    }
  });

  const exported = await controller.exportResearchReport({ maxFiles: 3, outDir, timeoutMs: 15_000 });
  assert.equal(clicks >= 3, true);
  assert.equal(exported.files.length, 1);
  assert.equal(path.basename(exported.exportedMarkdownPath), 'report.md');
});

test('chatgpt-controller: research export can click nested deep research controls', async (t) => {
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-research-nested-export-'));
  t.after(async () => {
    await fs.rm(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  let nestedChecks = 0;
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('clicked_markdown_option') && js.includes('clicked_export_trigger')) {
        return {
          ready: false,
          action: 'none',
          reason: 'export_controls_not_found',
          menuOpen: false
        };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async evaluateDeepResearch(js) {
      if (js.includes("reason: 'clicked_markdown_option'")) {
        nestedChecks += 1;
        if (nestedChecks === 1) {
          return {
            ready: false,
            action: 'dom_export_click',
            reason: 'clicked_export_trigger',
            label: 'Export'
          };
        }
        return {
          ready: false,
          action: 'dom_markdown_click',
          reason: 'clicked_markdown_option',
          label: 'Export to Markdown'
        };
      }
      throw new Error(`unexpected_deep_eval:${js.slice(0, 80)}`);
    },
    async getUrl() {
      return 'https://chatgpt.com/c/research-report';
    },
    async sendKey() {},
    async insertText() {},
    async moveMouse() {},
    async mouseDown() {},
    async mouseUp() {},
    async setFileInputFiles() {},
    async waitForDownload({ outDir: targetDir }) {
      const exportedPath = path.join(targetDir, 'nested-report.md');
      await fs.writeFile(exportedPath, '# nested report\n', 'utf8');
      return {
        path: exportedPath,
        name: 'nested-report.md',
        mime: 'text/markdown',
        source: 'download://nested-report'
      };
    }
  };

  const controller = new ChatGPTController({
    page,
    selectors: {
      promptTextarea: '#prompt-textarea',
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]',
      researchExportButton: '[data-testid="download-button"]',
      researchExportMenu: '[role="menu"]',
      researchExportMarkdownOption: '[role="menuitem"]'
    }
  });

  const exported = await controller.exportResearchReport({ maxFiles: 3, outDir, timeoutMs: 15_000 });
  assert.equal(nestedChecks >= 2, true);
  assert.equal(exported.files.length, 1);
  assert.equal(path.basename(exported.exportedMarkdownPath), 'nested-report.md');
});

test('chatgpt-controller: readPageText falls back to nested deep research content', async () => {
  let nestedExpression = '';
  const page = {
    async navigate() {},
    async evaluate() {
      return 'You said:\nUse Deep Research.\nChatGPT said:\nDeep research\nApps\nSites\nChatGPT can make mistakes. Check important info.';
    },
    async evaluateDeepResearch(js) {
      nestedExpression = js;
      return 'Research completed in 4m\nPrimary source on RAG benchmarks: RAGBench and TRACe';
    },
    async getUrl() {
      return 'https://chatgpt.com/c/research-report';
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
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    }
  });

  const result = await controller.readPageText({ maxChars: 500 });
  assert.match(result.text, /RAGBench and TRACe/);
  assert.equal(result.truncated, null);
  assert.equal(result.totalChars, null);
  assert.match(nestedExpression, /rootFrame\?\.contentDocument \|\| document/);
});

test('chatgpt-controller: readPageText reports exact truncation against the cap', async () => {
  const fullPage = `${'P'.repeat(900)}END`;
  const page = {
    async navigate() {},
    async evaluate(js) {
      const cap = Number((js.match(/const cap = (\d+)/) || [])[1]);
      return { text: fullPage.slice(0, cap), totalChars: fullPage.length };
    },
    async getUrl() { return 'https://chatgpt.com/c/truncation'; },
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
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    }
  });

  const cut = await controller.readPageText({ maxChars: 500 });
  assert.equal(cut.text.length, 500);
  assert.equal(cut.truncated, true);
  assert.equal(cut.totalChars, 903);

  const whole = await controller.readPageText({ maxChars: 5_000 });
  assert.equal(whole.text, fullPage);
  assert.equal(whole.truncated, false);
  assert.equal(whole.totalChars, 903);
});

test('chatgpt-controller: readConversationText returns the complete virtualized transcript', async () => {
  const evaluations = [];
  const page = {
    async navigate() {},
    async evaluate(js) {
      evaluations.push(js);
      if (js.includes('first-message probe')) return { count: 3 };
      const rawTurns = [
        { ordinal: 0, providerMessageId: 'm-1', role: 'user', text: 'First turn' },
        { ordinal: 1, providerMessageId: 'm-2', role: 'assistant', text: 'First reply' },
        { ordinal: 2, providerMessageId: 'm-3', role: 'user', text: 'Final turn' }
      ];
      return {
        status: 'complete',
        rawTurns,
        evidence: {
          topBoundary: true,
          bottomBoundary: true,
          orderedWindowStitching: true,
          messageCount: 3,
          providerIdCount: 3,
          byteCount: rawTurns.reduce((total, turn) =>
            total + Buffer.byteLength(turn.role) + Buffer.byteLength(turn.text) + Buffer.byteLength(turn.providerMessageId), 0),
          windowCount: 3,
          scrollPasses: 4
        }
      };
    },
    async getUrl() {
      return 'https://chatgpt.com/c/virtualized-thread';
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
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    }
  });

  const result = await controller.readConversationText({ maxChars: 500 });
  assert.deepEqual(result, {
    text: 'User\nFirst turn\n\nAssistant\nFirst reply\n\nUser\nFinal turn',
    totalChars: 55,
    complete: true,
    truncated: false,
    previewTruncated: false,
    captureReason: null,
    reason: null,
    messageCount: 3,
    scrollPasses: 4,
    structuredCaptureReason: null,
    artifactInventory: { status: 'complete', items: [] }
  });
  assert.equal(evaluations.length, 2);
  assert.match(evaluations[0], /first-message probe/);
  assert.match(evaluations[1], /data-message-author-role/);
  assert.match(evaluations[1], /scrollTop/);
  assert.match(evaluations[1], /const cap = 16777216/);
});

test('chatgpt-controller: a hydrating conversation read waits for the first message before capturing', async () => {
  // The 2026-08-03 cold-start shape: readConversationText ~3s after the page
  // loads found zero mounted messages and reported conversation_messages_
  // not_found immediately; the warm rerun captured everything. On a canonical
  // conversation the capture now polls (bounded) for the first message.
  let probeCalls = 0;
  let bundleRan = false;
  const rawTurns = [
    { ordinal: 0, providerMessageId: 'm-1', role: 'user', text: 'Question' },
    { ordinal: 1, providerMessageId: 'm-2', role: 'assistant', text: 'Answer' }
  ];
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('first-message probe')) {
        probeCalls += 1;
        return { count: probeCalls >= 3 ? 2 : 0 };
      }
      bundleRan = true;
      return {
        status: 'complete',
        rawTurns,
        evidence: {
          topBoundary: true,
          bottomBoundary: true,
          orderedWindowStitching: true,
          messageCount: 2,
          providerIdCount: 2,
          byteCount: rawTurns.reduce((total, turn) =>
            total + Buffer.byteLength(turn.role) + Buffer.byteLength(turn.text) + Buffer.byteLength(turn.providerMessageId), 0),
          windowCount: 2,
          scrollPasses: 2
        }
      };
    },
    async getUrl() { return 'https://chatgpt.com/c/hydrating-thread'; },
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
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    }
  });

  const result = await controller.readConversationText({ firstMessageWaitMs: 2_000, firstMessagePollMs: 5 });
  assert.equal(probeCalls, 3);
  assert.equal(bundleRan, true);
  assert.equal(result.messageCount, 2);
  assert.equal(result.complete, true);
});

test('chatgpt-controller: a conversation read waits while its mounted messages have no text yet', async () => {
  // Live 2026-12-13: a read found 6 message nodes while the page held only
  // 117 characters of composer chrome, and failed as drift. Mounted nodes
  // without text are not yet a conversation to capture.
  let probeCalls = 0;
  let bundleRanAfterProbe = 0;
  const rawTurns = [
    { ordinal: 0, providerMessageId: 'm-1', role: 'user', text: 'Question' },
    { ordinal: 1, providerMessageId: 'm-2', role: 'assistant', text: 'Answer' }
  ];
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('first-message probe')) {
        probeCalls += 1;
        return { count: 6, hasText: probeCalls >= 3 };
      }
      bundleRanAfterProbe = probeCalls;
      return {
        status: 'complete',
        rawTurns,
        evidence: {
          topBoundary: true,
          bottomBoundary: true,
          orderedWindowStitching: true,
          messageCount: 2,
          providerIdCount: 2,
          byteCount: rawTurns.reduce((total, turn) =>
            total + Buffer.byteLength(turn.role) + Buffer.byteLength(turn.text) + Buffer.byteLength(turn.providerMessageId), 0),
          windowCount: 2,
          scrollPasses: 2
        }
      };
    },
    async getUrl() { return 'https://chatgpt.com/c/text-hydrating-thread'; },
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
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    }
  });

  const result = await controller.readConversationText({ firstMessageWaitMs: 2_000, firstMessagePollMs: 5 });
  assert.equal(probeCalls, 3);
  assert.equal(bundleRanAfterProbe, 3);
  assert.equal(result.complete, true);
});

test('chatgpt-controller: a conversation whose messages never mount still reports not-found after the wait', async () => {
  let probeCalls = 0;
  let diagnosticCalls = 0;
  // The clock moves one poll interval per probe and not otherwise, so the
  // wait's window passes in the same number of probes however slowly the
  // machine runs them.
  const pollMs = 10;
  let fakeNow = 3_000_000;
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('first-message probe')) {
        probeCalls += 1;
        fakeNow += pollMs;
        return { count: 0 };
      }
      if (js.includes('capture-read-diagnostics')) {
        diagnosticCalls += 1;
        return {
          pageTextChars: 46003,
          blocked: { looks403: false, loginLike: false, promptVisible: true },
          selectorCounts: {
            messageSelector: 0,
            assistantMessage: 0,
            dataMessageAuthorRole: 0,
            dataMessageId: 0,
            conversationTurn: 0,
            modelResponse: 0,
            article: 0,
            dataTestidAnswer: 0,
            chatMessage: 0,
            dataIsAssistant: 0
          },
          structureSample: ['div[data-message-author-role]{class,data-message-author-role}']
        };
      }
      return {
        status: 'partial',
        reason: 'conversation_messages_not_found',
        rawTurns: [],
        evidence: {
          topBoundary: false,
          bottomBoundary: false,
          orderedWindowStitching: false,
          messageCount: 0,
          providerIdCount: 0,
          byteCount: 0,
          windowCount: 1,
          scrollPasses: 0
        }
      };
    },
    async getUrl() { return 'https://chatgpt.com/c/never-mounts'; },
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
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    }
  });

  const realNow = Date.now;
  Date.now = () => fakeNow;
  let result;
  let waitedMs;
  try {
    const startedAt = Date.now();
    result = await controller.readConversationText({ firstMessageWaitMs: 60, firstMessagePollMs: pollMs });
    waitedMs = Date.now() - startedAt;
  } finally {
    Date.now = realNow;
  }
  assert.equal(probeCalls >= 2, true);
  assert.equal(waitedMs >= 60, true);
  assert.equal(result.complete, false);
  assert.equal(result.captureReason, 'conversation_messages_not_found');
  // The empty capture says what the page held, so drift and blocked pages are
  // distinguishable from a read that found nothing at all.
  assert.equal(diagnosticCalls, 1);
  assert.equal(result.captureDiagnostics.pageTextChars, 46003);
  assert.equal(result.captureDiagnostics.blocked.looks403, false);
  assert.equal(result.captureDiagnostics.selectorCounts.dataMessageAuthorRole, 0);
  assert.equal(Array.isArray(result.captureDiagnostics.structureSample), true);
});

test('chatgpt-controller: a non-conversation read does not wait for messages', async () => {
  const evaluations = [];
  const page = {
    async navigate() {},
    async evaluate(js) {
      evaluations.push(js);
      return {
        status: 'partial',
        reason: 'conversation_messages_not_found',
        rawTurns: [],
        evidence: {
          topBoundary: false,
          bottomBoundary: false,
          orderedWindowStitching: false,
          messageCount: 0,
          providerIdCount: 0,
          byteCount: 0,
          windowCount: 1,
          scrollPasses: 0
        }
      };
    },
    async getUrl() { return 'https://chatgpt.com/'; },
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
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    }
  });

  const result = await controller.readConversationText({ firstMessageWaitMs: 60, firstMessagePollMs: 10 });
  assert.equal(evaluations.some((js) => js.includes('first-message probe')), false);
  assert.equal(result.complete, false);
});

test('chatgpt-controller: conversation inventory collects files from earlier virtualized windows', async () => {
  const page = virtualizedConversationPage([
    { role: 'user', text: 'First prompt' },
    { role: 'assistant', text: 'First reply', artifacts: ['shared.md', 'source.yaml'] },
    { role: 'user', text: 'Second prompt' },
    { role: 'assistant', text: 'Second reply' },
    { role: 'user', text: 'Final prompt' },
    { role: 'assistant', text: 'Final reply', artifacts: ['shared.md'] }
  ], {
    initialStart: 3,
    initialEnd: 6
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const result = await controller.readConversationText({ maxChars: 5_000 });

  assert.equal(result.complete, true);
  assert.equal(result.artifactInventory.status, 'complete');
  assert.deepEqual(
    result.artifactInventory.items.map((item) => [
      item.providerMessageId,
      item.occurrenceWithinMessage,
      item.name
    ]),
    [
      ['message-1', 0, 'shared.md'],
      ['message-1', 1, 'source.yaml'],
      ['message-5', 0, 'shared.md']
    ]
  );
  assert.equal(new Set(result.artifactInventory.items.map((item) => item.artifactKey)).size, 3);
});

test('chatgpt-controller: inventory completeness remains independent from transcript completeness', async () => {
  const page = virtualizedConversationPage([
    { role: 'assistant', text: 'Provider omitted the leading user turn', artifacts: ['result.md'] }
  ]);
  const controller = new ChatGPTController({ page, selectors: {} });

  const result = await controller.readConversationText({ maxChars: 5_000 });

  assert.equal(result.complete, false);
  assert.equal(result.reason, 'leading_turn_missing');
  assert.equal(result.artifactInventory.status, 'complete');
  assert.deepEqual(result.artifactInventory.items.map((item) => item.name), ['result.md']);
});

test('chatgpt-controller: conversation download arms capture before clicking and strips provider source', async (t) => {
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-conversation-download-'));
  t.after(async () => await fs.rm(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const descriptor = createConversationArtifactDescriptor({
    providerConversationId: 'conversation-download',
    providerMessageId: 'message-download',
    providerTurnIndex: 4,
    occurrenceWithinMessage: 0,
    name: 'report.md'
  });
  const order = [];
  const locatorScripts = [];
  let resolveDownload;
  let downloadOutcome = new Promise((resolve) => { resolveDownload = resolve; });
  let downloadedPath = path.join(outDir, 'report.md');
  let downloadedSuggestedName = 'report.md';
  const page = {
    async getUrl() {
      return 'https://chatgpt.com/c/conversation-download';
    },
    async evaluate(js) {
      if (js.includes('locate-conversation-artifact')) {
        order.push('locate');
        locatorScripts.push(js);
        return { status: 'found', x: 100, y: 200 };
      }
      return {
        captureWindow: {
          status: 'complete',
          rawTurns: [
            { ordinal: 0, providerMessageId: 'message-user', role: 'user', text: 'Prompt' },
            { ordinal: 1, providerMessageId: 'message-download', role: 'assistant', text: 'Reply' }
          ],
          evidence: {
            topBoundary: true,
            bottomBoundary: true,
            orderedWindowStitching: true,
            scrollPasses: 2,
            windowCount: 1,
            messageCount: 2,
            providerIdCount: 2,
            byteCount: Buffer.byteLength('user') + Buffer.byteLength('Prompt') + Buffer.byteLength('message-user') +
              Buffer.byteLength('assistant') + Buffer.byteLength('Reply') + Buffer.byteLength('message-download')
          }
        },
        artifactInventory: {
          status: 'complete',
          items: [{
            providerMessageId: descriptor.providerMessageId,
            providerTurnIndex: descriptor.providerTurnIndex,
            occurrenceWithinMessage: descriptor.occurrenceWithinMessage,
            name: descriptor.name,
            kind: descriptor.kind
          }]
        }
      };
    },
    beginDownloadCapture() {
      order.push('capture');
      return { ready: Promise.resolve(true), outcome: downloadOutcome, cancel() {} };
    },
    async moveMouse() {},
    async mouseDown() {
      order.push('mouseDown');
    },
    async mouseUp() {
      order.push('mouseUp');
      await fs.writeFile(downloadedPath, '# report\n', 'utf8');
      resolveDownload({
        status: 'completed',
        path: downloadedPath,
        name: downloadedSuggestedName,
        suggestedName: downloadedSuggestedName,
        mime: 'text/markdown',
        source: 'https://chatgpt.com/backend-api/estuary/content?signed=private'
      });
    }
  };
  const controller = new ChatGPTController({ page, selectors: {} });

  const outcomes = await controller.downloadConversationArtifacts({
    artifactKeys: [descriptor.artifactKey],
    maxFiles: 1,
    maxBytesPerFile: 1_024,
    timeoutMs: 2_000,
    outDir
  });

  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].status, 'downloaded');
  assert.equal(outcomes[0].artifactKey, descriptor.artifactKey);
  assert.equal(outcomes[0].originalName, 'report.md');
  assert.equal(JSON.stringify(outcomes).includes('signed=private'), false);
  assert.equal(order.indexOf('capture') < order.indexOf('mouseDown'), true);
  assert.equal(order.filter((entry) => entry === 'locate').length, 2);
  assert.equal(locatorScripts.every((script) => script.includes('messageId(node) === target.providerMessageId')), true);
  assert.equal(locatorScripts.every((script) => script.includes('exactMessages[0]?.closest')), true);

  const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-conversation-download-outside-'));
  t.after(async () => await fs.rm(outsideDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  downloadedPath = path.join(outsideDir, 'outside.md');
  downloadedSuggestedName = 'wrong.md';
  downloadOutcome = new Promise((resolve) => { resolveDownload = resolve; });

  const rejected = await controller.downloadConversationArtifacts({
    artifactKeys: [descriptor.artifactKey],
    maxFiles: 1,
    maxBytesPerFile: 1_024,
    timeoutMs: 2_000,
    outDir
  });

  assert.deepEqual(rejected, [{
    status: 'download_failed',
    artifactKey: descriptor.artifactKey,
    reason: 'name_mismatch'
  }]);
  assert.equal(await fs.readFile(downloadedPath, 'utf8'), '# report\n');
});

test('chatgpt-controller: legacy transcript projection reads DOM windows while library capture stays canonical-only', async (t) => {
  const routes = [
    ['share', 'https://chatgpt.com/share/shared-thread'],
    ['custom GPT', 'https://chatgpt.com/g/g-custom-assistant']
  ];
  for (const [name, route] of routes) {
    await t.test(name, async () => {
      let evaluations = 0;
      let routeReads = 0;
      const rawTurns = [
        { ordinal: 0, providerMessageId: 'legacy-1', role: 'user', text: 'Visible prompt' },
        { ordinal: 1, providerMessageId: 'legacy-2', role: 'assistant', text: 'Visible reply' }
      ];
      const page = {
        async evaluate(js) {
          evaluations += 1;
          assert.match(js, /data-message-author-role/);
          return {
            status: 'complete',
            rawTurns,
            evidence: {
              topBoundary: true,
              bottomBoundary: true,
              orderedWindowStitching: true,
              messageCount: rawTurns.length,
              providerIdCount: rawTurns.length,
              byteCount: rawTurns.reduce((total, turn) =>
                total + Buffer.byteLength(turn.role) + Buffer.byteLength(turn.text) + Buffer.byteLength(turn.providerMessageId), 0),
              windowCount: 1,
              scrollPasses: 0
            }
          };
        },
        async getUrl() {
          routeReads += 1;
          return route;
        }
      };
      const controller = new ChatGPTController({ page, selectors: {} });

      const result = await controller.readConversationText({ maxChars: 500 });

      assert.deepEqual(result, {
        text: 'User\nVisible prompt\n\nAssistant\nVisible reply',
        totalChars: 44,
        complete: true,
        truncated: false,
        previewTruncated: false,
        captureReason: null,
        reason: null,
        messageCount: 2,
        scrollPasses: 0,
        structuredCaptureReason: null,
        artifactInventory: {
          status: 'partial',
          reason: 'artifact_identity_unavailable',
          items: []
        }
      });
      assert.equal(evaluations, 1);
      assert.equal(routeReads, 1);

      const libraryCapture = await controller.captureConversation({ maxCaptureBytes: 10_000 });

      assert.equal(libraryCapture.status, 'partial');
      assert.equal(libraryCapture.reason, 'compatibility_drift');
      assert.equal(libraryCapture.conversationUrl, null);
      assert.equal(evaluations, 1);
      assert.equal(routeReads, 3);
    });
  }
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
  const controller = new ChatGPTController({ page: fixture.page, selectors: {} });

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
      const controller = new ChatGPTController({ page: fixture.page, selectors: {} });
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

test('chatgpt-controller: captureConversation stitches a long virtualized thread with repeated text by provider id', async () => {
  const messages = Array.from({ length: 120 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: index === 20 || index === 22 ? 'Repeated identical turn' : `Turn ${index}`
  }));
  const page = virtualizedConversationPage(messages, { initialStart: 20 });
  const controller = new ChatGPTController({ page, selectors: {} });

  const captures = [];
  for (let index = 0; index < 3; index += 1) {
    captures.push(await controller.captureConversation({ maxCaptureBytes: 100_000 }));
  }
  const hashes = captures.map((capture) => normalizeLiveCapture(capture).contentHash);

  assert.deepEqual(captures.map(({ status }) => status), ['complete', 'complete', 'complete']);
  assert.equal(captures[0].rawTurns.length, 120);
  assert.deepEqual(Object.keys(captures[0].rawTurns[0]).sort(),
    ['ordinal', 'providerMessageId', 'role', 'text']);
  assert.equal(Object.hasOwn(captures[0].rawTurns[0], 'providerTurnIndex'), false);
  assert.equal(captures[0].rawTurns[20].text, captures[0].rawTurns[22].text);
  assert.notEqual(captures[0].rawTurns[20].providerMessageId, captures[0].rawTurns[22].providerMessageId);
  assert.equal(new Set(hashes).size, 1);
});

test('chatgpt-controller: captureConversation top-anchors a tall virtualized thread before its bounded walk', async () => {
  const messages = Array.from({ length: 128 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `Tall virtualized turn ${index}`
  }));
  const page = slidingConversationPage(messages, {
    windowSize: 4,
    rowHeight: 4_344,
    clientHeight: 900,
    initialStart: messages.length - 1
  });
  const geometry = await page.evaluate(`(() => {
    const scroller = document.querySelector('main');
    const initialScrollTop = scroller.scrollTop;
    scroller.scrollTop = 0;
    const first = document.querySelectorAll('[data-message-author-role]')[0];
    const firstTestId = first?.closest('[data-testid^="conversation-turn-"]')?.getAttribute('data-testid') || '';
    const match = /^conversation-turn-(\\d+)$/.exec(firstTestId);
    const firstProviderTurnIndex = match ? Number(match[1]) : null;
    scroller.scrollTop = initialScrollTop;
    return {
      scrollHeight: scroller.scrollHeight,
      clientHeight: scroller.clientHeight,
      initialScrollTop,
      firstProviderTurnIndex
    };
  })()`);
  assert.equal(geometry.scrollHeight, 556_032);
  assert.equal(geometry.clientHeight, 900);
  assert.equal(geometry.initialScrollTop, 551_688);
  assert.equal(geometry.firstProviderTurnIndex, 1);

  const controller = new ChatGPTController({ page, selectors: {} });
  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'complete');
  assert.equal(capture.rawTurns.length, messages.length);
});

test('chatgpt-controller: captureConversation can traverse more than 1200 bounded tall-turn windows', async () => {
  const messages = Array.from({ length: 720 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `Single-window tall turn ${index}`
  }));
  const page = slidingConversationPage(messages, {
    windowSize: 1,
    rowHeight: 800,
    clientHeight: 600,
    initialStart: messages.length - 1
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 250_000 });

  assert.deepEqual(
    { status: capture.status, reason: capture.reason || null },
    { status: 'complete', reason: null }
  );
  assert.equal(capture.rawTurns.length, messages.length);
  assert.ok(capture.evidence.scrollPasses > 1_200);
  assert.ok(capture.evidence.scrollPasses <= 1_610);
});

test('chatgpt-controller: downward capture uses the retained provider-turn frontier across tall owner chrome', async () => {
  const rowHeight = 50_000;
  const messages = Array.from({ length: 24 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `Tall provider owner turn ${index}`
  }));
  const page = slidingConversationPage(messages, {
    windowSize: 1,
    rowHeight,
    clientHeight: 900,
    initialStart: messages.length - 1,
    rectangleForMessage: ({ index, scrollTop }) => {
      const top = (index * rowHeight) - scrollTop;
      return { top, bottom: top + 100, width: 640, height: 100 };
    },
    turnOwnerForMessage: (_message, index, _visibleStart, { scrollTop }) => ({
      getAttribute(name) {
        return name === 'data-testid' ? `conversation-turn-${index + 1}` : null;
      },
      getBoundingClientRect() {
        const top = (index * rowHeight) - scrollTop;
        return { top, bottom: top + rowHeight, width: 640, height: rowHeight };
      }
    })
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 250_000 });

  assert.deepEqual(
    { status: capture.status, reason: capture.reason || null },
    { status: 'complete', reason: null }
  );
  assert.equal(capture.rawTurns.length, messages.length);
  assert.ok(capture.evidence.scrollPasses < 40, `unexpected scroll passes: ${capture.evidence.scrollPasses}`);
});

test('chatgpt-controller: downward capture scans an overshot provider ordinal before publication', async () => {
  const rowHeight = 1_000;
  const messages = Array.from({ length: 8 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `Overshoot recovery turn ${index}`
  }));
  const page = slidingConversationPage(messages, {
    windowSize: 1,
    rowHeight,
    clientHeight: 600,
    initialStart: messages.length - 1,
    rectangleForMessage: ({ index, scrollTop }) => {
      const top = (index * rowHeight) - scrollTop;
      return { top, bottom: top + 100, width: 640, height: 100 };
    },
    turnOwnerForMessage: (_message, index, _visibleStart, { scrollTop }) => ({
      getAttribute(name) {
        return name === 'data-testid' ? `conversation-turn-${index + 1}` : null;
      },
      getBoundingClientRect() {
        const top = (index * rowHeight) - scrollTop;
        const height = index === 1 ? rowHeight * 2 : rowHeight;
        return { top, bottom: top + height, width: 640, height };
      }
    })
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.deepEqual(capture.rawTurns.map(({ providerMessageId }) => providerMessageId),
    messages.map((_, index) => `sliding-${index}`));
  assert.equal(capture.status, 'complete');
});

test('chatgpt-controller: overshoot recovery anchors an offscreen retained frontier node', async () => {
  const rowHeight = 1_000;
  const messages = Array.from({ length: 8 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `Retained frontier recovery turn ${index}`
  }));
  const page = slidingConversationPage(messages, {
    windowSize: 1,
    rowHeight,
    clientHeight: 600,
    initialStart: messages.length - 1,
    visibleIndicesForTop: ({ scrollTop }) => {
      const start = Math.min(messages.length - 1, Math.floor(scrollTop / rowHeight));
      return start >= 3 ? [1, start] : [start];
    },
    rectangleForMessage: ({ index, scrollTop }) => {
      const top = (index * rowHeight) - scrollTop;
      return { top, bottom: top + 100, width: 640, height: 100 };
    },
    turnOwnerForMessage: (_message, index, _visibleStart, { scrollTop }) => ({
      getAttribute(name) {
        return name === 'data-testid' ? `conversation-turn-${index + 1}` : null;
      },
      getBoundingClientRect() {
        const top = (index * rowHeight) - scrollTop;
        const height = index === 0 ? rowHeight * 3 : rowHeight;
        return { top, bottom: top + height, width: 640, height };
      }
    })
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'complete');
  assert.deepEqual(capture.rawTurns.map(({ providerMessageId }) => providerMessageId),
    messages.map((_, index) => `sliding-${index}`));
});

test('chatgpt-controller: captureConversation advances a contiguous frontier past a retained sparse final turn', async () => {
  const rowHeight = 1_376;
  const messages = Array.from({ length: 407 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `Sparse-tail turn ${index}`
  }));
  const finalIndex = messages.length - 1;
  let observedWindows = 0;
  let windowsWithoutFinal = 0;
  let lastObservedScrollTop = null;
  let previousLocalStart = null;
  let previousLocalFrontier = null;
  let advancingSeams = 0;
  let seamsWithoutVisibleFrontier = 0;
  const page = slidingConversationPage(messages, {
    windowSize: 8,
    rowHeight,
    clientHeight: 900,
    initialStart: finalIndex,
    visibleIndicesForTop: ({ scrollTop }) => {
      const localStart = Math.min(finalIndex, Math.floor(scrollTop / rowHeight));
      const cluster = Array.from(
        { length: Math.min(8, messages.length - localStart) },
        (_, offset) => localStart + offset
      );
      const indices = [...new Set([...cluster, finalIndex])].sort((left, right) => left - right);
      observedWindows += 1;
      if (!indices.includes(finalIndex)) windowsWithoutFinal += 1;
      if (scrollTop !== lastObservedScrollTop) {
        if (previousLocalStart !== null && localStart > previousLocalStart) {
          advancingSeams += 1;
          const frontierTop = (previousLocalFrontier * rowHeight) - scrollTop;
          const frontierVisible = cluster.includes(previousLocalFrontier) &&
            frontierTop < 900 && frontierTop + 120 > 0;
          if (!frontierVisible) seamsWithoutVisibleFrontier += 1;
        }
        lastObservedScrollTop = scrollTop;
        previousLocalStart = localStart;
        previousLocalFrontier = cluster[cluster.length - 1];
      }
      return indices;
    },
    textForMessage: (message, index, visibleStart) => index === finalIndex && visibleStart < 100
      ? `Hydrating sparse-tail turn ${Math.floor(visibleStart / 20)}`
      : message.text,
    rectangleForMessage: ({ index, scrollTop }) => {
      const top = (index * rowHeight) - scrollTop;
      return { top, bottom: top + 120, width: 640, height: 120 };
    }
  });
  assert.equal(messages.length * rowHeight, 560_032);

  const controller = new ChatGPTController({ page, selectors: {} });
  const capture = await controller.captureConversation({ maxCaptureBytes: 250_000 });

  assert.deepEqual(
    { status: capture.status, reason: capture.reason || null },
    { status: 'complete', reason: null }
  );
  assert.deepEqual(capture.rawTurns, messages.map((message, index) => ({
    ordinal: index,
    providerMessageId: `sliding-${index}`,
    ...message
  })));
  assert.ok(observedWindows > 50);
  assert.equal(windowsWithoutFinal, 0);
  assert.ok(advancingSeams > 50);
  assert.equal(seamsWithoutVisibleFrontier, 0);
  assert.ok(capture.evidence.scrollPasses <= 70, `unexpected scroll passes: ${capture.evidence.scrollPasses}`);
});

test('chatgpt-controller: captureConversation requires generation inactive before and after stable capture', async () => {
  for (const generationSignal of ['stop', 'thinking-before', 'thinking-after']) {
    const page = virtualizedConversationPage([
      { role: 'user', text: 'Stable prompt' },
      { role: 'assistant', text: 'Stable response text during a slow generation pause' }
    ], { generationSignal });
    const controller = new ChatGPTController({
      page,
      selectors: { stopButton: 'button[data-testid="stop-button"]' },
      uiContract: {
        kind: 'chatgpt',
        profile: {
          exemptions: [
            { dependency: 'transcript-message-id', selector: '[data-message-id]' },
            { dependency: 'transcript-message', selector: '[data-message-author-role]' },
            { dependency: 'transcript-turn-ordinal', selector: '[data-testid^="conversation-turn-"]' },
            { dependency: 'transcript-generation-indicator', selector: '[role="status"], [aria-live]' }
          ]
        }
      }
    });

    const capture = await controller.captureConversation({ maxCaptureBytes: 10_000 });

    assert.equal(capture.status, 'partial', generationSignal);
    assert.equal(capture.reason, 'conversation_generation_active', generationSignal);
    assert.equal(capture.rawTurns.length, 2, generationSignal);
    assert.equal(capture.evidence.topBoundary, true, generationSignal);
    assert.equal(capture.evidence.bottomBoundary, true, generationSignal);
  }
});

test('chatgpt-controller: captureConversation stitches overlapping remounted sliding windows', async () => {
  const messages = Array.from({ length: 12 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: index === 4 || index === 6 ? 'Repeated visible text' : `Sliding turn ${index}`
  }));
  const controller = new ChatGPTController({ page: slidingConversationPage(messages), selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'complete');
  assert.deepEqual(capture.rawTurns.map(({ providerMessageId }) => providerMessageId),
    messages.map((_, index) => `sliding-${index}`));
  assert.equal(capture.evidence.orderedWindowStitching, true);
  assert.ok(capture.evidence.windowCount > 4);
});

test('chatgpt-controller: captureConversation reacquires a provider-id bridge across disjoint remounted windows', async () => {
  const messages = Array.from({ length: 24 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: index === 8 || index === 10 ? 'Repeated bridge text' : `Disjoint turn ${index}`
  }));
  const page = slidingConversationPage(messages, {
    windowSize: 3,
    rowHeight: 200,
    clientHeight: 600,
    initialStart: 10
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const captures = [];
  for (let index = 0; index < 3; index += 1) {
    captures.push(await controller.captureConversation({ maxCaptureBytes: 100_000 }));
  }

  assert.deepEqual(captures.map(({ status }) => status), ['complete', 'complete', 'complete']);
  assert.deepEqual(captures[0].rawTurns.map(({ providerMessageId }) => providerMessageId),
    messages.map((_, index) => `sliding-${index}`));
  assert.equal(captures[0].evidence.orderedWindowStitching, true);
  assert.equal(new Set(captures.map((capture) => normalizeLiveCapture(capture).contentHash)).size, 1);
});

test('chatgpt-controller: captureConversation refuses disjoint provider-id windows when no bridge can be acquired', async () => {
  const messages = Array.from({ length: 12 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `Unbridgeable turn ${index}`
  }));
  const page = slidingConversationPage(messages, {
    windowSize: 1,
    rowHeight: 800,
    clientHeight: 600,
    initialStart: 6,
    anchorScroll: false,
    providerOrdinals: false
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'partial');
  assert.equal(capture.reason, 'ambiguous_message_overlap');
  assert.equal(capture.evidence.orderedWindowStitching, false);
  assert.equal(capture.evidence.providerIdCount, 1);
});

test('chatgpt-controller: captureConversation accepts an ordered provider-id subset without inventing a seam', async () => {
  const messages = Array.from({ length: 8 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `Ordered subset turn ${index}`
  }));
  const page = slidingConversationPage(messages, {
    windowSize: 4,
    rowHeight: 80,
    clientHeight: 240,
    initialStart: 5,
    visibleIndicesForTop: ({ scrollTop }) => {
      if (scrollTop <= 1) return [0, 1, 2, 3, 4];
      if (scrollTop < 200) return [4, 6, 7];
      if (scrollTop < 400) return [3, 4, 5, 6];
      return [4, 5, 6, 7];
    }
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'complete');
  assert.deepEqual(capture.rawTurns.map(({ providerMessageId }) => providerMessageId),
    messages.map((_, index) => `sliding-${index}`));
  assert.equal(capture.evidence.orderedWindowStitching, true);
});

test('chatgpt-controller: captureConversation accepts a provider ordinal gap only after an overlapping served-range scan', async () => {
  const animationFramesByTop = new Map();
  const messages = Array.from({ length: 8 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `Ordinal gap turn ${index}`
  }));
  const page = slidingConversationPage(messages, {
    windowSize: 4,
    rowHeight: 80,
    clientHeight: 240,
    initialStart: 5,
    visibleIndicesForTop: ({ scrollTop }) => {
      if (scrollTop <= 1) return [0, 1, 3, 4];
      if (scrollTop < 320) return [3, 4, 5, 6];
      return [4, 5, 6, 7];
    },
    rectangleForMessage: ({ offset, rowHeight }) => ({
      top: offset * rowHeight,
      bottom: (offset + 1) * rowHeight,
      width: 640,
      height: rowHeight
    }),
    onAnimationFrame: ({ scrollTop }) => {
      animationFramesByTop.set(scrollTop, (animationFramesByTop.get(scrollTop) || 0) + 1);
    }
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.deepEqual(
    { status: capture.status, reason: capture.reason || null },
    { status: 'complete', reason: null }
  );
  assert.equal(capture.rawTurns.some(({ text }) => text === 'Ordinal gap turn 2'), false);
  assert.equal(capture.evidence.orderedWindowStitching, true);
  assert.equal(animationFramesByTop.get(100), 2, 'a stable gap pixel receives a second-frame absence check');
});

test('chatgpt-controller: captureConversation proves one bounded consecutive leading ordinal gap in one scan', async () => {
  const animationFramesByTop = new Map();
  const messages = Array.from({ length: 6 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `Leading gap turn ${index}`
  }));
  const page = slidingConversationPage(messages, {
    windowSize: 4,
    rowHeight: 80,
    clientHeight: 240,
    initialStart: 5,
    providerOrdinalForMessage: (_message, index) => index + 3,
    rectangleForMessage: ({ offset, rowHeight }) => ({
      top: offset * rowHeight,
      bottom: (offset + 1) * rowHeight,
      width: 640,
      height: rowHeight
    }),
    onAnimationFrame: ({ scrollTop }) => {
      animationFramesByTop.set(scrollTop, (animationFramesByTop.get(scrollTop) || 0) + 1);
    }
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'complete');
  assert.deepEqual(capture.rawTurns.map(({ providerMessageId }) => providerMessageId),
    messages.map((_, index) => `sliding-${index}`));
  assert.equal(animationFramesByTop.get(50), 2, 'both missing leading ordinals share one exact two-frame scan');
});

test('chatgpt-controller: captureConversation rejects an unproved leading ordinal gap', async () => {
  const messages = Array.from({ length: 6 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `Unproved leading gap turn ${index}`
  }));
  const page = slidingConversationPage(messages, {
    windowSize: 4,
    rowHeight: 80,
    clientHeight: 240,
    initialStart: 5,
    providerOrdinalForMessage: (_message, index) => index + 3,
    rectangleForMessage: () => ({
      top: -1_000,
      bottom: -920,
      width: 640,
      height: 80
    })
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'partial');
  assert.equal(capture.reason, 'ambiguous_message_overlap');
});

test('chatgpt-controller: captureConversation does not prove a leading gap batch when one candidate mounts narrowly', async () => {
  const messages = Array.from({ length: 7 }, (_, index) => ({
    role: index <= 1 || index % 2 === 1 ? 'user' : 'assistant',
    text: `Leading narrow candidate ${index}`
  }));
  const page = slidingConversationPage(messages, {
    windowSize: 5,
    rowHeight: 80,
    clientHeight: 240,
    initialStart: 5,
    providerOrdinalForMessage: (_message, index) => index + 2,
    visibleIndicesForTop: ({ scrollTop }) => {
      if (scrollTop <= 1) return [1, 2, 3, 4];
      if (scrollTop >= 31 && scrollTop <= 33) return [0, 1, 2, 3, 4];
      if (scrollTop < 320) return [1, 2, 3, 4, 5];
      return [2, 3, 4, 5, 6];
    },
    rectangleForMessage: ({ offset, rowHeight }) => ({
      top: offset * rowHeight,
      bottom: (offset + 1) * rowHeight,
      width: 640,
      height: rowHeight
    })
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'partial');
  assert.equal(capture.reason, 'ambiguous_message_overlap');
  assert.equal(capture.rawTurns.some(({ providerMessageId }) => providerMessageId === 'sliding-0'), true);
});

test('chatgpt-controller: captureConversation preserves consecutive messages owned by one provider turn', async () => {
  const sharedTurnOwner = {
    getAttribute(name) {
      return name === 'data-testid' ? 'conversation-turn-2' : null;
    }
  };
  const messages = [
    { role: 'user', text: 'Opening prompt' },
    { role: 'assistant', text: 'First exact message in the shared turn' },
    { role: 'assistant', text: 'Second exact message in the shared turn' },
    { role: 'user', text: 'Follow-up prompt' },
    { role: 'assistant', text: 'Final reply' }
  ];
  const page = slidingConversationPage(messages, {
    windowSize: messages.length,
    rowHeight: 80,
    clientHeight: 240,
    initialStart: 0,
    providerOrdinalForMessage: (_message, index) => index <= 1 ? index + 1 : index,
    turnOwnerForMessage: (_message, index) => index === 1 || index === 2 ? sharedTurnOwner : null
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.deepEqual(
    { status: capture.status, reason: capture.reason || null },
    { status: 'complete', reason: null }
  );
  assert.deepEqual(capture.rawTurns, messages.map((message, index) => ({
    ordinal: index,
    providerMessageId: `sliding-${index}`,
    ...message
  })));
});

test('chatgpt-controller: empty mapped messages remain partial without reporting compatibility drift', async (t) => {
  for (const emptyIndex of [1, 2]) {
    await t.test(emptyIndex === 1 ? 'leading compound part' : 'trailing compound part', async () => {
      const sharedTurnOwner = {
        getAttribute(name) {
          return name === 'data-testid' ? 'conversation-turn-2' : null;
        }
      };
      const messages = [
        { role: 'user', text: 'Opening prompt' },
        { role: 'assistant', text: 'First exact message in the shared turn' },
        { role: 'assistant', text: 'Second exact message in the shared turn' },
        { role: 'user', text: 'Follow-up prompt' },
        { role: 'assistant', text: 'Final reply' }
      ];
      const page = slidingConversationPage(messages, {
        windowSize: messages.length,
        rowHeight: 80,
        clientHeight: 240,
        initialStart: 0,
        providerOrdinalForMessage: (_message, index) => index <= 1 ? index + 1 : index,
        turnOwnerForMessage: (_message, index) => index === 1 || index === 2 ? sharedTurnOwner : null,
        childNodesForMessage: (_message, index) => index === emptyIndex
          ? [{
              nodeType: 1,
              tagName: 'IMG',
              childNodes: [],
              hidden: false,
              getAttribute(name) {
                return name === 'alt' ? 'Changing image metadata is not transcript text' : null;
              }
            }]
          : undefined
      });
      const controller = new ChatGPTController({ page, selectors: {} });

      const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

      assert.equal(capture.status, 'partial');
      assert.equal(capture.reason, 'conversation_message_text_unavailable');
      assert.equal(capture.evidence.orderedWindowStitching, true);
      assert.equal(capture.rawTurns.some(({ text }) => text.length === 0), false);
    });
  }
});

test('chatgpt-controller: an all-image mapped window reports unavailable text instead of missing messages', async () => {
  const page = slidingConversationPage([
    { role: 'user', text: 'Layout fallback must not become transcript evidence' }
  ], {
    windowSize: 1,
    initialStart: 0,
    childNodesForMessage: () => [{
      nodeType: 1,
      tagName: 'IMG',
      childNodes: [],
      hidden: false,
      getAttribute(name) {
        return name === 'alt' ? 'Changing image metadata is not transcript text' : null;
      }
    }]
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'partial');
  assert.equal(capture.reason, 'conversation_message_text_unavailable');
  assert.deepEqual(capture.rawTurns, []);
});

const imageOnlyChildNodes = () => [{
  nodeType: 1,
  tagName: 'IMG',
  childNodes: [],
  hidden: false,
  getAttribute(name) {
    return name === 'alt' ? 'Changing image metadata is not transcript text' : null;
  }
}];

const textlessConversation = (length) => Array.from({ length }, (_, index) => (
  index % 2 === 0
    ? { role: 'user', text: `Prompt ${index}` }
    : { role: 'assistant', text: `Reply ${index}` }
));

test('chatgpt-controller: a fully served conversation with no transcript text anywhere reports compatibility drift', async () => {
  const messages = textlessConversation(4);
  const page = slidingConversationPage(messages, {
    windowSize: messages.length,
    initialStart: 0,
    childNodesForMessage: imageOnlyChildNodes
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'partial');
  assert.equal(capture.reason, 'compatibility_drift');
  assert.deepEqual(capture.rawTurns, []);
});

test('chatgpt-controller: assistant-first textless capture still reports compatibility drift', async () => {
  const messages = Array.from({ length: 4 }, (_, index) => (
    index % 2 === 0
      ? { role: 'assistant', text: `Reply ${index}` }
      : { role: 'user', text: `Prompt ${index}` }
  ));
  const page = slidingConversationPage(messages, {
    windowSize: messages.length,
    initialStart: 0,
    childNodesForMessage: imageOnlyChildNodes
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'partial');
  assert.equal(capture.reason, 'compatibility_drift');
  assert.equal(capture.evidence.topBoundary, true);
  assert.equal(capture.evidence.bottomBoundary, true);
  assert.equal(capture.evidence.orderedWindowStitching, false);
  assert.deepEqual(capture.rawTurns, []);
});

test('chatgpt-controller: assistant-first missing text reports unavailable text before leading turn', async () => {
  const messages = [
    { role: 'assistant', text: 'First reply' },
    { role: 'user', text: 'Image-only prompt' },
    { role: 'assistant', text: 'Final reply' }
  ];
  const page = slidingConversationPage(messages, {
    windowSize: messages.length,
    initialStart: 0,
    childNodesForMessage: (_message, index) => index === 1 ? imageOnlyChildNodes() : undefined
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'partial');
  assert.equal(capture.reason, 'conversation_message_text_unavailable');
  assert.equal(capture.evidence.topBoundary, true);
  assert.equal(capture.evidence.bottomBoundary, true);
  assert.equal(capture.evidence.orderedWindowStitching, true);
  assert.deepEqual(capture.rawTurns.map(({ text }) => text), ['First reply', 'Final reply']);
});

for (const length of [2, 3]) {
  test(`chatgpt-controller: a ${length}-message textless conversation stays unavailable text rather than drift`, async () => {
    const messages = textlessConversation(length);
    const page = slidingConversationPage(messages, {
      windowSize: messages.length,
      initialStart: 0,
      childNodesForMessage: imageOnlyChildNodes
    });
    const controller = new ChatGPTController({ page, selectors: {} });

    const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

    assert.equal(capture.status, 'partial');
    assert.equal(capture.reason, 'conversation_message_text_unavailable');
    assert.deepEqual(capture.rawTurns, []);
  });
}

test('chatgpt-controller: one surviving text turn keeps image-only turns out of compatibility drift', async () => {
  const messages = textlessConversation(6);
  const page = slidingConversationPage(messages, {
    windowSize: messages.length,
    initialStart: 0,
    childNodesForMessage: (_message, index) => index === 0 ? undefined : imageOnlyChildNodes()
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'partial');
  assert.equal(capture.reason, 'conversation_message_text_unavailable');
  assert.deepEqual(capture.rawTurns.map(({ text }) => text), ['Prompt 0']);
});

test('chatgpt-controller: image-only input without provider positions remains compatibility drift', async () => {
  const page = slidingConversationPage([
    { role: 'user', text: 'Layout fallback must not become transcript evidence' }
  ], {
    windowSize: 1,
    initialStart: 0,
    providerOrdinals: false,
    childNodesForMessage: () => [{
      nodeType: 1,
      tagName: 'IMG',
      childNodes: [],
      hidden: false,
      getAttribute() { return null; }
    }]
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'partial');
  assert.equal(capture.reason, 'compatibility_drift');
  assert.equal(capture.evidence.orderedWindowStitching, false);
});

test('chatgpt-controller: empty mapped messages cannot hide duplicate or reordered provider structure', async (t) => {
  const cases = [
    ['duplicate provider id', (_message, index) => index === 1 || index === 2 ? 'duplicate-id' : `message-${index}`, (_message, index) => index + 1],
    ['duplicate provider position', (_message, index) => `message-${index}`, (_message, index) => index === 2 ? 2 : index + 1],
    ['duplicate provider id and position', (_message, index) => index === 1 || index === 2 ? 'duplicate-id' : `message-${index}`, (_message, index) => index === 2 ? 2 : index + 1],
    ['reordered provider position', (_message, index) => `message-${index}`, (_message, index) => index === 1 ? 3 : index === 2 ? 2 : index + 1]
  ];
  for (const [name, providerIdForMessage, providerOrdinalForMessage] of cases) {
    await t.test(name, async () => {
      const page = slidingConversationPage([
        { role: 'user', text: 'Opening prompt' },
        { role: 'assistant', text: 'Image-only turn' },
        { role: 'user', text: 'Follow-up prompt' },
        { role: 'assistant', text: 'Final reply' }
      ], {
        windowSize: 4,
        initialStart: 0,
        providerIdForMessage,
        providerOrdinalForMessage,
        childNodesForMessage: (_message, index) => index === 1
          ? [{ nodeType: 1, tagName: 'IMG', childNodes: [], hidden: false, getAttribute() { return null; } }]
          : undefined
      });
      const controller = new ChatGPTController({ page, selectors: {} });

      const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

      assert.equal(capture.status, 'partial');
      assert.equal(capture.reason, 'compatibility_drift');
    });
  }
});

test('chatgpt-controller: an empty mapped position cannot hydrate under a different provider id', async () => {
  let emptyTurnObservations = 0;
  const page = slidingConversationPage([
    { role: 'user', text: 'Opening prompt' },
    { role: 'assistant', text: 'Hydrated visual reply' },
    { role: 'user', text: 'Follow-up prompt' },
    { role: 'assistant', text: 'Final reply' }
  ], {
    windowSize: 4,
    initialStart: 0,
    providerIdForMessage: (_message, index) => {
      if (index !== 1) return `message-${index}`;
      emptyTurnObservations += 1;
      return emptyTurnObservations === 1 ? 'image-before-hydration' : 'image-after-hydration';
    },
    childNodesForMessage: (message, index) => index !== 1
      ? undefined
      : emptyTurnObservations === 0
        ? [{ nodeType: 1, tagName: 'IMG', childNodes: [], hidden: false, getAttribute() { return null; } }]
        : [{ nodeType: 3, nodeValue: message.text }]
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.ok(emptyTurnObservations > 1);
  assert.equal(capture.status, 'partial');
  assert.equal(capture.reason, 'compatibility_drift');
});

test('chatgpt-controller: empty mapped fingerprints clear only after exact identified hydration', async (t) => {
  await t.test('exact hydration completes', async () => {
    let imageObservations = 0;
    const messages = [
      { role: 'user', text: 'Opening prompt' },
      { role: 'assistant', text: 'Hydrated visual reply' },
      { role: 'user', text: 'Follow-up prompt' },
      { role: 'assistant', text: 'Final reply' }
    ];
    const page = slidingConversationPage(messages, {
      windowSize: 4,
      initialStart: 0,
      providerIdForMessage: (_message, index) => {
        if (index === 1) imageObservations += 1;
        return `message-${index}`;
      },
      childNodesForMessage: (message, index) => index !== 1
        ? undefined
        : imageObservations === 0
          ? [{ nodeType: 1, tagName: 'IMG', childNodes: [], hidden: false, getAttribute() { return null; } }]
          : [{ nodeType: 3, nodeValue: message.text }]
    });
    const controller = new ChatGPTController({ page, selectors: {} });

    const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

    assert.equal(capture.status, 'complete');
    assert.deepEqual(capture.rawTurns.map(({ text }) => text), messages.map(({ text }) => text));
  });

  await t.test('exact hydration completes after the empty position locks', async () => {
    let imageObservations = 0;
    const messages = [
      { role: 'user', text: 'Opening prompt' },
      { role: 'assistant', text: 'Late hydrated visual reply' },
      { role: 'user', text: 'Follow-up prompt' },
      { role: 'assistant', text: 'Final reply' }
    ];
    const page = slidingConversationPage(messages, {
      windowSize: 4,
      initialStart: 0,
      providerIdForMessage: (_message, index) => {
        if (index === 1) imageObservations += 1;
        return `message-${index}`;
      },
      childNodesForMessage: (message, index) => index !== 1
        ? undefined
        : imageObservations <= 10
          ? [{ nodeType: 1, tagName: 'IMG', childNodes: [], hidden: false, getAttribute() { return null; } }]
          : [{ nodeType: 3, nodeValue: message.text }]
    });
    const controller = new ChatGPTController({ page, selectors: {} });

    const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

    assert.ok(imageObservations > 10);
    assert.equal(capture.status, 'complete');
    assert.deepEqual(capture.rawTurns.map(({ text }) => text), messages.map(({ text }) => text));
  });

  await t.test('changed provider position remains drift', async () => {
    let imageObservations = 0;
    const page = slidingConversationPage([
      { role: 'user', text: 'Opening prompt' },
      { role: 'assistant', text: 'Hydrated visual reply' },
      { role: 'user', text: 'Follow-up prompt' },
      { role: 'assistant', text: 'Final reply' }
    ], {
      windowSize: 4,
      initialStart: 0,
      providerIdForMessage: (_message, index) => {
        if (index === 1) imageObservations += 1;
        return `message-${index}`;
      },
      providerOrdinalForMessage: (_message, index) => index === 1
        ? imageObservations === 0 ? 2 : 3
        : index === 0 ? 1 : index + 2,
      childNodesForMessage: (message, index) => index !== 1
        ? undefined
        : imageObservations === 0
          ? [{ nodeType: 1, tagName: 'IMG', childNodes: [], hidden: false, getAttribute() { return null; } }]
          : [{ nodeType: 3, nodeValue: message.text }]
    });
    const controller = new ChatGPTController({ page, selectors: {} });

    const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

    assert.equal(capture.status, 'partial');
    assert.equal(capture.reason, 'compatibility_drift');
  });

  await t.test('identified unmount stays sticky partial', async () => {
    let imageObservations = 0;
    const page = slidingConversationPage([
      { role: 'user', text: 'Opening prompt' },
      { role: 'assistant', text: 'Image-only reply' },
      { role: 'user', text: 'Follow-up prompt' },
      { role: 'assistant', text: 'Final reply' }
    ], {
      windowSize: 4,
      initialStart: 0,
      providerIdForMessage: (_message, index) => {
        if (index === 1) imageObservations += 1;
        return `message-${index}`;
      },
      visibleIndicesForTop: () => imageObservations === 0 ? [0, 1, 2, 3] : [0, 2, 3],
      childNodesForMessage: (_message, index) => index === 1
        ? [{ nodeType: 1, tagName: 'IMG', childNodes: [], hidden: false, getAttribute() { return null; } }]
        : undefined
    });
    const controller = new ChatGPTController({ page, selectors: {} });

    const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

    assert.equal(capture.status, 'partial');
    assert.equal(capture.reason, 'conversation_message_text_unavailable');
    assert.equal(capture.rawTurns.some(({ providerMessageId }) => providerMessageId === 'message-1'), false);
  });
});

test('chatgpt-controller: a newly reached compound part settles before its provider position locks', async () => {
  const messages = Array.from({ length: 24 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `Settled compound-window turn ${index}`
  }));
  const sharedTurnOwner = {
    getAttribute(name) {
      return name === 'data-testid' ? 'conversation-turn-11' : null;
    }
  };
  let compoundPartReads = 0;
  const page = slidingConversationPage(messages, {
    windowSize: 6,
    rowHeight: 200,
    clientHeight: 600,
    initialStart: messages.length - 1,
    providerOrdinalForMessage: (_message, index) => index <= 10 ? index + 1 : index,
    turnOwnerForMessage: (_message, index) => index === 10 || index === 11 ? sharedTurnOwner : null,
    visibleIndicesForTop: ({ scrollTop }) => {
      const start = Math.min(messages.length - 1, Math.floor(scrollTop / 200));
      const cluster = Array.from(
        { length: Math.min(6, messages.length - start) },
        (_, offset) => start + offset
      );
      return cluster.includes(10) || cluster.includes(11)
        ? [...new Set([...cluster, 10, 11])].sort((left, right) => left - right)
        : cluster;
    },
    textForMessage: (message, index) => {
      if (index !== 11) return message.text;
      compoundPartReads += 1;
      return compoundPartReads <= 3 ? `Hydrating compound part ${compoundPartReads}` : message.text;
    }
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'complete');
  assert.equal(capture.rawTurns[11].text, messages[11].text);
  assert.ok(compoundPartReads > 3);
});

test('chatgpt-controller: malformed provider turn ordinal variants fail closed', async (t) => {
  const messages = Array.from({ length: 8 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `Ordinal contract turn ${index}`
  }));
  let changedReads = 0;
  const cases = [
    ['malformed', (_message, index) => index === 2 ? 'bad' : index + 1],
    ['zero', (_message, index) => index === 2 ? 0 : index + 1],
    ['duplicate', (_message, index) => index === 2 ? 2 : index + 1],
    ['reordered', (_message, index) => index === 2 ? 4 : index === 3 ? 3 : index + 1],
    ['partially-missing', (_message, index) => index === 2 ? null : index + 1],
    ['changed', (_message, index) => index === 3 && changedReads++ > 1 ? 5 : index + 1]
  ];

  for (const [name, providerOrdinalForMessage] of cases) {
    await t.test(name, async () => {
      const page = slidingConversationPage(messages, {
        initialStart: 4,
        providerOrdinalForMessage
      });
      const controller = new ChatGPTController({ page, selectors: {} });

      const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

      assert.equal(capture.status, 'partial');
      assert.equal(capture.reason, 'compatibility_drift');
      assert.equal(capture.evidence.orderedWindowStitching, false);
    });
  }
});

test('chatgpt-controller: captureConversation rejects a message owned by a hidden provider turn', async () => {
  const hiddenOwner = {
    isConnected: true,
    hidden: false,
    getAttribute(name) {
      if (name === 'data-testid') return 'conversation-turn-3';
      if (name === 'aria-hidden') return 'true';
      return null;
    },
    hasAttribute() {
      return false;
    },
    closest(selector) {
      return selector === '[aria-hidden="true"], [inert]' ? this : null;
    },
    getBoundingClientRect() {
      return { top: 80, bottom: 160, width: 640, height: 80 };
    }
  };
  const messages = Array.from({ length: 6 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `Hidden owner turn ${index}`
  }));
  const page = slidingConversationPage(messages, {
    windowSize: messages.length,
    initialStart: 0,
    turnOwnerForMessage: (_message, index) => index === 2 ? hiddenOwner : null
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'partial');
  assert.equal(capture.reason, 'compatibility_drift');
  assert.equal(capture.rawTurns.length, 0);
});

test('chatgpt-controller: captureConversation rejects a provider turn without a rendered client rectangle', async () => {
  const cssHiddenOwner = {
    isConnected: true,
    hidden: false,
    getAttribute(name) {
      return name === 'data-testid' ? 'conversation-turn-3' : null;
    },
    hasAttribute() {
      return false;
    },
    closest() {
      return null;
    },
    getClientRects() {
      return [];
    },
    getBoundingClientRect() {
      return { top: 0, bottom: 0, width: 0, height: 0 };
    }
  };
  const messages = Array.from({ length: 6 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `CSS hidden owner turn ${index}`
  }));
  const page = slidingConversationPage(messages, {
    windowSize: messages.length,
    initialStart: 0,
    turnOwnerForMessage: (_message, index) => index === 2 ? cssHiddenOwner : null
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'partial');
  assert.equal(capture.reason, 'compatibility_drift');
  assert.equal(capture.rawTurns.length, 0);
});

test('chatgpt-controller: captureConversation rejects a transparent provider turn', async () => {
  const transparentOwner = {
    isConnected: true,
    hidden: false,
    getAttribute(name) {
      return name === 'data-testid' ? 'conversation-turn-3' : null;
    },
    hasAttribute() {
      return false;
    },
    closest() {
      return null;
    },
    getClientRects() {
      return [{ top: 80, bottom: 160, width: 640, height: 80 }];
    },
    getBoundingClientRect() {
      return { top: 80, bottom: 160, width: 640, height: 80 };
    }
  };
  const messages = Array.from({ length: 6 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `Transparent owner turn ${index}`
  }));
  const page = slidingConversationPage(messages, {
    windowSize: messages.length,
    initialStart: 0,
    turnOwnerForMessage: (_message, index) => index === 2 ? transparentOwner : null,
    computedStyleForNode: (node) => node === transparentOwner ? { opacity: '0' } : {}
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'partial');
  assert.equal(capture.reason, 'compatibility_drift');
  assert.equal(capture.rawTurns.length, 0);
});

test('chatgpt-controller: a reordered discovery-only initial window does not poison later exact capture', async () => {
  const messages = Array.from({ length: 8 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `Initial order turn ${index}`
  }));
  let ordinalReads = 0;
  const page = slidingConversationPage(messages, {
    initialStart: 4,
    providerOrdinalForMessage: (_message, index) => {
      ordinalReads += 1;
      if (ordinalReads <= 4 && index === 5) return 7;
      if (ordinalReads <= 4 && index === 6) return 6;
      return index + 1;
    }
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'complete');
  assert.deepEqual(capture.rawTurns.map(({ providerMessageId }) => providerMessageId),
    messages.map((_, index) => `sliding-${index}`));
  assert.equal(capture.evidence.orderedWindowStitching, true);
});

test('chatgpt-controller: captureConversation rejects a reordered provider-id subset', async () => {
  const messages = Array.from({ length: 8 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `Reordered subset turn ${index}`
  }));
  const page = slidingConversationPage(messages, {
    windowSize: 4,
    rowHeight: 80,
    clientHeight: 240,
    initialStart: 5,
    visibleIndicesForTop: ({ scrollTop }) => scrollTop < 200 ? [6, 4, 7] : [4, 5, 6, 7]
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'partial');
  assert.equal(capture.reason, 'compatibility_drift');
  assert.equal(capture.evidence.orderedWindowStitching, false);
});

test('chatgpt-controller: captureConversation settles one top-boundary text hydration before publication', async () => {
  const partialText = 'Hydrating first turn';
  const finalText = 'Stable first turn';
  let firstTurnReads = 0;
  const messages = [
    { role: 'user', text: finalText },
    { role: 'assistant', text: 'Stable reply' }
  ];
  const page = slidingConversationPage(messages, {
    windowSize: 2,
    rowHeight: 300,
    clientHeight: 240,
    initialStart: 0,
    textForMessage: (message, index) => {
      if (index !== 0) return message.text;
      firstTurnReads += 1;
      return firstTurnReads <= 8 ? partialText : finalText;
    }
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'complete');
  assert.deepEqual(capture.rawTurns[0], {
    ordinal: 0,
    providerMessageId: 'sliding-0',
    role: 'user',
    text: finalText
  });
  assert.ok(firstTurnReads > 8);
});

test('chatgpt-controller: captureConversation rejects a provider id whose content changes across a seam', async () => {
  const messages = Array.from({ length: 8 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `Stable ${index}`
  }));
  const page = slidingConversationPage(messages, {
    textForMessage: (message, index, visibleStart) => index === 3 && visibleStart >= 3 ? 'Changed mid-capture' : message.text
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'partial');
  assert.equal(capture.reason, 'compatibility_drift');
});

test('chatgpt-controller: captureConversation refuses to bind turns across a route identity change', async () => {
  const page = virtualizedConversationPage([
    { role: 'user', text: 'Prompt' },
    { role: 'assistant', text: 'Reply' }
  ]);
  let reads = 0;
  page.getUrl = async () => reads++ === 0
    ? 'https://chatgpt.com/c/before-thread'
    : 'https://chatgpt.com/c/after-thread';
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 10_000 });

  assert.equal(capture.status, 'partial');
  assert.equal(capture.reason, 'compatibility_drift');
  assert.equal(capture.conversationUrl, null);
});

test('chatgpt-controller: captureConversation refuses an observed A-to-B-to-A route transition', async () => {
  const routeA = 'https://chatgpt.com/c/route-a';
  const routeB = 'https://chatgpt.com/c/route-b';
  const page = virtualizedConversationPage([
    { role: 'user', text: 'Prompt' },
    { role: 'assistant', text: 'Reply' }
  ]);
  const evaluatedSources = [];
  const evaluate = page.evaluate.bind(page);
  let observeRoute = null;
  page.getUrl = async () => routeA;
  page.beginNavigationGuard = async (matchesUrl) => {
    let stable = matchesUrl(routeA);
    observeRoute = (url) => {
      if (!matchesUrl(url)) stable = false;
    };
    return {
      isStable: () => stable,
      dispose() {}
    };
  };
  page.evaluate = async (js) => {
    evaluatedSources.push(js);
    if (js.includes('const cap =')) {
      observeRoute?.(routeB);
      observeRoute?.(routeA);
    }
    return await evaluate(js);
  };
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 10_000 });

  assert.equal(capture.status, 'partial');
  assert.equal(capture.reason, 'compatibility_drift');
  assert.equal(capture.conversationUrl, null);
  assert.equal(evaluatedSources.some((source) => source.includes('route-a')), false);
  assert.equal(evaluatedSources.some((source) => source.includes('route-b')), false);
});

test('chatgpt-controller: captureConversation preserves repeated id-less turns observed in one ordered window', async () => {
  const page = virtualizedConversationPage([
    { role: 'user', text: 'Prompt' },
    { role: 'assistant', text: 'Repeated' },
    { role: 'assistant', text: 'Repeated' }
  ], { providerIds: false });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 10_000 });

  assert.equal(capture.status, 'complete');
  assert.equal(capture.rawTurns.length, 3);
  assert.equal(capture.rawTurns[1].text, capture.rawTurns[2].text);
  assert.equal(capture.rawTurns[1].providerMessageId, null);
});

test('chatgpt-controller: provider turn ordinals preserve repeated id-less exchanges across remounted windows', async () => {
  const messages = Array.from({ length: 12 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: index >= 8 ? `Repeated exchange ${index % 2}` : `Distinct ${index}`
  }));
  const page = slidingConversationPage(messages, {
    initialStart: 6,
    providerIds: false
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'complete');
  assert.equal(capture.rawTurns.length, messages.length);
  assert.deepEqual(capture.rawTurns.map(({ providerMessageId }) => providerMessageId),
    Array(messages.length).fill(null));
  assert.deepEqual(capture.rawTurns.slice(8).map(({ text }) => text),
    ['Repeated exchange 0', 'Repeated exchange 1', 'Repeated exchange 0', 'Repeated exchange 1']);
});

test('chatgpt-controller: captureConversation fails closed when repeated id-less turns make a seam ambiguous', async () => {
  const page = virtualizedConversationPage([
    { role: 'user', text: 'Same' },
    { role: 'user', text: 'Same' },
    { role: 'user', text: 'Same' }
  ], { initialStart: 1, loadDelayMs: 400, providerIds: false, providerOrdinals: false });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 10_000 });

  assert.equal(capture.status, 'partial');
  assert.equal(capture.reason, 'ambiguous_message_overlap');
  assert.equal(capture.evidence.orderedWindowStitching, false);
});

test('chatgpt-controller: captureConversation enforces the byte boundary before publication', async () => {
  const page = virtualizedConversationPage([{ role: 'user', text: '😀'.repeat(100) }]);
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 32 });

  assert.equal(capture.status, 'partial');
  assert.equal(capture.reason, 'max_capture_bytes');
  assert.equal(capture.rawTurns.length, 0);
  assert.equal(capture.evidence.byteCount, 0);
});

test('chatgpt-controller: review regression does not prove a narrowly served provider ordinal absent', async () => {
  const sampledTops = [];
  const animationFramesByTop = new Map();
  const messages = Array.from({ length: 8 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `Narrow ordinal turn ${index}`
  }));
  const page = slidingConversationPage(messages, {
    windowSize: 4,
    rowHeight: 80,
    clientHeight: 240,
    initialStart: 5,
    visibleIndicesForTop: ({ scrollTop }) => {
      sampledTops.push(scrollTop);
      if (scrollTop <= 1) return [0, 1, 3, 4];
      if (scrollTop >= 31 && scrollTop <= 33) return [1, 2, 3, 4];
      if (scrollTop < 320) return [3, 4, 5, 6];
      return [4, 5, 6, 7];
    },
    rectangleForMessage: ({ offset, rowHeight }) => ({
      top: offset * rowHeight,
      bottom: (offset + 1) * rowHeight,
      width: 640,
      height: rowHeight
    }),
    onAnimationFrame: ({ scrollTop }) => {
      animationFramesByTop.set(scrollTop, (animationFramesByTop.get(scrollTop) || 0) + 1);
    }
  });
  const servedOrdinals = await page.evaluate(`(() => {
    const scroller = document.querySelector('main');
    const initialScrollTop = scroller.scrollTop;
    scroller.scrollTop = 32;
    const ordinals = Array.from(document.querySelectorAll('[data-message-author-role]'))
      .map((node) => node.closest('[data-testid^="conversation-turn-"]')?.getAttribute('data-testid'));
    scroller.scrollTop = initialScrollTop;
    return ordinals;
  })()`);
  assert.ok(servedOrdinals.includes('conversation-turn-3'));
  sampledTops.length = 0;

  const controller = new ChatGPTController({ page, selectors: {} });
  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'complete');
  assert.deepEqual(capture.rawTurns.map(({ providerMessageId }) => providerMessageId),
    messages.map((_, index) => `sliding-${index}`));
  assert.equal(sampledTops.some((top) => top >= 31 && top <= 33), true);
  assert.ok(
    (animationFramesByTop.get(31) || 0) >= 4,
    'a provider turn first mounted at a narrow gap pixel still receives stability observations'
  );
});

test('chatgpt-controller: review regression waits for a second-frame narrow provider turn mount', async () => {
  const animationFramesByTop = new Map();
  const messages = Array.from({ length: 8 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `Delayed narrow ordinal turn ${index}`
  }));
  const page = slidingConversationPage(messages, {
    windowSize: 4,
    rowHeight: 80,
    clientHeight: 240,
    initialStart: 5,
    visibleIndicesForTop: ({ scrollTop }) => {
      if (scrollTop <= 1) return [0, 1, 3, 4];
      if (
        scrollTop >= 31 &&
        scrollTop <= 33 &&
        (animationFramesByTop.get(scrollTop) || 0) >= 2
      ) return [1, 2, 3, 4];
      if (scrollTop < 320) return [3, 4, 5, 6];
      return [4, 5, 6, 7];
    },
    rectangleForMessage: ({ offset, rowHeight }) => ({
      top: offset * rowHeight,
      bottom: (offset + 1) * rowHeight,
      width: 640,
      height: rowHeight
    }),
    onAnimationFrame: ({ scrollTop }) => {
      animationFramesByTop.set(scrollTop, (animationFramesByTop.get(scrollTop) || 0) + 1);
    }
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'complete');
  assert.deepEqual(capture.rawTurns.map(({ providerMessageId }) => providerMessageId),
    messages.map((_, index) => `sliding-${index}`));
  assert.ok((animationFramesByTop.get(31) || 0) >= 4);
});

test('chatgpt-controller: review regression samples the exact inclusive upper gap-scan edge', async () => {
  const sampledTops = [];
  const messages = Array.from({ length: 8 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `Upper-edge ordinal turn ${index}`
  }));
  const page = slidingConversationPage(messages, {
    windowSize: 4,
    rowHeight: 80,
    clientHeight: 240,
    initialStart: 5,
    visibleIndicesForTop: ({ scrollTop }) => {
      sampledTops.push(scrollTop);
      if (scrollTop <= 1) return [0, 1, 3, 4];
      if (scrollTop === 159) return [1, 2, 3, 4];
      if (scrollTop < 320) return [3, 4, 5, 6];
      return [4, 5, 6, 7];
    },
    rectangleForMessage: ({ offset, rowHeight }) => ({
      top: offset * rowHeight,
      bottom: (offset + 1) * rowHeight,
      width: 640,
      height: rowHeight
    })
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'complete');
  assert.deepEqual(capture.rawTurns.map(({ providerMessageId }) => providerMessageId),
    messages.map((_, index) => `sliding-${index}`));
  assert.equal(sampledTops.includes(159), true);
});

test('chatgpt-controller: review regression retries an anchored gap pixel without skipping its served turn', async () => {
  let requestedGapPixel = 0;
  const messages = Array.from({ length: 8 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `Anchored gap turn ${index}`
  }));
  const page = slidingConversationPage(messages, {
    windowSize: 4,
    rowHeight: 80,
    clientHeight: 240,
    initialStart: 5,
    scrollTopForRequest: ({ requested }) => {
      if (requested !== 32) return requested;
      requestedGapPixel += 1;
      return requestedGapPixel === 1 ? 33 : 32;
    },
    visibleIndicesForTop: ({ scrollTop }) => {
      if (scrollTop <= 1) return [0, 1, 3, 4];
      if (scrollTop === 32) return [1, 2, 3, 4];
      if (scrollTop < 320) return [3, 4, 5, 6];
      return [4, 5, 6, 7];
    },
    rectangleForMessage: ({ offset, rowHeight }) => ({
      top: offset * rowHeight,
      bottom: (offset + 1) * rowHeight,
      width: 640,
      height: rowHeight
    })
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.deepEqual(capture.rawTurns.map(({ providerMessageId }) => providerMessageId),
    messages.map((_, index) => `sliding-${index}`));
  assert.equal(capture.status, 'complete');
  assert.ok(requestedGapPixel >= 2);
});

test('chatgpt-controller: review regression lets a bounded gap pixel outlast six scroll-anchor nudges', async () => {
  let framesAtGapPixel = 0;
  let nudgeCount = 0;
  const messages = Array.from({ length: 8 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `Repeatedly anchored gap turn ${index}`
  }));
  const page = slidingConversationPage(messages, {
    windowSize: 4,
    rowHeight: 80,
    clientHeight: 240,
    initialStart: 5,
    scrollTopForRequest: ({ requested }) => {
      if (requested === 32) framesAtGapPixel = 0;
      return requested;
    },
    visibleIndicesForTop: ({ scrollTop }) => {
      if (scrollTop <= 1) return [0, 1, 3, 4];
      if (scrollTop === 32) return [1, 2, 3, 4];
      if (scrollTop < 320) return [3, 4, 5, 6];
      return [4, 5, 6, 7];
    },
    rectangleForMessage: ({ offset, rowHeight }) => ({
      top: offset * rowHeight,
      bottom: (offset + 1) * rowHeight,
      width: 640,
      height: rowHeight
    }),
    onAnimationFrame: () => {},
    scrollTopAfterAnimationFrame: ({ scrollTop }) => {
      if (scrollTop !== 32) return scrollTop;
      framesAtGapPixel += 1;
      if (framesAtGapPixel >= 2 && nudgeCount < 8) {
        nudgeCount += 1;
        return 33;
      }
      return scrollTop;
    }
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'complete');
  assert.deepEqual(capture.rawTurns.map(({ providerMessageId }) => providerMessageId),
    messages.map((_, index) => `sliding-${index}`));
  assert.equal(nudgeCount, 8);
});

test('chatgpt-controller: review regression fails closed when a gap pixel never settles', async () => {
  let requestedGapPixel = 0;
  const messages = Array.from({ length: 8 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `Unsettled gap turn ${index}`
  }));
  const page = slidingConversationPage(messages, {
    windowSize: 4,
    rowHeight: 80,
    clientHeight: 240,
    initialStart: 5,
    scrollTopForRequest: ({ requested }) => {
      if (requested !== 32) return requested;
      requestedGapPixel += 1;
      return 33;
    },
    visibleIndicesForTop: ({ scrollTop }) => {
      if (scrollTop <= 1) return [0, 1, 3, 4];
      if (scrollTop === 32) return [1, 2, 3, 4];
      if (scrollTop < 320) return [3, 4, 5, 6];
      return [4, 5, 6, 7];
    },
    rectangleForMessage: ({ offset, rowHeight }) => ({
      top: offset * rowHeight,
      bottom: (offset + 1) * rowHeight,
      width: 640,
      height: rowHeight
    })
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'partial');
  assert.equal(capture.reason, 'ambiguous_message_overlap');
  assert.ok(requestedGapPixel >= 2 && requestedGapPixel <= 8);
});

test('chatgpt-controller: review regression keeps gap-proof samples outside the navigation pass budget', async () => {
  const messages = Array.from({ length: 8 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `Bounded gap proof turn ${index}`
  }));
  const page = slidingConversationPage(messages, {
    windowSize: 5,
    rowHeight: 1_000,
    clientHeight: 4_000,
    initialStart: 5,
    visibleIndicesForTop: ({ scrollTop }) => scrollTop < 4_000
      ? [0, 1, 3, 4]
      : [3, 4, 5, 6, 7],
    rectangleForMessage: () => ({
      top: 0,
      bottom: 5_000,
      width: 640,
      height: 5_000
    })
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'complete');
  assert.equal(capture.rawTurns.some(({ providerMessageId }) => providerMessageId === 'sliding-2'), false);
  assert.ok(capture.evidence.scrollPasses > 4_000);
});

test('chatgpt-controller: six long-thread gap proofs stay inside a 60 Hz capture deadline', async () => {
  const skippedBeforeIndices = new Set([30, 65, 100, 135, 170, 205]);
  const providerOrdinals = [];
  let providerOrdinal = 0;
  const messages = Array.from({ length: 240 }, (_, index) => {
    providerOrdinal += skippedBeforeIndices.has(index) ? 2 : 1;
    providerOrdinals.push(providerOrdinal);
    return {
      role: index % 2 === 0 ? 'user' : 'assistant',
      text: `Long sparse turn ${index}`
    };
  });
  let virtualNow = 0;
  const page = slidingConversationPage(messages, {
    windowSize: 16,
    rowHeight: 100,
    clientHeight: 1_311,
    initialStart: 224,
    providerOrdinalForMessage: (_message, index) => providerOrdinals[index],
    rectangleForMessage: ({ offset, rowHeight }) => ({
      top: offset * rowHeight,
      bottom: (offset + 1) * rowHeight,
      width: 640,
      height: rowHeight
    }),
    onAnimationFrame: () => {
      virtualNow += 1_000 / 60;
    },
    performanceNow: () => virtualNow
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 1_000_000 });

  assert.deepEqual(
    { status: capture.status, reason: capture.reason || null },
    { status: 'complete', reason: null }
  );
  assert.equal(capture.rawTurns.length, messages.length);
  assert.ok(
    capture.evidence.scrollPasses > 6_000 && capture.evidence.scrollPasses < 10_000,
    `unexpected exact gap-scan count ${capture.evidence.scrollPasses}`
  );
  assert.ok(
    virtualNow > 200_000 && virtualNow < 300_000,
    `virtual capture fell outside its 60 Hz proof window at ${virtualNow}ms`
  );
});

test('chatgpt-controller: review regression rejects an offscreen retained node as provider-gap endpoint evidence', async () => {
  const messages = Array.from({ length: 8 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `Retained endpoint turn ${index}`
  }));
  const page = slidingConversationPage(messages, {
    windowSize: 5,
    rowHeight: 80,
    clientHeight: 240,
    initialStart: 5,
    visibleIndicesForTop: ({ scrollTop }) => scrollTop < 320
      ? [0, 1, 3, 4]
      : [3, 4, 5, 6, 7],
    rectangleForMessage: ({ index, offset, rowHeight }) => {
      if (index === 1) return { top: -1_000, bottom: -920, width: 640, height: 80 };
      if (index === 3) return { top: 100, bottom: 180, width: 640, height: 80 };
      return {
        top: offset * rowHeight,
        bottom: (offset + 1) * rowHeight,
        width: 640,
        height: rowHeight
      };
    }
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'partial');
  assert.equal(capture.reason, 'ambiguous_message_overlap');
});

test('chatgpt-controller: review regression settles every new provider position through a fourth-read newline change', async () => {
  const observationReads = Array(10).fill(0);
  const finalTexts = Array.from({ length: observationReads.length }, (_, index) =>
    `Settled virtual turn ${index}\nwith interior newline`);
  const messages = finalTexts.map((text, index) => ({
    get role() {
      observationReads[index] += 1;
      return index % 2 === 0 ? 'user' : 'assistant';
    },
    text
  }));
  const page = slidingConversationPage(messages, {
    windowSize: 1,
    rowHeight: 800,
    clientHeight: 600,
    initialStart: messages.length - 1,
    textForMessage: (message, index) => observationReads[index] < 3
      ? `Settled virtual turn ${index} with interior newline`
      : message.text,
    rectangleForMessage: ({ index, scrollTop }) => {
      const top = (index * 800) - scrollTop;
      return { top, bottom: top + 120, width: 640, height: 120 };
    }
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.ok(
    capture.status === 'partial' ||
      (
        capture.rawTurns.every((turn, index) => turn.text === finalTexts[index]) &&
        observationReads.every((count) => count >= 7)
      ),
    'a complete capture must include the fourth-read change and observe that value four identical times'
  );
});

test('chatgpt-controller: review regression never discards the terminal provider-stability observation', async () => {
  let casesThatServedFinalText = 0;
  for (let changeAfterReads = 0; changeAfterReads <= 10; changeAfterReads += 1) {
    const observationReads = Array(5).fill(0);
    const finalTexts = Array.from({ length: observationReads.length }, (_, index) =>
      `Terminal observation ${index}\nwith final newline`);
    const staleText = 'Terminal observation 2 with final newline';
    let servedFinalText = false;
    const messages = finalTexts.map((text, index) => ({
      get role() {
        observationReads[index] += 1;
        return index % 2 === 0 ? 'user' : 'assistant';
      },
      text
    }));
    const page = slidingConversationPage(messages, {
      windowSize: 1,
      rowHeight: 800,
      clientHeight: 600,
      initialStart: messages.length - 1,
      lazyTextForMessage: true,
      textForMessage: (message, index) => {
        if (index !== 2 || observationReads[index] < changeAfterReads) return index === 2 ? staleText : message.text;
        servedFinalText = true;
        return message.text;
      },
      rectangleForMessage: ({ index, scrollTop }) => {
        const top = (index * 800) - scrollTop;
        return { top, bottom: top + 120, width: 640, height: 120 };
      }
    });
    const controller = new ChatGPTController({ page, selectors: {} });

    const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

    if (!servedFinalText) continue;
    casesThatServedFinalText += 1;
    assert.ok(
      capture.status === 'partial' || capture.rawTurns[2]?.text === finalTexts[2],
      `a complete capture discarded an observed provider change at threshold ${changeAfterReads}`
    );
  }
  assert.ok(casesThatServedFinalText > 0);
});

test('chatgpt-controller: review regression derives stable text from semantic DOM instead of volatile layout text', async () => {
  let layoutReads = 0;
  const messages = Array.from({ length: 6 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `Layout-only fallback ${index}`
  }));
  const textNode = (value) => ({ nodeType: 3, nodeValue: value });
  const element = (tagName, childNodes, attributes = {}) => ({
    nodeType: 1,
    tagName,
    childNodes,
    hidden: false,
    getAttribute(name) {
      return attributes[name] || null;
    }
  });
  const expected = messages.map((_, index) => `Stable line ${index}\nStable detail ${index}`);
  const page = slidingConversationPage(messages, {
    initialStart: messages.length - 1,
    textForMessage: (_message, index) => {
      layoutReads += 1;
      return layoutReads % 2 === 0
        ? `Stable line ${index}Stable detail ${index}`
        : `Stable line ${index}\nStable detail ${index}`;
    },
    childNodesForMessage: (_message, index) => [
      element('DIV', [
        element('P', [textNode(`Stable line ${index}`)]),
        element('P', [textNode(`Stable detail ${index}`)]),
        element('BUTTON', [textNode('Volatile control')]),
        element('SPAN', [textNode('Hidden duplicate')], { 'aria-hidden': 'true' })
      ])
    ]
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const captures = [];
  for (let index = 0; index < 3; index += 1) {
    captures.push(await controller.captureConversation({ maxCaptureBytes: 100_000 }));
  }

  assert.deepEqual(captures.map(({ status }) => status), ['complete', 'complete', 'complete']);
  assert.deepEqual(captures[0].rawTurns.map(({ text }) => text), expected);
  assert.equal(new Set(captures.map((capture) => normalizeLiveCapture(capture).contentHash)).size, 1);
  assert.ok(layoutReads > 6);
});

test('chatgpt-controller: review regression excludes lazy image alt metadata from transcript text', async () => {
  const messages = Array.from({ length: 8 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `Stable visual turn ${index}`
  }));
  const textNode = (value) => ({ nodeType: 3, nodeValue: value });
  const element = (tagName, childNodes, attributes = {}) => ({
    nodeType: 1,
    tagName,
    childNodes,
    hidden: false,
    getAttribute(name) {
      return attributes[name] || null;
    }
  });
  const page = slidingConversationPage(messages, {
    childNodesForMessage: (message, index, visibleStart) => [
      element('P', [textNode(message.text)]),
      ...(index === 3
        ? [element('IMG', [], {
            alt: visibleStart >= 3 ? 'Late virtualized image metadata' : 'Early image metadata'
          })]
        : [])
    ]
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'complete');
  assert.deepEqual(capture.rawTurns.map(({ text }) => text), messages.map(({ text }) => text));
});

test('chatgpt-controller: review regression excludes CSS-hidden transcript descendants', async () => {
  const textNode = (value) => ({ nodeType: 3, nodeValue: value });
  const element = (tagName, childNodes, { cssHidden = false } = {}) => ({
    nodeType: 1,
    tagName,
    childNodes,
    cssHidden,
    hidden: false,
    getAttribute() { return null; }
  });
  const page = slidingConversationPage([
    { role: 'user', text: 'Layout fallback prompt' },
    { role: 'assistant', text: 'Layout fallback reply' }
  ], {
    windowSize: 2,
    initialStart: 0,
    childNodesForMessage: (_message, index) => index === 0
      ? [
          element('DIV', [
            element('P', [textNode('Visible prompt')]),
            element('SPAN', [textNode('CSS hidden duplicate')], { cssHidden: true })
          ])
        ]
      : [element('P', [textNode('Visible reply')])],
    computedStyleForNode: (node) => node?.cssHidden
      ? { display: 'none', visibility: 'visible' }
      : { display: 'block', visibility: 'visible' }
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'complete');
  assert.deepEqual(capture.rawTurns.map(({ text }) => text), ['Visible prompt', 'Visible reply']);
});

test('chatgpt-controller: an id-less empty compound part stays partial after it transiently unmounts', async () => {
  let trailingPartObservations = 0;
  const sharedTurnOwner = {
    getAttribute(name) {
      return name === 'data-testid' ? 'conversation-turn-2' : null;
    }
  };
  const messages = [
    { role: 'user', text: 'Opening prompt' },
    { role: 'assistant', text: '' },
    {
      get role() {
        trailingPartObservations += 1;
        return 'assistant';
      },
      text: 'Only populated part of the shared turn'
    },
    { role: 'user', text: 'Follow-up prompt' },
    { role: 'assistant', text: 'Final reply' }
  ];
  const page = slidingConversationPage(messages, {
    windowSize: messages.length,
    rowHeight: 80,
    clientHeight: 240,
    initialStart: 0,
    providerIds: false,
    providerOrdinalForMessage: (_message, index) => index <= 1 ? index + 1 : index,
    turnOwnerForMessage: (_message, index) => index === 1 || index === 2 ? sharedTurnOwner : null,
    visibleIndicesForTop: () => trailingPartObservations === 0
      ? [0, 1, 2, 3, 4]
      : [0, 2, 3, 4]
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.ok(trailingPartObservations > 1, 'the populated part must be observed before and after the leading part unmounts');
  assert.equal(capture.status, 'partial');
  assert.equal(capture.reason, 'conversation_message_text_unavailable');
  assert.equal(capture.evidence.orderedWindowStitching, true);
  assert.deepEqual(capture.rawTurns.map(({ providerMessageId, role, text }) => ({ providerMessageId, role, text })), [
    { providerMessageId: null, role: 'user', text: 'Opening prompt' },
    { providerMessageId: null, role: 'assistant', text: 'Only populated part of the shared turn' },
    { providerMessageId: null, role: 'user', text: 'Follow-up prompt' },
    { providerMessageId: null, role: 'assistant', text: 'Final reply' }
  ]);
});

test('chatgpt-controller: expanding a prompt cannot erase an unread assistant part', async () => {
  let expanded = false;
  const toggle = {
    get textContent() { return expanded ? 'Show less' : 'Show more'; },
    getAttribute(name) { return name === 'aria-expanded' ? String(expanded) : null; },
    click() { expanded = true; }
  };
  const sharedTurnOwner = {
    getAttribute(name) { return name === 'data-testid' ? 'conversation-turn-2' : null; }
  };
  const messages = [
    { role: 'user', text: 'Opening prompt' },
    { role: 'assistant', text: '' },
    { role: 'assistant', text: 'Populated part of the shared turn' },
    { role: 'user', text: 'Follow-up prompt' },
    { role: 'assistant', text: 'Final reply' }
  ];
  const page = slidingConversationPage(messages, {
    windowSize: messages.length,
    initialStart: 0,
    providerIds: false,
    providerOrdinalForMessage: (_message, index) => index <= 1 ? index + 1 : index,
    turnOwnerForMessage: (_message, index) => index === 1 || index === 2 ? sharedTurnOwner : null,
    visibleIndicesForTop: () => expanded ? [0, 2, 3, 4] : [0, 1, 2, 3, 4],
    buttonsForMessage: (_message, index) => index === 0 ? [toggle] : []
  });
  const capture = await new ChatGPTController({ page, selectors: {} }).captureConversation({ maxCaptureBytes: 100_000 });
  assert.equal(expanded, true);
  assert.equal(capture.status, 'partial');
  assert.equal(capture.reason, 'conversation_message_text_unavailable');
});

test('chatgpt-controller: review regression reconciles a provider-identified leading compound part before lock', async () => {
  let windowReads = 0;
  const sharedTurnOwner = {
    getAttribute(name) {
      return name === 'data-testid' ? 'conversation-turn-2' : null;
    }
  };
  const messages = [
    { role: 'user', text: 'Opening prompt' },
    { role: 'assistant', text: 'Leading compound part' },
    { role: 'assistant', text: 'Trailing compound part' },
    { role: 'user', text: 'Follow-up prompt' },
    { role: 'assistant', text: 'Final reply' }
  ];
  const page = slidingConversationPage(messages, {
    windowSize: messages.length,
    rowHeight: 80,
    clientHeight: 240,
    initialStart: 0,
    providerOrdinalForMessage: (_message, index) => index <= 1 ? index + 1 : index,
    turnOwnerForMessage: (_message, index) => index === 1 || index === 2 ? sharedTurnOwner : null,
    visibleIndicesForTop: () => {
      windowReads += 1;
      return windowReads <= 2 ? [0, 2, 3, 4] : [0, 1, 2, 3, 4];
    }
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'complete');
  assert.deepEqual(capture.rawTurns.map(({ providerMessageId }) => providerMessageId),
    messages.map((_, index) => `sliding-${index}`));
});

test('chatgpt-controller: review regression fails closed on a stable empty interior turn wrapper', async () => {
  const shell = {
    isConnected: true,
    matches() { return false; },
    querySelectorAll() { return []; },
    getAttribute(name) {
      return name === 'data-testid' ? 'conversation-turn-3' : null;
    },
    closest() { return null; },
    getBoundingClientRect() {
      return { top: 80, bottom: 160, width: 640, height: 80 };
    }
  };
  const providerOrdinals = [1, 2, 4, 5];
  const page = slidingConversationPage([
    { role: 'user', text: 'Opening prompt' },
    { role: 'assistant', text: 'Opening reply' },
    { role: 'user', text: 'Follow-up prompt' },
    { role: 'assistant', text: 'Follow-up reply' }
  ], {
    windowSize: 4,
    rowHeight: 80,
    clientHeight: 240,
    initialStart: 0,
    providerOrdinalForMessage: (_message, index) => providerOrdinals[index],
    childNodesForMessage: (_message, index) => index === 1
      ? [{ nodeType: 1, tagName: 'IMG', childNodes: [], hidden: false, getAttribute() { return null; } }]
      : undefined,
    rectangleForMessage: ({ offset, rowHeight }) => ({
      top: offset * rowHeight,
      bottom: (offset + 1) * rowHeight,
      width: 640,
      height: rowHeight
    }),
    turnOwnerNodesForTop: () => [shell]
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'partial');
  assert.equal(capture.reason, 'compatibility_drift');
});

test('chatgpt-controller: review regression proves stable map-owned historical turn chrome is not a message', async () => {
  let shellObservations = 0;
  let shellChromeReads = 0;
  let shellStructureReads = 0;
  const shellText = { nodeType: 3, nodeValue: 'Historical provider status' };
  const safeChromeChild = {
    nodeType: 1,
    tagName: 'DIV',
    childNodes: [],
    matches() { return false; },
    getAttribute(name) {
      return name === 'role' ? 'group' : null;
    }
  };
  const historicalImage = {
    nodeType: 1,
    tagName: 'IMG',
    childNodes: [],
    matches() { return false; },
    getAttribute() { return null; }
  };
  const shell = {
    nodeType: 1,
    tagName: 'SECTION',
    childNodes: [shellText],
    get textContent() {
      shellChromeReads += 1;
      return `Changing historical control ${shellChromeReads}`;
    },
    isConnected: true,
    hidden: false,
    matches(selector) {
      return selector.includes('[role="status"]');
    },
    querySelectorAll(selector) {
      if (selector === '*') {
        shellStructureReads += 1;
        return shellStructureReads % 2 === 0 ? [safeChromeChild] : [];
      }
      if (selector.includes('img') && shellStructureReads >= 4) return [historicalImage];
      return [];
    },
    getAttribute(name) {
      if (name === 'data-testid') return 'conversation-turn-3';
      if (name === 'role') return 'status';
      if (name === 'class') return 'provider-utility-class '.repeat(40);
      if (name === 'aria-label') return `historical-provider-control-${shellChromeReads}`;
      return null;
    },
    closest() { return null; },
    getBoundingClientRect() {
      return { top: 80, bottom: 160, width: 640, height: 80 };
    }
  };
  const providerOrdinals = [1, 2, 4, 5];
  const messages = [
    { role: 'user', text: 'Opening prompt' },
    { role: 'assistant', text: 'Opening reply' },
    { role: 'user', text: 'Follow-up prompt' },
    { role: 'assistant', text: 'Follow-up reply' }
  ];
  const page = slidingConversationPage(messages, {
    windowSize: 4,
    rowHeight: 80,
    clientHeight: 240,
    initialStart: 0,
    providerOrdinalForMessage: (_message, index) => providerOrdinals[index],
    rectangleForMessage: ({ offset, rowHeight }) => ({
      top: offset * rowHeight,
      bottom: (offset + 1) * rowHeight,
      width: 640,
      height: rowHeight
    }),
    turnOwnerNodesForTop: () => {
      shellObservations += 1;
      return [shell];
    }
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'complete', `${capture.reason}:${shellObservations}`);
  assert.deepEqual(capture.rawTurns.map(({ providerMessageId }) => providerMessageId),
    messages.map((_, index) => `sliding-${index}`));
  assert.ok(shellObservations >= 4);
  assert.ok(shellChromeReads >= 4);
  assert.ok(shellStructureReads >= 4);
});

test('chatgpt-controller: review regression does not classify semantic content as historical turn chrome', async () => {
  const textNode = { nodeType: 3, nodeValue: 'Unmapped semantic content' };
  const paragraph = {
    nodeType: 1,
    tagName: 'P',
    childNodes: [textNode],
    matches() { return false; },
    getAttribute() { return null; }
  };
  const shell = {
    nodeType: 1,
    tagName: 'SECTION',
    childNodes: [paragraph],
    isConnected: true,
    hidden: false,
    matches(selector) {
      return selector.includes('[role="status"]');
    },
    querySelectorAll(selector) {
      if (selector === '*') return [paragraph];
      if (selector.includes('p')) return [paragraph];
      return [];
    },
    getAttribute(name) {
      if (name === 'data-testid') return 'conversation-turn-3';
      if (name === 'role') return 'status';
      return null;
    },
    closest() { return null; },
    getBoundingClientRect() {
      return { top: 80, bottom: 160, width: 640, height: 80 };
    }
  };
  const providerOrdinals = [1, 2, 4, 5];
  const page = slidingConversationPage([
    { role: 'user', text: 'Opening prompt' },
    { role: 'assistant', text: 'Opening reply' },
    { role: 'user', text: 'Follow-up prompt' },
    { role: 'assistant', text: 'Follow-up reply' }
  ], {
    windowSize: 4,
    rowHeight: 80,
    clientHeight: 240,
    initialStart: 0,
    providerOrdinalForMessage: (_message, index) => providerOrdinals[index],
    rectangleForMessage: ({ offset, rowHeight }) => ({
      top: offset * rowHeight,
      bottom: (offset + 1) * rowHeight,
      width: 640,
      height: rowHeight
    }),
    turnOwnerNodesForTop: () => [shell]
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'partial');
  assert.equal(capture.reason, 'compatibility_drift');
});

test('chatgpt-controller: review regression audits an empty wrapper beyond the final mapped turn', async () => {
  const shell = {
    isConnected: true,
    matches() { return false; },
    querySelectorAll() { return []; },
    getAttribute(name) {
      return name === 'data-testid' ? 'conversation-turn-5' : null;
    },
    closest() { return null; },
    getBoundingClientRect() {
      return { top: 160, bottom: 240, width: 640, height: 80 };
    }
  };
  const page = slidingConversationPage([
    { role: 'user', text: 'Opening prompt' },
    { role: 'assistant', text: 'Opening reply' },
    { role: 'user', text: 'Follow-up prompt' },
    { role: 'assistant', text: 'Follow-up reply' }
  ], {
    windowSize: 4,
    rowHeight: 80,
    clientHeight: 240,
    initialStart: 0,
    rectangleForMessage: ({ offset, rowHeight }) => ({
      top: offset * rowHeight,
      bottom: (offset + 1) * rowHeight,
      width: 640,
      height: rowHeight
    }),
    turnOwnerNodesForTop: () => [shell]
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'partial');
  assert.equal(capture.reason, 'compatibility_drift');
});

test('chatgpt-controller: review regression accepts a turn wrapper only after its mapped message hydrates stably', async () => {
  let ownerObservations = 0;
  const shell = {
    isConnected: true,
    matches() { return false; },
    querySelectorAll() { return []; },
    getAttribute(name) {
      return name === 'data-testid' ? 'conversation-turn-5' : null;
    },
    closest() { return null; },
    getBoundingClientRect() {
      return { top: 160, bottom: 240, width: 640, height: 80 };
    }
  };
  const messages = [
    { role: 'user', text: 'Opening prompt' },
    { role: 'assistant', text: 'Opening reply' },
    { role: 'user', text: 'Follow-up prompt' },
    { role: 'assistant', text: 'Follow-up reply' },
    { role: 'assistant', text: 'Hydrated final reply' }
  ];
  const page = slidingConversationPage(messages, {
    windowSize: messages.length,
    rowHeight: 80,
    clientHeight: 240,
    initialStart: 0,
    visibleIndicesForTop: () => ownerObservations < 3 ? [0, 1, 2, 3] : [0, 1, 2, 3, 4],
    rectangleForMessage: ({ offset, rowHeight }) => ({
      top: offset * rowHeight,
      bottom: (offset + 1) * rowHeight,
      width: 640,
      height: rowHeight
    }),
    turnOwnerNodesForTop: ({ messageNodes }) => {
      ownerObservations += 1;
      return ownerObservations <= 3 ? [shell] : [messageNodes.at(-1)];
    }
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'complete', `${capture.reason}:${ownerObservations}:${capture.rawTurns.length}`);
  assert.deepEqual(capture.rawTurns.map(({ providerMessageId }) => providerMessageId),
    messages.map((_, index) => `sliding-${index}`));
  assert.ok(ownerObservations >= 7);
});

test('chatgpt-controller: review regression bounds absurd provider ordinals without synchronous gap walking', async () => {
  const page = slidingConversationPage([
    { role: 'user', text: 'Opening prompt' },
    { role: 'assistant', text: 'Impossible provider position' }
  ], {
    initialStart: 0,
    providerOrdinalForMessage: (_message, index) => index === 0 ? 1 : Number.MAX_SAFE_INTEGER
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'partial');
  assert.equal(capture.reason, 'compatibility_drift');
});

test('chatgpt-controller: review regression host deadline terminates a hung renderer capture', async () => {
  let terminateCalls = 0;
  const page = {
    async evaluate() {
      return await new Promise(() => {});
    },
    async terminateEvaluation() {
      terminateCalls += 1;
      return true;
    },
    async getUrl() {
      return 'https://chatgpt.com/c/hung-capture';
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
  assert.equal(terminateCalls, 1);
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

test('chatgpt-controller: review regression host deadline covers route reads and rejects before slow termination', async (t) => {
  await t.test('hung route read', async () => {
    let terminateCalls = 0;
    const page = {
      async evaluate() {
        throw new Error('evaluation_must_not_start');
      },
      async terminateEvaluation() {
        terminateCalls += 1;
        return true;
      },
      async getUrl() {
        return await new Promise(() => {});
      }
    };
    const controller = new ChatGPTController({
      page,
      selectors: {},
      captureHostTimeoutMs: 5
    });

    const capture = await Promise.race([
      controller.captureConversation({ maxCaptureBytes: 100_000 }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('test_capture_deadline_missed')), 100))
    ]);

    assert.equal(capture.status, 'partial');
    assert.equal(capture.reason, 'conversation_capture_timeout');
    assert.equal(capture.conversationUrl, null);
    assert.deepEqual(capture.rawTurns, []);
    assert.equal(terminateCalls, 1);
  });

  await t.test('renderer returns after the deadline while termination is still pending', async () => {
    let terminateCalls = 0;
    const page = {
      async evaluate() {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return {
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
        };
      },
      async terminateEvaluation() {
        terminateCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 50));
        return true;
      },
      async getUrl() {
        return 'https://chatgpt.com/c/late-renderer-result';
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
    assert.equal(capture.conversationUrl, null);
    assert.deepEqual(capture.rawTurns, []);
    assert.equal(terminateCalls, 1);
  });
});

test('chatgpt-controller: review regression maps malformed DOM turns to partial compatibility drift', async (t) => {
  const cases = [
    ['role longer than 64 characters', { role: 'r'.repeat(65), text: 'Bounded text' }, 100_000],
    ['NUL text', { role: 'user', text: 'Before\u0000after' }, 100_000],
    ['single turn above the text contract but below the byte cap', {
      role: 'user',
      text: 'x'.repeat(1_000_000)
    }, 1_100_000]
  ];

  for (const [name, message, maxCaptureBytes] of cases) {
    await t.test(name, async () => {
      const page = virtualizedConversationPage([message]);
      const controller = new ChatGPTController({ page, selectors: {} });
      let capture;

      await assert.doesNotReject(async () => {
        capture = await controller.captureConversation({ maxCaptureBytes });
      });
      assert.equal(capture.status, 'partial');
      assert.equal(capture.reason, 'compatibility_drift');
    });
  }
});

test('chatgpt-controller: readConversationText top-anchors before scanning a virtualized transcript', async () => {
  const page = virtualizedConversationPage([
    { role: 'user', text: 'First turn' },
    { role: 'assistant', text: 'First reply' },
    { role: 'user', text: 'Final turn' }
  ], { initialStart: 1 });
  const controller = new ChatGPTController({ page, selectors: {} });

  const result = await controller.readConversationText({ maxChars: 500 });

  assert.equal(result.text, 'User\nFirst turn\n\nAssistant\nFirst reply\n\nUser\nFinal turn');
  assert.equal(result.complete, true);
  assert.equal(result.truncated, false);
  assert.equal(result.reason, null);
  assert.equal(result.messageCount, 3);
  assert.equal(result.structuredCaptureReason, null);
  assert.ok(result.scrollPasses > 2);
});

test('chatgpt-controller: readConversationText waits for delayed leading turns with a user-role surviving head', async () => {
  const page = virtualizedConversationPage([
    { role: 'user', text: 'First turn' },
    { role: 'assistant', text: 'First reply' },
    { role: 'user', text: 'Second turn' },
    { role: 'assistant', text: 'Second reply' }
  ], { initialStart: 2, loadDelayMs: 400 });
  const controller = new ChatGPTController({ page, selectors: {} });

  const result = await controller.readConversationText({ maxChars: 500 });

  assert.equal(result.text, 'User\nFirst turn\n\nAssistant\nFirst reply\n\nUser\nSecond turn\n\nAssistant\nSecond reply');
  assert.equal(result.complete, true);
  assert.equal(result.truncated, false);
  assert.equal(result.reason, null);
  assert.equal(result.messageCount, 4);
});

test('chatgpt-controller: readConversationText recognizes a scroller already at its bottom boundary', async () => {
  const page = virtualizedConversationPage([
    { role: 'user', text: 'First turn' },
    { role: 'assistant', text: 'First reply' },
    { role: 'user', text: 'Second turn' },
    { role: 'assistant', text: 'Second reply' }
  ], {
    initialStart: 2,
    initialScrollTop: 200,
    loadDelayMs: 400,
    loadOnMessageScroll: false
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const result = await controller.readConversationText({ maxChars: 500 });

  assert.equal(result.text, 'User\nFirst turn\n\nAssistant\nFirst reply\n\nUser\nSecond turn\n\nAssistant\nSecond reply');
  assert.equal(result.complete, true);
  assert.equal(result.messageCount, 4);
});

test('chatgpt-controller: captureConversation rechecks a bottom that grows while settling', async () => {
  const messages = [
    { role: 'user', text: 'First turn' },
    { role: 'assistant', text: 'First reply' },
    { role: 'user', text: 'Delayed final turn' },
    { role: 'assistant', text: 'Delayed final reply' }
  ];
  const page = virtualizedConversationPage(messages, {
    initialEnd: 3,
    trailingLoadDelayMs: 100
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 10_000 });

  assert.equal(capture.status, 'complete');
  assert.deepEqual(capture.rawTurns.map(({ text }) => text), messages.map(({ text }) => text));
  assert.equal(capture.evidence.bottomBoundary, true);
});

test('chatgpt-controller: readConversationText waits for delayed leading turns without a movable scroller', async () => {
  const page = virtualizedConversationPage([
    { role: 'user', text: 'First turn' },
    { role: 'assistant', text: 'First reply' },
    { role: 'user', text: 'Second turn' },
    { role: 'assistant', text: 'Second reply' }
  ], { initialStart: 2, loadDelayMs: 400, scrollerMovable: false });
  const controller = new ChatGPTController({ page, selectors: {} });

  const result = await controller.readConversationText({ maxChars: 500 });

  assert.equal(result.text, 'User\nFirst turn\n\nAssistant\nFirst reply\n\nUser\nSecond turn\n\nAssistant\nSecond reply');
  assert.equal(result.complete, true);
  assert.equal(result.messageCount, 4);
});

test('chatgpt-controller: no-scroller capture proves and stitches the trailing boundary separately', async () => {
  const messages = [
    { role: 'user', text: 'Initially visible prompt' },
    { role: 'assistant', text: 'Initially visible reply' },
    { role: 'user', text: 'Initially hidden prompt' },
    { role: 'assistant', text: 'Initially hidden reply' }
  ];
  const page = virtualizedConversationPage(messages, {
    initialEnd: 2,
    initialScrollTop: 0,
    scrollerMovable: false
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 10_000 });

  assert.equal(capture.status, 'complete');
  assert.equal(capture.evidence.topBoundary, true);
  assert.equal(capture.evidence.bottomBoundary, true);
  assert.deepEqual(capture.rawTurns.map(({ text }) => text), messages.map(({ text }) => text));
});

test('chatgpt-controller: readConversationText reports a missing leading user turn', async () => {
  const page = virtualizedConversationPage([
    { role: 'assistant', text: 'Reply without its prompt' },
    { role: 'user', text: 'Later turn' }
  ]);
  const controller = new ChatGPTController({ page, selectors: {} });

  const result = await controller.readConversationText({ maxChars: 500 });

  assert.equal(result.text, 'Assistant\nReply without its prompt\n\nUser\nLater turn');
  assert.equal(result.complete, false);
  assert.equal(result.truncated, true);
  assert.equal(result.reason, 'leading_turn_missing');
  assert.equal(result.messageCount, 2);
  assert.ok(result.scrollPasses > 1);
});

test('chatgpt-controller: a served assistant-first head keeps its proven top boundary', async () => {
  const page = virtualizedConversationPage([
    { role: 'assistant', text: 'Reply without its prompt' },
    { role: 'user', text: 'Later turn' }
  ]);
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 10_000 });

  assert.equal(capture.status, 'partial');
  assert.equal(capture.reason, 'conversation_leading_turn_missing');
  // The scroll did reach the top here. Reporting topBoundary false would make
  // this indistinguishable from a scroll that fell short, which is the case a
  // caller should retry rather than route to the export import.
  assert.equal(capture.evidence.topBoundary, true);
  assert.equal(capture.evidence.bottomBoundary, true);
});

test('chatgpt-controller: withheld earlier turns report a proven top and the legacy reason', async () => {
  const messages = Array.from({ length: 12 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `Turn ${index}`
  }));
  // The provider serves turns 7 onward and never yields the earlier ones, so the
  // scroller quiets at the top of what exists in the DOM. This is the shape a
  // real conversation hits, and before the dedicated reason it was reported as
  // conversation_top_not_reached with topBoundary false -- denying a boundary the
  // capture had actually proven.
  const page = virtualizedConversationPage(messages, { initialStart: 7, loadOnMessageScroll: false });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 10_000 });

  assert.equal(capture.status, 'partial');
  assert.equal(capture.rawTurns[0].role, 'assistant');
  assert.equal(capture.reason, 'conversation_leading_turn_missing');
  assert.equal(capture.evidence.topBoundary, true);
  // Callers outside the app still read the pre-V0 vocabulary.
  const legacyReader = new ChatGPTController({
    page: virtualizedConversationPage(messages, { initialStart: 7, loadOnMessageScroll: false }),
    selectors: {}
  });
  const projected = await legacyReader.readConversationText({ maxChars: 5_000 });
  assert.equal(projected.reason, 'leading_turn_missing');
  assert.equal(projected.complete, false);
});

test('chatgpt-controller: readConversationText preserves the partial capture reason under a preview limit', async () => {
  const page = virtualizedConversationPage([
    { role: 'assistant', text: 'Reply without its prompt' }
  ]);
  const controller = new ChatGPTController({ page, selectors: {} });

  const result = await controller.readConversationText({ maxChars: 10 });

  assert.equal(result.text, 'Assistant\n');
  assert.equal(result.complete, false);
  assert.equal(result.truncated, true);
  assert.equal(result.previewTruncated, true);
  assert.equal(result.captureReason, 'leading_turn_missing');
  assert.equal(result.reason, 'leading_turn_missing');
  assert.equal(result.messageCount, 1);
});

test('chatgpt-controller: readConversationText names the capture reason that the legacy reason folds', async () => {
  const page = slidingConversationPage([
    { role: 'user', text: 'Layout fallback must not become transcript evidence' }
  ], {
    windowSize: 1,
    initialStart: 0,
    childNodesForMessage: () => [{
      nodeType: 1,
      tagName: 'IMG',
      childNodes: [],
      hidden: false,
      getAttribute(name) {
        return name === 'alt' ? 'Changing image metadata is not transcript text' : null;
      }
    }]
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const result = await controller.readConversationText({ maxChars: 500 });

  assert.equal(result.complete, false);
  assert.equal(result.captureReason, 'conversation_capture_invalid');
  assert.equal(result.structuredCaptureReason, 'conversation_message_text_unavailable');
});

test('chatgpt-controller: legacy projection preserves the pre-V0 top-capture timeout reason', async () => {
  const messages = Array.from({ length: 8 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `Top timeout turn ${index}`
  }));
  const makePage = () => {
    let clockReads = 0;
    return slidingConversationPage(messages, {
      initialStart: 4,
      performanceNow: () => clockReads++ === 0 ? 0 : 15_000
    });
  };

  const legacy = await new ChatGPTController({ page: makePage(), selectors: {} })
    .readConversationText({ maxChars: 5_000 });
  const structured = await new ChatGPTController({ page: makePage(), selectors: {} })
    .captureConversation({ maxCaptureBytes: 25_000 });

  assert.equal(legacy.reason, 'conversation_top_capture_timeout');
  assert.equal(legacy.complete, false);
  assert.equal(structured.status, 'partial');
  assert.equal(structured.reason, 'conversation_capture_timeout');
  assert.equal(Object.hasOwn(structured, 'legacyDiagnosticReason'), false);
});

test('chatgpt-controller: legacy projection preserves the pre-V0 top-scroll stall reason', async () => {
  const messages = Array.from({ length: 8 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `Top stall turn ${index}`
  }));
  const makePage = () => {
    let scrollWrites = 0;
    return slidingConversationPage(messages, {
      initialStart: 4,
      scrollTopForRequest: ({ requested, previous }) => {
        scrollWrites += 1;
        return scrollWrites <= 2 ? requested : previous;
      }
    });
  };

  const legacy = await new ChatGPTController({ page: makePage(), selectors: {} })
    .readConversationText({ maxChars: 5_000 });
  const structured = await new ChatGPTController({ page: makePage(), selectors: {} })
    .captureConversation({ maxCaptureBytes: 25_000 });

  assert.equal(legacy.reason, 'conversation_top_scroll_stalled');
  assert.equal(legacy.complete, false);
  assert.equal(structured.status, 'partial');
  assert.equal(structured.reason, 'conversation_scroll_stalled');
  assert.equal(Object.hasOwn(structured, 'legacyDiagnosticReason'), false);
});

test('chatgpt-controller: research export uses native download hook for markdown report', async (t) => {
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-research-export-'));
  t.after(async () => {
    await fs.rm(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const realNow = Date.now;
  let fakeNow = 8_000_000;
  let clockMode = 'default';
  Date.now = () => {
    fakeNow += clockMode === 'wait' ? 31_000 : clockMode === 'export' ? 500 : 100;
    return fakeNow;
  };

  let sendChecks = 0;
  let waitChecks = 0;
  let exportChecks = 0;

  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('clicked_deep_research_option')) {
        return { action: 'click_item', reason: 'clicked_deep_research_option', label: 'deep research' };
      }
      if (js.includes('research_activation_pending')) {
        return {
          active: true,
          action: 'none',
          reason: 'latched_after_click',
          menuOpen: false,
          composerHints: ['deep research'],
          promptHints: []
        };
      }
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes('return { count: nodes.length')) {
        return { count: 0, lastText: '', pageText: '' };
      }
      if (js.includes("already_generating")) {
        return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      }
      if (js.includes('promptLen')) {
        sendChecks += 1;
        return sendChecks >= 2
          ? { stopVisible: false, sendDisabled: true, promptLen: 0 }
          : { stopVisible: false, sendDisabled: false, promptLen: 8 };
      }
      if (js.includes('fallbackMainText')) {
        clockMode = 'wait';
        waitChecks += 1;
        if (waitChecks === 1) {
          return {
            stop: true,
            sendEnabled: false,
            sendFound: true,
            txt: '',
            count: 0,
            usedFallback: false,
            hasError: false,
            hasContinue: false,
            hasRegenerate: false,
            isThinking: true,
            pageText: ''
          };
        }
        return {
          stop: false,
          sendEnabled: true,
          sendFound: true,
          txt: 'You said: Investigate this. ChatGPT said: Deep research Apps Sites ChatGPT can make mistakes. Check important info.',
          count: 1,
          usedFallback: false,
          hasError: false,
          hasContinue: false,
          hasRegenerate: false,
          isThinking: false,
          pageText: 'placeholder'
        };
      }
      if (js.includes('return { codeBlocks: codes }')) {
        clockMode = 'default';
        return { codeBlocks: [] };
      }
      if (js.includes('clicked_markdown_option') && js.includes('clicked_export_trigger')) {
        clockMode = 'export';
        exportChecks += 1;
        return exportChecks === 1
          ? {
              ready: false,
              action: 'pointer_export',
              reason: 'clicked_export_trigger',
              label: 'download report',
              menuOpen: false,
              rect: { x: 500, y: 80, w: 24, h: 24 }
            }
          : {
              ready: false,
              action: 'pointer_markdown',
              reason: 'clicked_markdown_option',
              label: 'export to markdown',
              menuOpen: true,
              rect: { x: 560, y: 140, w: 180, h: 36 }
            };
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() {
      return 'https://chatgpt.com/c/research-export';
    },
    async sendKey() {},
    async insertText() {},
    async moveMouse() {},
    async mouseDown() {},
    async mouseUp() {},
    async setFileInputFiles() {},
    async waitForDownload({ outDir: targetDir }) {
      const exportedPath = path.join(targetDir, 'report.md');
      await fs.writeFile(exportedPath, '# report\n\nreal markdown\n', 'utf8');
      return {
        path: exportedPath,
        name: 'report.md',
        mime: 'text/markdown',
        source: 'download://report'
      };
    }
  };

  const controller = new ChatGPTController({
    page,
    selectors: {
      promptTextarea: '#prompt-textarea',
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]',
      researchModeButton: '[data-testid="research-button"]',
      researchModeMenu: '[role="menu"]',
      researchModeOption: '[role="menuitem"]',
      researchModeActive: '[aria-pressed="true"]',
      researchExportButton: '[data-testid="download-button"]',
      researchExportMenu: '[role="menu"]',
      researchExportMarkdownOption: '[role="menuitem"]'
    }
  });

  controller.downloadLastAssistantFiles = async () => [];

  try {
    const result = await controller.research({
      prompt: 'Investigate this.',
      timeoutMs: 10_000,
      outDir
    });

    assert.equal(path.basename(result.research.exportedMarkdownPath), 'report.md');
    assert.deepEqual(result.research.files.map((item) => path.basename(item.path)), ['report.md']);
    assert.equal(result.researchMeta.activation.activated, true);
  } finally {
    Date.now = realNow;
  }
});

// Over 500 chars, so #typeHuman inserts it line by line as it does for briefs.
const BRIEF_WITH_PLACEHOLDERS = [
  'H1. Every need decomposes into kinds, each resolvable before the first edit:',
  '  - consent: permission for an action. Resolved by asking all consent items in one batch question before the first edit.',
  '  - content: a real thing only the human can produce. If no stand-in exists, evidence is declared "unverified — needs <content>" upfront.',
  '  - verifiable judgment: a decision whose pass shape can be written in advance. Resolved by `gate — <exercise> → if <shape A> continue; if <shape B> <named re-plan>; else stop`.',
  '  - taste judgment: a verdict that only arises when the human sees a concrete, refutable artifact.',
  'H2. Therefore `pause` can be removed.'
].join('\n');

async function queryWithRecordedUserTurn(userTurn, prompt = BRIEF_WITH_PLACEHOLDERS) {
  const realNow = Date.now;
  let fakeNow = 3_500_000;
  Date.now = () => {
    fakeNow += 500;
    return fakeNow;
  };
  try {
    const page = {
      async navigate() {},
      async evaluate(js) {
        if (js.includes('const hasTurnstile')) return readyState();
        if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
        if (js.includes('already_generating')) return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
        if (js.includes('return { count: nodes.length')) return { count: 0, lastText: '', pageText: '' };
        if (js.includes('promptLen')) return { stopVisible: false, sendDisabled: true, promptLen: 0 };
        if (js.includes('fallbackMainText')) {
          return {
            stop: false,
            stopCount: 0,
            sendEnabled: true,
            sendFound: true,
            txt: 'Final answer with enough substance to be the response.',
            count: 1,
            usedFallback: false,
            hasError: false,
            hasContinue: false,
            hasRegenerate: false,
            isThinking: false,
            imageCandidateCount: 0,
            pageText: 'Final answer with enough substance to be the response.',
            currentUrl: 'https://chatgpt.com/c/delivery-check'
          };
        }
        if (js.includes('const codes = Array.from')) return { codeBlocks: [] };
        if (js.includes('[data-message-author-role="user"]')) return await userTurn(js);
        throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
      },
      async getUrl() { return 'https://chatgpt.com/c/delivery-check'; },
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
        sendButton: 'button[data-testid="send-button"]',
        stopButton: 'button[data-testid="stop-button"]',
        assistantMessage: '[data-message-author-role="assistant"]'
      }
    });
    return await controller.query({ prompt, timeoutMs: 20_000 });
  } finally {
    Date.now = realNow;
  }
}

function collapsedUserMessage(text, { expands = true } = {}) {
  let expanded = false;
  let clicked = false;
  const toggle = {
    get textContent() { return expanded ? 'Show less' : 'Show more'; },
    getAttribute(name) { return name === 'aria-expanded' ? String(expanded) : null; },
    click() { clicked = true; }
  };
  const node = {
    isConnected: true,
    get textContent() { return expanded ? text : text.slice(0, 10_238); },
    querySelectorAll(selector) {
      return selector.startsWith('button') ? [toggle] : [];
    }
  };
  return {
    node,
    toggle,
    settle() { if (clicked && expands) expanded = true; },
    get clicked() { return clicked; }
  };
}

function readUserMessageDom(message) {
  let now = 0;
  return (js) => vm.runInNewContext(js, {
    document: { querySelectorAll: () => [message.node] },
    performance: { now: () => now },
    setTimeout(callback, ms) {
      now += ms;
      message.settle();
      callback();
    }
  });
}

const LONG_DELIVERY_PROMPT = Array.from({ length: 81 }, (_, index) =>
  `Line ${index + 1}: ${'Preserve this distinct prompt line through collapsed rendering. '.repeat(2)}`
).join('\n');

test('chatgpt-controller: delivery reads the full collapsed user message', async () => {
  const message = collapsedUserMessage(LONG_DELIVERY_PROMPT);
  const result = await queryWithRecordedUserTurn(readUserMessageDom(message), LONG_DELIVERY_PROMPT);
  assert.equal(message.clicked, true);
  assert.equal(result.meta.promptDelivery.checked, true);
  assert.equal(result.meta.promptDelivery.complete, true);
  assert.equal(result.meta.promptDelivery.missingLineCount, 0);
});

test('chatgpt-controller: failed user-message expansion leaves delivery unchecked', async () => {
  const message = collapsedUserMessage(LONG_DELIVERY_PROMPT, { expands: false });
  const result = await queryWithRecordedUserTurn(readUserMessageDom(message), LONG_DELIVERY_PROMPT);
  assert.deepEqual(result.meta.promptDelivery, { checked: false });
});

test('chatgpt-controller: actual missing tail reports its full line span beyond the preview cap', async () => {
  const prompt = Array.from({ length: 25 }, (_, i) => `Unique prompt line ${i + 1} ends here.`).join('\n');
  const result = await queryWithRecordedUserTurn(async () => prompt.split('\n').slice(0, 12).join('\n'), prompt);
  assert.equal(result.meta.promptDelivery.missingLineCount, 13);
  assert.equal(result.meta.promptDelivery.missingLines.length, 10);
  assert.equal(result.meta.promptDelivery.firstMissingLineNumber, 13);
  assert.equal(result.meta.promptDelivery.lastMissingLineNumber, 25);
});

test('chatgpt-controller: a line missing from the user turn ChatGPT recorded is reported on the result', async () => {
  const recorded = BRIEF_WITH_PLACEHOLDERS.split('\n').filter((line) => !line.includes('verifiable judgment')).join(' ');
  const result = await queryWithRecordedUserTurn(async () => recorded);
  assert.equal(result.text, 'Final answer with enough substance to be the response.');
  assert.equal(result.meta.promptDelivery.checked, true);
  assert.equal(result.meta.promptDelivery.complete, false);
  assert.equal(result.meta.promptDelivery.missingLineCount, 1);
  assert.match(result.meta.promptDelivery.firstMissingLine, /^- verifiable judgment:/);
  assert.deepEqual(result.meta.promptDelivery.missingLines, [result.meta.promptDelivery.firstMissingLine]);
});

test('chatgpt-controller: markdown rendering and page labels in the recorded user turn are not missing lines', async () => {
  const rendered = BRIEF_WITH_PLACEHOLDERS.replace(/`/g, '').replace(/^\s*- /gm, '• ').replace('H2.', 'Copy code H2.');
  const result = await queryWithRecordedUserTurn(async () => rendered);
  assert.deepEqual(result.meta.promptDelivery, { checked: true, complete: true, missingLineCount: 0, firstMissingLine: null, firstMissingLineNumber: null, lastMissingLineNumber: null, missingLines: [] });
});

test('chatgpt-controller: a user turn that cannot be read leaves delivery unchecked without blocking the result', async () => {
  const result = await queryWithRecordedUserTurn(() => new Promise(() => {}));
  assert.equal(result.text, 'Final answer with enough substance to be the response.');
  assert.deepEqual(result.meta.promptDelivery, { checked: false });
});

test('chatgpt-controller: transcript keeps the line breaks of a user turn shown in a pre-wrap container', async () => {
  const textNode = (value) => ({ nodeType: 3, nodeValue: value });
  const element = (tagName, childNodes, { whiteSpace = 'normal' } = {}) => ({
    nodeType: 1,
    tagName,
    childNodes,
    whiteSpace,
    hidden: false,
    getAttribute() { return null; }
  });
  const prompt = 'H1. Four kinds:\n  - consent: ask first\n  - content: name a stand-in\n\nH2. Remove pause.';
  const page = slidingConversationPage([
    { role: 'user', text: prompt },
    { role: 'assistant', text: 'Reply' }
  ], {
    windowSize: 2,
    initialStart: 0,
    childNodesForMessage: (_message, index) => index === 0
      ? [element('DIV', [textNode(prompt)], { whiteSpace: 'pre-wrap' })]
      : [element('P', [textNode('A reply whose source\nnewline is ordinary markup whitespace')])],
    computedStyleForNode: (node) => ({ display: 'block', visibility: 'visible', whiteSpace: node?.whiteSpace || 'normal' })
  });
  const controller = new ChatGPTController({ page, selectors: {} });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'complete');
  assert.equal(capture.rawTurns[0].text, 'H1. Four kinds:\n- consent: ask first\n- content: name a stand-in\n\nH2. Remove pause.');
  assert.equal(capture.rawTurns[1].text, 'A reply whose source newline is ordinary markup whitespace');
});

test('controller: the default reconcile grace gives a response at least an hour before the hard deadline', () => {
  const minute = 60_000;
  // Default 10-minute query: hard deadline 60 minutes, not 20.
  assert.equal(10 * minute + defaultReconcileGraceMs(10 * minute), 60 * minute);
  assert.equal(30 * minute + defaultReconcileGraceMs(30 * minute), 60 * minute);
  // A soft deadline already past the hour keeps its previous 5-10 minute grace.
  assert.equal(defaultReconcileGraceMs(60 * minute), 10 * minute);
  assert.equal(defaultReconcileGraceMs(90 * minute), 10 * minute);
  assert.equal(defaultReconcileGraceMs(0), 60 * minute);
});

// Stand-in element: attributes plus a parent chain, enough for the readers'
// getAttribute and closest([attribute]) calls.
function markupNode(attributes, parent = null) {
  const node = {
    parent,
    getAttribute: (name) => (Object.hasOwn(attributes, name) ? attributes[name] : null),
    closest(selector) {
      const name = /^\[([a-z-]+)/.exec(selector)?.[1];
      for (let current = node; current; current = current.parent) {
        if (name && current.getAttribute(name) !== null) return current;
      }
      return null;
    }
  };
  return node;
}

test('controller: message readers take role and id from the search-unit markup', () => {
  const userUnit = markupNode({
    'data-chatgpt-search-unit-key': 'fallback-turn-0:0:user',
    'data-chatgpt-search-message-ids': '4a0de4de-6188-4ac4-93a3-d0aae2d60e65'
  });
  assert.equal(chatgptMessageRole(userUnit), 'user');
  assert.equal(chatgptMessageId(userUnit, '[data-message-id]'), '4a0de4de-6188-4ac4-93a3-d0aae2d60e65');

  // While the answer streams, the unit lists no id and the content element
  // has none yet.
  const streamingUnit = markupNode({
    'data-chatgpt-search-unit-key': 'fallback-turn-0:2:assistant',
    'data-chatgpt-search-message-ids': ''
  });
  const streamingContent = markupNode({ 'data-chatgpt-selection-conversation-id': 'local-chatgpt:af34c325' }, streamingUnit);
  assert.equal(chatgptMessageRole(streamingContent), 'assistant');
  assert.equal(chatgptMessageId(streamingContent, '[data-message-id]'), '');

  const finalContent = markupNode({
    'data-chatgpt-selection-conversation-id': '6ab76c3c-eed0-83e8-a482-38c0786ae604',
    'data-chatgpt-selection-message-id': '527b6452-69b0-4c0d-98da-54497c765a71'
  }, streamingUnit);
  assert.equal(chatgptMessageId(finalContent, '[data-message-id]'), '527b6452-69b0-4c0d-98da-54497c765a71');

  // A reloaded conversation fills the unit's id list, repeating the id.
  const reloadedUnit = markupNode({
    'data-chatgpt-search-unit-key': 'fallback-turn-3:1:assistant',
    'data-chatgpt-search-message-ids': '27eec943-aaaa 27eec943-aaaa'
  });
  assert.equal(chatgptMessageId(markupNode({}, reloadedUnit), null), '27eec943-aaaa');
});

test('controller: message readers read an image reply from the heading before its id container', () => {
  const heading = markupNode({ 'data-conversation-role': 'assistant' });
  const container = markupNode({ 'data-chatgpt-search-message-ids': '0933a229-8900-44e0-a373-ad6ce030a275' });
  container.previousElementSibling = heading;
  const gallery = markupNode({ 'data-testid': 'generated-image-gallery' }, container);
  assert.equal(chatgptMessageRole(gallery), 'assistant');
  assert.equal(chatgptMessageId(gallery, '[data-message-id]'), '0933a229-8900-44e0-a373-ad6ce030a275');
});

test('controller: message readers still read the role-attribute markup', () => {
  const owner = markupNode({ 'data-message-id': 'msg-owner' });
  const node = markupNode({ 'data-message-author-role': 'assistant' }, owner);
  assert.equal(chatgptMessageRole(node), 'assistant');
  assert.equal(chatgptMessageId(node, '[data-message-id]'), 'msg-owner');
  assert.equal(chatgptMessageRole(markupNode({})), '');
  assert.equal(chatgptMessageId(markupNode({}), '[data-message-id]'), '');
});

// A page in ChatGPT's search-unit markup, as observed live on 2026-09-25:
// messages carry their role in a unit key and their id in unit or selection
// attributes, with no turn ordinals; the message area is a column-reverse
// scroller (scrollTop 0 is the bottom, the top is negative) that renders only
// the messages near the viewport; older history loads in chunks after a delay
// once the area reaches the loaded top, with a role=status spinner above the
// first message meanwhile, and a freshly loaded chunk renders whole until the
// area next scrolls.
function searchUnitConversationPage(messages, {
  rowHeight = 100,
  clientHeight = 300,
  overscan = 100,
  initialLoaded = 10,
  chunk = 8,
  loadDelayMs = 1_500,
  loadsLandInIdleWaits = false,
  hydratingEvaluations = 0,
  textForRead = (message) => message.text,
  buttonsForMessage = () => [],
  onWait = () => {}
} = {}) {
  let now = 0;
  let loaded = Math.min(initialLoaded, messages.length);
  let loadAt = null;
  let scrollTopValue = 0;
  let freshChunk = null;
  const contentHeight = () => loaded * rowHeight;
  const minimumTop = () => -Math.max(0, contentHeight() - clientHeight);
  const settleLoading = () => {
    if (loadAt !== null && now >= loadAt) {
      const previousFirst = messages.length - loaded;
      loaded = Math.min(messages.length, loaded + chunk);
      freshChunk = { start: messages.length - loaded, end: previousFirst };
      loadAt = null;
    }
  };
  const readCounts = new Map();
  const area = {
    clientHeight,
    parentElement: null,
    get scrollHeight() {
      settleLoading();
      return contentHeight();
    },
    get scrollTop() {
      settleLoading();
      return scrollTopValue;
    },
    set scrollTop(value) {
      settleLoading();
      scrollTopValue = Math.min(0, Math.max(minimumTop(), Number(value) || 0));
      freshChunk = null;
      if (scrollTopValue <= minimumTop() + 1 && loaded < messages.length && loadAt === null) {
        loadAt = now + loadDelayMs;
      }
    },
    getBoundingClientRect: () => ({ top: 0, bottom: clientHeight, height: clientHeight, width: 800 }),
    contains: () => true,
    querySelectorAll(selector) {
      settleLoading();
      return selector === '[role="status"]' && loaded < messages.length ? [spinner] : [];
    }
  };
  const spinner = {
    compareDocumentPosition: () => 4
  };
  const firstLoadedIndex = () => messages.length - loaded;
  const screenTop = (index) => {
    const offset = index - firstLoadedIndex();
    return offset * rowHeight - (contentHeight() - clientHeight + scrollTopValue);
  };
  const nodeFor = new Map();
  const messageNode = (message, index) => {
    if (nodeFor.has(index)) return nodeFor.get(index);
    const unitKey = `fallback-turn-${Math.floor(index / 2)}:${message.role === 'user' ? 0 : 1}:${message.role}`;
    const unitIds = message.unitIds ?? (message.id ? `${message.id} ${message.id}` : '');
    const unitAttribute = (name) => ({
      'data-chatgpt-search-unit-key': unitKey,
      'data-chatgpt-search-message-ids': unitIds
    })[name] ?? null;
    const unit = { getAttribute: unitAttribute };
    const node = {
      isConnected: true,
      hidden: false,
      parentElement: area,
      getAttribute(name) {
        if (message.role === 'user') return unitAttribute(name);
        if (name === 'data-chatgpt-selection-message-id') return message.selectionId === undefined ? message.id : message.selectionId;
        return null;
      },
      hasAttribute: () => false,
      closest(selector) {
        if (selector !== '[data-chatgpt-search-unit-key]' && selector !== '[data-chatgpt-search-message-ids]') return null;
        return message.role === 'user' ? node : unit;
      },
      checkVisibility: () => true,
      getClientRects: () => [{}],
      getBoundingClientRect() {
        const top = screenTop(index);
        return { top, bottom: top + rowHeight, height: rowHeight, width: 700 };
      },
      contains: () => false,
      querySelectorAll: (selector) => selector.startsWith('button') ? buttonsForMessage(message) : [],
      get innerText() {
        const reads = (readCounts.get(index) || 0) + 1;
        readCounts.set(index, reads);
        return textForRead(message, reads);
      }
    };
    nodeFor.set(index, node);
    return node;
  };
  let evaluations = 0;
  const rendered = () => {
    settleLoading();
    if (evaluations <= hydratingEvaluations) return [];
    const nodes = [];
    for (let index = firstLoadedIndex(); index < messages.length; index += 1) {
      const top = screenTop(index);
      const fresh = freshChunk && index >= freshChunk.start && index < freshChunk.end;
      if (fresh || (top + rowHeight >= -overscan && top <= clientHeight + overscan)) nodes.push(messageNode(messages[index], index));
    }
    return nodes;
  };
  const messageSelectorPart = '[data-chatgpt-search-unit-key$=":user"]';
  const assistantSelectorPart = '[data-chatgpt-search-unit-key$=":assistant"] [data-chatgpt-selection-conversation-id]';
  const document = {
    documentElement: { parentElement: null },
    querySelector(selector) {
      if (selector === '[data-chatgpt-search-unit-key]') return rendered()[0] || null;
      return null;
    },
    querySelectorAll(selector) {
      if (String(selector).includes(messageSelectorPart)) return rendered();
      if (String(selector).includes(assistantSelectorPart)) {
        return rendered().filter((node) => node.getAttribute('data-chatgpt-search-unit-key') === null);
      }
      return [];
    }
  };
  area.parentElement = document.documentElement;
  const style = (node) => ({
    overflowY: node === area ? 'auto' : 'visible',
    display: 'block',
    visibility: 'visible',
    opacity: '1'
  });
  return {
    async navigate() {},
    async evaluate(js) {
      evaluations += 1;
      return await vm.runInNewContext(js, {
        document,
        window: { getComputedStyle: style },
        getComputedStyle: style,
        Node: { DOCUMENT_POSITION_FOLLOWING: 4 },
        performance: { now: () => now },
        setTimeout: (callback, ms) => {
          now += Number(ms) || 0;
          onWait(ms);
          // A pending chunk arrives during an idle wait, not a re-read's
          // short settle: the capture next sees it only after its next step.
          if (loadsLandInIdleWaits && Number(ms) >= 250 && loadAt !== null) loadAt = Math.min(loadAt, now);
          callback();
        }
      });
    },
    async getUrl() {
      return 'https://chatgpt.com/c/search-unit-thread';
    },
    async sendKey() {},
    async insertText() {},
    async moveMouse() {},
    async mouseDown() {},
    async mouseUp() {},
    async setFileInputFiles() {}
  };
}

async function searchUnitController(page) {
  const profile = await loadChatGptCompatibilityProfile();
  return new ChatGPTController({
    page,
    selectors: { stopButton: 'button[data-testid="stop-button"]' },
    uiContract: { kind: 'chatgpt', profile }
  });
}

const searchUnitMessages = (count) => Array.from({ length: count }, (_, index) => ({
  role: index % 2 === 0 ? 'user' : 'assistant',
  id: `msg-${String(index).padStart(3, '0')}`,
  text: `Search unit turn ${index}`
}));

test('chatgpt-controller: captureConversation stitches the search-unit markup by id up to a loaded top', async () => {
  const messages = searchUnitMessages(40);
  // A chunk loads more slowly than the quiet passes last, and renders whole,
  // far above the viewport, once it arrives.
  const page = searchUnitConversationPage(messages, { loadDelayMs: 5_000 });
  const capture = await (await searchUnitController(page)).captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'complete');
  assert.deepEqual(capture.rawTurns.map(({ providerMessageId }) => providerMessageId), messages.map(({ id }) => id));
  assert.deepEqual(capture.rawTurns.map(({ role }) => role), messages.map(({ role }) => role));
  assert.equal(capture.evidence.topBoundary, true);
  assert.equal(capture.evidence.bottomBoundary, true);
});

test('chatgpt-controller: search-unit capture steps from its own edge when a chunk lands between passes', async () => {
  const messages = searchUnitMessages(40);
  const page = searchUnitConversationPage(messages, { loadDelayMs: 60_000, loadsLandInIdleWaits: true });
  const capture = await (await searchUnitController(page)).captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'complete');
  assert.deepEqual(capture.rawTurns.map(({ providerMessageId }) => providerMessageId), messages.map(({ id }) => id));
});

test('chatgpt-controller: search-unit capture keeps the later reading of a message whose content fills in', async () => {
  const messages = searchUnitMessages(12);
  const page = searchUnitConversationPage(messages, {
    initialLoaded: 12,
    textForRead: (message, reads) => message.id === 'msg-005' && reads < 3 ? 'Search unit turn 5 (card loading)' : message.text
  });
  const capture = await (await searchUnitController(page)).captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'complete');
  assert.equal(capture.rawTurns.find(({ providerMessageId }) => providerMessageId === 'msg-005').text, 'Search unit turn 5');
});

test('chatgpt-controller: a search-unit unit holding several messages is one turn under its first id', async () => {
  const messages = searchUnitMessages(8);
  messages[3] = { ...messages[3], unitIds: 'msg-003 msg-003 msg-003b', selectionId: null, text: 'Reply and report' };
  const capture = await (await searchUnitController(searchUnitConversationPage(messages, { initialLoaded: 8 })))
    .captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'complete');
  assert.equal(capture.rawTurns[3].providerMessageId, 'msg-003');
  assert.equal(capture.rawTurns[3].text, 'Reply and report');
});

test('chatgpt-controller: a search-unit message without any id leaves the capture partial', async () => {
  const messages = searchUnitMessages(8);
  messages[5] = { ...messages[5], unitIds: '', selectionId: null };
  const capture = await (await searchUnitController(searchUnitConversationPage(messages, { initialLoaded: 8 })))
    .captureConversation({ maxCaptureBytes: 100_000 });

  assert.equal(capture.status, 'partial');
});

test('chatgpt-controller: route inspection counts served search-unit messages by id', async () => {
  const page = searchUnitConversationPage(searchUnitMessages(12), { initialLoaded: 12 });
  const result = await (await searchUnitController(page)).inspectConversationRoute();

  assert.equal(result.status, 'served');
  assert.equal(result.visibleTurnCount, 5);
});

test('chatgpt-controller: capture waits for a hydrating conversation before resolving its transcript anchor', async () => {
  const profile = await loadChatGptCompatibilityProfile();
  const selectors = JSON.parse(await fs.readFile(new URL('../selectors.json', import.meta.url), 'utf8'));
  const page = searchUnitConversationPage(searchUnitMessages(6), { initialLoaded: 6, hydratingEvaluations: 3 });
  const bridge = createProviderCompatibilityBridge({
    vendorId: 'chatgpt',
    vendorName: 'ChatGPT',
    selectors,
    profile,
    onCompatibilityObservation: async () => ({ accepted: true })
  });
  const controller = new ChatGPTController({
    page,
    selectors: bridge.uiContract.legacySelectors,
    vendorId: 'chatgpt',
    vendorName: 'ChatGPT',
    ...bridge
  });

  const capture = await controller.captureConversation({ maxCaptureBytes: 100_000, firstMessagePollMs: 1 });

  assert.equal(capture.status, 'complete');
  assert.equal(capture.rawTurns.length, 6);
});


test('controller: transcript expands collapsed user messages encountered during scrolling', async () => {
  const folded = collapsedUserMessage(LONG_DELIVERY_PROMPT);
  const messages = Array.from({ length: 20 }, (_, index) => ({
    id: `folded-thread-${index}`,
    role: index % 2 ? 'assistant' : 'user',
    text: index === 2 ? LONG_DELIVERY_PROMPT : `Message ${index}`
  }));
  const page = searchUnitConversationPage(messages, {
    textForRead: (message) => message.id === 'folded-thread-2' ? folded.node.textContent : message.text,
    buttonsForMessage: (message) => message.id === 'folded-thread-2' ? [folded.toggle] : [],
    onWait: () => folded.settle()
  });
  const capture = await (await searchUnitController(page)).captureConversation({ maxCaptureBytes: 100_000 });
  assert.equal(capture.status, 'complete');
  assert.equal(folded.clicked, true);
  assert.equal(capture.rawTurns.find((turn) => turn.providerMessageId === 'folded-thread-2').text, LONG_DELIVERY_PROMPT);
});

test('controller: transcript cannot report complete when a user message stays collapsed', async () => {
  const folded = collapsedUserMessage(LONG_DELIVERY_PROMPT, { expands: false });
  const messages = [{ id: 'folded-user', role: 'user', text: LONG_DELIVERY_PROMPT }, { id: 'reply', role: 'assistant', text: 'Reply' }];
  const page = searchUnitConversationPage(messages, {
    textForRead: (message) => message.role === 'user' ? folded.node.textContent : message.text,
    buttonsForMessage: (message) => message.role === 'user' ? [folded.toggle] : [],
    onWait: () => folded.settle()
  });
  const capture = await (await searchUnitController(page)).captureConversation({ maxCaptureBytes: 100_000 });
  assert.equal(capture.status, 'partial');
  assert.equal(capture.reason, 'compatibility_drift');
});

// The step an error left send() from, and what the attempt knew about its
// prompt reaching ChatGPT when it failed (run-failure.mjs).
async function sendFailure(controller, onProgress) {
  try {
    await controller.send({ text: 'probe', timeoutMs: 10_000, onProgress });
  } catch (error) {
    return error;
  }
  assert.fail('send resolved');
}

test('chatgpt-controller: a failure before any send gesture records not-submitted', async () => {
  const realNow = Date.now;
  let fakeNow = 16_000_000;
  Date.now = () => { fakeNow += 1_000; return fakeNow; };
  const { controller, events } = proUsageWarningPage();
  const evaluate = controller.page.evaluate;
  controller.page.evaluate = async (js) => (js.includes("error:'missing_prompt_textarea'") ? { ok: false, error: 'prompt_focus_failed' } : await evaluate(js));
  try {
    const error = await sendFailure(controller);
    assert.equal(error.message, 'prompt_focus_failed');
    assert.equal(error.failureStep, 'send');
    assert.equal(error.failureSubmission, 'not-submitted');
    assert.deepEqual(events, []);
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: send_not_triggered after a send gesture records unknown', async () => {
  const realNow = Date.now;
  let fakeNow = 16_100_000;
  Date.now = () => { fakeNow += 1_000; return fakeNow; };
  // The notice offers no "Got it", so no route is ever acknowledged.
  const { controller, events } = proUsageWarningPage({ gotItLabel: 'Continue' });
  try {
    const error = await sendFailure(controller);
    assert.equal(error.message, 'send_not_triggered');
    assert.equal(error.failureStep, 'send');
    assert.equal(error.failureSubmission, 'unknown');
    assert.equal(events[0], 'request_submit');
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: a stop between the send gesture and its acknowledgement keeps unknown', async () => {
  const realNow = Date.now;
  let fakeNow = 16_200_000;
  Date.now = () => { fakeNow += 1_000; return fakeNow; };
  const { controller, events } = proUsageWarningPage();
  try {
    // request_submit is reported after the form was submitted and before the
    // wait for the page's acknowledgement.
    const error = await sendFailure(controller, async (patch) => {
      if (patch.sendDebug?.stage === 'request_submit') await controller.requestStop();
    });
    assert.equal(error.message, 'query_aborted');
    assert.equal(error.failureStep, 'send');
    assert.equal(error.failureSubmission, 'unknown');
    assert.deepEqual(events, ['request_submit']);
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: a stop after the acknowledgement keeps submitted', async () => {
  const realNow = Date.now;
  let fakeNow = 16_300_000;
  Date.now = () => { fakeNow += 1_000; return fakeNow; };
  const { controller } = proUsageWarningPage();
  try {
    const error = await sendFailure(controller, async (patch) => {
      if (patch.sendDebug?.stage === 'request_submit_result' && patch.sendDebug.acknowledged) await controller.requestStop();
    });
    assert.equal(error.message, 'query_aborted');
    assert.equal(error.failureSubmission, 'submitted');
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: a prompt typed with Shift+Return records unknown, one typed without it not-submitted', async () => {
  const realNow = Date.now;
  let fakeNow = 16_400_000;
  Date.now = () => { fakeNow += 1_000; return fakeNow; };
  try {
    // Short prompts are typed a key at a time, long ones a line at a time;
    // both press Shift+Return between lines, which a page can send on.
    for (const [text, submission] of [['probe', 'not-submitted'], ['line one\nline two', 'unknown'], [`${'x'.repeat(600)}\nline two`, 'unknown']]) {
      const { controller, events } = proUsageWarningPage();
      const evaluate = controller.page.evaluate;
      // The composer check after typing finds the text wrong.
      controller.page.evaluate = async (js) => (js.includes("error:'missing_prompt_textarea'") && !js.includes('const expectedPrompt = null')
        ? { ok: false, error: 'prompt_staging_failed' }
        : await evaluate(js));
      let error;
      try {
        await controller.send({ text, timeoutMs: 10_000 });
      } catch (caught) {
        error = caught;
      }
      assert.equal(error?.message, 'prompt_staging_failed', text.slice(0, 20));
      assert.equal(error.failureStep, 'send');
      assert.equal(error.failureSubmission, submission, text.slice(0, 20));
      assert.deepEqual(events, []);
    }
  } finally {
    Date.now = realNow;
  }
});

// Every gesture on proUsageWarningPage that can send: a form submit, a press
// on the Send button, Enter, or Shift+Return.
function sendGestureLog(controller, events) {
  const presses = [];
  const keys = [];
  const mouseDown = controller.page.mouseDown;
  controller.page.mouseDown = async (x, y, options) => {
    if (x === 1020 && y === 820) presses.push('send_button');
    return await mouseDown(x, y, options);
  };
  const sendKey = controller.page.sendKey;
  controller.page.sendKey = async (key, options = {}) => {
    if (key === 'Enter' || key === 'Return') keys.push([...(options.modifiers || []), key].join('+'));
    return await sendKey(key, options);
  };
  return () => ({ submits: events.filter((event) => event === 'request_submit').length, presses: presses.length, keys: [...keys] });
}

// A one-line prompt's first send gesture is the form submit; a two-line
// prompt's is the Shift+Return between its lines.
const FIRST_GESTURE_TEXTS = ['probe', 'line one\nline two'];

// What send() threw, given a recordSubmission built for its controller.
async function sendRejection(controller, text, recordSubmission) {
  return await controller.send({ text, timeoutMs: 10_000, recordSubmission }).then(() => assert.fail('send resolved'), (caught) => caught);
}

test('chatgpt-controller: the pre-gesture write fails, so no gesture is issued', async () => {
  const realNow = Date.now;
  let fakeNow = 16_500_000;
  Date.now = () => { fakeNow += 1_000; return fakeNow; };
  try {
    for (const text of FIRST_GESTURE_TEXTS) {
      const { controller, events } = proUsageWarningPage();
      const gestures = sendGestureLog(controller, events);
      const error = await sendRejection(controller, text, async () => { throw new Error('run record write refused by the test'); });
      assert.equal(error.message, 'submission_not_recorded', text);
      assert.deepEqual(gestures(), { submits: 0, presses: 0, keys: [] }, text);
    }
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: a stop requested while the pre-gesture write is pending issues no gesture and keeps unknown', async () => {
  const realNow = Date.now;
  let fakeNow = 16_550_000;
  Date.now = () => { fakeNow += 1_000; return fakeNow; };
  try {
    for (const text of FIRST_GESTURE_TEXTS) {
      const { controller, events } = proUsageWarningPage();
      const gestures = sendGestureLog(controller, events);
      const error = await sendRejection(controller, text, async (submission) => {
        if (submission === 'unknown') await controller.requestStop();
      });
      assert.deepEqual([error.message, error.failureSubmission], ['query_aborted', 'unknown'], text);
      assert.deepEqual(gestures(), { submits: 0, presses: 0, keys: [] }, text);
    }
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: unknown is saved once, before the first of several send gestures', async () => {
  const realNow = Date.now;
  let fakeNow = 16_600_000;
  Date.now = () => { fakeNow += 1_000; return fakeNow; };
  // The notice offers no "Got it", so the controller tries every route.
  const { controller, events } = proUsageWarningPage({ gotItLabel: 'Continue' });
  const gestures = sendGestureLog(controller, events);
  const writes = [];
  try {
    const error = await sendRejection(controller, 'probe', async (submission) => writes.push([submission, gestures()]));
    assert.equal(error.message, 'send_not_triggered');
    assert.equal(error.failureSubmission, 'unknown');
    assert.deepEqual(writes, [['unknown', { submits: 0, presses: 0, keys: [] }]]);
    const after = gestures();
    assert.ok(after.submits + after.presses + after.keys.length > 1, JSON.stringify(after));
  } finally {
    Date.now = realNow;
  }
});

test('chatgpt-controller: an acknowledged send saves submitted', async () => {
  const realNow = Date.now;
  let fakeNow = 16_700_000;
  Date.now = () => { fakeNow += 1_000; return fakeNow; };
  try {
    const { controller, events } = proUsageWarningPage();
    const writes = [];
    const result = await controller.send({
      text: 'probe',
      timeoutMs: 10_000,
      recordSubmission: async (submission) => writes.push([submission, [...events]])
    });
    assert.deepEqual(result, { ok: true });
    assert.deepEqual(writes, [['unknown', []], ['submitted', ['request_submit', 'got_it']]]);
  } finally {
    Date.now = realNow;
  }
});
