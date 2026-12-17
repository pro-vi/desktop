import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { startHttpApi } from '../http-api.mjs';
import { createPrivateLibraryBlobStore } from '../library-blob-store.mjs';
import { createTranscriptStore } from '../transcript-store.mjs';
import { createTailCaptureCache } from '../tail-capture-cache.mjs';
import { createLocalArtifactIndex } from '../local-artifact-index.mjs';
import { createTranscriptQueryService } from '../transcript-query-service.mjs';
import { createProviderTabOperationLeases } from '../provider-tab-operation-leases.mjs';
import { identityFromOwnedLocation, canonicalIdentityKey } from '../conversation-identity.mjs';
import { locationFromConversationUrl } from '../provider-location.mjs';
import { createTurnFileDescriptor } from '../conversation-artifact-contract.mjs';

function httpRequest({ port, token = 'secret', method = 'POST', pth, body }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: pth,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {})
      }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let data = null;
        try { data = JSON.parse(text); } catch { data = text; }
        resolve({ status: res.statusCode, data });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function createQueryHarness(t, {
  chatUrl = 'https://chatgpt.com/c/11111111-2222-4333-8444-555555555555',
  captureTailImpl = null,
  captureFullImpl = null,
  pendingWaitMs = 60
} = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-tq-http-'));
  t.after(async () => { await fs.rm(dir, { recursive: true, force: true }); });
  const blobs = createPrivateLibraryBlobStore({ stateDir: dir });
  const store = createTranscriptStore({ stateDir: dir, blobs });
  await store.load();
  const tailCache = createTailCaptureCache();
  const localArtifactIndex = createLocalArtifactIndex({ stateDir: dir });

  const location = locationFromConversationUrl(chatUrl);
  const identity = identityFromOwnedLocation('profile-main', location);
  const identityKey = canonicalIdentityKey(identity);

  const tracked = await store.register({
    label: 'Query Thread',
    tags: [],
    key: 'q-key',
    identity,
    target: { kind: 'owned-conversation', location }
  });

  const calls = { tail: 0, full: 0 };
  const capturePort = {
    captureTail: async (opts) => {
      calls.tail += 1;
      if (captureTailImpl) return await captureTailImpl(opts);
      return {
        captureSource: 'backend',
        conversationUrl: chatUrl,
        completeness: {
          topBoundaryVerified: false,
          bottomBoundaryVerified: true,
          branchVerified: true,
          continuityVerified: true,
          byteBudgetExceeded: false,
          paginationMetadataValid: true
        },
        hasEarlier: true,
        hasLater: false,
        rawTurns: [
          { providerMessageId: 'u-tail', role: 'user', text: 'Latest question' },
          { providerMessageId: 'a-tail', role: 'assistant', text: 'Latest answer' }
        ]
      };
    },
    captureFull: async (opts) => {
      calls.full += 1;
      if (captureFullImpl) return await captureFullImpl(opts);
      return {
        captureSource: 'backend',
        conversationUrl: chatUrl,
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
        rawTurns: [
          { providerMessageId: 'u-1', exchangeId: 'ex-1', role: 'user', text: 'First prompt' },
          { providerMessageId: 'a-1', exchangeId: 'ex-1', role: 'assistant', text: 'First reply' },
          { providerMessageId: 'u-2', exchangeId: 'ex-2', role: 'user', text: 'Second prompt' },
          { providerMessageId: 'a-2', exchangeId: 'ex-2', role: 'assistant', text: 'Second reply' }
        ]
      };
    }
  };

  const transcriptQuery = createTranscriptQueryService({
    store,
    blobs,
    tailCache,
    localArtifactIndex,
    capturePort,
    pendingWaitMs
  });

  const leases = createProviderTabOperationLeases();
  let listOptionsCalls = 0;
  const fakeController = {
    runExclusive: async (fn) => await fn(),
    getUrl: async () => chatUrl,
    listProviderOptions: async () => {
      listOptionsCalls += 1;
      return {
        vendorId: 'chatgpt',
        url: chatUrl,
        current: { model: 'Default', effort: 'Pro', sliderIndex: 5, surface: 'work', fast: true },
        models: [{ optionId: 'default', label: 'Default', selected: true }],
        efforts: [{ sliderIndex: 5, label: 'Pro', selected: true }],
        surfaces: [{ id: 'work', label: 'Work', active: true, supported: true }],
        tools: [{ id: 'research', label: 'Deep research', supported: true, active: false }]
      };
    }
  };
  const tabMeta = { id: 'tab-q', key: 'q-key', vendorId: 'chatgpt', vendorName: 'ChatGPT', recipient: { kind: 'chat' } };
  const tabs = {
    listTabs: () => [tabMeta],
    getControllerById: (id) => (id === 'tab-q' ? fakeController : null),
    ensureTab: async () => 'tab-q'
  };

  const server = await startHttpApi({
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 'tab-q',
    vendors: [{ id: 'chatgpt', name: 'ChatGPT', url: 'https://chatgpt.com/' }],
    serverId: 'test-srv',
    stateDir: dir,
    getSettings: async () => ({}),
    transcriptSync: {
      list: async () => await store.list(),
      forget: async (id) => await store.forget(id, { force: true })
    },
    transcriptRead: { get: async () => ({}) },
    transcriptQuery,
    providerTabOperations: leases
  });
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  const { port } = server.address();
  return {
    port,
    dir,
    chatUrl,
    identity,
    identityKey,
    tracked,
    store,
    blobs,
    tailCache,
    localArtifactIndex,
    transcriptQuery,
    calls,
    getListOptionsCalls: () => listOptionsCalls
  };
}

