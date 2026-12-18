import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  canonicalIdentityKey,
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

async function startMultiProviderServer(t, { controllersByVendor, captureByUrl = new Map() } = {}) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-multi-http-'));
  t.after(async () => await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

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

  const server = await startHttpApi({
    providerTabOperations,
    port: 0,
    token: 'secret',
    tabs,
    vendors: VENDORS,
    defaultTabId: 'tab-chatgpt',
    serverId: 'sid-multi',
    stateDir,
    transcriptQuery,
    localArtifactIndex,
    getSettings: async () => ({
      maxInflightQueries: 4,
      maxQueriesPerMinute: 120,
      minTabGapMs: 0,
      minGlobalGapMs: 0,
      showTabsByDefault: false,
      defaultProjectUrl: 'https://chatgpt.com/g/g-p-0123456789abcdef0123456789abcdef/project'
    }),
    getStatus: async ({ tabId }) => ({ ok: true, tabId, blocked: false, promptVisible: true, tabs: tabRows })
  });
  t.after(() => server.close());
  return { stateDir, port: server.address().port, transcriptStore, localArtifactIndex };
}

function stubController(vendorId, overrides = {}) {
  const calls = { options: [], query: [], send: [], readConversation: [], download: [] };
  const baseUrl = VENDORS.find((v) => v.id === vendorId).url;
  return {
    calls,
    runExclusive: async (fn) => await fn(),
    navigate: async () => {},
    getUrl: async () => overrides.url || baseUrl,
    prepareChatEntry: async () => ({ url: overrides.url || baseUrl }),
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
  assert.equal(indexed.identityKey, canonicalIdentityKey(gemU1Identity));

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
