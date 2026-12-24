import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

import {
  ChatGPTController,
  defaultReconcileGraceMs,
  freshStopCountScript,
  recordPreSendStopControlsScript
} from '../chatgpt-controller.mjs';
import { readyState, QUICK_POLLS, twoViewPickerSnapshot } from './fixtures/chatgpt-controller.mjs';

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
      timings: QUICK_POLLS,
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
    const controller = new ChatGPTController({ page, timings: QUICK_POLLS, selectors: {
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
      timings: QUICK_POLLS,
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
    timings: QUICK_POLLS,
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
  const controller = new ChatGPTController({ page, timings: QUICK_POLLS, selectors: {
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
  const controller = new ChatGPTController({ page, timings: QUICK_POLLS, selectors: {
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
  const controller = new ChatGPTController({ page, timings: QUICK_POLLS, selectors: {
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
  const controller = new ChatGPTController({ page, timings: QUICK_POLLS, selectors: {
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
  const controller = new ChatGPTController({ page, timings: QUICK_POLLS, selectors: {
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
    timings: QUICK_POLLS,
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
    timings: QUICK_POLLS,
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
  const controller = new ChatGPTController({ page, timings: QUICK_POLLS, selectors: {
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
    stopCount: waitForAssistantPolls <= 2 ? 1 : 0,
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
  const controller = new ChatGPTController({ page, timings: QUICK_POLLS, selectors: {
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
          stopCount: waitForAssistantPolls <= 2 ? 1 : 0,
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
  const controller = new ChatGPTController({ page, timings: QUICK_POLLS, selectors: {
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
  timings = QUICK_POLLS,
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
  const controller = new ChatGPTController({ page, navigationTimeoutMs, timings, selectors: {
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

test('chatgpt-controller: without overrides the polls and the served-turn wait keep their production length', async (t) => {
  // A page that never serves a turn is watched for the whole wait.
  const unserved = new ChatGPTController({ selectors: {}, page: { evaluate: async () => 0 } });
  let route = null;
  const watchedMs = await elapsedOnVirtualClock(t, async () => { route = await unserved.inspectConversationRoute(); });
  assert.deepEqual(route, { status: 'unavailable', reason: 'not-found' });
  assert.ok(watchedMs >= 1_500 && watchedMs < 1_520, `watched for ${watchedMs} ms`);
  t.mock.timers.reset();

  const delays = [];
  const realSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    delays.push(ms);
    return realSetTimeout(callback, ms > 500 ? ms : 0, ...args);
  });

  let answerPolls = 0;
  const { controller } = scriptedConversationPage({
    conversationUrl: 'https://chatgpt.com/c/production-waits',
    timings: {},
    replyFor: ({ polls }) => {
      answerPolls = polls;
      return { generating: polls <= 3, txt: 'The answer', providerMessageId: 'msg-new' };
    }
  });
  await queryWithFakeClock({ controller });
  assert.ok(answerPolls > 1);
  assert.equal(delays.filter((ms) => ms === 400).length, answerPolls - 1);

  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-production-waits-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const file = path.join(folder, 'fixture.txt');
  await fs.writeFile(file, 'fixture');
  let uploadReads = 0;
  const uploader = new ChatGPTController({
    selectors: {},
    page: {
      evaluate: async (js) => {
        if (js.includes('upload_menu_item_visible')) return { action: 'file_input_ready' };
        if (js.includes('const fileData =')) return { ok: true, count: 1 };
        uploadReads += 1;
        return uploadReads < 3 ? { pending: true, items: [] } : { items: [{ text: 'fixture.txt' }] };
      }
    }
  });
  delays.length = 0;
  await uploader.adapter.composer.attachFiles(uploader.adapterContext(), [file]);
  assert.equal(uploadReads, 3);
  assert.equal(delays.filter((ms) => ms === 500).length, uploadReads);
});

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

// Runs `work` on a clock that moves 1 ms per turn of the event loop, so its
// waits and deadlines pass in their own order however slow the machine is.
// Returns how long the work took on that clock, and fails after a minute of it.
async function elapsedOnVirtualClock(t, work) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  let settled = false;
  const result = work().finally(() => { settled = true; });
  result.catch(() => {});
  while (!settled) {
    assert.ok(Date.now() < 60_000, 'still running after a minute');
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(1);
  }
  await result;
  return Date.now();
}

test('chatgpt-controller: hard reconciliation deadline bounds a hung response evaluation', async (t) => {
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

  const elapsedMs = await elapsedOnVirtualClock(t, () => assert.rejects(
    controller.query({
      prompt: 'agentify',
      timeoutMs: 30,
      durableObservation: true,
      reconcileGraceMs: 30,
      recoveryTimeoutMs: 50
    }),
    (error) => error?.message === 'response_reconcile_timeout'
  ));
  assert.equal(elapsedMs < 1_000, true);
  assert.equal(terminationCalls, 1);
  assert.equal(await controller.runExclusive(async () => 'settled'), 'settled');
});

test('chatgpt-controller: failed evaluation termination cannot make a durable run immortal', async (t) => {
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

  const elapsedMs = await elapsedOnVirtualClock(t, () => assert.rejects(
    controller.query({
      prompt: 'agentify',
      timeoutMs: 30,
      durableObservation: true,
      reconcileGraceMs: 30,
      recoveryTimeoutMs: 50
    }),
    (error) => error?.message === 'response_reconcile_timeout'
  ));
  assert.equal(elapsedMs < 1_000, true);
  assert.equal(terminationCalls >= 1, true);
  await assert.rejects(
    controller.runExclusive(async () => 'unsafe'),
    (error) => error?.code === 'tab_busy'
  );
});

test('chatgpt-controller: outer backstop records measured elapsed time', async (t) => {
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

  let reportedElapsedMs = null;
  const elapsedMs = await elapsedOnVirtualClock(t, () => assert.rejects(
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
  ));
  assert.equal(elapsedMs < 1_500, true);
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

function recoveryController(blocked = null) {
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
    async terminateEvaluation() {
      if (blocked) blocked.reject(new Error('observation terminated'));
    },
    async evaluate(js) {
      if (blocked && js.includes('fallbackMainText')) {
        blocked.started = true;
        return await blocked.promise;
      }
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('function readChatGptTwoViewPickerDom(')) {
        return twoViewPickerSnapshot({ step: 5 });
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

  return { controller, recoveredText, captures: () => captureCalls };
}

test('chatgpt-controller: a terminated response poll can be followed by a new structured capture', async () => {
  const blocked = Promise.withResolvers();
  const { controller, recoveredText, captures } = recoveryController(blocked);
  const result = await controller.query({
    prompt: 'agentify', modeIntent: 'none', durableObservation: true,
    timeoutMs: 100, reconcileGraceMs: 100
  });
  assert.equal(blocked.started, true);
  assert.equal(captures(), 1);
  assert.equal(result.text, recoveredText);
  assert.equal(result.meta.completionEvidence.source, 'structured-recovery');
  assert.equal(result.meta.submissionStage, 'answer_qualified');
  assert.equal(controller.isQuarantined(), false);
});

test('chatgpt-controller: final structured reconciliation recovers a selector-missed assistant turn', async () => {
  const realNow = Date.now;
  let fakeNow = 3_000_000;
  Date.now = () => {
    fakeNow += 250;
    return fakeNow;
  };
  const { controller, recoveredText, captures } = recoveryController();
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
    assert.equal(captures(), 1);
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
  const controller = new ChatGPTController({ page, timings: QUICK_POLLS, selectors: {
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
      timings: QUICK_POLLS,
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
      timings: QUICK_POLLS,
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
      timings: QUICK_POLLS,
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
      timings: QUICK_POLLS,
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
      timings: QUICK_POLLS,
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

test('chatgpt-controller: a first answer under a temporary chat URL is saved under the conversation it becomes', async () => {
  const temporaryUrl = 'https://chatgpt.com/g/g-p-test/c/local-chatgpt%3A11111111-2222-4333-8444-555555555555';
  const conversationUrl = 'https://chatgpt.com/g/g-p-test/c/22222222-3333-4444-8555-666666666666';
  let sent = false;
  let answered = false;
  let readsAfterAnswer = 0;
  const page = {
    async navigate() {},
    async evaluate(js) {
      const text = String(js || '');
      if (text.includes('const hasTurnstile')) return readyState();
      if (text.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (text.includes('already_generating')) return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 5 };
      if (text.includes('return { count: nodes.length')) return { count: 0, lastText: '', pageText: '' };
      if (text.includes('promptLen')) return { stopVisible: false, sendDisabled: true, promptLen: 0 };
      if (text.includes('fallbackMainText')) {
        return {
          stop: false, stopCount: 0, sendEnabled: true, sendFound: true, txt: 'ready', count: 1,
          providerMessageId: 'msg-first-answer', usedFallback: false, hasError: false, hasContinue: false,
          hasRegenerate: false, isThinking: false, imageCandidateCount: 0, pageText: 'ready', currentUrl: temporaryUrl
        };
      }
      if (text.includes('const codes = Array.from')) { answered = true; return { codeBlocks: [] }; }
      if (text.includes('[data-message-author-role="user"]')) return 'probe';
      throw new Error(`unexpected_eval:${text.slice(0, 80)}`);
    },
    async getUrl() {
      if (!sent) return 'https://chatgpt.com/g/g-p-test/project';
      if (!answered) return temporaryUrl;
      readsAfterAnswer += 1;
      return readsAfterAnswer > 2 ? conversationUrl : temporaryUrl;
    },
    async sendKey() {},
    async insertText() {},
    async moveMouse() {},
    async mouseDown(x, y) { if (x >= 320 && y >= 320) sent = true; },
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
  const modeReads = [];
  controller.readAnswerMode = async (request) => {
    modeReads.push(request.conversationUrl);
    return { responseModeEvidence: null, unverifiedReason: 'answer_message_not_found', modeReadFailures: null };
  };
  const started = [];
  controller.onMutationStart = async ({ identity }) => { started.push(identity.providerConversationId); };

  const result = await controller.query({ prompt: 'probe', timeoutMs: 20_000 });
  assert.equal(result.text, 'ready');
  assert.equal(result.meta.conversationUrl, conversationUrl);
  assert.deepEqual(modeReads, [conversationUrl]);
  assert.deepEqual(started, ['22222222-3333-4444-8555-666666666666']);
});
