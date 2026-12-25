import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { ChatGPTController } from '../chatgpt-controller.mjs';
import { startHttpApi } from '../http-api.mjs';
import { createPrivateLibraryBlobStore } from '../library-blob-store.mjs';
import { createLocalArtifactIndex } from '../local-artifact-index.mjs';
import { createProviderControllerFactory } from '../provider-controller-factory.mjs';
import { ProviderCore } from '../provider-core.mjs';
import { freshChatUrlForProvider } from '../provider-location.mjs';
import { createProviderTabOperationLeases } from '../provider-tab-operation-leases.mjs';
import { geminiAdapter } from '../providers/gemini/adapter.mjs';
import { TabManager } from '../tab-manager.mjs';
import { createTailCaptureCache } from '../tail-capture-cache.mjs';
import { createTranscriptQueryService } from '../transcript-query-service.mjs';
import { createTranscriptStore } from '../transcript-store.mjs';
import {
  createProviderTranscriptCapturePort,
  createTranscriptSyncService
} from '../transcript-sync.mjs';
import { createFakePage, el, FAST_TIMINGS } from './fixtures/provider-fake-dom.mjs';

const VENDORS = [
  { id: 'chatgpt', name: 'ChatGPT', url: 'https://chatgpt.com/' },
  { id: 'gemini', name: 'Gemini', url: 'https://gemini.google.com/' },
  { id: 'kimi', name: 'Kimi', url: 'https://www.kimi.ai/' }
];

const KIMI_PROFILE = JSON.parse(await fs.readFile(new URL('../providers/kimi/profile.json', import.meta.url), 'utf8'));
const kimiSel = (anchorId) => KIMI_PROFILE.anchors.find((a) => a.id === anchorId).branches[0].selector;
const gemSel = (anchorId, kind = 'canonical') =>
  geminiAdapter.profile.anchors.get(anchorId).branches.find((b) => b.kind === kind)?.selector;

// Minimal valid 1x1 PNG bytes for imagePixelSize() verification.
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8ffff3f0005fe02fea7d651000000000049454e44ae426082',
  'hex'
);

