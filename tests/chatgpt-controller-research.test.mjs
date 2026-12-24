import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { ChatGPTController } from '../chatgpt-controller.mjs';
import { readyState, QUICK_POLLS } from './fixtures/chatgpt-controller.mjs';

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
    timings: QUICK_POLLS,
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
    timings: QUICK_POLLS,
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