test('http-transcript-query: States 1-5 cover tail cache, live-window exhaustion, full escalation, fresh snapshot zero-browser reads, and refresh=tail bypass', async (t) => {
  const h = await createQueryHarness(t);

  // State 1: No snapshot, no tail cache -> tail query runs bounded tail capture only (zero full traversal).
  const s1 = await httpRequest({
    port: h.port,
    pth: '/transcripts/query',
    body: { chatUrl: h.chatUrl, tail: 1 }
  });
  assert.equal(s1.status, 200);
  assert.equal(s1.data.coverage, 'tail-only');
  assert.equal(s1.data.turns.length, 1);
  assert.equal(s1.data.turns[0].text, 'Latest answer');
  assert.equal(s1.data.turns[0].ordinal, null);
  assert.equal(s1.data.hasEarlier, true);
  assert.equal(s1.data.nextCursor.kind, 'live-window');
  assert.equal(h.calls.tail, 1);
  assert.equal(h.calls.full, 0);

  // State 2: Fresh tail cache serves repeat tail read with zero browser work, and paging past window fails typed.
  const s2 = await httpRequest({
    port: h.port,
    pth: '/transcripts/query',
    body: { chatUrl: h.chatUrl, tail: 2 }
  });
  assert.equal(s2.status, 200);
  assert.equal(s2.data.turns.length, 2);
  assert.equal(h.calls.tail, 1);
  assert.equal(h.calls.full, 0);

  const exhausted = await httpRequest({
    port: h.port,
    pth: '/transcripts/query',
    body: { chatUrl: h.chatUrl, cursor: s2.data.nextCursor, direction: 'backward', limit: 2 }
  });
  assert.equal(exhausted.status, 409);
  assert.equal(exhausted.data.error, 'transcript_window_exhausted_full_required');

  // Role filter under refresh=tail is refused fail-closed without implicit full traversal.
  const tailRefused = await httpRequest({
    port: h.port,
    pth: '/transcripts/query',
    body: { chatUrl: h.chatUrl, roles: ['user'], refresh: 'tail' }
  });
  assert.equal(tailRefused.status, 409);
  assert.equal(tailRefused.data.error, 'transcript_full_capture_required');
  assert.equal(h.calls.full, 0);

  // Role filter under refresh=auto escalates to full capture and commits immutable Transcript v2!
  const s3Role = await httpRequest({
    port: h.port,
    pth: '/transcripts/query',
    body: { chatUrl: h.chatUrl, roles: ['user'], previewChars: 20 }
  });
  assert.equal(s3Role.status, 200);
  assert.equal(s3Role.data.coverage, 'complete');
  assert.equal(s3Role.data.turns.length, 2);
  assert.equal(h.calls.full, 1);

  // State 3: Fresh committed complete snapshot serves both turn+reply and tail with ZERO browser calls.
  const s3Turn = await httpRequest({
    port: h.port,
    pth: '/transcripts/query',
    body: { chatUrl: h.chatUrl, turnId: 'u-1', includeReply: true }
  });
  assert.equal(s3Turn.status, 200);
  assert.equal(s3Turn.data.turns.length, 2);
  assert.equal(s3Turn.data.turns[0].text, 'First prompt');
  assert.equal(s3Turn.data.turns[1].text, 'First reply');
  assert.equal(h.calls.tail, 1);
  assert.equal(h.calls.full, 1);

  // Explicit refresh=tail bypasses committed snapshot and forces bounded tail capture.
  const forcedTail = await httpRequest({
    port: h.port,
    pth: '/transcripts/query',
    body: { chatUrl: h.chatUrl, tail: 1, refresh: 'tail' }
  });
  assert.equal(forcedTail.status, 200);
  assert.equal(forcedTail.data.coverage, 'tail-only');
  assert.equal(h.calls.tail, 2);
  assert.equal(h.calls.full, 1);

  // State 4 & State 5: Mutation increments generation -> snapshot becomes stale -> fresh tail serves tail reads.
  await h.transcriptQuery.onMutationStart(h.identity);
  await h.transcriptQuery.onMutationResolved(h.identity, 'idle');
  const s4Tail = await httpRequest({
    port: h.port,
    pth: '/transcripts/query',
    body: { chatUrl: h.chatUrl, tail: 1 }
  });
  assert.equal(s4Tail.status, 200);
  assert.equal(s4Tail.data.coverage, 'tail-only');
  assert.equal(h.calls.tail, 3);
  // Repeat tail read hits fresh tailCache (State 5, zero extra browser call).
  const s5Tail = await httpRequest({
    port: h.port,
    pth: '/transcripts/query',
    body: { chatUrl: h.chatUrl, tail: 1 }
  });
  assert.equal(s5Tail.status, 200);
  assert.equal(h.calls.tail, 3);
});

