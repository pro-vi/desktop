import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';

import { ChatGPTController } from '../chatgpt-controller.mjs';
import { rendererEvaluationError } from '../browser-backend.mjs';
import {
  readyState,
  QUICK_POLLS,
  freshTabPowerPage,
  modePickerPartMatches,
  makeModePickerNode,
  buildModePickerDom,
  modePickerNodes,
  collapsedUserMessage,
  LONG_DELIVERY_PROMPT
} from './fixtures/chatgpt-controller.mjs';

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

test('chatgpt-controller: a surface changed to Work after prompt entry is rejected at the send decision', async () => {
  modePickerNodes.length = 0;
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

for (const changedAt of ['choose_action', 'click_button', 'click_result', 'keypress', 'pointer_move', 'pointer_down']) {
  test(`chatgpt-controller: a surface changed at ${changedAt} blocks all subsequent submission attempts`, async () => {
    const realNow = Date.now;
    let fakeNow = 12_000_000;
    Date.now = () => { fakeNow += 1_000; return fakeNow; };
    modePickerNodes.length = 0;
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
  modePickerNodes.length = 0;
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
function proUsageWarningPage({ gotItLabel = 'Got it', confirmSends = true, leavesBeforeScript = null } = {}) {
  modePickerNodes.length = 0;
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
  let sendScripts = 0;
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
      if (js.includes('already_generating') || js.includes('form.requestSubmit(submitBtn);')) {
        sendScripts += 1;
        if (sendScripts === leavesBeforeScript) {
          dom.location.hostname = 'grok.com';
          events.push('left');
        } else if (events.includes('left')) {
          events.push('another send script');
        }
      }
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

for (const [index, script] of ['choose Send', 'submit', 'submit again after a click'].entries()) {
  test(`chatgpt-controller: a tab that leaves ChatGPT before the script to ${script} sends nothing there`, async () => {
    const realNow = Date.now;
    let fakeNow = 16_000_000;
    Date.now = () => { fakeNow += 1_000; return fakeNow; };
    const { controller, events } = proUsageWarningPage({ gotItLabel: 'Continue', leavesBeforeScript: index + 1 });
    try {
      await assert.rejects(controller.send({ text: 'probe', timeoutMs: 10_000 }), (error) => {
        assert.equal(error.message, 'chat_surface_activation_failed');
        assert.equal(error.data.reason, 'page_not_on_chatgpt');
        return true;
      });
      assert.equal(events.at(-1), 'left');
    } finally {
      Date.now = realNow;
    }
  });
}

for (const scenario of ['ignored Chat click', 'inconsistent surface selection', 'existing Work conversation']) {
  test(`chatgpt-controller: ${scenario} withholds prompt insertion and send`, async () => {
    const realNow = Date.now;
    let fakeNow = 9_000_000;
    Date.now = () => { fakeNow += 1_000; return fakeNow; };
    modePickerNodes.length = 0;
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
  modePickerNodes.length = 0;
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

test('a reply rechecks the page inside the editor transaction before replacing a draft', async () => {
  const { typePrompt } = await import('../providers/chatgpt/send.mjs');
  for (const moved of [false, true]) {
    const target = new URL('https://chatgpt.com/c/target');
    const other = new URL('https://chatgpt.com/c/other');
    const page = composerInputPage({ nativeComposer: true });
    const evaluate = page.evaluate;
    page.getUrl = async () => target.href;
    page.evaluate = js => {
      // The browser changes routes after the host check but before the script runs.
      const current = moved && js.includes('const replacement = "Answer"') ? other : target;
      return evaluate('const location = ' + JSON.stringify({ origin: current.origin, pathname: current.pathname }) + ';\n' + js);
    };
    const { chatPage } = composerInputController(page);
    const action = typePrompt(chatPage, {
      throwIfStopRequested() {}, progress() {}, assertReplyLocation: url => { if (url) assert.equal(url, target.href); }
    }, 'Answer');
    if (moved) {
      await assert.rejects(action, /conversation_scope_mismatch/);
      assert.equal(page.nativeReplacements.length, 0);
      assert.equal(page.draft, 'Old draft from another request');
    } else {
      await action;
      assert.deepEqual(page.nativeReplacements, ['Answer']);
    }
  }
});

test('ChatGPT checks the attachment bytes before opening the upload picker', async t => {
  const { attachFiles } = await import('../providers/chatgpt/send.mjs');
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-pinned-upload-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const file = path.join(folder, 'attachment.txt');
  const original = 'original attachment';
  await fs.writeFile(file, original);
  const hashes = [crypto.createHash('sha256').update(original).digest('hex')];
  let attempts = 0;
  const page = {
    selectors: {}, runCompatibilityCapability: (_capability, run) => run(),
    eval: async () => { attempts++; throw new Error('fixture_picker_reached'); }
  };
  const attach = () => attachFiles(page, {
    expectedAttachmentHashes: hashes, progress: async () => {}, throwIfStopRequested() {}
  }, [file], { pollMs: 1 });
  await assert.rejects(attach(), /fixture_picker_reached/);
  assert.equal(attempts, 1);
  await fs.writeFile(file, 'different contents!');
  await assert.rejects(attach(), /attachment_changed/);
  assert.equal(attempts, 1);
});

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
      timings: QUICK_POLLS,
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
      timings: QUICK_POLLS,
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
      timings: QUICK_POLLS,
      selectors: {
        promptTextarea: '#prompt-textarea',
        sendButton: 'button[data-testid="send-button"]',
        stopButton: 'button[data-testid="stop-button"]',
        assistantMessage: '[data-message-author-role="assistant"]'
      }
    });

    const progress = [];
    await assert.rejects(
      controller.query({
        prompt: 'agentify',
        attachments: [attachment],
        timeoutMs: 3_000,
        onProgress: (patch) => progress.push(patch)
      }),
      /timeout_waiting_for_response/
    );
    assert.deepEqual(progress.filter(({ phase }) => ['uploading_files', 'waiting_for_response'].includes(phase)), [
      { phase: 'uploading_files' },
      { phase: 'waiting_for_response', blocked: false, blockedKind: null, blockedTitle: null }
    ]);
    assert.equal(events.filter((event) => event.startsWith('text:')).map((event) => event.slice(5)).join(''), 'agentify');
  } finally {
    Date.now = realNow;
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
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
