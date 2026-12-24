import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import vm from 'node:vm';

import { ChatGPTController } from '../chatgpt-controller.mjs';
import { captureNetworkJsonOverCdp } from '../network-json-capture.mjs';
import {
  readyState,
  twoViewPickerSnapshot,
  freshTabPowerPage,
  modePickerPartMatches,
  makeModePickerNode,
  buildModePickerDom,
  modePickerNodes,
  surfaceSnapshot
} from './fixtures/chatgpt-controller.mjs';

test('chatgpt-controller: query applies the requested mode intent before sending', async () => {
  const progress = [];
  const pointerEvents = [];
  const events = [];
  let pickerReads = 0;
  let menuOpen = false;
  let step = 1;

  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('function readChatGptTwoViewPickerDom(')) {
        pickerReads += 1;
        return twoViewPickerSnapshot({ menuOpen, step });
      }
      if (js.includes('function focusActiveSlider(')) return true;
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
    async sendKey(key) {
      if (key === 'Escape') menuOpen = false;
    },
    async insertText() {},
    async moveMouse(x, y) {
      pointerEvents.push(`move:${x},${y}`);
    },
    async mouseDown(x, y) {
      pointerEvents.push(`down:${x},${y}`);
      if (x >= 40 && x <= 140 && y >= 40 && y <= 68) {
        menuOpen = !menuOpen;
        events.push('mouseDown:mode');
      } else if (menuOpen && y >= 200 && y <= 228 && x >= 100 && x <= 350) {
        const frac = Math.max(0, Math.min(1, (x - 114) / 222));
        step = Math.round(frac * 5);
        events.push('mouseDown:mode');
      } else if (x >= 320 && y >= 320) {
        events.push('mouseDown:send');
      }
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
  assert.equal(step, 5);
  assert.equal(pickerReads >= 3, true);
  assert.equal(progress.some((patch) => patch?.phase === 'picker_confirmed' && patch?.pickerConfirmation?.sliderIndex === 5), true);
  const provenancePatch = progress.find((patch) => patch?.phase === 'mode_intent_confirmed');
  assert.equal(provenancePatch?.modeIntent, 'extended-pro');
  assert.equal(provenancePatch?.modeIntentProvenance?.confirmed, true);
  assert.equal(provenancePatch?.modeIntentProvenance?.activeIntent, 'extended-pro');
  assert.equal(provenancePatch?.modeIntentProvenance?.stage, 'before_send');
  assert.equal(provenancePatch?.modeIntentProvenance?.powerIndex, 5);
  assert.equal(
    events.indexOf('progress:mode_intent_confirmed') > -1 &&
      events.indexOf('progress:mode_intent_confirmed') < events.indexOf('progress:sending_prompt') &&
      events.indexOf('progress:mode_intent_confirmed') < events.indexOf('mouseDown:send'),
    true
  );
});

test('chatgpt-controller: query selects Pro through the compact power picker', async () => {
  const progress = [];
  const pointerEvents = [];
  let menuOpen = false;
  let step = 0;

  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('function readChatGptTwoViewPickerDom(')) {
        return twoViewPickerSnapshot({ menuOpen, step });
      }
      if (js.includes('function focusActiveSlider(')) return true;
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
    async sendKey(key) {
      if (key === 'Escape') menuOpen = false;
    },
    async insertText() {},
    async moveMouse(x, y) {
      pointerEvents.push(`move:${x},${y}`);
    },
    async mouseDown(x, y) {
      pointerEvents.push(`down:${x},${y}`);
      if (x >= 40 && x <= 140 && y >= 40 && y <= 68) menuOpen = !menuOpen;
      else if (menuOpen && y >= 200 && y <= 228 && x >= 100 && x <= 350) {
        const frac = Math.max(0, Math.min(1, (x - 114) / 222));
        step = Math.round(frac * 5);
      }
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

  const result = await controller.query({
    prompt: 'agentify',
    timeoutMs: 20_000,
    modeIntent: 'extended-pro',
    onProgress: async (patch) => progress.push(patch)
  });

  assert.equal(result.text, 'Final answer');
  assert.equal(step, 5);
  assert.equal(pointerEvents.some((item) => item === 'down:336,214'), true);
  const provenancePatch = progress.find((patch) => patch?.phase === 'mode_intent_confirmed');
  assert.equal(provenancePatch?.modeIntentProvenance?.activeIntent, 'extended-pro');
  assert.equal(provenancePatch?.modeIntentProvenance?.powerIndex, 5);
});

