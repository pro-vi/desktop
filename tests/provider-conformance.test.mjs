import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  formatConversationIdentity,
  identityFromOwnedLocation
} from '../conversation-identity.mjs';
import { createTurnFileDescriptor } from '../conversation-artifact-contract.mjs';
import { createLocalArtifactIndex } from '../local-artifact-index.mjs';
import { createProviderControllerFactory } from '../provider-controller-factory.mjs';
import {
  createPrivateLibraryBlobStore,
  makeTranscriptSnapshotV2
} from '../library-blob-store.mjs';
import { privateFileSystem } from '../private-filesystem.mjs';
import { assertNoForbiddenSecrets } from '../privacy-projection.mjs';
import { locationFromConversationUrl, parseEntryTarget } from '../provider-location.mjs';
import { validateProviderAdapter } from '../provider-core.mjs';
import { createChatGptAdapter } from '../providers/chatgpt/adapter.mjs';
import {
  BUILTIN_PROVIDER_ADAPTERS,
  registerBuiltinProviderAdapters
} from '../providers/builtins.mjs';
import {
  PROVIDER_DESCRIPTORS,
  SUPPORTED_PROVIDER_IDS,
  getProviderDescriptor
} from '../providers/descriptors.mjs';
import {
  createProviderController,
  getProviderAdapter,
  listRegisteredProviderIds
} from '../providers/registry.mjs';
import { createTailCaptureCache } from '../tail-capture-cache.mjs';
import { normalizeLiveCaptureV2 } from '../transcript-contract.mjs';
import { createTranscriptQueryService } from '../transcript-query-service.mjs';
import { createTranscriptStore } from '../transcript-store.mjs';

const SAMPLE_CONVERSATIONS = Object.freeze({
  chatgpt: [
    'https://chatgpt.com/c/69e01234-5678-4abc-9def-0123456789ab',
    'https://chatgpt.com/c/69e01234-5678-4abc-9def-0123456789ac'
  ],
  gemini: [
    'https://gemini.google.com/u/0/app/0123456789abcdef',
    'https://gemini.google.com/u/1/app/0123456789abcdef'
  ],
  kimi: [
    'https://www.kimi.ai/chat/d4000000000000000001',
    'https://www.kimi.com/chat/d4000000000000000001'
  ]
});

function idlePage(url) {
  let evaluations = 0;
  return {
    get evaluations() { return evaluations; },
    getUrl: async () => url,
    navigate: async () => {},
    evaluate: async () => {
      evaluations += 1;
      throw new Error('page_must_not_be_evaluated');
    },
    moveMouse: async () => {},
    mouseDown: async () => {},
    mouseUp: async () => {},
    sendKey: async () => {},
    insertText: async () => {}
  };
}

test('provider-conformance: built-in adapters match descriptors, registry, and vendors.json', async () => {
  registerBuiltinProviderAdapters({ overwrite: true });
  assert.deepEqual(listRegisteredProviderIds(), [...SUPPORTED_PROVIDER_IDS].sort());

  const vendorsDoc = JSON.parse(await fs.readFile(new URL('../vendors.json', import.meta.url), 'utf8'));
  const vendorsById = new Map(vendorsDoc.vendors.map((v) => [v.id, v]));

  for (const adapter of BUILTIN_PROVIDER_ADAPTERS) {
    assert.doesNotThrow(() => validateProviderAdapter(adapter));
    assert.equal(getProviderAdapter(adapter.id), adapter);

    const descriptor = getProviderDescriptor(adapter.id);
    assert.equal(descriptor.id, adapter.id);
    assert.equal(descriptor.name, adapter.name);
    assert.equal(PROVIDER_DESCRIPTORS[adapter.id], descriptor);

    const vendorEntry = vendorsById.get(adapter.id);
    assert.ok(vendorEntry, `vendors.json must contain ${adapter.id}`);
    assert.equal(vendorEntry.name, descriptor.name);
    assert.equal(vendorEntry.url, descriptor.defaultUrl);
  }
});