test('http-transcript-query: States 6-9 cover pending_send, submission_uncertain, forget mid-capture, and unchanged contentHash freshness advance', async (t) => {
  let releaseMidCapture;
  let midCaptureStarted;
  const midCaptureReady = new Promise((r) => { midCaptureStarted = r; });
  const midCaptureGate = new Promise((r) => { releaseMidCapture = r; });
  let stallNextFull = false;

  const h = await createQueryHarness(t, {
    captureFullImpl: async () => {
      if (stallNextFull) {
        stallNextFull = false;
        midCaptureStarted();
        await midCaptureGate;
      }
      return {
        captureSource: 'backend',
        conversationUrl: 'https://chatgpt.com/c/11111111-2222-4333-8444-555555555555',
        completeness: {
          topBoundaryVerified: true,
          bottomBoundaryVerified: true,
          branchVerified: true,
          continuityVerified: true,
          byteBudgetExceeded: false,
          paginationMetadataValid: true
        },
        rawTurns: [
          { providerMessageId: 'u-1', role: 'user', text: 'Stable question' },
          { providerMessageId: 'a-1', role: 'assistant', text: 'Stable answer' }
        ]
      };
    }
  });

  // Initial complete commit.
  const firstFull = await httpRequest({
    port: h.port,
    pth: '/transcripts/query',
    body: { chatUrl: h.chatUrl, refresh: 'full' }
  });
  assert.equal(firstFull.status, 200);
  const initialSnapshotHash = firstFull.data.snapshot.hash;

  // State 9: Refresh succeeds with unchanged contentHash -> preserves snapshotHash without blob churn!
  await h.transcriptQuery.onMutationStart(h.identity);
  await h.transcriptQuery.onMutationResolved(h.identity, 'idle');
  const unchangedRefresh = await httpRequest({
    port: h.port,
    pth: '/transcripts/query',
    body: { chatUrl: h.chatUrl, refresh: 'full' }
  });
  assert.equal(unchangedRefresh.status, 200);
  assert.equal(unchangedRefresh.data.snapshot.hash, initialSnapshotHash);

  // State 6: Pending send -> tail returns coverage=pending_mutation, roles/full throws 409 transcript_mutation_pending!
  await h.transcriptQuery.onMutationStart(h.identity);
  const pendingTail = await httpRequest({
    port: h.port,
    pth: '/transcripts/query',
    body: { chatUrl: h.chatUrl, tail: 1, pendingWaitMs: 20 }
  });
  assert.equal(pendingTail.status, 200);
  assert.equal(pendingTail.data.coverage, 'pending_mutation');
  assert.deepEqual(pendingTail.data.turns, []);

  const pendingFull = await httpRequest({
    port: h.port,
    pth: '/transcripts/query',
    body: { chatUrl: h.chatUrl, roles: ['user'], pendingWaitMs: 20 }
  });
  assert.equal(pendingFull.status, 409);
  assert.equal(pendingFull.data.error, 'transcript_mutation_pending');

  // State 7: submission_uncertain forces live capture on refresh=auto, while refresh=never still reads offline!
  await h.transcriptQuery.onMutationResolved(h.identity, 'submission_uncertain');
  const offlinePinned = await httpRequest({
    port: h.port,
    pth: '/transcripts/query',
    body: { chatUrl: h.chatUrl, refresh: 'never' }
  });
  assert.equal(offlinePinned.status, 200);
  assert.equal(offlinePinned.data.snapshot.hash, initialSnapshotHash);

  const callsBeforeUncertain = h.calls.full;
  const reconciled = await httpRequest({
    port: h.port,
    pth: '/transcripts/query',
    body: { chatUrl: h.chatUrl, roles: ['user'] }
  });
  assert.equal(reconciled.status, 200);
  assert.equal(h.calls.full, callsBeforeUncertain + 1);
  assert.equal((await h.store.getGenerationState(h.identity)).mutationState, 'idle');

  // State 8: forget during in-flight full capture discards late payload cleanly!
  stallNextFull = true;
  const inFlightReq = httpRequest({
    port: h.port,
    pth: '/transcripts/query',
    body: { chatUrl: h.chatUrl, refresh: 'full' }
  });
  await midCaptureReady;
  const forgetRes = await httpRequest({
    port: h.port,
    pth: '/transcripts/forget',
    body: { sourceId: h.tracked.id, confirm: true }
  });
  assert.equal(forgetRes.status, 200);
  releaseMidCapture();
  const lateRes = await inFlightReq;
  assert.equal(lateRes.status, 409);
  assert.equal(lateRes.data.error, 'transcript_source_forgotten');
  assert.equal(await h.store.findSource(h.identity), null);
});