test('chatgpt-controller: a fresh-tab power slider that ignores track clicks is dragged to Pro', async () => {
  const harness = freshTabPowerPage({ escapeRoute: 'drag', startIndex: 0, targetIndex: 5 });
  const controller = new ChatGPTController({
    page: harness.page,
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
    modeIntent: 'extended-pro',
    onProgress: (patch) => harness.progress.push(patch)
  });
  assert.equal(result.text, 'Final answer');
  assert.equal(harness.getStep(), 5);
  // Stage 1 clicked the track target (336,214) and it did not move; stage 2
  // pressed the thumb (114,214) and released at the target (336,214).
  assert.equal(harness.pointerEvents.some((item) => item === 'down:336,214'), true);
  assert.equal(harness.pointerEvents.some((item) => item === 'down:114,214'), true);
  assert.equal(harness.pointerEvents.some((item) => item === 'up:336,214'), true);
  const provenancePatch = harness.progress.find((patch) => patch?.phase === 'mode_intent_confirmed');
  assert.equal(provenancePatch?.modeIntentProvenance?.activeIntent, 'extended-pro');
  assert.equal(provenancePatch?.modeIntentProvenance?.powerIndex, 5);
});

test('chatgpt-controller: a power slider immune to pointer input is set by keyboard', async () => {
  const harness = freshTabPowerPage({ escapeRoute: 'keyboard', startIndex: 0, targetIndex: 5, menuInitiallyOpen: true });
  const controller = new ChatGPTController({
    page: harness.page,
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
    modeIntent: 'extended-pro',
    onProgress: (patch) => harness.progress.push(patch)
  });
  assert.equal(result.text, 'Final answer');
  assert.equal(harness.getStep(), 5);
  assert.deepEqual(
    harness.keys.filter((key) => /^Arrow|^Home$|^End$/.test(key)),
    ['ArrowRight', 'ArrowRight', 'ArrowRight', 'ArrowRight', 'ArrowRight']
  );
  const provenancePatch = harness.progress.find((patch) => patch?.phase === 'mode_intent_confirmed');
  assert.equal(provenancePatch?.modeIntentProvenance?.confirmed, true);
  assert.equal(provenancePatch?.modeIntentProvenance?.powerIndex, 5);
});

test('chatgpt-controller: a power slider at Pro is moved down to Medium by keyboard', async () => {
  const harness = freshTabPowerPage({
    escapeRoute: 'keyboard',
    startIndex: 5,
    targetLabel: 'Medium',
    targetIndex: 1,
    menuInitiallyOpen: true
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

  const result = await controller.query({ prompt: 'agentify', timeoutMs: 20_000, modeIntent: 'thinking' });
  assert.equal(result.text, 'Final answer');
  assert.equal(harness.getStep(), 1);
  assert.deepEqual(
    harness.keys.filter((key) => /^Arrow|^Home$|^End$/.test(key)),
    ['ArrowLeft', 'ArrowLeft', 'ArrowLeft', 'ArrowLeft']
  );
});

test('chatgpt-controller: an unmovable power slider fails closed, dismisses its menu, and never touches the composer', async () => {
  const harness = freshTabPowerPage({ escapeRoute: 'none', startIndex: 0, targetIndex: 5 });
  let typed = 0;
  harness.page.insertText = async () => { typed += 1; };
  const controller = new ChatGPTController({
    page: harness.page,
    selectors: {
      promptTextarea: '#prompt-textarea',
      sendButton: 'button[data-testid="send-button"]',
      stopButton: 'button[data-testid="stop-button"]',
      assistantMessage: '[data-message-author-role="assistant"]'
    }
  });

  await assert.rejects(
    controller.query({ prompt: 'agentify', timeoutMs: 3_000, modeIntent: 'extended-pro' }),
    (error) => {
      assert.equal(error?.code, 'picker_confirmation_failed');
      assert.equal(error?.data?.axis, 'effort');
      assert.equal(error?.data?.expected, 5);
      assert.equal(error?.data?.observed, 0);
      assert.equal(error?.failureStep, 'mode');
      assert.equal(error?.failureSubmission, 'not-submitted');
      return true;
    }
  );
  assert.equal(harness.keys.includes('Escape'), true);
  assert.equal(typed, 0);
});

test('chatgpt-controller: a missing slider fails closed with picker_confirmation_failed and availableOptions', async () => {
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('function readChatGptTwoViewPickerDom(')) {
        return twoViewPickerSnapshot({ menuOpen: true, includeSlider: false, includeView2: false });
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() { return 'https://chatgpt.com/c/missing-slider'; },
    async sendKey() {},
    async insertText() { throw new Error('must_not_type'); },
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
    controller.query({ prompt: 'agentify', timeoutMs: 1_500, modeIntent: 'extended-pro' }),
    (error) => {
      assert.equal(error?.code, 'picker_confirmation_failed');
      assert.equal(error?.data?.axis, 'effort');
      assert.match(String(error?.data?.reason || ''), /^slider_missing:/);
      assert.ok(error?.data?.availableOptions);
      return true;
    }
  );
});

test('chatgpt-controller: already-selected supported Pro slider confirms without moving the slider', async () => {
  const progress = [];
  const pointerDown = [];
  let pickerReads = 0;
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('function readChatGptTwoViewPickerDom(')) {
        pickerReads += 1;
        return twoViewPickerSnapshot({ menuOpen: true, step: 5 });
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

  const result = await controller.query({
    prompt: 'agentify',
    timeoutMs: 20_000,
    modeIntent: 'extended-pro',
    onProgress: (patch) => progress.push(patch)
  });
  assert.equal(result.text, 'Confirmed without a second slider click');
  assert.equal(pickerReads >= 2, true);
  assert.equal(pointerDown.some((event) => event.y >= 200 && event.y <= 228), false, 'must not click slider when Pro is already active');
  assert.equal(pointerDown.some((event) => event.x > 300 && event.y > 300), true);
  const provenance = progress.find((patch) => patch.phase === 'mode_intent_confirmed')?.modeIntentProvenance;
  assert.equal(provenance?.confirmed, true);
  assert.equal(provenance?.powerMin, 0);
  assert.equal(provenance?.powerMax, 5);
  assert.equal(provenance?.powerIndex, 5);
  assert.equal(provenance?.targetPowerIndex, 5);
});

test('chatgpt-controller: a cold-start dropped trigger click retries once and confirms Pro', async () => {
  const progress = [];
  let triggerClicks = 0;
  let menuOpen = false;
  let step = 1;
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('function readChatGptTwoViewPickerDom(')) {
        return twoViewPickerSnapshot({ menuOpen, step });
      }
      if (js.includes('function focusActiveSlider(')) return true;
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
          pageText: 'Final answer'
        };
      }
      if (js.includes('const codes = Array.from')) return { codeBlocks: [] };
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() { return 'https://chatgpt.com/c/cold-start-retry'; },
    async sendKey(key) { if (key === 'Escape') menuOpen = false; },
    async insertText() {},
    async moveMouse() {},
    async mouseDown(x, y) {
      if (x >= 40 && x <= 140 && y >= 40 && y <= 68) {
        triggerClicks += 1;
        // Drop the very first trigger click to exercise cold-start retry.
        if (triggerClicks >= 2) menuOpen = true;
      } else if (menuOpen && y >= 200 && y <= 228 && x >= 100 && x <= 350) {
        const frac = Math.max(0, Math.min(1, (x - 114) / 222));
        step = Math.round(frac * 5);
      }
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

  const result = await controller.query({
    prompt: 'agentify',
    timeoutMs: 2_000,
    modeIntent: 'extended-pro',
    onProgress: (patch) => progress.push(patch)
  });
  assert.equal(result.text, 'Final answer');
  assert.equal(triggerClicks >= 2, true);
  assert.equal(step, 5);
  const provenancePatch = progress.find((patch) => patch?.phase === 'mode_intent_confirmed');
  assert.equal(provenancePatch?.modeIntentProvenance?.confirmed, true);
});