for (const vendorId of SUPPORTED_PROVIDER_IDS) {
  test(`provider-conformance: ${vendorId} releases exclusive ownership before deferred callbacks run`, async () => {
    const createController = createProviderControllerFactory();
    const controller = await createController({ vendorId, tabId: 'tab', page: idlePage(SAMPLE_CONVERSATIONS[vendorId][0]) });
    const events = [];
    const trigger = Promise.withResolvers();
    let callback;
    await controller.runExclusive(async () => {
      await controller.runExclusive(() => events.push('nested'));
      callback = trigger.promise.then(() => controller.runExclusive(() => events.push('deferred')));
    });
    await controller.runExclusive(async () => {
      events.push('next operation begins');
      trigger.resolve();
      await new Promise((resolve) => setImmediate(resolve));
      events.push('next operation ends');
    });
    await callback;
    assert.deepEqual(events, ['nested', 'next operation begins', 'next operation ends', 'deferred']);
  });
}

test('provider-conformance: canonical scoped identities stay isolated across providers and scopes', () => {
  registerBuiltinProviderAdapters({ overwrite: true });
  const allKeys = new Set();

  for (const adapter of BUILTIN_PROVIDER_ADAPTERS) {
    const [urlA, urlB] = SAMPLE_CONVERSATIONS[adapter.id];
    const parsedA = parseEntryTarget(urlA);
    const parsedB = parseEntryTarget(urlB);
    assert.equal(parsedA.provider, adapter.id);
    assert.equal(parsedB.provider, adapter.id);

    const locA = locationFromConversationUrl(urlA, { provider: adapter.id });
    const locB = locationFromConversationUrl(urlB, { provider: adapter.id });
    const idA = identityFromOwnedLocation('profile-main', locA);
    const idB = identityFromOwnedLocation('profile-main', locB);
    const keyA = formatConversationIdentity(idA);
    const keyB = formatConversationIdentity(idB);

    assert.notEqual(keyA, keyB, `${adapter.id} distinct scopes/ids must not collide`);
    assert.ok(!allKeys.has(keyA), `duplicate key across providers: ${keyA}`);
    assert.ok(!allKeys.has(keyB), `duplicate key across providers: ${keyB}`);
    allKeys.add(keyA);
    allKeys.add(keyB);

    // Foreign provider URLs and credentialed URLs must be refused.
    for (const other of BUILTIN_PROVIDER_ADAPTERS) {
      if (other.id === adapter.id) continue;
      assert.throws(() => locationFromConversationUrl(SAMPLE_CONVERSATIONS[other.id][0], { provider: adapter.id }));
    }
    assert.throws(() => locationFromConversationUrl(`https://user:pass@example.com/chat/1`, { provider: adapter.id }));
  }
});

test('provider-conformance: unsupported capabilities and conflicting picker intents fail closed before page work', async () => {
  registerBuiltinProviderAdapters({ overwrite: true });

  for (const adapter of BUILTIN_PROVIDER_ADAPTERS) {
    const page = idlePage(adapter.defaultUrl);
    const controller = createProviderController({ vendorId: adapter.id, page, tabId: `tab-${adapter.id}` });

    // Conflicting picker request must fail before touching the page.
    await assert.rejects(
      () => controller.query({ prompt: 'hello', pickerIntent: { model: 'A', optOut: true } }),
      (err) => err?.code === 'picker_intent_conflict' || err?.message === 'picker_intent_conflict'
    );
    assert.equal(page.evaluations, 0, `${adapter.id} evaluated page on conflicting picker`);

    // Research is ChatGPT-only.
    if (!controller.hasCapability('research')) {
      await assert.rejects(
        () => controller.query({ prompt: 'deep dive', research: true }),
        (err) => err?.code === 'research_requires_chatgpt' || err?.message === 'research_requires_chatgpt'
      );
      assert.equal(page.evaluations, 0);
    }

    // Image generation is refused when unsupported (Kimi).
    if (!controller.hasCapability('imageGen')) {
      await assert.rejects(
        () => controller.query({ prompt: 'draw a cat', imageGeneration: true, imageOutDir: os.tmpdir() }),
        (err) => err?.code === 'image_generation_unsupported' || err?.message === 'image_generation_unsupported'
      );
      assert.equal(page.evaluations, 0);
    }

    // Conversation artifact downloads are refused when unsupported (Kimi).
    if (!controller.hasCapability('conversationArtifacts')) {
      await assert.rejects(
        () => controller.downloadConversationArtifacts({ artifactKeys: [], outDir: os.tmpdir() }),
        (err) => err?.code === 'conversation_artifacts_unsupported' || err?.message === 'conversation_artifacts_unsupported'
      );
      assert.equal(page.evaluations, 0);
    }
  }
});