async function httpJson({ port, method = 'POST', pth, body }) {
  const res = await fetch(`http://127.0.0.1:${port}${pth}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: 'Bearer secret' },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

async function closeServerAndRemoveState(server, stateDir) {
  if (server.listening) {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
  await server.flushToolUsage?.();
  await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

function buildGeminiMockPage({ chatUrl = 'https://gemini.google.com/u/1/app/1111222233334444' } = {}) {
  const options = [
    { id: 'bard-mode-option-1d44b34bcaa1c04d', label: 'Auto', sublabel: 'Adapts to your needs', short: 'Auto' },
    { id: 'bard-mode-option-797f3d0293f288ad', label: 'Deeper analysis', sublabel: '4 Neon', short: 'Neon' }
  ];
  const levels = [['Low', 'Fast'], ['Medium', 'Balanced'], ['High', 'Thorough']];
  const state = {
    visibilityState: 'visible',
    selected: 0,
    level: 'High',
    menu: null,
    levelsOpen: false,
    imageMenuOpen: false,
    composerText: '',
    exchanges: [],
    imageSize: { width: 512, height: 512 },
    pendingDownload: null
  };

  let page;
  page = createFakePage({
    state,
    url: 'https://gemini.google.com/app',
    render: () => {
      const selected = options[state.selected];
      const rows = [];
      for (const ex of state.exchanges) {
        rows.push(el('div', {
          matches: [gemSel('exchange')],
          attrs: { id: ex.id },
          children: [
            el('section', {
              matches: [gemSel('user-turn')],
              children: [el('p', { text: ex.prompt })]
            }),
            el('section', {
              matches: [gemSel('assistant-turn'), gemSel('turn-status'), gemSel('idle-signal')],
              attrs: { 'data-turn-status': 'settled' },
              children: [
                el('p', { text: ex.answer }),
                ...(ex.hasImage ? [el('div', {
                  children: [
                    el('img', {
                      attrs: { src: 'https://lh3.googleusercontent.com/gg/mock-image', alt: 'Generated chart, AI generated' },
                      props: { complete: true, naturalWidth: state.imageSize.width, naturalHeight: state.imageSize.height },
                      rect: { x: 40, y: 120, w: 200, h: 200 }
                    }),
                    el('div', {
                      children: [
                        el('button', {
                          matches: [gemSel('image-menu-button')],
                          attrs: { 'aria-label': 'More image options' },
                          rect: { x: 210, y: 125, w: 24, h: 24 },
                          onClick: () => { state.imageMenuOpen = true; }
                        })
                      ]
                    })
                  ]
                })] : [])
              ]
            })
          ]
        }));
      }
      if (state.imageMenuOpen) {
        rows.push(el('div', {
          matches: [gemSel('menu')],
          children: [
            el('div', {
              matches: [gemSel('image-menu-item')],
              text: 'Download full size',
              rect: { x: 240, y: 125, w: 160, h: 32 },
              onClick: () => {
                state.imageMenuOpen = false;
                state.pendingDownload?.complete();
              }
            })
          ]
        }));
      }
      if (state.menu === 'mode') {
        rows.push(el('div', {
          matches: [gemSel('menu')],
          children: [
            ...options.map((opt, idx) => el('div', {
              matches: [gemSel('mode-option')],
              attrs: {
                role: 'menuitemradio',
                'data-test-id': opt.id,
                'aria-checked': String(idx === state.selected),
                'aria-disabled': 'false'
              },
              rect: { x: 700, y: 200 + idx * 44, w: 200, h: 40 },
              onClick: () => {
                state.selected = idx;
                state.menu = null;
                state.levelsOpen = false;
              },
              children: [el('span', { text: opt.label }), el('span', { text: opt.sublabel })]
            })),
            el('div', {
              matches: [gemSel('effort-trigger')],
              attrs: { role: 'menuitem' },
              rect: { x: 700, y: 310, w: 200, h: 36 },
              text: `Thinking level ${state.level}`,
              onClick: () => { state.levelsOpen = true; }
            })
          ]
        }));
        if (state.levelsOpen) {
          rows.push(el('div', {
            matches: [gemSel('menu')],
            children: levels.map(([lvl, desc], idx) => el('div', {
              matches: [gemSel('effort-option')],
              attrs: {
                role: 'menuitemradio',
                'aria-checked': String(state.level === lvl),
                'aria-disabled': 'false'
              },
              rect: { x: 920, y: 310 + idx * 36, w: 160, h: 34 },
              onClick: () => {
                state.level = lvl;
                state.levelsOpen = false;
                state.menu = null;
              },
              children: [el('span', { text: lvl }), el('span', { text: desc })]
            }))
          }));
        }
      }
      rows.push(el('div', {
        matches: [gemSel('composer')],
        attrs: { contenteditable: 'true', 'aria-label': 'Enter a prompt for Gemini' },
        text: state.composerText,
        rect: { x: 100, y: 600, w: 400, h: 40 }
      }));
      rows.push(el('button', {
        matches: [gemSel('mode-trigger')],
        text: selected.short,
        rect: { x: 520, y: 600, w: 90, h: 32 },
        onClick: () => { state.menu = state.menu === 'mode' ? null : 'mode'; }
      }));
      const enabled = !!state.composerText.trim();
      rows.push(el('button', {
        matches: [gemSel('send-button')],
        attrs: enabled ? {} : { disabled: 'true', 'aria-disabled': 'true' },
        rect: { x: 630, y: 600, w: 36, h: 36 },
        onClick: () => {
          if (!enabled) return;
          const prompt = state.composerText;
          state.composerText = '';
          const nextIdx = state.exchanges.length + 1;
          const id = `000000000000000${nextIdx}`.slice(-16);
          state.exchanges.push({
            id,
            prompt,
            answer: `Gemini answered (${selected.label} / ${state.level}): ${prompt}`,
            hasImage: nextIdx === 1
          });
          if (!/\/app\/[a-f0-9]{16}/.test(page.url)) {
            page.url = chatUrl;
          }
        }
      }));
      return rows;
    },
    onNavigate: (url) => {
      state.menu = null;
      state.levelsOpen = false;
      if (!/\/app\/[a-f0-9]{16}/.test(url)) {
        state.exchanges = [];
      }
    }
  });
  const baseGemSendKey = page.sendKey.bind(page);
  page.sendKey = async (key, opts) => {
    if (key === 'Escape') {
      page.keys.push('Escape');
      if (state.levelsOpen) state.levelsOpen = false;
      else state.menu = null;
      return;
    }
    if ((key === 'Enter' || key === 'Return') && opts?.modifiers?.includes('shift')) {
      page.keys.push('shift+Enter');
      state.composerText += '\n';
      return;
    }
    return await baseGemSendKey(key, opts);
  };
  page.beginDownloadCapture = ({ outDir }) => {
    let resolveOutcome;
    const outcome = new Promise((resolve) => { resolveOutcome = resolve; });
    state.pendingDownload = {
      complete: async () => {
        const dest = path.join(outDir, 'gemini-chart.png');
        await fs.mkdir(outDir, { recursive: true });
        await fs.writeFile(dest, TINY_PNG);
        resolveOutcome({ status: 'completed', path: dest });
      }
    };
    return {
      ready: Promise.resolve(true),
      outcome,
      cancel: () => resolveOutcome({ status: 'cancelled' })
    };
  };
  return { page, state };
}

function buildKimiMockPage({ initialUrl = 'https://www.kimi.com/', chatUrl = 'https://www.kimi.com/chat/d5119f544a4282b90a070077' } = {}) {
  const models = [
    { label: 'K3.1 Pro', key: 'k3d1-agent' },
    { label: 'Instant', key: 'k28-instant' }
  ];
  const state = {
    visibilityState: 'visible',
    model: 'K3.1 Pro',
    effort: 'High',
    menu: null,
    composerText: '',
    turns: []
  };
  let page;
  page = createFakePage({
    state,
    url: initialUrl,
    render: () => {
      const rows = [];
      for (const turn of state.turns) {
        if (turn.role === 'user') {
          rows.push(el('div', {
            matches: [kimiSel('user-turn')],
            children: [
              ...(turn.files || []).map((file) => el('div', { matches: [kimiSel('turn-attachment-item')], text: file })),
              el('div', { text: turn.text })
            ]
          }));
        } else {
          rows.push(el('div', {
            matches: [kimiSel('assistant-turn')],
            children: [
              el('div', { matches: [kimiSel('answer-body')], text: turn.text }),
              el('div', { matches: [kimiSel('idle-signal')] })
            ]
          }));
        }
      }
      rows.push(el('div', {
        matches: [kimiSel('composer')],
        text: state.composerText,
        rect: { x: 100, y: 600, w: 400, h: 40 }
      }));
      const enabled = !!state.composerText.trim();
      rows.push(el('div', {
        matches: [kimiSel('send-button'), ...(enabled ? [] : [kimiSel('send-disabled')])],
        rect: { x: 520, y: 600, w: 30, h: 30 },
        onClick: () => {
          if (!enabled) return;
          const prompt = state.composerText;
          state.composerText = '';
          state.turns.push({ role: 'user', text: prompt });
          state.turns.push({ role: 'assistant', text: `Kimi (${state.model} / ${state.effort}): ${prompt}` });
          if (!/\/chat\//.test(page.url)) {
            page.url = chatUrl;
          }
        }
      }));
      rows.push(el('div', {
        matches: [kimiSel('mode-trigger')],
        rect: { x: 100, y: 560, w: 220, h: 28 },
        onClick: () => { state.menu = state.menu ? null : 'main'; },
        children: [
          el('span', { matches: [kimiSel('mode-trigger-model')], text: state.model }),
          el('span', { matches: [kimiSel('mode-trigger-effort')], text: state.effort })
        ]
      }));
      if (state.menu) {
        models.forEach((m, idx) => rows.push(el('button', {
          matches: [kimiSel('mode-option')],
          attrs: { 'data-moon-key': m.key, 'aria-checked': String(state.model === m.label) },
          rect: { x: 100, y: 200 + idx * 40, w: 200, h: 36 },
          onClick: () => {
            state.model = m.label;
            state.menu = null;
          },
          children: [el('span', { matches: [kimiSel('mode-option-label')], text: m.label })]
        })));
        rows.push(el('button', {
          matches: [kimiSel('mode-effort-item')],
          rect: { x: 100, y: 370, w: 200, h: 30 },
          onClick: () => { state.menu = 'effort'; },
          text: 'Thinking effort'
        }));
        if (state.menu === 'effort') {
          ['Standard', 'High'].forEach((lvl, idx) => rows.push(el('button', {
            matches: [kimiSel('mode-effort-option')],
            attrs: { 'aria-checked': String(state.effort === lvl) },
            rect: { x: 320, y: 370 + idx * 40, w: 120, h: 30 },
            text: lvl,
            onClick: () => {
              state.effort = lvl;
              state.menu = null;
            }
          })));
        }
      }
      return rows;
    },
    onNavigate: (url) => {
      state.menu = null;
      if (!/\/chat\//.test(url)) state.turns = [];
    }
  });
  const baseKimiSendKey = page.sendKey.bind(page);
  page.sendKey = async (key, opts) => {
    if (key === 'Escape') {
      page.keys.push('Escape');
      state.menu = null;
      return;
    }
    if ((key === 'Enter' || key === 'Return') && opts?.modifiers?.includes('shift')) {
      page.keys.push('shift+Enter');
      state.composerText += '\n';
      return;
    }
    return await baseKimiSendKey(key, opts);
  };
  return { page, state };
}

for (const vendorId of ['gemini', 'kimi']) {
  test('a ' + vendorId + ' run reply uses the original page without a duplicate navigation, and a retry of the first run opens a new chat', async t => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-reply-browser-'));
    const { page } = vendorId === 'gemini' ? buildGeminiMockPage() : buildKimiMockPage();
    const controller = await createProviderControllerFactory({ stateDir, timings: FAST_TIMINGS })({
      tabId: 'tab', vendorId, page, vendorName: vendorId
    });
    const key = 'original';
    const tabs = {
      listTabs: () => [{ id: 'tab', key, vendorId }],
      ensureTab: async () => 'tab',
      getControllerById: () => controller
    };
    const server = await startHttpApi({
      providerTabOperations: createProviderTabOperationLeases(), tabs, vendors: VENDORS,
      defaultTabId: 'tab', port: 0, token: 'secret', stateDir, serverId: 'run-reply-browser',
      getSettings: async () => ({ maxQueriesPerMinute: 120, minTabGapMs: 0, minGlobalGapMs: 0 }),
      getStatus: async () => ({ ok: true })
    });
    t.after(() => closeServerAndRemoveState(server, stateDir));
    const post = (pth, body) => httpJson({ port: server.address().port, pth, body });
    const first = await post('/query', { key, vendorId, prompt: 'Initial message' });
    assert.equal(first.status, 200, first.data.error);
    const target = page.url;
    const file = path.join(stateDir, 'excerpt.txt');
    await fs.writeFile(file, 'left out\nselected line\nnot requested\n');
    const start = page.navigations.length;
    const next = await post('/query/compose', {
      replyToRunId: first.data.runId, prompt: 'Follow up', contextSelections: [{ path: file, startLine: 2 }]
    });
    assert.equal(next.status, 200, next.data.error);
    assert.equal(page.url, target);
    assert.match(next.data.result.text, /selected line/);
    assert.doesNotMatch(next.data.result.text, /left out|not requested|Initial message/);
    const list = await post('/runs/list', { answerSearch: 'selected line' });
    assert.equal(list.data.total, 1);
    assert.equal(list.data.runs[0].id, next.data.runId);
    assert.equal(list.data.runs[0].conversationUrl, target);
    assert.ok(page.navigations.length - start <= 1, 'duplicate navigations: ' + (page.navigations.length - start));

    const beforeRetry = page.navigations.length;
    const retried = await post('/runs/retry', { runId: first.data.runId });
    assert.equal(retried.status, 200, retried.data.error);
    assert.deepEqual(page.navigations.slice(beforeRetry), [freshChatUrlForProvider(vendorId, target)]);
    assert.match(retried.data.result.text, /Initial message/);

    // In a chat its tab already shows, a retry loads the page again, as a first run
    // does, so nothing another run left in the composer goes out with it.
    const inChat = await post('/query', { key, vendorId, chatUrl: target, prompt: 'Later message' });
    assert.equal(inChat.status, 200, inChat.data.error);
    assert.equal(page.url, target);
    const beforeReload = page.navigations.length;
    const reloaded = await post('/runs/retry', { runId: inChat.data.runId });
    assert.equal(reloaded.status, 200, reloaded.data.error);
    assert.deepEqual(page.navigations.slice(beforeReload), [target]);
  });
}

test('http-real-stack-integration: real HTTP -> createProviderControllerFactory -> TabManager -> ProviderCore -> Gemini, Kimi, and ChatGPT adapters', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-real-stack-'));

  const geminiMock = buildGeminiMockPage();
  const kimiMock = buildKimiMockPage();
  const chatgptPage = createFakePage({ state: { visibilityState: 'visible', composerText: '' }, url: 'https://chatgpt.com/', render: () => [] });

  const browserBackend = {
    createSession: async ({ vendorId, onClosed }) => {
      const page = vendorId === 'gemini' ? geminiMock.page : vendorId === 'kimi' ? kimiMock.page : chatgptPage;
      return {
        page,
        presenter: { show: () => {}, minimize: () => {}, focus: () => {}, isMinimized: () => false },
        close: async () => { onClosed?.(); }
      };
    }
  };

  let transcriptQuery = null;
  const tabs = new TabManager({
    browserBackend,
    maxTabs: 8,
    createController: createProviderControllerFactory({
      stateDir,
      serverId: 'sid-real-stack',
      timings: FAST_TIMINGS,
      onMutationStart: async ({ identity, documentUrl }) => {
        await transcriptQuery?.onMutationStart?.(identity, { expectedDocumentUrl: documentUrl || null });
      },
      onMutationResolved: async ({ identity, state }) => {
        await transcriptQuery?.onMutationResolved?.(identity, state);
      }
    })
  });

  const blobs = createPrivateLibraryBlobStore({ stateDir });
  const transcriptStore = createTranscriptStore({ stateDir, blobs });
  await transcriptStore.load();
  const tailCache = createTailCaptureCache();
  const localArtifactIndex = createLocalArtifactIndex({ stateDir });
  const providerTabOperations = createProviderTabOperationLeases();

  const capturePort = createProviderTranscriptCapturePort({ tabs, providerTabOperations });
  const transcriptSync = createTranscriptSyncService({
    store: transcriptStore,
    blobs,
    capture: capturePort,
    providerTabOperations
  });
  transcriptQuery = createTranscriptQueryService({
    store: transcriptStore,
    blobs,
    tailCache,
    localArtifactIndex,
    capturePort,
    resolveSource: transcriptSync.resolveSource
  });

  const defaultTabId = await tabs.createTab({
    key: 'default',
    name: 'default',
    url: 'https://chatgpt.com/',
    protectedTab: true,
    vendorId: 'chatgpt',
    vendorName: 'ChatGPT'
  });

  const server = await startHttpApi({
    providerTabOperations,
    port: 0,
    token: 'secret',
    tabs,
    vendors: VENDORS,
    defaultTabId,
    serverId: 'sid-real-stack',
    stateDir,
    transcriptSync,
    transcriptQuery,
    localArtifactIndex,
    getSettings: async () => ({
      maxInflightQueries: 4,
      maxQueriesPerMinute: 120,
      minTabGapMs: 0,
      minGlobalGapMs: 0,
      showTabsByDefault: false
    }),
    getStatus: async ({ tabId }) => ({ ok: true, tabId, blocked: false, promptVisible: true, tabs: tabs.listTabs() })
  });
  t.after(() => closeServerAndRemoveState(server, stateDir));
  const port = server.address().port;

  // Verify real factory created ChatGPTController on default tab and rejects conflicting picker before touching page.
  assert.ok(tabs.getControllerById(defaultTabId) instanceof ChatGPTController);

  // --- GEMINI REAL STACK ---
  const gemOpts = await httpJson({ port, pth: '/provider-options', body: { vendorId: 'gemini', key: 'gem-real' } });
  assert.equal(gemOpts.status, 200, JSON.stringify(gemOpts.data));
  assert.ok(gemOpts.data.models.some((m) => m.label === 'Deeper analysis'));
  assert.ok(gemOpts.data.efforts.some((e) => e.label === 'Medium'));

  const gemTabId = gemOpts.data.tabId;
  assert.ok(tabs.getControllerById(gemTabId) instanceof ProviderCore);

  // Fresh Gemini query with model + effort + explicit fast: false
  const gemQ1 = await httpJson({
    port,
    pth: '/query',
    body: {
      vendorId: 'gemini',
      key: 'gem-real',
      prompt: 'First Gemini question',
      modelIntent: 'Deeper analysis',
      effort: 'Medium',
      fast: false
    }
  });
  assert.equal(gemQ1.status, 200, JSON.stringify(gemQ1.data));
  assert.match(gemQ1.data.result.text, /Deeper analysis \/ Medium/);
  assert.equal(gemQ1.data.result.meta.pickerVerification?.model?.status, 'composer_confirmed');
  assert.equal(gemQ1.data.result.meta.pickerVerification?.effort?.status, 'composer_confirmed');

  const gemChatUrl = 'https://gemini.google.com/u/1/app/1111222233334444';

  // Continuation query on Gemini /u/1
  const gemQ2 = await httpJson({
    port,
    pth: '/query',
    body: {
      vendorId: 'gemini',
      key: 'gem-real',
      chatUrl: gemChatUrl,
      prompt: 'Second Gemini question'
    }
  });
  assert.equal(gemQ2.status, 200, JSON.stringify(gemQ2.data));
  assert.match(gemQ2.data.result.text, /Second Gemini question/);

  // Real ProviderCore.send follow-up on Gemini
  const gemSend = await httpJson({
    port,
    pth: '/send',
    body: { vendorId: 'gemini', key: 'gem-real', chatUrl: gemChatUrl, text: 'Third Gemini follow-up' }
  });
  assert.equal(gemSend.status, 200, JSON.stringify(gemSend.data));
  assert.equal(geminiMock.state.exchanges.length, 3);

  // Real ProviderCore.readConversationText on Gemini
  const gemRead = await httpJson({
    port,
    pth: '/read-conversation',
    body: { vendorId: 'gemini', key: 'gem-real', chatUrl: gemChatUrl }
  });
  assert.equal(gemRead.status, 200, JSON.stringify(gemRead.data));
  assert.equal(gemRead.data.turnCount, 6);

  // Real TranscriptQueryService -> createProviderTranscriptCapturePort -> real GeminiAdapter capture!
  const gemTqFull = await httpJson({
    port,
    pth: '/transcripts/query',
    body: { chatUrl: gemChatUrl, refresh: 'full', limit: 20 }
  });
  assert.equal(gemTqFull.status, 200, JSON.stringify(gemTqFull.data));
  assert.equal(gemTqFull.data.turns.length, 6);
  const imgFile = gemTqFull.data.turns[1].artifacts[0];
  assert.ok(imgFile?.fileKey?.startsWith('ca2_'));
  const snapHashBefore = gemTqFull.data.snapshotHash;

  // Query by turnId + includeReply and roles filter
  const gemTqTurn = await httpJson({
    port,
    pth: '/transcripts/query',
    body: { chatUrl: gemChatUrl, turnId: gemTqFull.data.turns[0].turnId, includeReply: true, refresh: 'never' }
  });
  assert.equal(gemTqTurn.status, 200);
  assert.equal(gemTqTurn.data.turns.length, 2);
  assert.equal(gemTqTurn.data.turns[1].artifacts[0].fileKey, imgFile.fileKey);

  // Real /conversation-artifacts/download -> real GeminiAdapter -> ca2_ v2 provenance -> localArtifactIndex!
  const gemDl = await httpJson({
    port,
    pth: '/conversation-artifacts/download',
    body: { vendorId: 'gemini', key: 'gem-real', chatUrl: gemChatUrl, artifactKeys: [imgFile.fileKey] }
  });
  assert.equal(gemDl.status, 200, JSON.stringify(gemDl.data));
  assert.equal(gemDl.data.savedCount, 1);
  assert.equal(gemDl.data.outcomes[0].status, 'saved');
  assert.equal(gemDl.data.outcomes[0].artifact.kind, 'image');

  // Snapshot hash stays immutable while query joins localArtifact!
  const gemTqAfterDl = await httpJson({
    port,
    pth: '/transcripts/query',
    body: { chatUrl: gemChatUrl, turnId: gemTqFull.data.turns[1].turnId, refresh: 'never' }
  });
  assert.equal(gemTqAfterDl.data.snapshotHash, snapHashBefore);
  assert.equal(gemTqAfterDl.data.turns[0].artifacts[0].localDownload?.path, gemDl.data.outcomes[0].artifact.path);

  // If image dimensions change on the page, revalidation fails closed with conversation_changed!
  geminiMock.state.imageSize = { width: 1024, height: 1024 };
  const gemDlChanged = await httpJson({
    port,
    pth: '/conversation-artifacts/download',
    body: { vendorId: 'gemini', key: 'gem-real', chatUrl: gemChatUrl, artifactKeys: [imgFile.fileKey] }
  });
  assert.equal(gemDlChanged.status, 200);
  assert.equal(gemDlChanged.data.savedCount, 0);
  assert.equal(gemDlChanged.data.outcomes[0].status, 'conversation_changed');

  // --- KIMI REAL STACK ---
  const kimiOpts = await httpJson({ port, pth: '/provider-options', body: { vendorId: 'kimi', key: 'kimi-real' } });
  assert.equal(kimiOpts.status, 200, JSON.stringify(kimiOpts.data));
  assert.ok(kimiOpts.data.models.some((m) => m.label === 'K3.1 Pro'));
  assert.ok(tabs.getControllerById(kimiOpts.data.tabId) instanceof ProviderCore);

  const kimiQ1 = await httpJson({
    port,
    pth: '/query',
    body: { vendorId: 'kimi', key: 'kimi-real', prompt: 'First Kimi prompt', modelIntent: 'K3.1 Pro', effort: 'Standard' }
  });
  assert.equal(kimiQ1.status, 200, JSON.stringify(kimiQ1.data));
  assert.match(kimiQ1.data.result.text, /K3\.1 Pro \/ Standard/);

  const kimiChatUrl = 'https://www.kimi.com/chat/d5119f544a4282b90a070077';
  const kimiQ2 = await httpJson({
    port,
    pth: '/query',
    body: { vendorId: 'kimi', key: 'kimi-real', chatUrl: kimiChatUrl, prompt: 'Second Kimi prompt' }
  });
  assert.equal(kimiQ2.status, 200, JSON.stringify(kimiQ2.data));
  assert.match(kimiQ2.data.result.text, /Second Kimi prompt/);

  const kimiSend = await httpJson({
    port,
    pth: '/send',
    body: { vendorId: 'kimi', key: 'kimi-real', chatUrl: kimiChatUrl, text: 'Third Kimi follow-up' }
  });
  assert.equal(kimiSend.status, 200, JSON.stringify(kimiSend.data));

  const kimiRead = await httpJson({
    port,
    pth: '/read-conversation',
    body: { vendorId: 'kimi', key: 'kimi-real', chatUrl: kimiChatUrl }
  });
  assert.equal(kimiRead.status, 200, JSON.stringify(kimiRead.data));
  assert.equal(kimiRead.data.turnCount, 6);

  const kimiTq = await httpJson({
    port,
    pth: '/transcripts/query',
    body: { chatUrl: kimiChatUrl, refresh: 'full', roles: ['user'] }
  });
  assert.equal(kimiTq.status, 200, JSON.stringify(kimiTq.data));
  assert.equal(kimiTq.data.turns.length, 3);
  assert.ok(kimiTq.data.turns.every((turn) => turn.role === 'user'));

  // Kimi refuses conversation artifact downloads cleanly
  const kimiDl = await httpJson({
    port,
    pth: '/conversation-artifacts/download',
    body: {
      vendorId: 'kimi',
      key: 'kimi-real',
      chatUrl: kimiChatUrl,
      artifactKeys: [imgFile.fileKey]
    }
  });
  assert.equal(kimiDl.status, 400);
  assert.equal(kimiDl.data.error, 'conversation_artifacts_unsupported');
});

test('http-real-stack-integration: real ProviderCore continuation increments mutationGeneration once and unified capture port syncs Gemini and Kimi into Transcript v2', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-real-stack-sync-'));

  const geminiMock = buildGeminiMockPage();
  const kimiMock = buildKimiMockPage();
  const chatgptPage = createFakePage({ state: { visibilityState: 'visible', composerText: '' }, url: 'https://chatgpt.com/', render: () => [] });

  const browserBackend = {
    createSession: async ({ vendorId, onClosed }) => {
      const page = vendorId === 'gemini' ? geminiMock.page : vendorId === 'kimi' ? kimiMock.page : chatgptPage;
      return {
        page,
        presenter: { show: () => {}, minimize: () => {}, focus: () => {}, isMinimized: () => false },
        close: async () => { onClosed?.(); }
      };
    }
  };

  let transcriptQuery = null;
  const mutationStarts = [];
  const tabs = new TabManager({
    browserBackend,
    maxTabs: 8,
    createController: createProviderControllerFactory({
      stateDir,
      serverId: 'sid-real-stack-sync',
      timings: FAST_TIMINGS,
      onMutationStart: async ({ identity, documentUrl }) => {
        mutationStarts.push({ provider: identity.provider, profileScopeId: identity.profileScopeId, documentUrl });
        await transcriptQuery?.onMutationStart?.(identity, { expectedDocumentUrl: documentUrl || null });
      },
      onMutationResolved: async ({ identity, state }) => {
        await transcriptQuery?.onMutationResolved?.(identity, state);
      }
    })
  });

  const blobs = createPrivateLibraryBlobStore({ stateDir });
  const transcriptStore = createTranscriptStore({ stateDir, blobs });
  await transcriptStore.load();
  const tailCache = createTailCaptureCache();
  const localArtifactIndex = createLocalArtifactIndex({ stateDir });
  const providerTabOperations = createProviderTabOperationLeases();

  const capturePort = createProviderTranscriptCapturePort({ tabs, providerTabOperations });
  const transcriptSync = createTranscriptSyncService({
    store: transcriptStore,
    blobs,
    capture: capturePort,
    providerTabOperations,
    tailCache,
    localArtifactIndex,
    onSourceForgotten: async ({ revokedLifetimeId, identityKey } = {}) => {
      await transcriptQuery?.onSourceForgotten?.(revokedLifetimeId, identityKey);
    }
  });
  transcriptQuery = createTranscriptQueryService({
    store: transcriptStore,
    blobs,
    tailCache,
    localArtifactIndex,
    capturePort,
    resolveSource: transcriptSync.resolveSource
  });

  const defaultTabId = await tabs.createTab({
    key: 'default',
    name: 'default',
    url: 'https://chatgpt.com/',
    protectedTab: true,
    vendorId: 'chatgpt',
    vendorName: 'ChatGPT'
  });

  const server = await startHttpApi({
    providerTabOperations,
    port: 0,
    token: 'secret',
    tabs,
    vendors: VENDORS,
    defaultTabId,
    serverId: 'sid-real-stack-sync',
    stateDir,
    transcriptSync,
    transcriptQuery,
    localArtifactIndex,
    getSettings: async () => ({
      maxInflightQueries: 4,
      maxQueriesPerMinute: 120,
      minTabGapMs: 0,
      minGlobalGapMs: 0,
      showTabsByDefault: false
    }),
    getStatus: async ({ tabId }) => ({ ok: true, tabId, blocked: false, promptVisible: true, tabs: tabs.listTabs() })
  });
  t.after(() => closeServerAndRemoveState(server, stateDir));
  const port = server.address().port;

  // Create initial Gemini and Kimi conversations via real ProviderCore + adapters.
  const gemQ1 = await httpJson({
    port,
    pth: '/query',
    body: { vendorId: 'gemini', key: 'gem-sync', prompt: 'Seed Gemini conversation' }
  });
  assert.equal(gemQ1.status, 200, JSON.stringify(gemQ1.data));

  const gemChatUrl = 'https://gemini.google.com/u/1/app/1111222233334444';
  const gemIdentity = {
    provider: 'gemini',
    profileScopeId: 'profile-main:acct-1',
    providerConversationId: '1111222233334444'
  };

  mutationStarts.length = 0;
  const genBeforeCont = (await transcriptStore.getGenerationState(gemIdentity)).mutationGeneration;
  const gemQ2 = await httpJson({
    port,
    pth: '/query',
    body: { vendorId: 'gemini', key: 'gem-sync', chatUrl: gemChatUrl, prompt: 'Continuation should increment once' }
  });
  assert.equal(gemQ2.status, 200, JSON.stringify(gemQ2.data));
  assert.equal(mutationStarts.length, 1, 'ProviderCore continuation must not double-increment onMutationStart');
  assert.equal(
    (await transcriptStore.getGenerationState(gemIdentity)).mutationGeneration,
    genBeforeCont + 1
  );

  // Follow-up /send increments mutationGeneration by exactly 1 as well.
  const gemSend = await httpJson({
    port,
    pth: '/send',
    body: { vendorId: 'gemini', key: 'gem-sync', chatUrl: gemChatUrl, text: 'Send follow-up' }
  });
  assert.equal(gemSend.status, 200, JSON.stringify(gemSend.data));
  assert.equal(
    (await transcriptStore.getGenerationState(gemIdentity)).mutationGeneration,
    genBeforeCont + 2
  );

  // Seed Kimi conversation too.
  const kimiQ1 = await httpJson({
    port,
    pth: '/query',
    body: { vendorId: 'kimi', key: 'kimi-sync', prompt: 'Seed Kimi conversation' }
  });
  assert.equal(kimiQ1.status, 200, JSON.stringify(kimiQ1.data));
  const kimiChatUrl = 'https://www.kimi.com/chat/d5119f544a4282b90a070077';

  // Resolve and sync BOTH Gemini and Kimi through the shared createProviderTranscriptCapturePort into Transcript v2.
  const gemResolved = await transcriptSync.resolveSource({
    key: 'gem-sync',
    location: { kind: 'standalone-conversation', conversationUrl: gemChatUrl, accountIndex: 1 }
  });
  const kimiResolved = await transcriptSync.resolveSource({
    key: 'kimi-sync',
    location: { kind: 'standalone-conversation', conversationUrl: kimiChatUrl, origin: 'https://www.kimi.com' }
  });
  assert.equal(gemResolved.status, 'resolved');
  assert.equal(kimiResolved.status, 'resolved');

  const gemSynced = await transcriptSync.sync(gemResolved.source.id);
  const kimiSynced = await transcriptSync.sync(kimiResolved.source.id);
  assert.equal(gemSynced.status, 'complete');
  assert.equal(kimiSynced.status, 'complete');

  const gemSnap = await blobs.getSnapshot(gemSynced.outcome.snapshot);
  const kimiSnap = await blobs.getSnapshot(kimiSynced.outcome.snapshot);
  assert.equal(gemSnap.schemaVersion, 2);
  assert.equal(gemSnap.turns.length, 6);
  assert.equal(kimiSnap.schemaVersion, 2);
  assert.equal(kimiSnap.turns.length, 2);
});

test('http-real-stack-integration: Gemini and Kimi sync and /transcripts/query with files under non-default profileScopeId', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-real-stack-scoped-files-'));

  const gemChatUrl = 'https://gemini.google.com/app/2222333344445555';
  const kimiChatUrl = 'https://www.kimi.ai/chat/d5119f544a4282b90a070088';
  const geminiMock = buildGeminiMockPage({ chatUrl: gemChatUrl });
  const kimiMock = buildKimiMockPage({ initialUrl: 'https://www.kimi.ai/', chatUrl: kimiChatUrl });
  const chatgptPage = createFakePage({ state: { visibilityState: 'visible', composerText: '' }, url: 'https://chatgpt.com/', render: () => [] });

  geminiMock.page.url = gemChatUrl;
  geminiMock.state.exchanges.push({
    id: '0000000000000001',
    prompt: 'Draw quarterly chart',
    answer: 'Here is the chart.',
    hasImage: true
  });
  kimiMock.page.url = kimiChatUrl;
  kimiMock.state.turns.push(
    { role: 'user', text: 'Inspect spec.pdf', files: ['spec.pdf PDF 10 KB'] },
    { role: 'assistant', text: 'Spec looks solid.' }
  );

  const browserBackend = {
    createSession: async ({ vendorId, onClosed }) => {
      const page = vendorId === 'gemini' ? geminiMock.page : vendorId === 'kimi' ? kimiMock.page : chatgptPage;
      return {
        page,
        presenter: { show: () => {}, minimize: () => {}, focus: () => {}, isMinimized: () => false },
        close: async () => { onClosed?.(); }
      };
    }
  };

  const tabs = new TabManager({
    browserBackend,
    maxTabs: 8,
    createController: createProviderControllerFactory({
      stateDir,
      serverId: 'sid-real-stack-scoped',
      timings: FAST_TIMINGS
    })
  });

  const blobs = createPrivateLibraryBlobStore({ stateDir });
  const transcriptStore = createTranscriptStore({ stateDir, blobs });
  await transcriptStore.load();
  const tailCache = createTailCaptureCache();
  const localArtifactIndex = createLocalArtifactIndex({ stateDir });
  const providerTabOperations = createProviderTabOperationLeases();

  const capturePort = createProviderTranscriptCapturePort({ tabs, providerTabOperations });
  const transcriptSync = createTranscriptSyncService({
    store: transcriptStore,
    blobs,
    capture: capturePort,
    providerTabOperations,
    tailCache,
    localArtifactIndex
  });
  const transcriptQuery = createTranscriptQueryService({
    store: transcriptStore,
    blobs,
    tailCache,
    localArtifactIndex,
    capturePort,
    resolveSource: transcriptSync.resolveSource
  });

  const defaultTabId = await tabs.createTab({
    key: 'default',
    name: 'default',
    url: 'https://chatgpt.com/',
    protectedTab: true,
    vendorId: 'chatgpt',
    vendorName: 'ChatGPT'
  });

  const server = await startHttpApi({
    providerTabOperations,
    port: 0,
    token: 'secret',
    tabs,
    vendors: VENDORS,
    defaultTabId,
    serverId: 'sid-real-stack-scoped',
    stateDir,
    transcriptSync,
    transcriptQuery,
    localArtifactIndex,
    getSettings: async () => ({
      maxInflightQueries: 4,
      maxQueriesPerMinute: 120,
      minTabGapMs: 0,
      minGlobalGapMs: 0,
      showTabsByDefault: false
    }),
    getStatus: async ({ tabId }) => ({ ok: true, tabId, blocked: false, promptVisible: true, tabs: tabs.listTabs() })
  });
  t.after(() => closeServerAndRemoveState(server, stateDir));
  const port = server.address().port;

  const gemResolved = await transcriptSync.resolveSource({
    key: 'gem-work',
    profileScopeId: 'profile-work:acct-0',
    location: { kind: 'standalone-conversation', conversationUrl: gemChatUrl, accountIndex: 0 }
  });
  const kimiResolved = await transcriptSync.resolveSource({
    key: 'kimi-work',
    profileScopeId: 'profile-work:kimi-ai',
    location: { kind: 'standalone-conversation', conversationUrl: kimiChatUrl, origin: 'https://www.kimi.ai' }
  });
  assert.equal(gemResolved.status, 'resolved');
  assert.equal(gemResolved.source.identity.profileScopeId, 'profile-work:acct-0');
  assert.equal(kimiResolved.status, 'resolved');
  assert.equal(kimiResolved.source.identity.profileScopeId, 'profile-work:kimi-ai');

  // Sync both providers under non-default profile scopes with live file descriptors.
  const gemSynced = await transcriptSync.sync(gemResolved.source.id);
  const kimiSynced = await transcriptSync.sync(kimiResolved.source.id);
  assert.equal(gemSynced.status, 'complete', JSON.stringify(gemSynced));
  assert.equal(kimiSynced.status, 'complete', JSON.stringify(kimiSynced));

  // Query both via HTTP /transcripts/query (fresh capture + offline) with non-default profileScopeId.
  const gemQuery = await httpJson({
    port,
    pth: '/transcripts/query',
    body: { chatUrl: gemChatUrl, profileScopeId: 'profile-work:acct-0', refresh: 'full', includeFiles: true }
  });
  assert.equal(gemQuery.status, 200, JSON.stringify(gemQuery.data));
  assert.equal(gemQuery.data.identityKey, 'gemini/profile-work:acct-0/2222333344445555');
  assert.equal(gemQuery.data.turns.length, 2);
  assert.ok(gemQuery.data.turns[1].artifacts[0]?.fileKey?.startsWith('ca2_'));

  const kimiQuery = await httpJson({
    port,
    pth: '/transcripts/query',
    body: { chatUrl: kimiChatUrl, profileScopeId: 'profile-work:kimi-ai', refresh: 'full', includeFiles: true }
  });
  assert.equal(kimiQuery.status, 200, JSON.stringify(kimiQuery.data));
  assert.equal(kimiQuery.data.identityKey, 'kimi/profile-work:kimi-ai/d5119f544a4282b90a070088');
  assert.equal(kimiQuery.data.turns.length, 2);
  assert.ok(kimiQuery.data.turns[0].attachments[0]?.fileKey?.startsWith('ca2_'));
});