test('chatgpt-controller: the mode picker browser eval stays parseable', async () => {
  // Capture the serialized two-view picker page script and verify it parses cleanly.
  let modeEvalJs = null;
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('function readChatGptTwoViewPickerDom(')) {
        modeEvalJs = js;
        return twoViewPickerSnapshot({ menuOpen: false, includeTrigger: false, includeSlider: false });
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

  await assert.rejects(controller.query({ prompt: 'agentify', timeoutMs: 400, modeIntent: 'extended-pro' }));
  assert.equal(typeof modeEvalJs, 'string');
  assert.doesNotThrow(() => {
    new Function(modeEvalJs);
  });
  assert.match(modeEvalJs, /readChatGptTwoViewPickerDom/);
});

test('chatgpt-controller: a failed mode selection keeps failure diagnostics and never submits', async () => {
  let typed = 0;
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('function readChatGptTwoViewPickerDom(')) {
        return twoViewPickerSnapshot({ menuOpen: false, includeTrigger: true, includeSlider: false });
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() {
      return 'https://chatgpt.com/c/failed-mode-selection';
    },
    async sendKey() {},
    async insertText() { typed += 1; },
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
    await controller.query({ prompt: 'agentify', timeoutMs: 400, modeIntent: 'extended-pro' });
  } catch (error) {
    failure = error;
  }
  assert.equal(failure?.code, 'picker_confirmation_failed');
  assert.equal(failure?.data?.axis, 'effort');
  assert.ok(failure?.data?.availableOptions);
  assert.equal(failure?.failureStep, 'mode');
  assert.equal(failure?.failureSubmission, 'not-submitted');
  assert.equal(typed, 0);
});

let cachedTwoViewEvalJs = null;
async function modePickerEvalJs() {
  if (cachedTwoViewEvalJs) return cachedTwoViewEvalJs;
  let captured = null;
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('function readChatGptTwoViewPickerDom(')) {
        captured = js;
        return twoViewPickerSnapshot({ menuOpen: false, includeTrigger: false, includeSlider: false });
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
      assistantMessage: '[data-message-author-role="assistant"]'
    }
  });
  await assert.rejects(controller.query({ prompt: 'agentify', timeoutMs: 400, modeIntent: 'extended-pro' }));
  assert.equal(typeof captured, 'string');
  cachedTwoViewEvalJs = captured;
  return captured;
}

