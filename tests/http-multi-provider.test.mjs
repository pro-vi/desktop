import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  formatConversationIdentity,
  identityFromOwnedLocation
} from '../conversation-identity.mjs';
import {
  computeAssetFingerprint,
  createConversationFileKeyV2,
  createTurnFileDescriptor
} from '../conversation-artifact-contract.mjs';
import { startHttpApi } from '../http-api.mjs';
import { createPrivateLibraryBlobStore } from '../library-blob-store.mjs';
import { createLocalArtifactIndex } from '../local-artifact-index.mjs';
import { conversationUrlForLocation, locationFromConversationUrl } from '../provider-location.mjs';
import { pickerError } from '../picker-contract.mjs';
import { detectForbiddenSecret } from '../privacy-projection.mjs';
import { createProviderTabOperationLeases } from '../provider-tab-operation-leases.mjs';
import { readProjects } from '../state.mjs';
import { createTailCaptureCache } from '../tail-capture-cache.mjs';
import { createTranscriptQueryService } from '../transcript-query-service.mjs';
import { createTranscriptStore } from '../transcript-store.mjs';

const VENDORS = [
  { id: 'chatgpt', name: 'ChatGPT', url: 'https://chatgpt.com/', status: 'supported' },
  { id: 'gemini', name: 'Gemini', url: 'https://gemini.google.com/', status: 'supported' },
  { id: 'kimi', name: 'Kimi', url: 'https://www.kimi.ai/', status: 'supported' }
];