test('http-transcript-query: concurrent full never coalesces onto tail, interactive priority yields, localArtifactIndex joins cleanly, and /provider-options works', async (t) => {
  let releaseTail;
  let tailStarted;
  const tailReady = new Promise((r) => { tailStarted = r; });
  const tailGate = new Promise((r) => { releaseTail = r; });

  const h = await createQueryHarness(t, {
    captureTailImpl: async () => {
      tailStarted();
      await tailGate;
      return {
        captureSource: 'backend',
        conversationUrl: 'https://chatgpt.com/c/11111111-2222-4333-8444-555555555555',
        completeness: {
          topBoundaryVerified: false,
          bottomBoundaryVerified: true,
          branchVerified: true,
          continuityVerified: true,
          byteBudgetExceeded: false,
          paginationMetadataValid: true
        },
        hasEarlier: true,
        rawTurns: [{ providerMessageId: 'u-tail', role: 'user', text: 'Tail turn' }]
      };
    }
  });

  // Start tail capture, then fire concurrent tail + full requests:
  // Second tail joins first tail (1 tail call total), while full runs its OWN full capture!
  const tail1 = httpRequest({ port: h.port, pth: '/transcripts/query', body: { chatUrl: h.chatUrl, tail: 1 } });
  await tailReady;
  assert.equal(h.transcriptQuery.hasActiveInteractiveWork(), true);
  const tail2 = httpRequest({ port: h.port, pth: '/transcripts/query', body: { chatUrl: h.chatUrl, tail: 1 } });
  const full1 = httpRequest({ port: h.port, pth: '/transcripts/query', body: { chatUrl: h.chatUrl, roles: ['user'] } });
  releaseTail();

  const [rT1, rT2, rF1] = await Promise.all([tail1, tail2, full1]);
  assert.equal(rT1.status, 200);
  assert.equal(rT2.status, 200);
  assert.equal(rF1.status, 200);
  assert.equal(h.calls.tail, 1);
  assert.equal(h.calls.full, 1);
  assert.equal(h.transcriptQuery.hasActiveInteractiveWork(), false);

  // /provider-options discovers read-only live options cleanly through HTTP!
  const opts = await httpRequest({ port: h.port, pth: '/provider-options', body: { key: 'q-key' } });
  assert.equal(opts.status, 200);
  assert.equal(opts.data.ok, true);
  assert.equal(opts.data.vendorId, 'chatgpt');
  assert.equal(opts.data.current.sliderIndex, 5);
  assert.equal(h.getListOptionsCalls(), 1);

  // Verify localArtifactIndex joins local file metadata at read time without changing snapshot hash.
  const snapHashBefore = rF1.data.snapshot.hash;
  const testFileDesc = createTurnFileDescriptor({
    identity: h.identity,
    turnId: 'provider:u-1',
    ownership: 'user-attachment',
    kind: 'file',
    name: 'brief.pdf',
    mime: 'application/pdf',
    bytes: 42,
    providerAssetId: 'file-brief',
    occurrenceWithinMessage: 0,
    provenance: 'backend',
    downloadStatus: 'downloadable'
  });
  await h.localArtifactIndex.recordDownload({
    fileKey: testFileDesc.fileKey,
    identity: h.identity,
    localArtifactId: 'art_local_1',
    path: path.join(h.dir, 'brief.pdf'),
    name: 'brief.pdf',
    kind: 'file',
    mime: 'application/pdf',
    bytes: 42,
    sha256: 'a'.repeat(64)
  });
  const afterDownload = await httpRequest({ port: h.port, pth: '/transcripts/query', body: { chatUrl: h.chatUrl, roles: ['user'] } });
  assert.equal(afterDownload.status, 200);
  assert.equal(afterDownload.data.snapshot.hash, snapHashBefore);
});