test('chatgpt-controller: no reasoning intent still switches a new Work page to Chat', async () => {
  modePickerNodes.length = 0;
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
    if (js.includes('function readChatGptTwoViewPickerDom(')) reasoningEvaluations += 1;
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

test('chatgpt-controller: follow-up query sends on a Work with ChatGPT thread and confirms 6.3 Astra Pro without moving the slider', async () => {
  modePickerNodes.length = 0;
  const dom = buildModePickerDom({
    composerLabel: 'Work with ChatGPT',
    headerMode: 'ChatGPT',
    slider: { max: 5, now: 5, status: 'Pro, 6 of 6. Consumes usage faster' }
  });
  const prompt = modePickerNodes.find((n) => n.tagName === 'textarea');
  const form = makeModePickerNode({ tag: 'form', rect: { x: 360, y: 690, w: 420, h: 52 }, parent: dom.document.body });
  prompt.parent = form;
  const modelBtn = makeModePickerNode({
    tag: 'button',
    text: '6.3 Astra Pro',
    attrs: {
      'aria-label': 'Select ChatGPT model',
      'aria-expanded': 'true',
      'data-composer-navigation-target': 'reasoning',
      'data-selected-reasoning-effort': 'ultra'
    },
    rect: { x: 562, y: 700, w: 122, h: 36 },
    tokens: ['button[data-composer-navigation-target="reasoning"]'],
    parent: form
  });
  modePickerNodes.push(form, modelBtn);

  const modeJs = await modePickerEvalJs();
  const modeSnap = vm.runInNewContext(modeJs, dom);
  assert.equal(modeSnap.menuOpen, true);
  assert.equal(modeSnap.slider?.value, 5);
  assert.equal(modeSnap.trigger?.text, '6.3 Astra Pro');

  const harness = freshTabPowerPage({ escapeRoute: 'drag', startIndex: 5, menuInitiallyOpen: true });
  const originalEvaluate = harness.page.evaluate;
  harness.page.evaluate = async (js) => {
    if (js.includes('const hasTurnstile')) return vm.runInNewContext(js, dom);
    if (js.includes('function readChatGptTwoViewPickerDom(')) return vm.runInNewContext(js, dom);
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
  const js = await modePickerEvalJs();
  modePickerNodes.length = 0;
  const dom = buildModePickerDom({ composerLabel: 'New chat in Agentify', headerMode: 'ChatGPT' });
  modePickerNodes.splice(0, Infinity, ...modePickerNodes.filter((n) => n.attrs?.role !== 'menu'));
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
    tokens: ['button[data-composer-navigation-target="reasoning"]'],
    parent: form
  });
  modePickerNodes.push(form, modelBtn);
  const snap = vm.runInNewContext(js, dom);
  assert.equal(snap.trigger?.text, '6.2 Sol Medium');
  assert.equal(snap.trigger?.rect.x, 818);
  assert.equal(snap.trigger?.rect.y, 140);
});

test('chatgpt-controller: 6.3 Astra Fast checkbox is read separately from the Power slider and never confirms Instant', async () => {
  const js = await modePickerEvalJs();
  modePickerNodes.length = 0;
  const dom = buildModePickerDom({
    composerLabel: 'New chat in Agentify',
    headerMode: 'ChatGPT',
    slider: { max: 5, now: 5, status: 'Pro, 6 of 6. Consumes usage faster' }
  });
  const menu = modePickerNodes.find((n) => n.attrs?.role === 'menu');
  const fastCheckbox = makeModePickerNode({
    tag: 'div',
    text: 'Fast Increased usage',
    attrs: { role: 'menuitemcheckbox', 'aria-label': 'Fast', 'aria-checked': 'true' },
    rect: { x: 400, y: 560, w: 260, h: 40 },
    tokens: ['div', '[role="menuitemcheckbox"][aria-label="Fast"]', '[role="menuitemcheckbox"]', '[aria-checked]'],
    parent: menu
  });
  modePickerNodes.push(fastCheckbox);
  const snap = vm.runInNewContext(js, dom);
  assert.equal(snap.fastToggle?.checked, true);
  assert.equal(snap.slider?.value, 5);
  assert.equal(snap.modelItems.length, 0);
});

test('chatgpt-controller: Deep Research on a Work-model tab switches to Instant so the + menu exposes Deep research', async () => {
  modePickerNodes.length = 0;
  const dom = buildModePickerDom({ composerLabel: 'New chat in Agentify', headerMode: 'ChatGPT' });
  modePickerNodes.splice(0, Infinity, ...modePickerNodes.filter((n) => n.attrs?.role !== 'menu'));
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
  let pickerMenuOpen = false;
  let sliderStep = 5;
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
      if (x >= 40 && x <= 140 && y >= 40 && y <= 68) {
        pickerMenuOpen = !pickerMenuOpen;
      } else if (pickerMenuOpen && y >= 200 && y <= 228 && x >= 100 && x <= 350) {
        const frac = Math.max(0, Math.min(1, (x - 114) / 222));
        sliderStep = Math.round(frac * 5);
        if (sliderStep === 0 && !isInstant) {
          isInstant = true;
          actions.push('switch_to_instant');
        }
      } else if (x >= 412 && x <= 448 && y >= 140 && y <= 176) {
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
      if (key === 'Escape') {
        if (pickerMenuOpen) {
          pickerMenuOpen = false;
        } else {
          plusMenuOpen = false;
          actions.push('key:Escape');
        }
      }
    },
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return vm.runInNewContext(js, dom);
      if (js.includes('research_option_absent_in_menu')) return vm.runInNewContext(js, dom);
      if (js.includes('function readChatGptTwoViewPickerDom(')) {
        return twoViewPickerSnapshot({ menuOpen: pickerMenuOpen, step: sliderStep });
      }
      if (js.includes('function focusActiveSlider(')) return true;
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
  assert.equal(isInstant, true);
  assert.equal(sliderStep, 0);
  assert.deepEqual(actions, [
    'plus:work:open',
    'key:Escape',
    'switch_to_instant',
    'plus:instant:open',
    'click_deep_research'
  ]);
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
  modePickerNodes.length = 0;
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

test('chatgpt-controller: selected Chat still reads Pro on its five-position slider', async () => {
  const js = await modePickerEvalJs();
  modePickerNodes.length = 0;
  const snap = vm.runInNewContext(js, buildModePickerDom({
    composerMode: 'chat', surfaceSwitcher: true, slider: true
  }));
  assert.equal(snap.menuOpen, true);
  assert.equal(snap.slider?.min, 0);
  assert.equal(snap.slider?.max, 4);
  assert.equal(snap.slider?.value, 4);
  assert.equal(snap.slider?.statusText, 'Pro, 5 of 5.');
});

test('chatgpt-controller: two-view picker DOM reader reads slider bounds, status text, and ignores header Codex/ChatGPT switch as trigger', async () => {
  const js = await modePickerEvalJs();

  // 1. Six-level Power slider at Pro (step 5) reads bounds and status text.
  modePickerNodes.length = 0;
  const sixPro = vm.runInNewContext(js, buildModePickerDom({ slider: { max: 5, now: 5, status: 'Pro, 6 of 6. Consumes usage faster' } }));
  assert.equal(sixPro.slider?.min, 0);
  assert.equal(sixPro.slider?.max, 5);
  assert.equal(sixPro.slider?.value, 5);
  assert.equal(sixPro.slider?.statusText, 'Pro, 6 of 6. Consumes usage faster');

  // 2. Six-level Power slider at Medium (step 1) reads value and Power row track rect.
  modePickerNodes.length = 0;
  const sixMedium = vm.runInNewContext(js, buildModePickerDom({ slider: { max: 5, now: 1, status: 'Medium, 2 of 6.' } }));
  assert.equal(sixMedium.slider?.value, 1);
  assert.equal(sixMedium.slider?.rect.w, 256);

  // 3. Closed composer selects the model button, never the sidebar header switch between ChatGPT and Codex.
  modePickerNodes.length = 0;
  const dom = buildModePickerDom({ promptRect: { x: 300, y: 200, w: 600, h: 48 } });
  modePickerNodes.splice(2);
  const body = modePickerNodes[0];
  modePickerNodes.push(
    makeModePickerNode({
      tag: 'button', text: 'ChatGPT',
      attrs: { 'aria-label': 'Switch mode, current mode: ChatGPT', 'aria-haspopup': 'menu' },
      rect: { x: 10, y: 10, w: 112, h: 32 },
      tokens: ['button[aria-label^="Switch mode, current mode:"]'],
      parent: body
    }),
    makeModePickerNode({
      tag: 'button', text: '6.2 Sol Medium',
      attrs: { 'aria-label': 'Select ChatGPT model', 'aria-haspopup': 'menu' },
      rect: { x: 804, y: 256, w: 140, h: 36 },
      tokens: ['button[aria-label^="Select ChatGPT model"]'],
      parent: body
    })
  );
  const closedSnap = vm.runInNewContext(js, dom);
  assert.equal(closedSnap.activeMode, 'chatgpt');
  assert.equal(closedSnap.trigger?.text, '6.2 Sol Medium');
  assert.equal(closedSnap.trigger?.rect.x, 804);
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
      if (js.includes('function readChatGptTwoViewPickerDom(')) {
        return twoViewPickerSnapshot({ step: 5 });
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
  let menuOpen = false;
  let view = 1;
  let step = 1;
  let selectedModel = 'Default';

  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('function readChatGptTwoViewPickerDom(')) {
        return twoViewPickerSnapshot({ menuOpen, view, step, selectedModel, includeView2: true, includeOlderTrigger: false });
      }
      if (js.includes('function focusActiveSlider(')) return true;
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
          hasRegenerate: false,
          isThinking: false,
          pageText: 'Final answer'
        };
      }
      if (js.includes('const codes = Array.from')) return { codeBlocks: [] };
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() {
      return 'https://chatgpt.com/g/g-p-test/c/model-thread';
    },
    async sendKey(key) {
      if (key === 'Escape') { menuOpen = false; view = 1; }
    },
    async insertText() {},
    async moveMouse(x, y) {
      pointerEvents.push(`move:${x},${y}`);
    },
    async mouseDown(x, y) {
      pointerEvents.push(`down:${x},${y}`);
      if (x >= 40 && x <= 140 && y >= 40 && y <= 68) {
        menuOpen = !menuOpen;
        if (!menuOpen) view = 1;
        events.push('mouseDown:model');
      } else if (menuOpen && x >= 100 && x <= 260 && y >= 280 && y <= 308) {
        view = view === 1 ? 2 : 1;
        events.push('mouseDown:model');
      } else if (menuOpen && view === 2 && x >= 100 && x <= 260 && y >= 132 && y <= 160) {
        selectedModel = 'GPT-6.3 Astra';
        events.push('mouseDown:model');
      } else if (menuOpen && view === 1 && y >= 200 && y <= 228 && x >= 100 && x <= 350) {
        const frac = Math.max(0, Math.min(1, (x - 114) / 222));
        step = Math.round(frac * 5);
        events.push('mouseDown:model');
      } else if (x >= 320 && y >= 320) {
        events.push('mouseDown:send');
      }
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
    modelIntent: 'GPT-6.3 Astra',
    onProgress: async (patch) => {
      progress.push(patch);
      if (patch?.phase) events.push(`progress:${patch.phase}`);
    }
  });

  assert.equal(result.text, 'Final answer');
  assert.equal(selectedModel, 'GPT-6.3 Astra');
  assert.equal(step, 5);
  const provenancePatch = progress.find((patch) => patch?.phase === 'model_intent_confirmed');
  assert.equal(provenancePatch?.modelIntent, 'GPT-6.3 Astra');
  assert.equal(provenancePatch?.modelIntentProvenance?.confirmed, true);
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

test('chatgpt-controller: model intent traverses View 2 and Older models submenu to select GPT-5.2 Pro', async () => {
  const progress = [];
  let menuOpen = false;
  let view = 1;
  let olderOpen = false;
  let selectedModel = 'Default';

  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('function readChatGptTwoViewPickerDom(')) {
        if (js.includes('"focusOlderTrigger":true')) {
          olderOpen = true;
          return true;
        }
        return twoViewPickerSnapshot({ menuOpen, view, olderOpen, step: 5, selectedModel, includeView2: true });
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
          hasRegenerate: false,
          isThinking: false,
          pageText: 'Final answer'
        };
      }
      if (js.includes('const codes = Array.from')) return { codeBlocks: [] };
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() {
      return 'https://chatgpt.com/g/g-p-test/c/older-models-thread';
    },
    async sendKey(key) {
      if (key === 'ArrowRight' && menuOpen && view === 2) olderOpen = true;
      if (key === 'Escape') {
        if (olderOpen) olderOpen = false;
        else { menuOpen = false; view = 1; }
      }
    },
    async insertText() {},
    async moveMouse(x, y) {
      if (menuOpen && view === 2 && x >= 100 && x <= 260 && y >= 320 && y <= 348) {
        olderOpen = true;
      }
    },
    async mouseDown(x, y) {
      if (x >= 40 && x <= 140 && y >= 40 && y <= 68) {
        menuOpen = !menuOpen;
        if (!menuOpen) { view = 1; olderOpen = false; }
      } else if (menuOpen && x >= 100 && x <= 260 && y >= 280 && y <= 308) {
        view = view === 1 ? 2 : 1;
        olderOpen = false;
      } else if (menuOpen && view === 2 && olderOpen && x >= 300 && x <= 460 && y >= 320 && y <= 348) {
        selectedModel = 'GPT-5.2 Pro';
        menuOpen = false;
        view = 1;
        olderOpen = false;
      }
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

  const result = await controller.query({
    prompt: 'agentify',
    timeoutMs: 20_000,
    modelIntent: 'GPT-5.2 Pro',
    onProgress: async (patch) => progress.push(patch)
  });

  assert.equal(result.text, 'Final answer');
  assert.equal(selectedModel, 'GPT-5.2 Pro');
  const provenancePatch = progress.find((patch) => patch?.phase === 'model_intent_confirmed');
  assert.equal(provenancePatch?.modelIntent, 'GPT-5.2 Pro');
  assert.equal(provenancePatch?.modelIntentProvenance?.confirmed, true);
  assert.equal(progress.some((patch) => patch?.phase === 'picker_confirmed' && patch?.pickerConfirmation?.model === 'GPT-5.2 Pro'), true);
});

test('chatgpt-controller: query does not move the slider when the requested intent is already active', async () => {
  let modeChecks = 0;
  const pointerEvents = [];

  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('function readChatGptTwoViewPickerDom(')) {
        modeChecks += 1;
        return twoViewPickerSnapshot({ menuOpen: true, step: 1 });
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
  assert.equal(modeChecks >= 2, true);
  assert.equal(pointerEvents.filter((item) => item.startsWith('down:')).length, 2);
});

test('chatgpt-controller: query fails closed when mode intent cannot be confirmed', async () => {
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('function readChatGptTwoViewPickerDom(')) {
        return twoViewPickerSnapshot({ menuOpen: false, includeTrigger: false, includeSlider: false });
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
    controller.query({ prompt: 'agentify', timeoutMs: 400, modeIntent: 'extended-pro' }),
    (error) => {
      assert.equal(error?.code, 'picker_confirmation_failed');
      assert.equal(error?.data?.axis, 'effort');
      return true;
    }
  );
});