async function httpJson({ port, method = 'POST', pth, body }) {
  const res = await fetch(`http://127.0.0.1:${port}${pth}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: 'Bearer secret' },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

// Call this once per test or subtest: node:test skips the hooks added after one
// that fails (Node 24.14.0), so a failed folder removal here would leave a
// second server open and the file running.
async function startMultiProviderServer(t, {
  controllersByVendor,
  captureByUrl = new Map(),
  maxInflightQueries = 4,
  withTranscriptSync = false
} = {}) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-multi-http-'));
  let server = null;
  t.after(async () => {
    if (server) {
      if (server.listening) {
        const closed = new Promise((resolve) => server.close(resolve));
        server.closeAllConnections?.();
        await closed;
      } else {
        server.closeAllConnections?.();
      }
      await server.flushToolUsage?.();
    }
    await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const tabRows = [
    { id: 'tab-chatgpt', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT' },
    { id: 'tab-gemini', key: 'gem-main', vendorId: 'gemini', vendorName: 'Gemini' },
    { id: 'tab-kimi', key: 'kimi-main', vendorId: 'kimi', vendorName: 'Kimi' }
  ];
  const tabs = {
    listTabs: () => tabRows,
    ensureTab: async ({ vendorId, key }) => {
      const found = tabRows.find((r) => (key && r.key === key) || (vendorId && r.vendorId === vendorId));
      return found ? found.id : 'tab-chatgpt';
    },
    createTab: async ({ vendorId }) => (tabRows.find((r) => r.vendorId === vendorId)?.id || 'tab-chatgpt'),
    closeTab: async () => true,
    getControllerById: (id) => {
      const row = tabRows.find((r) => r.id === id);
      return row ? controllersByVendor[row.vendorId] : null;
    }
  };

  const blobs = createPrivateLibraryBlobStore({ stateDir });
  const transcriptStore = createTranscriptStore({ stateDir, blobs });
  await transcriptStore.load();
  const tailCache = createTailCaptureCache();
  const localArtifactIndex = createLocalArtifactIndex({ stateDir });
  const providerTabOperations = createProviderTabOperationLeases();

  const transcriptQuery = createTranscriptQueryService({
    store: transcriptStore,
    blobs,
    tailCache,
    localArtifactIndex,
    capturePort: {
      captureTail: async ({ location }) => {
        const url = conversationUrlForLocation(location);
        const handler = captureByUrl.get(url);
        if (!handler) throw new Error('capture_missing');
        return await handler('tail');
      },
      captureFull: async ({ location }) => {
        const url = conversationUrlForLocation(location);
        const handler = captureByUrl.get(url);
        if (!handler) throw new Error('capture_missing');
        return await handler('full');
      }
    }
  });

  server = await startHttpApi({
    providerTabOperations,
    port: 0,
    token: 'secret',
    tabs,
    vendors: VENDORS,
    defaultTabId: 'tab-chatgpt',
    serverId: 'sid-multi',
    stateDir,
    ...(withTranscriptSync ? { transcriptSync: { list: async () => await transcriptStore.list() } } : {}),
    transcriptQuery,
    localArtifactIndex,
    getSettings: async () => ({
      maxInflightQueries,
      maxQueriesPerMinute: 120,
      minTabGapMs: 0,
      minGlobalGapMs: 0,
      showTabsByDefault: false,
      defaultProjectUrl: 'https://chatgpt.com/g/g-p-0123456789abcdef0123456789abcdef/project'
    }),
    getStatus: async ({ tabId }) => ({ ok: true, tabId, blocked: false, promptVisible: true, tabs: tabRows })
  });
  return { stateDir, port: server.address().port, server, transcriptStore, localArtifactIndex };
}

function stubController(vendorId, overrides = {}) {
  const calls = { options: [], query: [], send: [], readConversation: [], download: [] };
  const baseUrl = VENDORS.find((v) => v.id === vendorId).url;
  const currentUrl = async () => (
    typeof overrides.getUrl === 'function'
      ? await overrides.getUrl()
      : (overrides.url || baseUrl)
  );
  return {
    calls,
    runExclusive: async (fn) => await fn(),
    navigate: async () => {},
    getUrl: currentUrl,
    prepareChatEntry: async () => ({ url: await currentUrl() }),
    listProviderOptions: async (opts) => {
      calls.options.push(opts);
      return {
        vendorId,
        url: overrides.url || baseUrl,
        discoveredAt: new Date().toISOString(),
        current: { model: `${vendorId}-default`, effort: null, surface: 'chat', fast: null },
        models: [{ id: `${vendorId}-pro`, label: `${vendorId} Pro`, selected: false, disabled: false }],
        efforts: [],
        surfaces: [{ id: 'chat', label: 'Chat', selected: true, disabled: false }],
        tools: []
      };
    },
    query: async (args) => {
      calls.query.push(args);
      if (overrides.query) return await overrides.query(args);
      return {
        text: `${vendorId} reply`,
        meta: {
          vendorId,
          conversationUrl: args.chatUrl || overrides.url || baseUrl,
          completionEvidence: { source: 'assistant-node', observedAt: Date.now() },
          plainText: `${vendorId} reply`,
          sources: [],
          pickerVerification: {
            model: { requested: args.modelIntent ?? null, confirmedBeforeSend: args.modelIntent ?? null, observedAfterAnswer: args.modelIntent ?? null, status: 'verified', source: 'stub' }
          }
        }
      };
    },
    send: async (args) => {
      calls.send.push(args);
      return { ok: true, sent: true, vendorId, conversationUrl: args.chatUrl || overrides.url || baseUrl };
    },
    readConversationText: async (args) => {
      calls.readConversation.push(args);
      return {
        text: `User:\nhi\n\nAssistant:\n${vendorId} reply`,
        transcriptText: `User:\nhi\n\nAssistant:\n${vendorId} reply`,
        truncated: false,
        totalChars: 24,
        turnCount: 2,
        complete: true
      };
    },
    downloadConversationArtifacts: async (args) => {
      calls.download.push(args);
      if (overrides.download) return await overrides.download(args);
      return [];
    }
  };
}

test('run replies stay in the saved Gemini account slot and Kimi origin on retry', async t => {
  const cases = [
    ['gemini', 'gem-main', 'https://gemini.google.com/u/1/app/0123456789abcdef',
      'https://gemini.google.com/app/0123456789abcdef', 'profile-main:acct-1'],
    ['kimi', 'kimi-main', 'https://www.kimi.com/chat/d5119f544a4282b90a070001',
      'https://www.kimi.ai/chat/d5119f544a4282b90a070001', 'profile-main:kimi-com']
  ];
  for (const [vendor, key, target, wrong, scope] of cases) await t.test(vendor, async t => {
    let current = target;
    const server = stubController(vendor, { getUrl: async () => current });
    const { port } = await startMultiProviderServer(t, { controllersByVendor: { [vendor]: server } });
    const query = (body, pth = '/query/compose') => httpJson({ port, pth, body });
    const initial = await query({ key, chatUrl: target, prompt: 'Start' }, '/query');
    assert.equal(initial.status, 200);
    const reply = { replyToRunId: initial.data.runId, prompt: 'Follow up', effort: 0, fast: false };
    current = wrong;
    const failed = await query(reply);
    assert.equal(failed.status, 409);
    assert.equal(failed.data.failure.submission, 'not-submitted');
    assert.equal(server.calls.query.length, 1);
    current = target;
    const retried = await query({ runId: failed.data.runId }, '/runs/retry');
    assert.equal(retried.status, 200, vendor);
    const done = await query(reply);
    assert.equal(done.status, 200);
    assert.equal(server.calls.query.length, 3);
    for (const call of server.calls.query.slice(1)) {
      assert.equal(call.chatUrl, target);
      assert.equal(call.expectedConversationUrl, target);
      assert.equal(call.expectedProfileScopeId, scope);
      assert.equal(call.prompt, 'Follow up');
      assert.equal(call.effort, 0);
      assert.equal(call.fast, false);
    }
  });
});

test('http-multi-provider: /provider-options, multi-axis /query, /send, and /read-conversation route cleanly across ChatGPT, Gemini, and Kimi', async (t) => {
  const chatgpt = stubController('chatgpt', { url: 'https://chatgpt.com/c/11111111-2222-4333-8444-555555555555' });
  const gemini = stubController('gemini', { url: 'https://gemini.google.com/u/1/app/0123456789abcdef' });
  const kimi = stubController('kimi', { url: 'https://www.kimi.com/chat/d5119f544a4282b90a070001' });

  const { port } = await startMultiProviderServer(t, {
    controllersByVendor: { chatgpt, gemini, kimi }
  });

  // 1. /provider-options for all 3 providers
  for (const vendorId of ['chatgpt', 'gemini', 'kimi']) {
    const res = await httpJson({ port, pth: '/provider-options', body: { vendorId } });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(res.data.vendorId, vendorId);
    assert.equal(res.data.models[0].id, `${vendorId}-pro`);
  }

  // 2. Gemini continuation query forwards chatUrl, modelIntent, effort: 0, fast: false
  const gemChatUrl = 'https://gemini.google.com/u/1/app/0123456789abcdef';
  const gemQuery = await httpJson({
    port,
    pth: '/query',
    body: {
      vendorId: 'gemini',
      key: 'gem-main',
      chatUrl: gemChatUrl,
      prompt: 'continue gemini',
      modelIntent: 'Deeper analysis',
      effort: 0,
      fast: false
    }
  });
  assert.equal(gemQuery.status, 200, JSON.stringify(gemQuery.data));
  assert.equal(gemini.calls.query.length, 1);
  assert.equal(gemini.calls.query[0].chatUrl, gemChatUrl);
  assert.equal(gemini.calls.query[0].modelIntent, 'Deeper analysis');
  assert.strictEqual(gemini.calls.query[0].effort, 0);
  assert.strictEqual(gemini.calls.query[0].fast, false);

  // 2b. Explicit ChatGPT effort/surface query opts out of legacy default extended-pro modeIntent
  const chatExplicit = await httpJson({
    port,
    pth: '/query',
    body: {
      vendorId: 'chatgpt',
      key: 'chat-explicit',
      chatUrl: 'https://chatgpt.com/c/11111111-2222-4333-8444-555555555555',
      prompt: 'instant check',
      surface: 'chat',
      effort: 0
    }
  });
  assert.equal(chatExplicit.status, 200, JSON.stringify(chatExplicit.data));
  assert.strictEqual(chatgpt.calls.query[0].modeIntent, null);
  assert.strictEqual(chatgpt.calls.query[0].effort, 0);
  assert.equal(chatgpt.calls.query[0].surface, 'chat');

  // 3. Cross-provider URL is rejected on /query and /send
  const crossQuery = await httpJson({
    port,
    pth: '/query',
    body: {
      vendorId: 'gemini',
      key: 'gem-main',
      chatUrl: 'https://www.kimi.ai/chat/d5119f544a4282b90a070001',
      prompt: 'wrong provider'
    }
  });
  assert.equal(crossQuery.status, 400);
  assert.equal(crossQuery.data.error, 'invalid_provider_url');

  const crossSend = await httpJson({
    port,
    pth: '/send',
    body: {
      vendorId: 'kimi',
      key: 'kimi-main',
      chatUrl: gemChatUrl,
      text: 'wrong provider'
    }
  });
  assert.equal(crossSend.status, 400);
  assert.equal(crossSend.data.error, 'invalid_vendor');

  // 4. Kimi /send continuation and /read-conversation work
  const kimiChatUrl = 'https://www.kimi.com/chat/d5119f544a4282b90a070001';
  const kimiSend = await httpJson({
    port,
    pth: '/send',
    body: { vendorId: 'kimi', key: 'kimi-main', chatUrl: kimiChatUrl, text: 'follow up on kimi.com' }
  });
  assert.equal(kimiSend.status, 200, JSON.stringify(kimiSend.data));
  assert.equal(kimi.calls.send[0].chatUrl, kimiChatUrl);

  const kimiRead = await httpJson({
    port,
    pth: '/read-conversation',
    body: { vendorId: 'kimi', key: 'kimi-main', chatUrl: kimiChatUrl }
  });
  assert.equal(kimiRead.status, 200, JSON.stringify(kimiRead.data));
  assert.equal(kimiRead.data.turnCount, 2);
  assert.ok(kimiRead.data.transcriptPath);
});

test('http-multi-provider: Gemini /u/0 vs /u/1 and Kimi kimi.ai vs kimi.com isolate transcripts, and ca2_ downloads update localArtifactIndex without mutating snapshotHash', async (t) => {
  const gemU0 = 'https://gemini.google.com/u/0/app/aaaaaaaaaaaaaaaa';
  const gemU1 = 'https://gemini.google.com/u/1/app/aaaaaaaaaaaaaaaa';
  const kimiAi = 'https://www.kimi.ai/chat/d5119f544a4282b90a070099';
  const kimiCom = 'https://www.kimi.com/chat/d5119f544a4282b90a070099';

  const gemU1Identity = identityFromOwnedLocation('profile-main', locationFromConversationUrl(gemU1, { provider: 'gemini' }));
  const imgName = 'gemini-generated.png';
  const assetFingerprint = computeAssetFingerprint({ name: imgName, mime: 'image/png', width: 256, height: 256 });
  const imgFileKey = createConversationFileKeyV2({
    identity: gemU1Identity,
    turnId: 'provider:gem-ex1-a',
    ownership: 'assistant-artifact',
    kind: 'image',
    occurrenceWithinMessage: 0,
    assetFingerprint
  });
  const imgDescriptor = createTurnFileDescriptor({
    identity: gemU1Identity,
    turnId: 'provider:gem-ex1-a',
    ownership: 'assistant-artifact',
    kind: 'image',
    name: imgName,
    mime: 'image/png',
    width: 256,
    height: 256,
    occurrenceWithinMessage: 0,
    provenance: 'dom',
    downloadStatus: 'downloadable'
  });

  const makeCapture = (url, label, artifacts = []) => async () => ({
    captureSource: 'dom',
    conversationUrl: url,
    completeness: {
      topBoundaryVerified: true,
      bottomBoundaryVerified: true,
      branchVerified: true,
      continuityVerified: true,
      byteBudgetExceeded: false,
      paginationMetadataValid: true
    },
    hasEarlier: false,
    hasLater: false,
    turns: [
      {
        turnId: 'provider:gem-ex1-u',
        ordinal: 0,
        windowOrdinal: 0,
        role: 'user',
        text: `Prompt in ${label}`,
        providerMessageId: 'gem-ex1-u',
        attachments: [],
        artifacts: [],
        filesState: 'verified_empty'
      },
      {
        turnId: 'provider:gem-ex1-a',
        ordinal: 1,
        windowOrdinal: 1,
        role: 'assistant',
        text: `Answer in ${label}`,
        providerMessageId: 'gem-ex1-a',
        attachments: [],
        artifacts,
        filesState: artifacts.length ? 'observed' : 'verified_empty'
      }
    ]
  });

  const captureByUrl = new Map([
    [gemU0, makeCapture(gemU0, 'gemini-u0')],
    [gemU1, makeCapture(gemU1, 'gemini-u1', [imgDescriptor])],
    [kimiAi, makeCapture(kimiAi, 'kimi-ai')],
    [kimiCom, makeCapture(kimiCom, 'kimi-com')]
  ]);

  const gemini = stubController('gemini', {
    url: gemU1,
    download: async ({ artifactKeys, outDir }) => {
      const savedPath = path.join(outDir, imgName);
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
      await fs.writeFile(savedPath, pngBytes);
      return artifactKeys.map((key) => ({
        status: 'downloaded',
        artifactKey: key,
        filePath: savedPath,
        originalName: imgName,
        mime: 'image/png',
        bytes: pngBytes.length,
        sha256: crypto.createHash('sha256').update(pngBytes).digest('hex'),
        provenance: {
          schemaVersion: 2,
          artifactKey: key,
          conversationUrl: gemU1,
          ...gemU1Identity,
          turnId: 'provider:gem-ex1-a',
          providerMessageId: 'gem-ex1-a',
          providerTurnIndex: 1,
          exchangeId: 'gem-ex1',
          occurrenceWithinMessage: 0,
          assetFingerprint,
          name: imgName,
          kind: 'image'
        }
      }));
    }
  });

  const { port, transcriptStore, localArtifactIndex } = await startMultiProviderServer(t, {
    controllersByVendor: {
      chatgpt: stubController('chatgpt'),
      gemini,
      kimi: stubController('kimi', { url: kimiCom })
    },
    captureByUrl
  });

  // Track gemU1 in the durable transcript store so full captures persist snapshots.
  await transcriptStore.register({
    label: 'Gemini Account 1 Tracked',
    tags: [],
    key: 'gem-main',
    identity: gemU1Identity,
    target: { kind: 'owned-conversation', location: locationFromConversationUrl(gemU1, { provider: 'gemini' }) }
  });

  // Query all 4 scoped conversations and confirm distinct identityKey and isolated content.
  const qU0 = await httpJson({ port, pth: '/transcripts/query', body: { chatUrl: gemU0, refresh: 'full' } });
  const qU1Before = await httpJson({ port, pth: '/transcripts/query', body: { chatUrl: gemU1, refresh: 'full' } });
  const qAi = await httpJson({ port, pth: '/transcripts/query', body: { chatUrl: kimiAi, refresh: 'full' } });
  const qCom = await httpJson({ port, pth: '/transcripts/query', body: { chatUrl: kimiCom, refresh: 'full' } });

  assert.equal(qU0.status, 200);
  assert.equal(qU1Before.status, 200);
  assert.equal(qAi.status, 200);
  assert.equal(qCom.status, 200);
  assert.notEqual(qU0.data.identityKey, qU1Before.data.identityKey);
  assert.notEqual(qAi.data.identityKey, qCom.data.identityKey);
  assert.equal(qU0.data.turns[1].text, 'Answer in gemini-u0');
  assert.equal(qU1Before.data.turns[1].text, 'Answer in gemini-u1');
  assert.equal(qAi.data.turns[1].text, 'Answer in kimi-ai');
  assert.equal(qCom.data.turns[1].text, 'Answer in kimi-com');

  const snapshotHashBefore = qU1Before.data.snapshotHash;
  assert.ok(snapshotHashBefore);
  assert.equal(qU1Before.data.turns[1].artifacts[0].fileKey, imgFileKey);
  assert.equal(qU1Before.data.turns[1].artifacts[0].localDownload, undefined);

  // Download ca2_ Gemini image over HTTP; verify v2 provenance succeeds and updates localArtifactIndex.
  const dl = await httpJson({
    port,
    pth: '/conversation-artifacts/download',
    body: { vendorId: 'gemini', key: 'gem-main', chatUrl: gemU1, artifactKeys: [imgFileKey] }
  });
  assert.equal(dl.status, 200, JSON.stringify(dl.data));
  assert.equal(dl.data.savedCount, 1);
  assert.equal(dl.data.outcomes[0].status, 'saved');
  assert.equal(dl.data.outcomes[0].artifact.kind, 'image');
  assert.equal(dl.data.outcomes[0].provenance.schemaVersion, 2);

  const indexed = await localArtifactIndex.lookupByFileKey(imgFileKey);
  assert.ok(indexed);
  assert.equal(indexed.identityKey, formatConversationIdentity(gemU1Identity));

  // Subsequent cache-only query joins localArtifact WITHOUT changing snapshotHash!
  const qU1After = await httpJson({
    port,
    pth: '/transcripts/query',
    body: { chatUrl: gemU1, refresh: 'never' }
  });
  assert.equal(qU1After.status, 200);
  assert.equal(qU1After.data.snapshotHash, snapshotHashBefore);
  assert.equal(qU1After.data.turns[1].artifacts[0].localDownload?.path, dl.data.outcomes[0].artifact.path);
});

test('http-multi-provider: picker, provider, and internal errors sanitize secrets and drop sensitive fields across HTTP responses', async (t) => {
  let mode = 'picker';
  const chatgpt = stubController('chatgpt', {
    url: 'https://chatgpt.com/c/11111111-2222-4333-8444-555555555555',
    query: async () => {
      if (mode === 'picker') {
        throw pickerError('model_intent_unsupported', {
          vendorId: 'chatgpt',
          axis: 'model',
          requested: 'GPT-99',
          candidates: [{ label: 'GPT-6.3 Astra' }],
          availableOptions: {
            models: [{ label: 'GPT-6.3 Astra', signedUrl: 'https://files.oaiusercontent.com/bad?sig=secret111' }]
          },
          signedUrl: 'https://files.oaiusercontent.com/file?sig=secret111',
          cookie: '__Secure-1PSID=secretcookie123456',
          authorization: 'Bearer secret_picker_token_123456'
        });
      }
      if (mode === 'provider') {
        const err = new Error('mode_intent_unavailable');
        err.data = {
          vendorId: 'chatgpt',
          modeIntent: 'extended-pro',
          reason: 'menu_failed https://files.oaiusercontent.com/x?sig=secret222',
          notice: 'Authorization: Bearer secret_provider_token_123456',
          signedUrl: 'https://files.oaiusercontent.com/file?sig=secret222',
          cookie: '__Secure-next-auth.session-token=secretcookie222',
          authorization: 'Bearer secret_provider_token_123456',
          rawHtml: '<div>leaked</div>'
        };
        throw err;
      }
      const err = new Error('upstream boom Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
      err.data = {
        reason: 'upstream_failure',
        signedUrl: 'https://files.oaiusercontent.com/file?sig=secret333',
        cookie: '__Secure-1PSID=secretcookie333'
      };
      throw err;
    }
  });

  const { port } = await startMultiProviderServer(t, {
    controllersByVendor: {
      chatgpt,
      gemini: stubController('gemini'),
      kimi: stubController('kimi')
    }
  });

  // 1. Picker refusal preserves HTTP 400 and allowlisted metadata while stripping secrets.
  const testChatUrl = 'https://chatgpt.com/c/11111111-2222-4333-8444-555555555555';
  mode = 'picker';
  const pickerRes = await httpJson({
    port,
    pth: '/query',
    body: { vendorId: 'chatgpt', key: 'default', chatUrl: testChatUrl, prompt: 'test picker error', modelIntent: 'GPT-99' }
  });
  assert.equal(pickerRes.status, 400);
  assert.equal(pickerRes.data.error, 'model_intent_unsupported');
  assert.equal(detectForbiddenSecret(JSON.stringify(pickerRes.data)).forbidden, false);
  assert.equal(pickerRes.data.data.candidates[0].label, 'GPT-6.3 Astra');
  assert.equal(pickerRes.data.data.availableOptions.models[0].label, 'GPT-6.3 Astra');
  assert.equal(pickerRes.data.data.availableOptions.models[0].signedUrl, undefined);
  assert.equal(pickerRes.data.data.signedUrl, undefined);
  assert.equal(pickerRes.data.data.cookie, undefined);
  assert.equal(pickerRes.data.data.authorization, undefined);

  // 2. Provider refusal preserves HTTP 409 and safe fields while stripping secrets and rawHtml.
  mode = 'provider';
  const providerRes = await httpJson({
    port,
    pth: '/query',
    body: { vendorId: 'chatgpt', key: 'default', chatUrl: testChatUrl, prompt: 'test provider error' }
  });
  assert.equal(providerRes.status, 409);
  assert.equal(providerRes.data.error, 'mode_intent_unavailable');
  assert.equal(detectForbiddenSecret(JSON.stringify(providerRes.data)).forbidden, false);
  assert.equal(providerRes.data.data.vendorId, 'chatgpt');
  assert.equal(providerRes.data.data.signedUrl, undefined);
  assert.equal(providerRes.data.data.cookie, undefined);
  assert.equal(providerRes.data.data.authorization, undefined);
  assert.equal(providerRes.data.data.rawHtml, undefined);
  assert.doesNotMatch(JSON.stringify(providerRes.data), /secret222|secret_provider_token_123456|secretcookie222/);

  // 3. Unmapped internal error preserves HTTP 500 and redacts message secrets.
  mode = 'internal';
  const internalRes = await httpJson({
    port,
    pth: '/query',
    body: { vendorId: 'chatgpt', key: 'default', chatUrl: testChatUrl, prompt: 'test internal error' }
  });
  assert.equal(internalRes.status, 500);
  assert.equal(internalRes.data.error, 'internal_error');
  assert.equal(detectForbiddenSecret(JSON.stringify(internalRes.data)).forbidden, false);
  assert.doesNotMatch(JSON.stringify(internalRes.data), /eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9|secret333|secretcookie333/);
});

test('http-multi-provider: projects.json retains Gemini and Kimi entries across ChatGPT writes and chatUrl-only /query and /send infer vendor', async (t) => {
  const chatUrl = 'https://chatgpt.com/c/11111111-2222-4333-8444-555555555555';
  const gemUrl = 'https://gemini.google.com/u/1/app/0123456789abcdef';
  const kimiUrl = 'https://www.kimi.com/chat/d5119f544a4282b90a070001';

  const chatgpt = stubController('chatgpt', { url: chatUrl });
  const gemini = stubController('gemini', { url: gemUrl });
  const kimi = stubController('kimi', { url: kimiUrl });

  const { stateDir, port } = await startMultiProviderServer(t, {
    controllersByVendor: { chatgpt, gemini, kimi }
  });

  // Persist Gemini /u/1 and Kimi .com keys, then write a ChatGPT key afterwards.
  const gemRes = await httpJson({
    port,
    pth: '/query',
    body: { vendorId: 'gemini', key: 'gem-main', chatUrl: gemUrl, prompt: 'persist gemini' }
  });
  assert.equal(gemRes.status, 200, JSON.stringify(gemRes.data));

  const kimiRes = await httpJson({
    port,
    pth: '/query',
    body: { vendorId: 'kimi', key: 'kimi-main', chatUrl: kimiUrl, prompt: 'persist kimi' }
  });
  assert.equal(kimiRes.status, 200, JSON.stringify(kimiRes.data));

  const chatRes = await httpJson({
    port,
    pth: '/query',
    body: { vendorId: 'chatgpt', key: 'default', chatUrl, prompt: 'persist chatgpt' }
  });
  assert.equal(chatRes.status, 200, JSON.stringify(chatRes.data));

  const persisted = await readProjects(stateDir);
  assert.equal(persisted['gem-main']?.vendorId, 'gemini');
  assert.equal(persisted['gem-main']?.location?.accountIndex, 1);
  assert.equal(persisted['gem-main']?.conversationUrl, gemUrl);
  assert.equal(persisted['kimi-main']?.vendorId, 'kimi');
  assert.equal(persisted['kimi-main']?.location?.origin, 'https://www.kimi.com');
  assert.equal(persisted['kimi-main']?.conversationUrl, kimiUrl);
  assert.equal(persisted.default?.conversationUrl, chatUrl);

  // chatUrl-only /query and /send without key, tabId, or vendorId infer provider cleanly.
  const inferredGemQuery = await httpJson({
    port,
    pth: '/query',
    body: { chatUrl: gemUrl, prompt: 'chatUrl only gemini query' }
  });
  assert.equal(inferredGemQuery.status, 200, JSON.stringify(inferredGemQuery.data));
  assert.equal(gemini.calls.query.length, 2);
  assert.equal(gemini.calls.query[1].chatUrl, gemUrl);

  const inferredKimiSend = await httpJson({
    port,
    pth: '/send',
    body: { chatUrl: kimiUrl, text: 'chatUrl only kimi send' }
  });
  assert.equal(inferredKimiSend.status, 200, JSON.stringify(inferredKimiSend.data));
  assert.equal(kimi.calls.send.length, 1);
  assert.equal(kimi.calls.send[0].chatUrl, kimiUrl);
});

test('http-multi-provider: liveSourceId continuation works for Gemini and Kimi and redirects across slot or origin fail closed', async (t) => {
  const gemU1 = 'https://gemini.google.com/u/1/app/abcdef0123456789';
  const gemU0 = 'https://gemini.google.com/u/0/app/abcdef0123456789';
  const kimiCom = 'https://www.kimi.com/chat/d5119f544a4282b90a070042';
  const kimiAi = 'https://www.kimi.ai/chat/d5119f544a4282b90a070042';

  let servedGemUrl = gemU1;
  let servedKimiUrl = kimiCom;
  const gemini = stubController('gemini', { getUrl: () => servedGemUrl });
  const kimi = stubController('kimi', { getUrl: () => servedKimiUrl });
  const chatgpt = stubController('chatgpt');

  const { port, transcriptStore } = await startMultiProviderServer(t, {
    controllersByVendor: { chatgpt, gemini, kimi },
    withTranscriptSync: true
  });

  const gemLoc = locationFromConversationUrl(gemU1, { provider: 'gemini' });
  const kimiLoc = locationFromConversationUrl(kimiCom, { provider: 'kimi' });
  const gemSource = await transcriptStore.register({
    label: 'Gemini Bound',
    tags: [],
    key: 'gem-main',
    identity: identityFromOwnedLocation('profile-main', gemLoc),
    target: { kind: 'owned-conversation', location: gemLoc }
  });
  const kimiSource = await transcriptStore.register({
    label: 'Kimi Bound',
    tags: [],
    key: 'kimi-main',
    identity: identityFromOwnedLocation('profile-main', kimiLoc),
    target: { kind: 'owned-conversation', location: kimiLoc }
  });

  const gemCont = await httpJson({
    port,
    pth: '/query',
    body: { liveSourceId: gemSource.id, key: 'gem-main', chatUrl: gemU1, prompt: 'continue gemini' }
  });
  assert.equal(gemCont.status, 200, JSON.stringify(gemCont.data));
  assert.equal(gemini.calls.query.length, 1);

  const kimiCont = await httpJson({
    port,
    pth: '/query',
    body: { liveSourceId: kimiSource.id, key: 'kimi-main', chatUrl: kimiCom, prompt: 'continue kimi' }
  });
  assert.equal(kimiCont.status, 200, JSON.stringify(kimiCont.data));
  assert.equal(kimi.calls.query.length, 1);

  // Gemini /u/1 -> /u/0 redirect fails closed across /read-conversation, /runs/open, and liveSourceId continuation.
  servedGemUrl = gemU0;
  const gemReadRedirect = await httpJson({
    port,
    pth: '/read-conversation',
    body: { vendorId: 'gemini', key: 'gem-main', chatUrl: gemU1 }
  });
  assert.equal(gemReadRedirect.status, 409);
  assert.equal(gemReadRedirect.data.error, 'read_location_mismatch');

  const gemOpenRedirect = await httpJson({
    port,
    pth: '/runs/open',
    body: { runId: gemCont.data.runId }
  });
  assert.equal(gemOpenRedirect.status, 409);
  assert.equal(gemOpenRedirect.data.error, 'run_location_mismatch');

  const gemContRedirect = await httpJson({
    port,
    pth: '/query',
    body: { liveSourceId: gemSource.id, key: 'gem-main', chatUrl: gemU1, prompt: 'redirected gemini' }
  });
  assert.equal(gemContRedirect.status, 409);
  assert.equal(gemContRedirect.data.error, 'conversation-not-live-bound');

  // Kimi .com -> .ai redirect fails closed across /read-conversation and /runs/open.
  servedKimiUrl = kimiAi;
  const kimiReadRedirect = await httpJson({
    port,
    pth: '/read-conversation',
    body: { vendorId: 'kimi', key: 'kimi-main', chatUrl: kimiCom }
  });
  assert.equal(kimiReadRedirect.status, 409);
  assert.equal(kimiReadRedirect.data.error, 'read_location_mismatch');

  const kimiOpenRedirect = await httpJson({
    port,
    pth: '/runs/open',
    body: { runId: kimiCont.data.runId }
  });
  assert.equal(kimiOpenRedirect.status, 409);
  assert.equal(kimiOpenRedirect.data.error, 'run_location_mismatch');
});

test('http-multi-provider: failed localArtifactIndex write rolls back cleanly without orphaned artifact-store records', async (t) => {
  const gemU1 = 'https://gemini.google.com/u/1/app/bbbbbbbbbbbbbbbb';
  const gemU1Identity = identityFromOwnedLocation('profile-main', locationFromConversationUrl(gemU1, { provider: 'gemini' }));
  const imgName = 'atomic-check.png';
  const assetFingerprint = computeAssetFingerprint({ name: imgName, mime: 'image/png', width: 128, height: 128 });
  const imgFileKey = createConversationFileKeyV2({
    identity: gemU1Identity,
    turnId: 'provider:gem-atomic-a',
    ownership: 'assistant-artifact',
    kind: 'image',
    occurrenceWithinMessage: 0,
    assetFingerprint
  });

  let downloadedFilePath = null;
  const gemini = stubController('gemini', {
    url: gemU1,
    download: async ({ artifactKeys, outDir }) => {
      downloadedFilePath = path.join(outDir, imgName);
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
      await fs.writeFile(downloadedFilePath, pngBytes);
      return artifactKeys.map((key) => ({
        status: 'downloaded',
        artifactKey: key,
        filePath: downloadedFilePath,
        originalName: imgName,
        mime: 'image/png',
        bytes: pngBytes.length,
        sha256: crypto.createHash('sha256').update(pngBytes).digest('hex'),
        provenance: {
          schemaVersion: 2,
          artifactKey: key,
          conversationUrl: gemU1,
          ...gemU1Identity,
          turnId: 'provider:gem-atomic-a',
          providerMessageId: 'gem-atomic-a',
          providerTurnIndex: 1,
          exchangeId: 'gem-atomic',
          occurrenceWithinMessage: 0,
          assetFingerprint,
          name: imgName,
          kind: 'image'
        }
      }));
    }
  });

  const { stateDir, port, localArtifactIndex } = await startMultiProviderServer(t, {
    controllersByVendor: {
      chatgpt: stubController('chatgpt'),
      gemini,
      kimi: stubController('kimi')
    }
  });

  // Corrupt the local artifact index file so localArtifactIndex.recordDownloads fails before registerArtifact runs.
  await fs.mkdir(path.dirname(localArtifactIndex.indexPath), { recursive: true });
  await fs.writeFile(localArtifactIndex.indexPath, '{not-valid-json', 'utf8');

  const dl = await httpJson({
    port,
    pth: '/conversation-artifacts/download',
    body: { vendorId: 'gemini', key: 'gem-main', chatUrl: gemU1, artifactKeys: [imgFileKey] }
  });
  assert.equal(dl.status, 200, JSON.stringify(dl.data));
  assert.equal(dl.data.savedCount, 0);
  assert.equal(dl.data.outcomes[0].status, 'download_failed');
  assert.ok(downloadedFilePath);
  await assert.rejects(() => fs.stat(downloadedFilePath), { code: 'ENOENT' });

  const artifactIndexText = await fs.readFile(path.join(stateDir, 'artifacts', 'index.jsonl'), 'utf8').catch(() => '');
  assert.equal(artifactIndexText.trim(), '', 'failed index write must not leave orphaned records in artifacts/index.jsonl');
});

test('http-multi-provider: POST /query/stop cancels queued runs with runId and activeQuery, and 429 provider_slot omits legacyReason', async (t) => {
  let enteredFirst;
  let releaseFirst;
  const firstRunning = new Promise((resolve) => { enteredFirst = resolve; });
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  t.after(() => releaseFirst?.());

  const chatgpt = stubController('chatgpt', {
    url: 'https://chatgpt.com/c/11111111-2222-4333-8444-555555555555',
    query: async () => {
      enteredFirst();
      await firstGate;
      return {
        text: 'done',
        meta: {
          vendorId: 'chatgpt',
          conversationUrl: 'https://chatgpt.com/c/11111111-2222-4333-8444-555555555555',
          completionEvidence: { source: 'assistant-node', observedAt: Date.now() },
          plainText: 'done',
          sources: []
        }
      };
    }
  });
  const gemini = stubController('gemini', { url: 'https://gemini.google.com/u/1/app/1111222233334444' });

  const { port } = await startMultiProviderServer(t, {
    controllersByVendor: {
      chatgpt,
      gemini,
      kimi: stubController('kimi')
    },
    maxInflightQueries: 1
  });

  // Occupy the single provider slot with an async ChatGPT query.
  const first = await httpJson({
    port,
    pth: '/query',
    body: {
      vendorId: 'chatgpt',
      key: 'default',
      chatUrl: 'https://chatgpt.com/c/11111111-2222-4333-8444-555555555555',
      prompt: 'hold slot',
      fireAndForget: true
    }
  });
  assert.equal(first.status, 202);
  await firstRunning;

  // Blocking query while slot is full returns 429 provider_slot without legacyReason.
  const rateLimited = await httpJson({
    port,
    pth: '/query',
    body: {
      vendorId: 'gemini',
      key: 'gem-main',
      chatUrl: 'https://gemini.google.com/u/1/app/1111222233334444',
      prompt: 'should be rate limited'
    }
  });
  assert.equal(rateLimited.status, 429);
  assert.equal(rateLimited.data.error, 'rate_limited');
  assert.equal(rateLimited.data.reason, 'provider_slot');
  assert.equal(Object.hasOwn(rateLimited.data, 'legacyReason'), false);

  // Queue an async Gemini query behind the slot, then cancel it via POST /query/stop.
  const queued = await httpJson({
    port,
    pth: '/query',
    body: {
      vendorId: 'gemini',
      key: 'gem-main',
      chatUrl: 'https://gemini.google.com/u/1/app/1111222233334444',
      prompt: 'queued gemini query',
      fireAndForget: true
    }
  });
  assert.equal(queued.status, 202);
  const queuedRunId = queued.data.runId;

  const stopRes = await httpJson({
    port,
    pth: '/query/stop',
    body: { runId: queuedRunId }
  });
  assert.equal(stopRes.status, 200, JSON.stringify(stopRes.data));
  assert.equal(stopRes.data.ok, true);
  assert.equal(stopRes.data.runId, queuedRunId);
  assert.equal(stopRes.data.tabId, 'tab-gemini');
  assert.equal(stopRes.data.requested, true);
  assert.equal(stopRes.data.clicked, false);
  assert.equal(stopRes.data.activeQuery?.id, queuedRunId);

  releaseFirst();
  let afterRevision = 0;
  let firstDone = null;
  for (let i = 0; i < 40; i += 1) {
    firstDone = await httpJson({
      port,
      pth: '/runs/wait',
      body: { runId: first.data.runId, afterRevision, waitTimeoutMs: 5000 }
    });
    if (firstDone.status === 200) break;
    assert.equal(firstDone.status, 202);
    afterRevision = firstDone.data?.run?.revision ?? afterRevision + 1;
  }
  assert.equal(firstDone?.status, 200, JSON.stringify(firstDone?.data));
});

test('http-multi-provider: single picker ingress handles nested pickerIntent, rejects opt-out conflicts, replays on retry, and serializes /provider-options', async (t) => {
  const events = [];
  let releaseHold;
  let holdEntered;
  const holdReady = new Promise((resolve) => { holdEntered = resolve; });
  const holdGate = new Promise((resolve) => { releaseHold = resolve; });
  t.after(() => releaseHold?.());

  let tail = Promise.resolve();
  const chatgpt = stubController('chatgpt', {
    url: 'https://chatgpt.com/c/12345678-1234-4321-8123-1234567890ab',
    query: async (opts) => {
      events.push(`query:${opts.pickerIntent?.model || opts.modelIntent || ''}:${opts.pickerIntent?.effort ?? opts.effort ?? ''}:${opts.pickerIntent?.fast ?? opts.fast ?? ''}`);
      await opts.onProgress?.({
        phase: 'picker_confirmed',
        pickerConfirmation: {
          confirmed: true,
          model: opts.modelIntent || 'GPT-6.3 Astra',
          effort: 'Medium',
          sliderIndex: 4,
          surface: 'work',
          fast: false
        }
      });
      return {
        text: 'nested picker answer',
        meta: {
          vendorId: 'chatgpt',
          conversationUrl: 'https://chatgpt.com/c/12345678-1234-4321-8123-1234567890ab',
          completionEvidence: { source: 'assistant-node', observedAt: Date.now() },
          plainText: 'nested picker answer',
          sources: []
        }
      };
    }
  });
  chatgpt.runExclusive = async (fn) => {
    const next = tail.then(fn, fn);
    tail = next.catch(() => {});
    return await next;
  };
  const origListOptions = chatgpt.listProviderOptions;
  chatgpt.listProviderOptions = async (opts) => {
    events.push('options:start');
    const out = await origListOptions(opts);
    events.push('options:end');
    return out;
  };

  const { stateDir, port } = await startMultiProviderServer(t, {
    controllersByVendor: {
      chatgpt,
      gemini: stubController('gemini'),
      kimi: stubController('kimi')
    }
  });

  // 1. Contradictory opt-out aliases (`none`, `off`, `skip`) with explicit axes fail closed at HTTP ingress.
  for (const modeIntent of ['none', 'off', 'skip']) {
    const conflict = await httpJson({
      port,
      pth: '/query',
      body: { prompt: 'conflict check', modeIntent, effort: 0 }
    });
    assert.equal(conflict.status, 400, JSON.stringify(conflict.data));
    assert.equal(conflict.data.error, 'picker_intent_conflict');
  }
  assert.equal(chatgpt.calls.query.length, 0);

  // 2. Nested `pickerIntent` is parsed once, forwarded, persisted in logicalRequest, and replayed on retry.
  const nestedRes = await httpJson({
    port,
    pth: '/query',
    body: {
      prompt: 'nested picker prompt',
      chatUrl: 'https://chatgpt.com/c/12345678-1234-4321-8123-1234567890ab',
      pickerIntent: { model: 'GPT-6.3 Astra', effort: 4, fast: false }
    }
  });
  assert.equal(nestedRes.status, 200, JSON.stringify(nestedRes.data));
  const persisted = JSON.parse(await fs.readFile(path.join(stateDir, 'runs', `${nestedRes.data.runId}.json`), 'utf8'));
  assert.deepEqual(persisted.logicalRequest.pickerIntent, {
    model: 'GPT-6.3 Astra',
    effort: 4,
    surface: null,
    fast: false,
    optOut: false,
    legacyModeIntent: null
  });
  assert.equal(persisted.modeIntent, null);
  assert.equal(persisted.modelIntent, 'GPT-6.3 Astra');

  const retried = await httpJson({
    port,
    pth: '/runs/retry',
    body: { runId: nestedRes.data.runId }
  });
  assert.equal(retried.status, 200, JSON.stringify(retried.data));
  assert.equal(chatgpt.calls.query.length, 2);
  assert.deepEqual(chatgpt.calls.query[1].pickerIntent, {
    model: 'GPT-6.3 Astra',
    effort: 4,
    surface: null,
    fast: false,
    optOut: false,
    legacyModeIntent: null
  });
  assert.equal(chatgpt.calls.query[1].modeIntent, null);

  // 3. POST /provider-options serializes behind an active runExclusive lock on the controller.
  const exclusiveHold = chatgpt.runExclusive(async () => {
    events.push('hold:start');
    holdEntered();
    await holdGate;
    events.push('hold:end');
  });
  await holdReady;

  const optionsPromise = httpJson({
    port,
    pth: '/provider-options',
    body: { vendorId: 'chatgpt', key: 'default' }
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(events.includes('options:start'), false, '/provider-options must wait for active runExclusive lock');
  releaseHold();
  await exclusiveHold;
  const optionsRes = await optionsPromise;
  assert.equal(optionsRes.status, 200, JSON.stringify(optionsRes.data));
  assert.ok(events.indexOf('hold:end') < events.indexOf('options:start'));
});

test('http-multi-provider: chatUrl infers vendorId before resolveTab and rejects explicit conflicts without creating or navigating tabs', async (t) => {
  const gemUrl = 'https://gemini.google.com/u/1/app/0123456789abcdef';
  const kimiUrl = 'https://www.kimi.ai/chat/d5119f544a4282b90a070001';
  const sampleKey = `ca2_${'a'.repeat(64)}`;

  const navCalls = [];
  const ensureCalls = [];
  const wrapNav = (vendorId, ctrl) => ({
    ...ctrl,
    prepareChatEntry: async (args) => {
      navCalls.push({ vendorId, chatUrl: args?.chatUrl || null });
      return await ctrl.prepareChatEntry(args);
    },
    navigate: async (url) => {
      navCalls.push({ vendorId, chatUrl: url });
      return await ctrl.navigate(url);
    }
  });

  const chatgpt = wrapNav('chatgpt', stubController('chatgpt', { url: 'https://chatgpt.com/c/11111111-2222-4333-8444-555555555555' }));
  const gemini = wrapNav('gemini', stubController('gemini', { url: gemUrl }));
  const kimi = wrapNav('kimi', stubController('kimi', { url: kimiUrl }));

  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-multi-chaturl-'));
  let server = null;
  t.after(async () => {
    if (server) {
      if (server.listening) {
        const closed = new Promise((resolve) => server.close(resolve));
        server.closeAllConnections?.();
        await closed;
      } else {
        server.closeAllConnections?.();
      }
      await server.flushToolUsage?.();
    }
    await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const controllersByVendor = { chatgpt, gemini, kimi };
  const tabRows = [
    { id: 'tab-chatgpt', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT' },
    { id: 'tab-gemini', key: 'vendor:gemini', vendorId: 'gemini', vendorName: 'Gemini' },
    { id: 'tab-kimi', key: 'vendor:kimi', vendorId: 'kimi', vendorName: 'Kimi' }
  ];
  const tabs = {
    listTabs: () => tabRows,
    ensureTab: async (opts) => {
      ensureCalls.push(opts);
      const found = tabRows.find((r) => (opts?.key && r.key === opts.key) || (opts?.vendorId && r.vendorId === opts.vendorId));
      return found ? found.id : 'tab-chatgpt';
    },
    createTab: async (opts) => {
      ensureCalls.push({ create: true, ...opts });
      return 'tab-chatgpt';
    },
    closeTab: async () => true,
    getControllerById: (id) => {
      const row = tabRows.find((r) => r.id === id);
      return row ? controllersByVendor[row.vendorId] : null;
    }
  };

  server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    vendors: VENDORS,
    defaultTabId: 'tab-chatgpt',
    serverId: 'sid-chaturl-infer',
    stateDir,
    getStatus: async ({ tabId }) => ({ ok: true, tabId, blocked: false, promptVisible: true, tabs: tabRows })
  });
  const port = server.address().port;

  // 1. Gemini and Kimi chatUrl without explicit model/vendorId route to the matching provider across all 3 endpoints.
  for (const [vendorId, chatUrl, ctrl] of [['gemini', gemUrl, gemini], ['kimi', kimiUrl, kimi]]) {
    const optsRes = await httpJson({ port, pth: '/provider-options', body: { chatUrl } });
    assert.equal(optsRes.status, 200, JSON.stringify(optsRes.data));
    assert.equal(optsRes.data.vendorId, vendorId);
    assert.equal(ctrl.calls.options.length, 1);

    const readRes = await httpJson({ port, pth: '/read-conversation', body: { chatUrl } });
    assert.equal(readRes.status, 200, JSON.stringify(readRes.data));
    assert.equal(readRes.data.tabId, `tab-${vendorId}`);
    assert.equal(ctrl.calls.readConversation.length, 1);

    const dlRes = await httpJson({ port, pth: '/conversation-artifacts/download', body: { chatUrl, artifactKeys: [sampleKey] } });
    assert.equal(dlRes.status, 200, JSON.stringify(dlRes.data));
    assert.equal(dlRes.data.tabId, `tab-${vendorId}`);
    assert.equal(ctrl.calls.download.length, 1);
  }
  assert.equal(chatgpt.calls.options.length, 0);
  assert.equal(chatgpt.calls.readConversation.length, 0);
  assert.equal(chatgpt.calls.download.length, 0);

  // 2. Conflicting model, vendorId, or tabId fails closed with HTTP 400 BEFORE creating or navigating any tab.
  const navBefore = navCalls.length;
  const ensureBefore = ensureCalls.length;
  const conflictBodies = [
    { chatUrl: gemUrl, model: 'chatgpt' },
    { chatUrl: kimiUrl, model: 'gemini' },
    { chatUrl: gemUrl, vendorId: 'kimi' },
    { chatUrl: kimiUrl, tabId: 'tab-chatgpt' }
  ];
  for (const conflictBody of conflictBodies) {
    for (const [pth, extra] of [
      ['/provider-options', {}],
      ['/read-conversation', {}],
      ['/conversation-artifacts/download', { artifactKeys: [sampleKey] }]
    ]) {
      const res = await httpJson({ port, pth, body: { ...conflictBody, ...extra } });
      assert.equal(res.status, 400, `${pth} ${JSON.stringify(conflictBody)} => ${JSON.stringify(res.data)}`);
      assert.equal(res.data.error, 'invalid_provider_url');
    }
  }
  assert.equal(navCalls.length, navBefore, 'conflicting chatUrl must never navigate a tab');
  assert.equal(ensureCalls.length, ensureBefore, 'conflicting chatUrl must never create or ensure a tab');
});

test('http-multi-provider: a matching vendor cannot hide a conflicting model, tab or key', async (t) => {
  const chatUrl = 'https://gemini.google.com/u/1/app/0123456789abcdef';
  const controllersByVendor = Object.fromEntries(VENDORS.map(({ id }) => [id, stubController(id)]));
  const { port } = await startMultiProviderServer(t, { controllersByVendor });
  for (const [pth, fields] of [
    ['/provider-options', {}],
    ['/read-conversation', {}],
    ['/conversation-artifacts/download', { artifactKeys: [`ca2_${'a'.repeat(64)}`] }],
    ['/query', { prompt: 'conflicting selectors' }],
    ['/send', { text: 'conflicting selectors' }]
  ]) {
    for (const conflict of [{ model: 'kimi' }, { key: 'kimi-main' }, { tabId: 'tab-kimi' }]) {
      await t.test(`${pth} with conflicting ${Object.keys(conflict)[0]}`, async () => {
        const response = await httpJson({ port, pth, body: { vendorId: 'gemini', chatUrl, ...conflict, ...fields } });
        assert.equal(response.status, 400);
        assert.equal(response.data.error, pth === '/send' ? 'invalid_vendor' : 'invalid_provider_url');
      });
    }
  }
  for (const controller of Object.values(controllersByVendor)) {
    for (const operation of ['options', 'readConversation', 'download', 'query', 'send']) {
      assert.equal(controller.calls[operation].length, 0, operation);
    }
  }
});

test('http-multi-provider: response_reconcile_timeout redacts secrets in both HTTP 408 response and persisted run record', async (t) => {
  const bearerLeak = 'Bearer super_secret_reconcile_token_987654321';
  const signedLeak = 'https://files.oaiusercontent.com/file-leak123?se=2026-12-18&sig=SECRET_SIG_TOKEN';
  const chatUrl = 'https://chatgpt.com/c/12345678-1234-4321-8123-1234567890cc';

  const chatgpt = stubController('chatgpt', {
    url: chatUrl,
    query: async ({ recordSubmission }) => {
      await recordSubmission?.('submitted');
      const err = new Error('response_reconcile_timeout');
      err.data = {
        conversationUrl: chatUrl,
        responseDebug: {
          version: 1,
          softDeadlineMs: 1000,
          reconcileGraceMs: 2000,
          hardDeadlineMs: 3000,
          elapsedMs: 3001,
          count: 1,
          pageTextChanged: true,
          preSendPageTextChars: 10,
          pageTextChars: 50,
          renderReloads: 1,
          renderReloadFailure: `reload failed with ${bearerLeak} fetching ${signedLeak}`
        },
        recovery: {
          status: 'error',
          reason: 'reload_failed'
        }
      };
      throw err;
    }
  });

  const { port } = await startMultiProviderServer(t, {
    controllersByVendor: {
      chatgpt,
      gemini: stubController('gemini'),
      kimi: stubController('kimi')
    }
  });

  const queryRes = await httpJson({
    port,
    pth: '/query',
    body: { vendorId: 'chatgpt', key: 'default', chatUrl, prompt: 'trigger reconcile timeout' }
  });
  assert.equal(queryRes.status, 408, JSON.stringify(queryRes.data));
  assert.equal(queryRes.data.error, 'response_reconcile_timeout');
  assert.equal(detectForbiddenSecret(JSON.stringify(queryRes.data)).forbidden, false);
  assert.match(queryRes.data.data?.responseDebug?.renderReloadFailure || '', /\[redacted-secret\]/);

  const runId = queryRes.data.runId;
  assert.ok(runId);
  const runRes = await httpJson({
    port,
    pth: '/runs/get',
    body: { runId }
  });
  assert.equal(runRes.status, 200, JSON.stringify(runRes.data));
  assert.equal(detectForbiddenSecret(JSON.stringify(runRes.data)).forbidden, false);
  assert.match(runRes.data.run?.responseDebug?.renderReloadFailure || '', /\[redacted-secret\]/);
});
