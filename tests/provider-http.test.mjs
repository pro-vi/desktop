import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';

import { startHttpApi } from '../http-api.mjs';
import { PROVIDER_ERRORS } from '../provider-errors.mjs';
import { createProviderTabOperationLeases } from '../provider-tab-operation-leases.mjs';

const VENDORS = [
  { id: 'chatgpt', name: 'ChatGPT', url: 'https://chatgpt.com/', status: 'supported' },
  { id: 'kimi', name: 'Kimi', url: 'https://www.kimi.ai/', status: 'planned' }
];

async function req({ port, method, pth, body }) {
  const res = await fetch(`http://127.0.0.1:${port}${pth}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: 'Bearer secret' },
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

// startWithController and startWithGemini add this as a hook. Call one of them
// once per test or subtest: node:test skips the hooks added after one that fails
// (Node 24.14.0), so a failed removal would leave a second server open and the
// file running.
async function closeServerAndRemoveState(server, stateDir) {
  if (server.listening) {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
  await server.flushToolUsage?.();
  await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

async function startWithController(t, controller) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-oneshot-http-'));
  const tabs = {
    listTabs: () => [
      { id: 't0', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT' },
      { id: 't1', key: 'bench-kimi', vendorId: 'kimi', vendorName: 'Kimi' }
    ],
    ensureTab: async () => 't1',
    createTab: async () => 't1',
    closeTab: async () => true,
    getControllerById: (id) => (id === 't1' ? controller : null)
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    vendors: VENDORS,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    // A ChatGPT default project must never steer a Kimi run.
    getSettings: async () => ({
      maxInflightQueries: 2,
      maxQueriesPerMinute: 100,
      minTabGapMs: 0,
      minGlobalGapMs: 0,
      showTabsByDefault: false,
      defaultProjectUrl: 'https://chatgpt.com/g/g-p-0123456789abcdef0123456789abcdef/project'
    }),
    getStatus: async ({ tabId }) => ({ ok: true, tabId, url: 'https://www.kimi.ai/', blocked: false, promptVisible: true, kind: null, tabs: tabs.listTabs() })
  });
  t.after(() => closeServerAndRemoveState(server, stateDir));
  return { stateDir, port: server.address().port };
}

function engineController(queryImpl) {
  const calls = { query: [], send: [], navigate: [] };
  return {
    calls,
    runExclusive: async (fn) => await fn(),
    navigate: async (url) => { calls.navigate.push(url); },
    ensureReady: async () => ({ promptVisible: true }),
    getUrl: async () => 'https://www.kimi.ai/chat/d4ofake',
    query: async (args) => {
      calls.query.push(args);
      return await queryImpl(args);
    },
    send: async (args) => {
      calls.send.push(args);
      return { ok: true, sent: true, conversationUrl: 'https://www.kimi.ai/chat/d4ofake' };
    }
  };
}

test('oneshot-http: a Kimi query writes the Markdown answer, plain text, sources and shown settings in the ChatGPT run shape', async (t) => {
  const controller = engineController(async () => ({
    text: 'Answer with [a link](https://example.org/a).\n\n## Sources\n\n2. [News](https://news.example.com/b)',
    meta: {
      completionEvidence: { source: 'assistant-node', observedAt: 1 },
      conversationUrl: 'https://www.kimi.ai/chat/d4ofake',
      freshChatUrl: 'https://www.kimi.ai/',
      plainText: 'Answer with a link.',
      sources: [
        { index: 1, url: 'https://example.org/a', title: 'a link', kinds: ['inline'] },
        { index: 2, url: 'https://news.example.com/b', title: 'News', kinds: ['citation'] }
      ],
      requestedModeIntent: 'k3.1-pro',
      modeApplied: { intent: 'k3.1-pro', shown: { model: 'K3.1 Pro', effort: 'High' } },
      answerSettings: { model: 'K3.1 Pro', mode: 'Thinking effort: High', source: 'composer-model-menu-after-answer', unreadReason: null },
      attachments: [{ name: 'brief.pdf', bytes: 10, sha256: 'a'.repeat(64), matchedBy: 'name' }],
      toolUse: { state: 'shown', steps: [{ tool: 'web_search', kind: 'search', title: 'Found 2 web pages', count: 2, pages: [
        { url: 'https://example.org/a', title: 'A', site: 'example.org' },
        { url: 'https://news.example.com/b', title: 'B', site: 'news.example.com' }
      ] }] },
      promptDelivery: { checked: true, complete: true, missingLineCount: 0 }
    }
  }));
  const { port, stateDir } = await startWithController(t, controller);
  const response = await req({
    port,
    method: 'POST',
    pth: '/query',
    body: { prompt: 'Review the profile.', vendorId: 'kimi', key: 'bench-kimi', modeIntent: 'K3.1-Pro' }
  });
  assert.equal(response.status, 200, JSON.stringify(response.data));
  assert.equal(controller.calls.query.length, 1);
  assert.equal(controller.calls.query[0].modeIntent, 'k3.1-pro');
  assert.deepEqual(controller.calls.navigate, []);

  const fetched = await req({ port, method: 'POST', pth: '/runs/get', body: { runId: response.data.runId } });
  const run = fetched.data.run;
  assert.equal(run.status, 'success');
  assert.equal(run.vendorId, 'kimi');
  assert.equal(run.modeIntent, 'k3.1-pro');
  assert.equal(run.projectUrl, null);
  assert.equal(run.completionReceipt?.kind, 'assistant-response');
  assert.equal(run.promptDelivery?.complete, true);
  const manifest = run.outputManifest;
  assert.equal(path.basename(manifest.responsePath), 'assistant_response.md');
  assert.equal(path.basename(manifest.responseTextPath), 'assistant_response.txt');
  assert.equal(path.basename(manifest.sourcesPath), 'sources.json');
  assert.equal(manifest.sourceCount, 2);
  assert.deepEqual(manifest.answerSettings, { model: 'K3.1 Pro', mode: 'Thinking effort: High', source: 'composer-model-menu-after-answer', unreadReason: null });
  assert.deepEqual(manifest.files.map((file) => file.role).sort(), ['assistant_response', 'assistant_response_text', 'metadata', 'sources', 'tool_use']);
  assert.deepEqual(manifest.attachments, [{ name: 'brief.pdf', bytes: 10, sha256: 'a'.repeat(64), matchedBy: 'name' }]);
  assert.deepEqual(manifest.toolUseCounts, { state: 'shown', reason: null, stepCount: 1, searchCount: 1, pageCount: 2 });
  assert.deepEqual(JSON.parse(await fs.readFile(manifest.toolUsePath, 'utf8')), {
    state: 'shown',
    reason: null,
    steps: [{ tool: 'web_search', kind: 'search', title: 'Found 2 web pages', count: 2, pages: [
      { url: 'https://example.org/a', title: 'A', site: 'example.org' },
      { url: 'https://news.example.com/b', title: 'B', site: 'news.example.com' }
    ] }]
  });
  assert.match(await fs.readFile(manifest.responsePath, 'utf8'), /^Answer with \[a link\]\(https:\/\/example\.org\/a\)\./);
  assert.equal(await fs.readFile(manifest.responseTextPath, 'utf8'), 'Answer with a link.\n');
  const sources = JSON.parse(await fs.readFile(manifest.sourcesPath, 'utf8')).sources;
  assert.deepEqual(sources.map((item) => [item.index, item.url, item.kinds]), [[1, 'https://example.org/a', ['inline']], [2, 'https://news.example.com/b', ['citation']]]);
  const metadata = JSON.parse(await fs.readFile(manifest.metadataPath, 'utf8'));
  assert.equal(metadata.vendorId, 'kimi');
  assert.equal(metadata.modeIntent, 'k3.1-pro');
  assert.equal(metadata.modeUsed, null);
  assert.equal(metadata.answerSettings.model, 'K3.1 Pro');
  assert.equal(metadata.freshChatUrl, 'https://www.kimi.ai/');
  assert.equal(metadata.attachments[0].matchedBy, 'name');
  assert.equal(metadata.completionEvidence.source, 'assistant-node');
  const persistedRun = JSON.parse(await fs.readFile(path.join(stateDir, 'runs', `${run.id}.json`), 'utf8'));
  assert.equal(persistedRun.logicalRequest.modeIntent, 'k3.1-pro');
});

test('oneshot-http: a mode the Kimi page could not confirm ends the run as Mode unavailable with nothing saved', async (t) => {
  const controller = engineController(async () => {
    const error = new Error('mode_intent_unavailable');
    error.data = { vendorId: 'kimi', modeIntent: 'k3.1-pro', reason: 'model_not_selected' };
    throw error;
  });
  const { port } = await startWithController(t, controller);
  const response = await req({
    port,
    method: 'POST',
    pth: '/query',
    body: { prompt: 'Review the profile.', vendorId: 'kimi', key: 'bench-kimi', modeIntent: 'k3.1-pro' }
  });
  assert.equal(response.status, 409);
  assert.equal(response.data.error, 'mode_intent_unavailable');
  const listed = await req({ port, method: 'POST', pth: '/runs/list', body: {} });
  const run = listed.data.runs[0];
  assert.equal(run.status, 'error');
  assert.equal(run.label, 'Mode unavailable');
  assert.match(run.detail, /k3\.1-pro.*model_not_selected.*No prompt was sent/);
  assert.equal(run.outputManifest, null);
  assert.equal(run.completionReceipt, null);
});

test('oneshot-http: a Kimi result without completion evidence is not saved as an answer', async (t) => {
  const controller = engineController(async () => ({ text: 'Looks like an answer', meta: { plainText: 'x', sources: [] } }));
  const { port } = await startWithController(t, controller);
  const response = await req({ port, method: 'POST', pth: '/query', body: { prompt: 'p', vendorId: 'kimi', key: 'bench-kimi' } });
  assert.notEqual(response.status, 200);
  const listed = await req({ port, method: 'POST', pth: '/runs/list', body: {} });
  assert.equal(listed.data.runs[0].status, 'error');
  assert.equal(listed.data.runs[0].outputManifest, null);
});

test('oneshot-http: a Kimi query asked to use a project is refused before any page work', async (t) => {
  const controller = engineController(async () => { throw new Error('query must not run'); });
  const { port } = await startWithController(t, controller);
  const response = await req({
    port,
    method: 'POST',
    pth: '/query',
    body: { prompt: 'p', vendorId: 'kimi', key: 'bench-kimi', projectUrl: 'https://www.kimi.ai/project/x' }
  });
  assert.equal(response.status, 409);
  assert.equal(response.data.error, 'project_unavailable');
  assert.equal(response.data.data.field, 'projectUrl');
  assert.equal(controller.calls.query.length, 0);
});

test('oneshot-http: a Kimi answer whose model the page did not show is labeled mode unverified', async (t) => {
  const controller = engineController(async () => ({
    text: 'Answer',
    meta: {
      completionEvidence: { source: 'assistant-node', observedAt: 1 },
      plainText: 'Answer',
      sources: [],
      answerSettings: { model: null, mode: null, source: null, unreadReason: 'model_menu_missing' },
      modeVerification: 'unverified',
      modeVerificationReason: 'model_menu_missing'
    }
  }));
  const { port } = await startWithController(t, controller);
  const response = await req({ port, method: 'POST', pth: '/query', body: { prompt: 'p', vendorId: 'kimi', key: 'bench-kimi' } });
  assert.equal(response.status, 200, JSON.stringify(response.data));
  const fetched = await req({ port, method: 'POST', pth: '/runs/get', body: { runId: response.data.runId } });
  assert.equal(fetched.data.run.label, 'Response received (mode unverified)');
  assert.equal(fetched.data.run.outputManifest.modeVerificationReason, 'model_menu_missing');
});

test('oneshot-http: an unread tool use is saved as unread with its reason, never as an empty list', async (t) => {
  const controller = engineController(async () => ({
    text: 'Answer',
    meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 }, plainText: 'Answer', sources: [], toolUse: { state: 'unread', reason: 'tool_flow_did_not_expand', steps: null } }
  }));
  const { port } = await startWithController(t, controller);
  const response = await req({ port, method: 'POST', pth: '/query', body: { prompt: 'p', vendorId: 'kimi', key: 'bench-kimi' } });
  assert.equal(response.status, 200, JSON.stringify(response.data));
  const run = (await req({ port, method: 'POST', pth: '/runs/get', body: { runId: response.data.runId } })).data.run;
  assert.deepEqual(run.outputManifest.toolUseCounts, { state: 'unread', reason: 'tool_flow_did_not_expand', stepCount: null, searchCount: null, pageCount: null });
  assert.deepEqual(JSON.parse(await fs.readFile(run.outputManifest.toolUsePath, 'utf8')), { state: 'unread', reason: 'tool_flow_did_not_expand', steps: null });
});

test('oneshot-http: a model that changed after Send is labeled mode downgraded', async (t) => {
  const controller = engineController(async () => ({
    text: 'Answer',
    meta: {
      completionEvidence: { source: 'assistant-node', observedAt: 1 },
      plainText: 'Answer',
      sources: [],
      modeApplied: { intent: 'k3.1-pro', shown: { model: 'K3.1 Pro', effort: 'High' } },
      answerSettings: { model: 'Instant', mode: 'Thinking effort: High', source: 'composer-model-menu-after-answer', unreadReason: null },
      modeVerification: 'unverified',
      modeVerificationReason: 'mode_changed_after_send',
      degradedFrom: { modeIntent: 'k3.1-pro', shownBeforeSend: 'K3.1 Pro', shownAfterAnswer: 'Instant' }
    }
  }));
  const { port } = await startWithController(t, controller);
  const response = await req({ port, method: 'POST', pth: '/query', body: { prompt: 'p', vendorId: 'kimi', key: 'bench-kimi', modeIntent: 'k3.1-pro' } });
  assert.equal(response.status, 200, JSON.stringify(response.data));
  const run = (await req({ port, method: 'POST', pth: '/runs/get', body: { runId: response.data.runId } })).data.run;
  assert.equal(run.label, 'Response received (mode unverified; mode downgraded)');
  assert.deepEqual(run.degradedFrom, { modeIntent: 'k3.1-pro', shownBeforeSend: 'K3.1 Pro', shownAfterAnswer: 'Instant' });
});

test('oneshot-http: a failure after Send keeps the chat URL on the run', async (t) => {
  const controller = engineController(async () => {
    const error = new Error('answer_capture_failed');
    error.data = { reason: 'answer_empty', conversationUrl: 'https://www.kimi.ai/chat/held-reply' };
    throw error;
  });
  const { port } = await startWithController(t, controller);
  const response = await req({ port, method: 'POST', pth: '/query', body: { prompt: 'p', vendorId: 'kimi', key: 'bench-kimi' } });
  assert.equal(response.status, 409);
  const run = (await req({ port, method: 'POST', pth: '/runs/list', body: {} })).data.runs[0];
  assert.equal(run.label, 'Answer not captured');
  assert.equal(run.conversationUrl, 'https://www.kimi.ai/chat/held-reply');
});

test('oneshot-http: /send on a Kimi tab invokes the controller send path and records a run', async (t) => {
  const controller = engineController(async () => { throw new Error('query must not run'); });
  const { port } = await startWithController(t, controller);
  const response = await req({ port, method: 'POST', pth: '/send', body: { text: 'follow up', vendorId: 'kimi', key: 'bench-kimi' } });
  assert.equal(response.status, 200, JSON.stringify(response.data));
  assert.equal(controller.calls.send.length, 1);
  assert.equal(controller.calls.send[0].text, 'follow up');
  const listed = await req({ port, method: 'POST', pth: '/runs/list', body: {} });
  assert.equal(listed.data.runs.length, 1);
  assert.equal(listed.data.runs[0].kind, 'send');
});

test('oneshot-http: the record keeps the engine\'s repairs and capture notes, and an incomplete capture is labeled', async (t) => {
  const controller = engineController(async () => ({
    text: 'Answer',
    meta: {
      completionEvidence: { source: 'assistant-node', observedAt: 1 },
      plainText: 'Answer',
      sources: [],
      toolUse: { state: 'none' },
      sendDebug: { acknowledgedBy: 'user_turn', typingAttempts: 2, trimmedTrailingChars: 1 },
      draftAttachmentsRemoved: ['old-brief pdf'],
      captureNotes: { citations: 3, opened: 1, stamped: 1, skipped: 0, stopped: 'card_still_open', sourcesComplete: false },
      pageNotices: ['Try Plus for faster answers'],
      attachmentDelivery: { checked: false, reason: 'no_attachments' }
    }
  }));
  const { port } = await startWithController(t, controller);
  const response = await req({ port, method: 'POST', pth: '/query', body: { prompt: 'p', vendorId: 'kimi', key: 'bench-kimi' } });
  assert.equal(response.status, 200, JSON.stringify(response.data));
  const run = (await req({ port, method: 'POST', pth: '/runs/get', body: { runId: response.data.runId } })).data.run;
  assert.equal(run.label, 'Response received (sources incomplete)');
  const manifest = run.outputManifest;
  assert.equal(manifest.typingAttempts, 2);
  assert.equal(manifest.trimmedTrailingChars, 1);
  assert.deepEqual(manifest.draftAttachmentsRemoved, ['old-brief pdf']);
  assert.equal(manifest.captureNotes.stopped, 'card_still_open');
  assert.deepEqual(manifest.pageNotices, ['Try Plus for faster answers']);
  assert.deepEqual(manifest.attachmentDelivery, { checked: false, reason: 'no_attachments' });
});

test('oneshot-http: a refusal after Kimi took the prompt says so and keeps its stage; an unconfirmed send says the prompt may have gone', async (t) => {
  let next = null;
  const controller = engineController(async () => { throw next; });
  const { port } = await startWithController(t, controller);
  next = Object.assign(new Error('send_refused'), { data: { notice: 'Too many people are chatting with Kimi', stage: 'after_send', conversationUrl: 'https://www.kimi.ai/' } });
  await req({ port, method: 'POST', pth: '/query', body: { prompt: 'p', vendorId: 'kimi', key: 'bench-kimi' } });
  let run = (await req({ port, method: 'POST', pth: '/runs/list', body: {} })).data.runs[0];
  assert.equal(run.label, 'Send refused');
  assert.equal(run.failureStage, 'after_send');
  assert.match(run.detail, /^The provider took the prompt, then refused it: "Too many people/);

  next = Object.assign(new Error('send_unconfirmed'), { data: { sendDebug: { clicked: true }, conversationUrl: 'https://www.kimi.ai/' } });
  await req({ port, method: 'POST', pth: '/query', body: { prompt: 'p', vendorId: 'kimi', key: 'bench-kimi' } });
  run = (await req({ port, method: 'POST', pth: '/runs/list', body: {} })).data.runs[0];
  assert.equal(run.label, 'Send not confirmed');
  assert.match(run.detail, /may have reached the provider/);
  assert.equal(run.conversationUrl, 'https://www.kimi.ai/');
});

// A Gemini tab beside ChatGPT's default tab, each with its own controller.
async function startWithGemini(t, { gemini, chatgpt = null, geminiTab = true, transcriptQuery = null }) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-oneshot-image-http-'));
  const listed = [
    { id: 't0', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT' },
    ...(geminiTab ? [{ id: 'tg', key: 'gemini-images', vendorId: 'gemini', vendorName: 'Gemini' }] : [])
  ];
  const opened = [];
  const open = async ({ key, vendorId, url }) => {
    opened.push({ vendorId, url });
    return listed.find((tab) => tab.key === key)?.id || (vendorId === 'gemini' ? 'tg' : 't0');
  };
  const tabs = {
    listTabs: () => listed,
    ensureTab: open,
    createTab: open,
    closeTab: async () => true,
    getControllerById: (id) => (id === 'tg' ? gemini : id === 't0' ? chatgpt : null)
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    transcriptQuery,
    vendors: [...VENDORS, { id: 'gemini', name: 'Gemini', url: 'https://gemini.google.com/', status: 'supported' }],
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false }),
    getStatus: async ({ tabId }) => ({ ok: true, tabId, url: 'https://gemini.google.com/app', blocked: false, promptVisible: true, kind: null, tabs: tabs.listTabs() })
  });
  t.after(() => closeServerAndRemoveState(server, stateDir));
  return { stateDir, port: server.address().port, opened };
}

function imageResult({ images }) {
  return {
    text: images.map((image) => `![${image.name}](<${image.path}>)`).join('\n'),
    meta: {
      completionEvidence: { source: 'image-output', observedAt: 1 },
      conversationUrl: 'https://gemini.google.com/app/25456718fcb2c7ae',
      freshChatUrl: 'https://gemini.google.com/app',
      plainText: '',
      sources: [],
      toolUse: { state: 'none' },
      images,
      imagesShown: images.length,
      answerSettings: { model: '4 Neon', mode: 'Deeper analysis', selection: 'Deeper analysis', source: 'mode-picker-menu-after-answer', unreadReason: null, imageModel: 'Nano Banana 3', imageModelSource: 'answer-progress-label' },
      promptDelivery: { checked: true, complete: true, missingLineCount: 0 }
    }
  };
}

test('oneshot-http: a Gemini image run saves into its own run folder and the record lists each image with its pixel size', async (t) => {
  const gemini = engineController(async (args) => {
    const name = 'Gemini_Generated_Image_nfsdhlnfsdhlnfsd.jpeg';
    const filePath = path.join(args.imageOutDir, name);
    // The engine read the pixel size; the HTTP layer only records it.
    const bytes = Buffer.from('synthetic jpeg');
    await fs.writeFile(filePath, bytes);
    return imageResult({ images: [{ path: filePath, name, mime: 'image/jpeg', bytes: bytes.length, sha256: 'c'.repeat(64), width: 2720, height: 1530, downloadMs: 1507 }] });
  });
  gemini.getUrl = async () => 'https://gemini.google.com/app/25456718fcb2c7ae';
  const { port, stateDir } = await startWithGemini(t, { gemini });
  const response = await req({ port, method: 'POST', pth: '/query', body: { prompt: 'A red bicycle.', vendorId: 'gemini', key: 'gemini-images', imageGeneration: true, maxImages: 3 } });
  assert.equal(response.status, 200, JSON.stringify(response.data));
  const call = gemini.calls.query[0];
  assert.equal(call.imageGeneration, true);
  assert.equal(call.maxImages, 3);
  assert.equal(path.dirname(call.imageOutDir), path.join(stateDir, 'artifacts', 'runs'));

  const run = (await req({ port, method: 'POST', pth: '/runs/get', body: { runId: response.data.runId } })).data.run;
  assert.equal(run.status, 'success');
  assert.equal(run.completionReceipt?.kind, 'assistant-response');
  const manifest = run.outputManifest;
  assert.equal(manifest.dir, call.imageOutDir);
  assert.deepEqual(manifest.images.map((image) => [image.name, image.width, image.height, image.mime]), [['Gemini_Generated_Image_nfsdhlnfsdhlnfsd.jpeg', 2720, 1530, 'image/jpeg']]);
  assert.equal(manifest.answerSettings.imageModel, 'Nano Banana 3');
  assert.equal(manifest.transcript?.state, 'not_applicable');
  const imageFile = manifest.files.find((file) => file.role === 'generated_image');
  assert.equal(imageFile.path, manifest.images[0].path);
  const metadata = JSON.parse(await fs.readFile(manifest.metadataPath, 'utf8'));
  assert.deepEqual(metadata.images, manifest.images);
  assert.equal(response.data.result.meta.outputManifest.images[0].width, 2720);
});

test('oneshot-http: an image answer that saved no image is not a success', async (t) => {
  const gemini = engineController(async () => imageResult({ images: [] }));
  const { port } = await startWithGemini(t, { gemini });
  const response = await req({ port, method: 'POST', pth: '/query', body: { prompt: 'A red bicycle.', vendorId: 'gemini', key: 'gemini-images', imageGeneration: true } });
  assert.notEqual(response.status, 200);
  const run = (await req({ port, method: 'POST', pth: '/runs/get', body: { runId: (await req({ port, method: 'POST', pth: '/runs/list', body: {} })).data.runs[0].id } })).data.run;
  assert.equal(run.status, 'error');
  assert.equal(run.label, 'No image saved');
  assert.equal(run.outputManifest, null);
  assert.equal(run.completionReceipt, null);
});

test('oneshot-http: a text answer in place of an image keeps its text in the run record', async (t) => {
  const answerText = 'I can\'t create that image. Could you describe the scene another way?';
  const gemini = engineController(async () => {
    const error = new Error('image_not_generated');
    error.data = { preview: answerText, answerText, imageModel: 'Nano Banana 3', conversationUrl: 'https://gemini.google.com/app/abc' };
    throw error;
  });
  const { port } = await startWithGemini(t, { gemini });
  const response = await req({ port, method: 'POST', pth: '/query', body: { prompt: 'A red bicycle.', vendorId: 'gemini', key: 'gemini-images', imageGeneration: true } });
  assert.equal(response.status, 409);
  assert.equal(response.data.error, 'image_not_generated');
  const runId = (await req({ port, method: 'POST', pth: '/runs/list', body: {} })).data.runs[0].id;
  const run = (await req({ port, method: 'POST', pth: '/runs/get', body: { runId } })).data.run;
  assert.equal(run.status, 'error');
  assert.equal(run.label, 'No image generated');
  assert.match(run.detail, /answered with text and no image/);
  assert.equal(run.imageDebug.answerText, answerText);
  assert.equal(run.conversationUrl, 'https://gemini.google.com/app/abc');
});

test('Gemini image runs never substitute a later tab URL for an unassigned answer', async (t) => {
  const gemini = engineController(async ({ imageOutDir }) => {
    const name = 'Gemini_Generated_Image_a.jpeg';
    const file = path.join(imageOutDir, name);
    const bytes = Buffer.from('synthetic jpeg');
    await fs.writeFile(file, bytes);
    const result = imageResult({ images: [{ path: file, name, mime: 'image/jpeg', bytes: bytes.length, sha256: 'a'.repeat(64), width: 16, height: 16 }] });
    result.meta.conversationUrl = null;
    return result;
  });
  gemini.getUrl = async () => 'https://gemini.google.com/u/1/app/1111111111111111';
  const { port } = await startWithGemini(t, { gemini });
  const post = (pth, body) => req({ port, method: 'POST', pth, body });
  const response = await post('/query', { prompt: 'A bicycle', vendorId: 'gemini', key: 'gemini-images', imageGeneration: true });
  assert.equal(response.status, 200);
  const run = (await post('/runs/get', { runId: response.data.runId })).data.run;
  assert.equal(run.status, 'success');
  assert.equal(run.conversationUrl, null);
  assert.equal(run.completionReceipt.conversationUrl, null);
});

test('Gemini image retry keeps the account but does not continue a text-only answer', async (t) => {
  const conversationUrl = 'https://gemini.google.com/u/2/app/abcdef1010101010';
  const gemini = engineController(async () => {
    const error = new Error('image_not_generated');
    error.data = { answerText: 'Which color?', conversationUrl };
    throw error;
  });
  const { port, opened, stateDir } = await startWithGemini(t, { gemini });
  const post = (pth, body) => req({ port, method: 'POST', pth, body });
  const first = await post('/query', { prompt: 'A bicycle', vendorId: 'gemini', key: 'gemini-images', imageGeneration: true });
  assert.equal(first.data.error, 'image_not_generated');
  const [original] = (await post('/runs/list', {})).data.runs;
  assert.equal(original.conversationUrl, conversationUrl);
  assert.equal(gemini.calls.query.length, 1);
  const retry = await post('/runs/retry', { runId: original.id, confirmResend: true });
  assert.equal(retry.data.error, 'image_not_generated');
  assert.equal(gemini.calls.query.length, 2);
  const [, replay] = gemini.calls.query;
  assert.equal(replay.imageGeneration, true);
  assert.equal(replay.prompt, 'A bicycle');
  assert.equal(replay.chatUrl, undefined);
  assert.equal(replay.expectedProfileScopeId, 'profile-main:acct-2');
  assert.deepEqual(opened.at(-1), { vendorId: 'gemini', url: 'https://gemini.google.com/u/2/app' });
  const retried = (await post('/runs/list', {})).data.runs.find((run) => run.retryOf === original.id);
  const record = JSON.parse(await fs.readFile(path.join(stateDir, 'runs', retried.id + '.json'), 'utf8'));
  assert.equal(record.logicalRequest.profileScopeId, 'profile-main:acct-2');
});

for (const [source, scope] of [['requested', 'profile-work:acct-2'], ['observed', 'profile-main:acct-2']]) {
  test('Gemini image retry uses the ' + source + ' slot when no chat ID was assigned', async (t) => {
    const gemini = engineController(async ({ recordSubmission }) => {
      if (source === 'observed') {
        await recordSubmission('unknown', scope);
        await recordSubmission('submitted');
      }
      const error = new Error('image_not_generated');
      error.data = { answerText: 'Which color?' };
      throw error;
    });
    // Include HTTP's submission wrapper when the controller doesn't track its own mutations.
    const transcriptQuery = { onMutationStart: async () => {} };
    const { port, opened } = await startWithGemini(t, { gemini, transcriptQuery });
    const post = (pth, body) => req({ port, method: 'POST', pth, body });
    const response = await post('/query', {
      prompt: 'A bicycle', vendorId: 'gemini', key: 'gemini-images', imageGeneration: true,
      ...(source === 'requested' ? { profileScopeId: scope } : {})
    });
    assert.equal(response.data.error, 'image_not_generated');
    const [original] = (await post('/runs/list', {})).data.runs;
    assert.equal(original.conversationUrl, null);
    const retry = await post('/runs/retry', { runId: original.id, confirmResend: true });
    assert.equal(retry.data.error, 'image_not_generated');
    assert.equal(opened.at(-1).url, 'https://gemini.google.com/u/2/app');
    assert.equal(gemini.calls.query.at(-1).expectedProfileScopeId, scope);
  });
}

test('oneshot-http: a latest-image download on a Gemini tab is refused, and a ChatGPT image query gets no image folder', async (t) => {
  const gemini = engineController(async () => assert.fail('no query expected'));
  const chatgpt = {
    calls: [],
    runExclusive: async (fn) => await fn(),
    getUrl: async () => 'https://chatgpt.com/c/abc',
    query: async (args) => {
      chatgpt.calls.push(args);
      return { text: 'image created', meta: { completionEvidence: { source: 'image-output', observedAt: 1 }, conversationUrl: 'https://chatgpt.com/c/abc' } };
    }
  };
  const { port } = await startWithGemini(t, { gemini, chatgpt });
  for (const [pth, body] of [
    ['/download-images', { key: 'gemini-images', vendorId: 'gemini' }],
    ['/artifacts/save', { key: 'gemini-images', vendorId: 'gemini', mode: 'images' }],
    ['/artifacts/save', { key: 'gemini-images', vendorId: 'gemini' }]
  ]) {
    const response = await req({ port, method: 'POST', pth, body });
    assert.equal(response.status, 400, pth);
    assert.equal(response.data.error, 'image_download_unsupported');
    assert.equal(response.data.data.vendorId, 'gemini');
  }
  await req({ port, method: 'POST', pth: '/query', body: { prompt: 'A red bicycle.', vendorId: 'chatgpt', imageGeneration: true, maxImages: 3 } });
  assert.equal(chatgpt.calls.length, 1);
  assert.equal(chatgpt.calls[0].imageGeneration, true);
  assert.equal('imageOutDir' in chatgpt.calls[0], false);
  assert.equal('maxImages' in chatgpt.calls[0], false);
});

test('oneshot-http: a latest-image download for Gemini is refused before any tab is opened', async (t) => {
  const gemini = engineController(async () => assert.fail('no query expected'));
  const { port, opened } = await startWithGemini(t, { gemini, geminiTab: false });
  for (const [pth, body] of [
    ['/download-images', { vendorId: 'gemini' }],
    ['/download-images', { key: 'new-gemini-key', vendorId: 'gemini' }],
    ['/artifacts/save', { vendorId: 'gemini' }]
  ]) {
    const response = await req({ port, method: 'POST', pth, body });
    assert.equal(response.status, 400, pth);
    assert.equal(response.data.error, 'image_download_unsupported');
  }
  assert.deepEqual(opened, []);
});

test('oneshot-http: the latest-image refusal says Gemini saved its images in the run and Kimi makes none', async (t) => {
  await t.test('gemini', async (t) => {
    const gemini = engineController(async () => assert.fail('no query expected'));
    const geminiServer = await startWithGemini(t, { gemini });
    const geminiRefusal = await req({ port: geminiServer.port, method: 'POST', pth: '/download-images', body: { key: 'gemini-images' } });
    assert.equal(geminiRefusal.data.error, 'image_download_unsupported');
    assert.equal(PROVIDER_ERRORS.image_download_unsupported.detail(geminiRefusal.data.data),
      'gemini saves its images during the image run (agentify_image_gen); its tab has no latest-image download.');
  });
  await t.test('kimi', async (t) => {
    const kimi = engineController(async () => assert.fail('no query expected'));
    const kimiServer = await startWithController(t, kimi);
    const kimiRefusal = await req({ port: kimiServer.port, method: 'POST', pth: '/download-images', body: { key: 'bench-kimi' } });
    assert.equal(kimiRefusal.data.error, 'image_download_unsupported');
    assert.equal(PROVIDER_ERRORS.image_download_unsupported.detail(kimiRefusal.data.data),
      'kimi does not generate images; its tab has no latest-image download.');
  });
});