test('http-transcript-query: untracked auto-registered source commits without lifetime mismatch, project/standalone URLs match, and empty capture returns 409', async (t) => {
  const projectChatUrl = 'https://chatgpt.com/g/g-p-69e9f9c473408191baa15568fee9af4e-images/c/22222222-3333-4444-8555-666666666666';
  const standaloneUrl = 'https://chatgpt.com/c/22222222-3333-4444-8555-666666666666';
  let captureMode = 'normal';
  const h = await createQueryHarness(t, {
    captureFullImpl: async () => {
      if (captureMode === 'empty') {
        return {
          captureSource: 'dom',
          conversationUrl: standaloneUrl,
          complete: false,
          turns: []
        };
      }
      return {
        captureSource: 'backend',
        conversationUrl: standaloneUrl,
        completeness: {
          topBoundaryVerified: true,
          bottomBoundaryVerified: true,
          branchVerified: true,
          continuityVerified: true,
          byteBudgetExceeded: false,
          paginationMetadataValid: true
        },
        rawTurns: [
          { providerMessageId: 'p-u1', role: 'user', text: 'Upload check' },
          { providerMessageId: 'p-a1', role: 'assistant', text: 'Received' }
        ]
      };
    }
  });

  // Untracked project conversation redirected to canonical standalone URL commits cleanly via resolveSource.
  const first = await httpRequest({
    port: h.port,
    pth: '/transcripts/query',
    body: { chatUrl: projectChatUrl, tabId: 'tab-project', refresh: 'full' }
  });
  assert.equal(first.status, 200);
  assert.equal(first.data.turns.length, 2);

  // Subsequent query does NOT hit transcript_sync_active and serves the committed snapshot.
  const second = await httpRequest({
    port: h.port,
    pth: '/transcripts/query',
    body: { chatUrl: projectChatUrl, roles: ['user'], refresh: 'auto' }
  });
  assert.equal(second.status, 200);
  assert.equal(second.data.turns.length, 1);

  // Empty partial capture maps to 409 transcript_capture_incomplete (never 500 internal_error).
  captureMode = 'empty';
  const emptyRes = await httpRequest({
    port: h.port,
    pth: '/transcripts/query',
    body: { chatUrl: projectChatUrl, refresh: 'full' }
  });
  assert.equal(emptyRes.status, 409);
  assert.equal(emptyRes.data.error, 'transcript_capture_incomplete');
});