test('provider-conformance: Transcript v2 query, per-turn files, cursors, and privacy boundary match across all 3 providers', async (t) => {
  registerBuiltinProviderAdapters({ overwrite: true });
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-conformance-'));
  t.after(async () => await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  const blobs = createPrivateLibraryBlobStore({ stateDir, fileSystem: privateFileSystem });
  const store = createTranscriptStore({ stateDir, blobs, fileSystem: privateFileSystem });
  await store.load();
  const tailCache = createTailCaptureCache();
  const localArtifactIndex = createLocalArtifactIndex({ stateDir });

  for (const adapter of BUILTIN_PROVIDER_ADAPTERS) {
    const conversationUrl = SAMPLE_CONVERSATIONS[adapter.id][0];
    const loc = locationFromConversationUrl(conversationUrl, { provider: adapter.id });
    const identity = identityFromOwnedLocation('profile-main', loc);

    const userFile = createTurnFileDescriptor({
      identity,
      turnId: 'provider:msg-u1',
      ownership: 'user-attachment',
      kind: 'file',
      name: 'brief.pdf',
      mime: 'application/pdf',
      bytes: 1280,
      providerAssetId: `${adapter.id}-u1-file`,
      occurrenceWithinMessage: 0,
      provenance: 'dom',
      downloadStatus: 'downloadable'
    });
    const assistantFile = createTurnFileDescriptor({
      identity,
      turnId: 'provider:msg-a1',
      ownership: 'assistant-artifact',
      kind: 'image',
      name: 'diagram.png',
      mime: 'image/png',
      bytes: 4096,
      width: 512,
      height: 512,
      providerAssetId: `${adapter.id}-a1-img`,
      occurrenceWithinMessage: 0,
      provenance: 'dom',
      downloadStatus: 'downloadable'
    });

    const rawTurns = [
      {
        turnId: 'provider:msg-u1',
        ordinal: 0,
        windowOrdinal: 0,
        role: 'user',
        text: `Prompt 1 for ${adapter.id}`,
        providerMessageId: 'msg-u1',
        attachments: [userFile],
        artifacts: [],
        filesState: 'observed'
      },
      {
        turnId: 'provider:msg-a1',
        ordinal: 1,
        windowOrdinal: 1,
        role: 'assistant',
        text: `Answer 1 for ${adapter.id}`,
        providerMessageId: 'msg-a1',
        attachments: [],
        artifacts: [assistantFile],
        filesState: 'observed'
      },
      {
        turnId: 'provider:msg-u2',
        ordinal: 2,
        windowOrdinal: 2,
        role: 'user',
        text: `Prompt 2 for ${adapter.id}`,
        providerMessageId: 'msg-u2',
        attachments: [],
        artifacts: [],
        filesState: 'verified_empty'
      },
      {
        turnId: 'provider:msg-a2',
        ordinal: 3,
        windowOrdinal: 3,
        role: 'assistant',
        text: `Answer 2 for ${adapter.id}`,
        providerMessageId: 'msg-a2',
        attachments: [],
        artifacts: [],
        filesState: 'verified_empty'
      }
    ];

    const normalizedTranscript = normalizeLiveCaptureV2({ identity, rawTurns });
    const capturedAt = new Date().toISOString();
    const completeness = {
      topBoundaryVerified: true,
      bottomBoundaryVerified: true,
      branchVerified: true,
      continuityVerified: true,
      byteBudgetExceeded: false,
      paginationMetadataValid: true
    };
    const snapshot = makeTranscriptSnapshotV2({
      identity,
      normalizedTranscript,
      origin: {
        kind: 'live-capture',
        conversationUrl,
        captureEvidence: {
          topBoundary: true,
          bottomBoundary: true,
          orderedWindowStitching: true,
          scrollPasses: 1,
          windowCount: 1,
          messageCount: normalizedTranscript.turns.length,
          providerIdCount: normalizedTranscript.turns.length,
          byteCount: normalizedTranscript.characterCount
        }
      },
      observation: {
        captureSource: 'dom',
        completeness,
        filesStateByTurn: Object.fromEntries(normalizedTranscript.turns.map((turn) => [
          turn.turnId,
          (turn.attachments.length > 0 || turn.artifacts.length > 0) ? 'observed' : 'verified_empty'
        ])),
        sources: { state: 'none', reason: null },
        toolUse: { state: 'none', reason: null }
      },
      capturedAt
    });

    assertNoForbiddenSecrets(snapshot, { field: `${adapter.id}.snapshot` });
    assert.throws(
      () => assertNoForbiddenSecrets({ leak: 'Authorization: Bearer secret-token-value-123456' }),
      (err) => err?.code === 'privacy_projection_forbidden' || err?.message === 'privacy_projection_forbidden'
    );

    const queryService = createTranscriptQueryService({
      store,
      blobs,
      tailCache,
      localArtifactIndex,
      capturePort: {
        captureTail: async () => ({
          captureSource: 'dom',
          conversationUrl,
          turns: rawTurns.slice(-2),
          completeness: {
            ...completeness,
            topBoundaryVerified: false
          },
          hasEarlier: true,
          hasLater: false
        }),
        captureFull: async () => ({
          captureSource: 'dom',
          conversationUrl,
          turns: rawTurns,
          completeness,
          hasEarlier: false,
          hasLater: false
        })
      }
    });

    // Register source and populate via live-full query so store commits snapshot v2.
    const tracked = await store.register({
      label: `Conformance ${adapter.id}`,
      tags: [],
      key: `conf-${adapter.id}`,
      identity,
      target: { kind: 'owned-conversation', location: loc }
    });
    const fullQuery = await queryService.query({
      chatUrl: conversationUrl,
      refresh: 'full',
      limit: 10
    });
    assert.equal(fullQuery.turns.length, 4);

    // 1. User-only role filter
    const userOnly = await queryService.query({
      chatUrl: conversationUrl,
      roles: ['user'],
      refresh: 'never'
    });
    assert.equal(userOnly.turns.length, 2);
    assert.ok(userOnly.turns.every((turn) => turn.role === 'user'));
    assert.equal(userOnly.turns[0].attachments[0].fileKey, userFile.fileKey);

    // 2. turnId + includeReply
    const withReply = await queryService.query({
      chatUrl: conversationUrl,
      turnId: 'provider:msg-u1',
      includeReply: true,
      refresh: 'never'
    });
    assert.deepEqual(withReply.turns.map((turn) => turn.turnId), ['provider:msg-u1', 'provider:msg-a1']);
    assert.equal(withReply.turns[1].artifacts[0].fileKey, assistantFile.fileKey);

    // 3. anchor + relation='after'
    const afterU1 = await queryService.query({
      chatUrl: conversationUrl,
      anchorTurnId: 'provider:msg-u1',
      relation: 'after',
      limit: 2,
      refresh: 'never'
    });
    assert.deepEqual(afterU1.turns.map((turn) => turn.turnId), ['provider:msg-a1', 'provider:msg-u2']);
    assert.equal(afterU1.sourceKind, 'snapshot');
    assert.equal(afterU1.hasLater, true);

    // 4. Pinned snapshot cursor pagination
    const page1 = await queryService.query({
      chatUrl: conversationUrl,
      limit: 2,
      refresh: 'never'
    });
    assert.deepEqual(page1.turns.map((turn) => turn.turnId), ['provider:msg-u1', 'provider:msg-a1']);
    assert.equal(page1.nextCursor?.kind, 'snapshot');
    const page2 = await queryService.query({
      chatUrl: conversationUrl,
      cursor: page1.nextCursor,
      limit: 2,
      refresh: 'never'
    });
    assert.deepEqual(page2.turns.map((turn) => turn.turnId), ['provider:msg-u2', 'provider:msg-a2']);
    assert.equal(page2.nextCursor, null);
    assert.ok(tracked);
  }
});

test('provider-conformance: ChatGPT adapter fails closed when unbound and forwards real page, blocked state, and progress when bound', async () => {
  const unbound = createChatGptAdapter();
  const baseCtx = {
    page: idlePage('https://chatgpt.com/'),
    core: { navigate: async () => {} },
    throwIfStopRequested: () => {},
    emitProgress: async () => {}
  };
  for (const call of [
    () => unbound.entry.detectPageState(baseCtx),
    () => unbound.entry.prepareEntry(baseCtx, { chatUrl: SAMPLE_CONVERSATIONS.chatgpt[0] }),
    () => unbound.entry.ensureSurface(baseCtx, { timeoutMs: 200 }),
    () => unbound.composer.attachFiles(baseCtx, []),
    () => unbound.composer.stagePrompt(baseCtx, { prompt: 'hi' }),
    () => unbound.composer.clickSend(baseCtx),
    () => unbound.composer.readLastUserText(baseCtx),
    () => unbound.wait.readBaseline(baseCtx),
    () => unbound.wait.pollTurnState(baseCtx, {}),
    () => unbound.capture.captureConversation(baseCtx),
    () => unbound.capture.readPageText(baseCtx)
  ]) {
    await assert.rejects(call, (err) => err?.code === 'provider_adapter_invalid' && err?.data?.reason === 'chatgpt_page_required');
  }

  // Bound adapter passes (page, run, blockedState, options) to ensureChat and
  // bridges run.progress -> ctx.emitProgress cleanly.
  const emitted = [];
  const fakeChatPage = {
    vendorId: 'chatgpt',
    selectors: { promptTextarea: '#prompt-textarea', sendButton: 'button[data-testid="send-button"]' },
    runCompatibilityCapability: async (_cap, fn) => await fn(),
    eval: async (js) => {
      if (js.includes('const hasTurnstile')) {
        return {
          url: 'https://chatgpt.com/',
          title: 'ChatGPT',
          readyState: 'complete',
          blocked: false,
          promptVisible: true,
          kind: null,
          chatSurface: { active: true, action: 'none', reason: 'chat_surface_confirmed', surface: 'chat' }
        };
      }
      if (js.includes('expandUserMessages')) return 'Recorded prompt text';
      return null;
    }
  };
  const bound = createChatGptAdapter({ chatPage: fakeChatPage });
  const boundCtx = {
    page: idlePage('https://chatgpt.com/'),
    core: { navigate: async () => {}, onBlocked: null, onUnblocked: null },
    throwIfStopRequested: () => {},
    emitProgress: async (patch) => { emitted.push(patch); }
  };
  const surface = await bound.entry.ensureSurface(boundCtx, { timeoutMs: 500 });
  assert.equal(surface.promptVisible, true);
  assert.equal(surface.chatSurface.active, true);
  assert.ok(emitted.some((patch) => patch.phase === 'waiting_for_ready'), 'ensureSurface must bridge run.progress to ctx.emitProgress');

  const lastUser = await bound.composer.readLastUserText(boundCtx);
  assert.equal(lastUser, 'Recorded prompt text');

  assert.equal(typeof bound.picker.resolveLegacyAliases, 'function');
  assert.deepEqual(
    bound.picker.resolveLegacyAliases({ legacyModeIntent: 'thinking', model: 'GPT-6.3 Astra', effort: null, surface: null }),
    { model: 'GPT-6.3 Astra', effort: 'medium' }
  );
});