test('chatgpt-controller: response mode comes from its message metadata rather than the next prompt setting', async (t) => {
  const failed = (reason, detail = null) => ({ reason, detail });
  for (const { modelSlug = null, expectedMode = null, stalledCommand = null, unavailableUrl = false, readerShape = null, expectedReason = null, firstReads = [], stopOnRead = 0, expectedReads = 1, expectedFailures = null } of [
    { modelSlug: 'gpt-5-6-pro', expectedMode: 'extended-pro' },
    { modelSlug: 'gpt-6-thinking', expectedMode: 'thinking' },
    { modelSlug: 'gpt-6-2', expectedMode: 'instant' },
    { modelSlug: 'gpt-instant-fallback', expectedMode: 'instant' },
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
      if (js.includes('function readChatGptTwoViewPickerDom(')) {
        modeChecks += 1;
        return twoViewPickerSnapshot({ step: 5 });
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

test('chatgpt-controller: query fails closed when requested model is absent from live two-view options', async () => {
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
      if (js.includes('function readChatGptTwoViewPickerDom(')) {
        return twoViewPickerSnapshot({ menuOpen: true, view: 2, includeView2: true, includeOlderTrigger: false });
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
    controller.query({ prompt: 'agentify', timeoutMs: 2_000, modelIntent: 'gpt-5.4-pro' }),
    (error) => {
      assert.equal(error?.code, 'model_intent_unsupported');
      assert.equal(error?.data?.axis, 'model');
      assert.equal(error?.data?.requested, 'gpt-5.4-pro');
      assert.ok(Array.isArray(error?.data?.availableOptions?.models));
      return true;
    }
  );
  assert.equal(sendAttempted, false);
});

test('chatgpt-controller: mode-only View 1 menu without model list fails fast on explicit modelIntent', async () => {
  let sendAttempted = false;
  let menuOpen = false;
  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes("already_generating")) {
        sendAttempted = true;
        return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      }
      if (js.includes('function readChatGptTwoViewPickerDom(')) {
        return twoViewPickerSnapshot({ menuOpen, step: 5, includeView2: false });
      }
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() {
      return 'https://chatgpt.com/';
    },
    async sendKey(key) { if (key === 'Escape') menuOpen = false; },
    async insertText() {},
    async moveMouse() {},
    async mouseDown(x, y) {
      if (x >= 40 && x <= 140 && y >= 40 && y <= 68) menuOpen = true;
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
    controller.query({ prompt: 'agentify', timeoutMs: 2_000, modelIntent: 'gpt-5.4-pro' }),
    (error) => {
      assert.equal(error?.code, 'model_intent_unsupported');
      assert.equal(error?.data?.requested, 'gpt-5.4-pro');
      assert.ok(error?.data?.availableOptions);
      return true;
    }
  );
  assert.equal(sendAttempted, false);
});

test('chatgpt-controller: query ignores unrelated Pro-labeled UI and fails closed without sending', async () => {
  let sendAttempted = false;
  modePickerNodes.length = 0;
  const dom = buildModePickerDom({ composerLabel: 'Ask ChatGPT', headerMode: 'ChatGPT' });
  modePickerNodes.splice(2);
  const body = modePickerNodes[0];
  modePickerNodes.push(
    makeModePickerNode({
      tag: 'button',
      text: 'pro feedback',
      attrs: { 'aria-label': 'pro feedback' },
      rect: { x: 50, y: 50, w: 120, h: 32 },
      tokens: ['button[aria-label="pro feedback"]'],
      parent: body
    })
  );

  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes("already_generating")) {
        sendAttempted = true;
        return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      }
      if (js.includes('function readChatGptTwoViewPickerDom(')) {
        return vm.runInNewContext(js, dom);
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
    controller.query({ prompt: 'agentify', timeoutMs: 400, modeIntent: 'extended-pro' }),
    (error) => {
      assert.equal(error?.code, 'picker_confirmation_failed');
      assert.equal(error?.data?.axis, 'effort');
      return true;
    }
  );
  assert.equal(sendAttempted, false);
});

test('chatgpt-controller: query merges legacy modeIntent aliases so non-work Chat slug reports surface mismatch', async () => {
  const realNow = Date.now;
  let fakeNow = 17_000_000;
  Date.now = () => { fakeNow += 500; return fakeNow; };
  let menuOpen = false;
  try {
    const page = {
      async navigate() {},
      async evaluate(js) {
        const text = String(js || '');
        if (text.includes('const hasTurnstile')) return readyState();
        if (text.includes('olderTriggerNode')) {
          return {
            url: 'https://chatgpt.com/',
            activeMode: 'chatgpt',
            trigger: { text: '6.3 Astra Pro', reasoningAttr: 'ultra', rect: { x: 40, y: 40, w: 100, h: 28 } },
            menuOpen,
            slider: menuOpen
              ? { min: 0, max: 5, value: 5, statusText: 'Pro, 6 of 6.', rect: { x: 100, y: 200, w: 250, h: 28 }, thumbRect: { x: 336, y: 200, w: 28, h: 28 } }
              : null,
            fastToggle: menuOpen ? { checked: false, rect: { x: 100, y: 240, w: 120, h: 24 } } : null,
            viewToggle: null,
            olderTrigger: null,
            modelItems: []
          };
        }
        if (text.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
        if (text.includes('already_generating')) return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 5 };
        if (text.includes('return { count: nodes.length')) return { count: 0, lastText: '', pageText: '' };
        if (text.includes('promptLen')) return { stopVisible: false, sendDisabled: true, promptLen: 0 };
        if (text.includes('fallbackMainText')) {
          return {
            stop: false,
            stopCount: 0,
            sendEnabled: true,
            sendFound: true,
            txt: 'Answered on Chat slug despite Work mode intent.',
            count: 1,
            providerMessageId: 'msg-surface-mismatch-1',
            usedFallback: false,
            hasError: false,
            hasContinue: false,
            hasRegenerate: false,
            isThinking: false,
            imageCandidateCount: 0,
            pageText: 'Answered on Chat slug despite Work mode intent.',
            currentUrl: 'https://chatgpt.com/c/11111111-2222-4333-8444-555555555555'
          };
        }
        if (text.includes('const codes = Array.from')) return { codeBlocks: [] };
        if (text.includes('[data-message-author-role="user"]')) return 'probe';
        throw new Error(`unexpected_eval:${text.slice(0, 80)}`);
      },
      async getUrl() { return 'https://chatgpt.com/c/11111111-2222-4333-8444-555555555555'; },
      async sendKey(key) { if (key === 'Escape') menuOpen = false; },
      async insertText() {},
      async moveMouse() {},
      async mouseDown(x, y) {
        if (x >= 40 && x <= 140 && y >= 40 && y <= 68) menuOpen = !menuOpen;
      },
      async mouseUp() {},
      async setFileInputFiles() {}
    };
    const controller = new ChatGPTController({
      vendorId: 'chatgpt',
      page,
      selectors: {
        promptTextarea: '#prompt-textarea',
        sendButton: 'button[data-testid="send-button"]',
        stopButton: 'button[data-testid="stop-button"]',
        assistantMessage: '[data-message-author-role="assistant"]'
      }
    });
    controller.readAnswerMode = async () => ({
      responseModeEvidence: {
        source: 'response_metadata',
        conversationId: '11111111-2222-4333-8444-555555555555',
        providerMessageId: 'msg-surface-mismatch-1',
        modelSlug: 'gpt-6-2-instant',
        resolvedModelSlug: 'gpt-6-2-instant',
        thinkingEffort: 'none'
      },
      unverifiedReason: null,
      modeReadFailures: null
    });

    const result = await controller.query({ prompt: 'probe', modeIntent: 'extended-pro', timeoutMs: 20_000 });
    assert.equal(result.meta.confirmedPicker?.surface, 'work');
    assert.equal(result.meta.pickerVerification?.surface?.requested, 'work');
    assert.equal(result.meta.pickerVerification?.surface?.afterAnswer, 'chat');
    assert.equal(result.meta.pickerVerification?.surface?.status, 'mismatch');

    const explicit = await controller.query({ prompt: 'probe', surface: 'work', timeoutMs: 20_000 });
    assert.equal(explicit.meta.pickerVerification.surface.status, 'mismatch');
    assert.equal(explicit.meta.degradedFrom.surface.requested, 'work');
    assert.equal(explicit.meta.degradedFrom.surface.afterAnswer, 'chat');
  } finally {
    Date.now = realNow;
  }
});
