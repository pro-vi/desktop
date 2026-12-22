import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { startHttpApi } from '../http-api.mjs';
import {
  catalogHttpStatusForErrorCode,
  transcriptHttpStatusForErrorCode
} from '../library-http-errors.mjs';
import { createPrivateLibraryBlobStore } from '../library-blob-store.mjs';
import { createTranscriptStore } from '../transcript-store.mjs';
import { createTailCaptureCache } from '../tail-capture-cache.mjs';
import { createLocalArtifactIndex } from '../local-artifact-index.mjs';
import { createTranscriptQueryService } from '../transcript-query-service.mjs';
import {
  createProviderTranscriptCapturePort,
  createTranscriptSyncService
} from '../transcript-sync.mjs';
import { createProviderTabOperationLeases } from '../provider-tab-operation-leases.mjs';
import { pickerError } from '../picker-contract.mjs';
import { ProviderCore } from '../provider-core.mjs';
import { kimiAdapter } from '../providers/kimi/adapter.mjs';
import { formatConversationIdentity, identityFromOwnedLocation } from '../conversation-identity.mjs';
import { locationFromConversationUrl } from '../provider-location.mjs';
import { createTurnFileDescriptor } from '../conversation-artifact-contract.mjs';
import { normalizeLiveCaptureV2 } from '../transcript-contract.mjs';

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

async function closeServerAndRemoveDir(server, dir) {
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
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

async function createQueryHarness(t, {
  chatUrl = 'https://chatgpt.com/c/11111111-2222-4333-8444-555555555555',
  captureTailImpl = null,
  captureFullImpl = null,
  pendingWaitMs = 60
} = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-tq-http-'));
  let server = null;
  t.after(async () => { await closeServerAndRemoveDir(server, dir); });
  const blobs = createPrivateLibraryBlobStore({ stateDir: dir });
  const store = createTranscriptStore({ stateDir: dir, blobs });
  await store.load();
  const tailCache = createTailCaptureCache();
  const localArtifactIndex = createLocalArtifactIndex({ stateDir: dir });

  const location = locationFromConversationUrl(chatUrl);
  const identity = identityFromOwnedLocation('profile-main', location);
  const identityKey = formatConversationIdentity(identity);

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
  const transcriptSync = createTranscriptSyncService({
    store,
    blobs,
    capture: { captureOwnedSource: async () => { throw new Error('unused'); } },
    providerTabOperations: leases,
    tailCache,
    localArtifactIndex,
    onSourceForgotten: ({ revokedLifetimeId, identityKey: forgottenKey }) => {
      transcriptQuery.onSourceForgotten(revokedLifetimeId, forgottenKey);
    }
  });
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

  server = await startHttpApi({
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 'tab-q',
    vendors: [{ id: 'chatgpt', name: 'ChatGPT', url: 'https://chatgpt.com/' }],
    serverId: 'test-srv',
    stateDir: dir,
    getSettings: async () => ({}),
    transcriptSync,
    transcriptRead: { get: async () => ({}) },
    transcriptQuery,
    providerTabOperations: leases
  });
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
    query: options => httpRequest({ port, pth: '/transcripts/query', body: { chatUrl, ...options } }),
    getListOptionsCalls: () => listOptionsCalls
  };
}

test('flexible whitespace reaches single and saved chat searches without extra capture', async t => {
  const { query, calls } = await createQueryHarness(t);
  for (const bad of [{ flexibleWhitespace: true }, { search: 'first', flexibleWhitespace: 'true' }]) {
    assert.equal((await query(bad)).data.error, 'transcript_query_invalid');
  }
  assert.deepEqual(calls, { full: 0, tail: 0 });
  const captured = await query({ refresh: 'full' });
  for (const source of [{ refresh: 'never' }, { chatUrl: undefined, scope: 'saved' }]) {
    const search = 'FIRST' + '\t\n'.repeat(9) + 'reply';
    assert.deepEqual((await query({ ...source, search })).data.turns, []);
    const opts = { ...source, search, previewChars: 16, flexibleWhitespace: true };
    const { data, status } = await query(opts);
    assert.equal(status, 200);
    assert.equal(data.flexibleWhitespace, true);
    assert.equal(data.turns.length, 1);
    const [hit] = data.turns;
    assert.equal(hit.text, 'First reply');
    assert.equal(hit.matchEnd, hit.text.length);
    assert.deepEqual(hit.snapshot ?? data.snapshot, captured.data.snapshot);
    const miss = (await query({ ...opts, search: 'unmatched' })).data;
    assert.equal(miss.flexibleWhitespace, true);
    assert.deepEqual(miss.turns, []);
  }
  assert.deepEqual(calls, { full: 1, tail: 0 });
});

test('saved search discovers a chat without its URL and pages exact pinned passages offline', async t => {
  const h = await createQueryHarness(t);
  const capture = await h.query({ refresh: 'full' });
  assert.equal(capture.status, 200);
  const query = { chatUrl: undefined, scope: 'saved', search: 'RePLy', roles: ['assistant'], limit: 1 };
  const first = await h.query(query);
  assert.equal(first.status, 200);
  const page = first.data;
  assert.equal(page.scope, 'saved');
  assert.equal(page.provider, 'chatgpt');
  assert.equal(page.profileScopeId, 'profile-main');
  assert.deepEqual(page.coverage, { checked: 1, missing: 0, unavailable: 0 });
  assert.equal(page.total, 2);
  assert.equal(page.turns.length, 1);
  assert.equal(page.turns[0].text, 'First reply');
  assert.equal(page.turns[0].matchStart, 6);
  assert.equal(page.turns[0].textStart, 0);
  assert.deepEqual(page.turns[0].conversation, h.identity);
  assert.deepEqual(page.turns[0].snapshot, capture.data.snapshot);
  assert.doesNotMatch(JSON.stringify(page), /q-key|Query Thread|https:|attachments|First prompt/);
  const cursor = page.nextCursor;
  assert.ok(cursor);
  const second = (await h.query({ ...query, cursor })).data;
  assert.equal(second.nextCursor, null);
  assert.equal(second.turns[0].text, 'Second reply');
  const { conversation, snapshot, turnId } = second.turns[0];
  const pinned = await h.query({ chatUrl: undefined, identity: conversation, snapshot, turnId });
  assert.equal(pinned.data.turns[0].text, 'Second reply');
  for (const diff of [{ search: 'First' }, { roles: ['user'] }, { previewChars: 48 }, { profileScopeId: 'another' }]) {
    const invalid = await h.query({ ...query, cursor, ...diff });
    assert.equal(invalid.data.error, 'transcript_cursor_mismatch');
  }
  const empty = await h.query({ ...query, search: 'absent' });
  assert.equal(empty.data.total, 0);
  assert.equal(empty.data.nextCursor, null);
  await h.store.forget(h.tracked.id);
  assert.equal((await h.query({ ...query, cursor })).data.error, 'transcript_cursor_mismatch');
  assert.equal((await h.query(query)).data.coverage.checked, 0);
  assert.deepEqual(h.calls, { full: 1, tail: 0 });
});

test('saved search rejects a non-string cursor before reading the account', async t => {
  const h = await createQueryHarness(t);
  const r = await h.query({ chatUrl: undefined, scope: 'saved', search: 'hello', cursor: { toString: 'invalid' } });
  assert.equal(r.status, 409);
  assert.deepEqual(r.data, { error: 'transcript_cursor_mismatch' });
  assert.deepEqual(h.calls, { full: 0, tail: 0 });
});

test('saved search rejects malformed roles without coercing input', async t => {
  const h = await createQueryHarness(t);
  for (const role of [['assistant'], { toString: 'user' }]) {
    const r = await h.query({ chatUrl: undefined, scope: 'saved', search: 'hello', roles: [role] });
    assert.equal(r.status, 400);
  }
});

test('saved search counts missing and damaged captures and rejects mixed live selectors', async t => {
  const h = await createQueryHarness(t);
  const query = { scope: 'saved', provider: 'chatgpt', chatUrl: undefined, search: 'first' };
  const missing = await h.query(query);
  assert.equal(missing.status, 200);
  assert.deepEqual(missing.data.coverage, { checked: 0, missing: 1, unavailable: 0 });
  const capture = await h.query({ refresh: 'full' });
  const file = h.blobs.pathFor(capture.data.snapshot);
  const bytes = await fs.readFile(file, 'utf8');
  assert.ok(bytes.includes('First reply'));
  await fs.writeFile(file, bytes.replace('First reply', 'Other reply'));
  const damaged = await h.query(query);
  assert.equal(damaged.status, 200);
  assert.deepEqual(damaged.data.coverage, { checked: 0, missing: 0, unavailable: 1 });
  assert.deepEqual(damaged.data.turns, []);
  await h.store.setEnabled(h.tracked.id, false);
  assert.deepEqual((await h.query(query)).data.coverage, { checked: 0, missing: 0, unavailable: 0 });
  for (const extra of [
    { search: undefined }, { search: '  ' }, { search: 's'.repeat(385) }, { chatUrl: h.chatUrl },
    { identity: h.identity }, { key: 'q-key' }, { tabId: 'tab-q' }, { turnId: 'a-1' },
    { snapshot: capture.data.snapshot }, { includeFiles: true }, { refresh: 'full' }, { show: true },
    { scope: 'all' }, { provider: 'unknown' }, { provider: 'gemini' }, { provider: 'kimi' },
    { profileScopeId: 'profile-main:acct-1' }, { roles: [] }, { limit: 0 }, { tail: 2 }, { offset: 4 }
  ]) {
    const rejected = await h.query({ ...query, ...extra });
    assert.equal(rejected.status, 400, JSON.stringify(extra));
  }
  assert.deepEqual(h.calls, { full: 1, tail: 0 });
});

test('show is explicit and reaches only a live transcript capture', async (t) => {
  const shown = [];
  const h = await createQueryHarness(t, {
    captureFullImpl: async ({ show }) => {
      shown.push(show);
      return {
        status: 'complete', conversationUrl: h.chatUrl,
        rawTurns: [{ role: 'assistant', text: 'Target message', providerMessageId: 'result' }]
      };
    }
  });
  assert.equal((await h.query({ show: 'true' })).data.error, 'transcript_query_invalid');
  assert.equal((await h.query({ search: 'target' })).status, 200);
  const live = await h.query({ search: 'target', show: true, refresh: 'full' });
  assert.equal(live.status, 200);
  assert.ok(live.data.snapshot);
  for (const options of [{}, { refresh: 'never' }, { snapshot: live.data.snapshot }]) {
    const saved = await h.query({ search: 'target', show: true, ...options });
    assert.equal(saved.status, 200);
    assert.equal(saved.data.turns[0].text, 'Target message');
  }
  assert.deepEqual(shown, [false, true]);
});

test('search bypasses a cached tail, then pages and reuses a complete snapshot offline', async (t) => {
  const h = await createQueryHarness(t);
  const { query } = h;
  const tail = await query({ tail: 1 });
  assert.equal(tail.data.coverage, 'tail-only');
  assert.equal((await query({ search: 'reply', refresh: 'tail' })).data.error, 'transcript_full_capture_required');
  assert.equal((await query({ search: 'reply', refresh: 'never' })).data.error, 'transcript_no_complete_snapshot');
  assert.deepEqual(h.calls, { tail: 1, full: 0 });
  const first = await query({ search: 'REPLY', direction: 'backward', limit: 1 });
  assert.equal(first.status, 200);
  assert.equal(first.data.coverage, 'complete');
  assert.equal(first.data.turns[0].text, 'Second reply');
  assert.ok(first.data.nextCursor && first.data.snapshot);
  assert.equal(first.data.nextCursor.matchStart, 7);
  assert.ok(!JSON.stringify(first.data.nextCursor).includes('REPLY'));
  const next = await query({ search: 'REPLY', cursor: first.data.nextCursor, snapshot: first.data.snapshot });
  assert.equal(next.data.turns[0].text, 'First reply');
  assert.equal(next.data.nextCursor, null);
  assert.equal((await query({ search: 'REPLY', cursor: tail.data.nextCursor })).data.error, 'transcript_cursor_mismatch');
  const missing = await query({ search: 'unseen', refresh: 'never' });
  assert.equal(missing.data.coverage, 'complete');
  assert.deepEqual(missing.data.turns, []);
  assert.deepEqual(h.calls, { tail: 1, full: 1 });
  await h.transcriptQuery.onMutationStart(h.identity);
  const pending = await query({ search: 'absent', pendingWaitMs: 0 });
  assert.equal(pending.data.error, 'transcript_mutation_pending');
  assert.deepEqual(h.calls, { tail: 1, full: 1 });
});

test('URL-only search keeps an untracked capture for paging without adding a library source', async (t) => {
  const chatUrl = 'https://chatgpt.com/c/22222222-3333-4444-8555-666666666666';
  const identity = identityFromOwnedLocation('profile-main', locationFromConversationUrl(chatUrl));
  let captures = 0;
  const h = await createQueryHarness(t, {
    captureFullImpl: async () => ({
      conversationUrl: chatUrl, captureSource: 'backend', status: 'complete',
      capturedAt: new Date(1_760_000_000_000 + ++captures).toISOString(),
      rawTurns: [{ role: 'assistant', providerMessageId: 'a', text: 'old value ' + 'x'.repeat(500) + ' new value' }]
    })
  });
  const search = { chatUrl, search: 'value', limit: 1 };
  const first = await h.query(search);
  assert.equal(first.status, 200);
  assert.equal(first.data.snapshot, null);
  assert.ok(first.data.nextCursor);
  const cursor = first.data.nextCursor;
  const next = await h.query({ ...search, cursor });
  assert.equal(next.status, 200);
  assert.equal(next.data.snapshotHash, first.data.snapshotHash);
  assert.ok(next.data.turns[0].text.endsWith('new value'));
  const { turnId, matchStart } = next.data.turns[0];
  const follow = await h.query({ chatUrl, turnId, textStart: matchStart });
  assert.equal(follow.data.turns[0].text, 'value');
  assert.equal(follow.data.snapshotHash, first.data.snapshotHash);
  assert.equal(captures, 1);
  assert.equal(await h.store.findSource(identity), null);
  assert.equal((await h.query({ ...search, refresh: 'never' })).data.error, 'transcript_no_complete_snapshot');
  const fresh = await h.query({ ...search, refresh: 'full' });
  assert.equal(captures, 2);
  assert.notEqual(fresh.data.snapshotHash, first.data.snapshotHash);
  assert.equal((await h.query({ ...search, cursor })).data.error, 'transcript_cursor_mismatch');
  await h.transcriptQuery.onMutationStart(identity);
  await h.transcriptQuery.onMutationResolved(identity);
  assert.equal((await h.query({ ...search, cursor: fresh.data.nextCursor })).data.error, 'transcript_cursor_mismatch');
});

test('the byte limit covers snapshot metadata and both cursors in the HTTP result', async (t) => {
  const { query } = await createQueryHarness(t);
  const first = await query({ limit: 1 });
  assert.equal(first.status, 200);
  const args = { refresh: 'never', cursor: first.data.nextCursor, limit: 1 };
  const middle = await query(args);
  assert.equal(middle.status, 200);
  assert.ok(middle.data.snapshot && middle.data.prevCursor && middle.data.nextCursor);
  const size = Buffer.byteLength(JSON.stringify(middle.data));
  const exact = await query({ ...args, maxResponseBytes: size });
  assert.deepEqual(exact.data, middle.data);
  const short = await query({ ...args, maxResponseBytes: size - 1 });
  assert.equal(short.status, 400);
  assert.deepEqual(short.data, { error: 'transcript_query_budget_too_small' });
});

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

test('http-transcript-query: contradictory identity and chatUrl returns 409 and non-default profileScopeId auto-tracks under requested scope', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-tq-scope-'));
  let server = null;
  t.after(async () => { await closeServerAndRemoveDir(server, dir); });

  const blobs = createPrivateLibraryBlobStore({ stateDir: dir });
  const store = createTranscriptStore({ stateDir: dir, blobs });
  await store.load();
  const tailCache = createTailCaptureCache();
  const localArtifactIndex = createLocalArtifactIndex({ stateDir: dir });
  const leases = createProviderTabOperationLeases();

  const scopedChatUrl = 'https://chatgpt.com/c/33333333-4444-4555-8666-777777777777';
  const capturePort = {
    captureTail: async () => { throw new Error('unused'); },
    captureFull: async () => ({
      captureSource: 'backend',
      conversationUrl: scopedChatUrl,
      completeness: {
        topBoundaryVerified: true,
        bottomBoundaryVerified: true,
        branchVerified: true,
        continuityVerified: true,
        byteBudgetExceeded: false,
        paginationMetadataValid: true
      },
      rawTurns: [
        { providerMessageId: 'ws-u1', role: 'user', text: 'Work scope prompt' },
        { providerMessageId: 'ws-a1', role: 'assistant', text: 'Work scope reply' }
      ]
    })
  };
  const transcriptSync = createTranscriptSyncService({
    store,
    blobs,
    capture: { captureOwnedSource: async () => { throw new Error('unused'); } },
    providerTabOperations: leases,
    tailCache,
    localArtifactIndex
  });
  const transcriptQuery = createTranscriptQueryService({
    store,
    blobs,
    tailCache,
    localArtifactIndex,
    capturePort,
    resolveSource: transcriptSync.resolveSource
  });

  const tabs = {
    listTabs: () => [{ id: 'tab-work', key: 'work-key', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
    getControllerById: () => ({ runExclusive: async (fn) => await fn(), getUrl: async () => scopedChatUrl }),
    ensureTab: async () => 'tab-work'
  };
  server = await startHttpApi({
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 'tab-work',
    vendors: [{ id: 'chatgpt', name: 'ChatGPT', url: 'https://chatgpt.com/' }],
    serverId: 'test-scope-srv',
    stateDir: dir,
    getSettings: async () => ({}),
    transcriptSync,
    transcriptQuery,
    localArtifactIndex,
    providerTabOperations: leases
  });
  const { port } = server.address();

  // Contradictory identity + chatUrl fails closed with 409 conversation_scope_mismatch.
  const mismatchChat = await httpRequest({
    port,
    pth: '/transcripts/query',
    body: {
      identity: {
        provider: 'chatgpt',
        profileScopeId: 'work-scope',
        providerConversationId: '33333333-4444-4555-8666-777777777777'
      },
      chatUrl: 'https://chatgpt.com/c/99999999-4444-4555-8666-777777777777',
      refresh: 'never'
    }
  });
  assert.equal(mismatchChat.status, 409);
  assert.equal(mismatchChat.data.error, 'conversation_scope_mismatch');

  const mismatchGemSlot = await httpRequest({
    port,
    pth: '/transcripts/query',
    body: {
      identity: {
        provider: 'gemini',
        profileScopeId: 'profile-main:acct-1',
        providerConversationId: '0123456789abcdef'
      },
      chatUrl: 'https://gemini.google.com/u/0/app/0123456789abcdef',
      refresh: 'never'
    }
  });
  assert.equal(mismatchGemSlot.status, 409);
  assert.equal(mismatchGemSlot.data.error, 'conversation_scope_mismatch');

  // Matching non-default profileScopeId propagates into resolveSource and tracks under work-scope.
  const tracked = await httpRequest({
    port,
    pth: '/transcripts/query',
    body: {
      identity: {
        provider: 'chatgpt',
        profileScopeId: 'work-scope',
        providerConversationId: '33333333-4444-4555-8666-777777777777'
      },
      chatUrl: scopedChatUrl,
      key: 'work-key',
      refresh: 'full'
    }
  });
  assert.equal(tracked.status, 200, JSON.stringify(tracked.data));
  assert.equal(tracked.data.identityKey, 'chatgpt/work-scope/33333333-4444-4555-8666-777777777777');
  const sources = await store.list();
  assert.equal(sources.length, 1);
  assert.equal(sources[0].identity.profileScopeId, 'work-scope');
});

test('http-transcript-query: live-window cursor continues under submission_uncertain and invalidates on newer mutation', async (t) => {
  const h = await createQueryHarness(t);

  await h.transcriptQuery.onMutationStart(h.identity);
  await h.transcriptQuery.onMutationResolved(h.identity, 'submission_uncertain');

  const first = await httpRequest({
    port: h.port,
    pth: '/transcripts/query',
    body: { chatUrl: h.chatUrl, tail: 1 }
  });
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(first.data.turns.length, 1);
  assert.equal(first.data.turns[0].text, 'Latest answer');
  assert.equal(first.data.nextCursor?.kind, 'live-window');
  assert.equal(h.calls.tail, 1);

  // Following the issued live-window cursor under submission_uncertain succeeds from cached tail window.
  const pageBack = await httpRequest({
    port: h.port,
    pth: '/transcripts/query',
    body: { chatUrl: h.chatUrl, cursor: first.data.nextCursor, direction: 'backward', limit: 1 }
  });
  assert.equal(pageBack.status, 200, JSON.stringify(pageBack.data));
  assert.equal(pageBack.data.turns.length, 1);
  assert.equal(pageBack.data.turns[0].text, 'Latest question');
  assert.equal(h.calls.tail, 1);

  // A new mutation immediately invalidates that live-window cursor.
  await h.transcriptQuery.onMutationStart(h.identity);
  const whilePending = await httpRequest({
    port: h.port,
    pth: '/transcripts/query',
    body: { chatUrl: h.chatUrl, cursor: first.data.nextCursor, direction: 'backward', limit: 1, pendingWaitMs: 20 }
  });
  assert.equal(whilePending.status, 409);
  assert.equal(whilePending.data.error, 'transcript_mutation_pending');

  await h.transcriptQuery.onMutationResolved(h.identity, 'idle');
  const afterNextGen = await httpRequest({
    port: h.port,
    pth: '/transcripts/query',
    body: { chatUrl: h.chatUrl, cursor: first.data.nextCursor, direction: 'backward', limit: 1 }
  });
  assert.equal(afterNextGen.status, 409);
  assert.equal(afterNextGen.data.error, 'transcript_cursor_mismatch');
});

test('http-transcript-query: submission-gated HTTP mutation lifecycle, non-Dot retry safety, and unified forget cleanup', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-tq-lifecycle-'));
  let server = null;
  t.after(async () => { await closeServerAndRemoveDir(server, dir); });

  const chatUrl = 'https://chatgpt.com/c/44444444-5555-4666-8777-888888888888';
  const gemUrl = 'https://gemini.google.com/u/1/app/5555666677778888';
  const chatLoc = locationFromConversationUrl(chatUrl);
  const gemLoc = locationFromConversationUrl(gemUrl);
  const chatIdentity = identityFromOwnedLocation('profile-main', chatLoc);
  const gemIdentity = identityFromOwnedLocation('profile-main', gemLoc);

  const blobs = createPrivateLibraryBlobStore({ stateDir: dir });
  const store = createTranscriptStore({ stateDir: dir, blobs });
  await store.load();
  const tailCache = createTailCaptureCache();
  const localArtifactIndex = createLocalArtifactIndex({ stateDir: dir });
  const leases = createProviderTabOperationLeases();

  const chatSource = await store.register({
    label: 'Lifecycle Chat',
    tags: [],
    key: 'chat-lc',
    identity: chatIdentity,
    target: { kind: 'owned-conversation', location: chatLoc }
  });
  await store.register({
    label: 'Lifecycle Gem',
    tags: [],
    key: 'gem-lc',
    identity: gemIdentity,
    target: { kind: 'owned-conversation', location: gemLoc }
  });

  let transcriptQuery;
  const transcriptSync = createTranscriptSyncService({
    store,
    blobs,
    capture: { captureOwnedSource: async () => { throw new Error('unused'); } },
    providerTabOperations: leases,
    tailCache,
    localArtifactIndex,
    onSourceForgotten: ({ revokedLifetimeId, identityKey }) => {
      transcriptQuery.onSourceForgotten(revokedLifetimeId, identityKey);
    }
  });
  transcriptQuery = createTranscriptQueryService({
    store,
    blobs,
    tailCache,
    localArtifactIndex,
    capturePort: {
      captureTail: async () => ({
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
        rawTurns: [{ providerMessageId: 'u1', role: 'user', text: 'cached tail' }]
      }),
      captureFull: async () => { throw new Error('unused'); }
    },
    resolveSource: transcriptSync.resolveSource
  });

  let chatQueryBehavior = 'picker_fail';
  let chatQueryCalls = 0;
  let gemQueryFailOnce = true;
  const gemReceivedQueries = [];

  const chatController = {
    runExclusive: async (fn) => await fn(),
    navigate: async () => {},
    getUrl: async () => chatUrl,
    prepareChatEntry: async () => ({ url: chatUrl }),
    query: async ({ recordSubmission }) => {
      chatQueryCalls += 1;
      if (chatQueryBehavior === 'picker_fail') {
        throw pickerError('picker_confirmation_failed', { vendorId: 'chatgpt', axis: 'model' });
      }
      if (chatQueryBehavior === 'dispatch_fail') {
        await recordSubmission('unknown');
        const err = new Error('upstream_mid_dispatch');
        err.failureSubmission = 'unknown';
        throw err;
      }
      await recordSubmission('submitted');
      return {
        text: 'ok',
        meta: {
          vendorId: 'chatgpt',
          conversationUrl: chatUrl,
          completionEvidence: { source: 'assistant-node', observedAt: Date.now() },
          plainText: 'ok',
          sources: []
        }
      };
    },
    send: async ({ recordSubmission }) => {
      await recordSubmission('submitted');
      return { ok: true, sent: true, conversationUrl: chatUrl, sendReceipt: { acknowledged: true } };
    },
    research: async ({ outDir, recordSubmission }) => {
      await recordSubmission('submitted');
      const mdPath = path.join(outDir, 'report.md');
      await fs.writeFile(mdPath, '# Research Report\n\nFindings.', 'utf8');
      return {
        text: '# Research Report\n\nFindings.',
        meta: {
          completionEvidence: { source: 'deep-research-report', observedAt: Date.now() }
        },
        research: {
          files: [{ path: mdPath, name: 'report.md', mime: 'text/markdown' }]
        },
        researchMeta: { activation: { activated: true, conversationUrl: chatUrl } }
      };
    }
  };

  const gemController = {
    runExclusive: async (fn) => await fn(),
    navigate: async () => {},
    getUrl: async () => gemUrl,
    prepareChatEntry: async () => ({ url: gemUrl }),
    query: async (args) => {
      gemReceivedQueries.push(args);
      if (gemQueryFailOnce) {
        gemQueryFailOnce = false;
        throw pickerError('picker_confirmation_failed', { vendorId: 'gemini', axis: 'effort' });
      }
      await args.recordSubmission('submitted');
      return {
        text: 'gemini retry ok',
        meta: {
          vendorId: 'gemini',
          conversationUrl: gemUrl,
          completionEvidence: { source: 'assistant-node', observedAt: Date.now() },
          plainText: 'gemini retry ok',
          sources: []
        }
      };
    }
  };

  const tabRows = [
    { id: 'tab-chat', key: 'chat-lc', vendorId: 'chatgpt', vendorName: 'ChatGPT' },
    { id: 'tab-gem', key: 'gem-lc', vendorId: 'gemini', vendorName: 'Gemini' }
  ];
  const tabs = {
    listTabs: () => tabRows,
    getControllerById: (id) => (id === 'tab-gem' ? gemController : chatController),
    ensureTab: async ({ key, vendorId }) => (
      key === 'gem-lc' || vendorId === 'gemini' ? 'tab-gem' : 'tab-chat'
    )
  };

  server = await startHttpApi({
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 'tab-chat',
    vendors: [
      { id: 'chatgpt', name: 'ChatGPT', url: 'https://chatgpt.com/' },
      { id: 'gemini', name: 'Gemini', url: 'https://gemini.google.com/' }
    ],
    serverId: 'test-lc-srv',
    stateDir: dir,
    getSettings: async () => ({
      maxInflightQueries: 4,
      maxQueriesPerMinute: 120,
      minTabGapMs: 0,
      minGlobalGapMs: 0
    }),
    transcriptSync,
    transcriptQuery,
    localArtifactIndex,
    providerTabOperations: leases
  });
  const { port } = server.address();

  // Seed tailCache via tail query.
  const seededTail = await httpRequest({ port, pth: '/transcripts/query', body: { chatUrl, tail: 1 } });
  assert.equal(seededTail.status, 200);
  const gen0 = await store.getGenerationState(chatIdentity);
  assert.equal(gen0.mutationGeneration, 0);

  // 1. Pre-send picker refusal does NOT bump mutationGeneration or evict tailCache.
  const pickerFail = await httpRequest({
    port,
    pth: '/query',
    body: { vendorId: 'chatgpt', key: 'chat-lc', chatUrl, prompt: 'will fail before send' }
  });
  assert.equal(pickerFail.status, 409);
  const genAfterPickerFail = await store.getGenerationState(chatIdentity);
  assert.equal(genAfterPickerFail.mutationGeneration, 0);
  assert.equal(genAfterPickerFail.mutationState, 'idle');
  assert.ok(tailCache.get(chatIdentity, {
    currentGeneration: 0,
    sourceLifetimeId: chatSource.sourceLifetimeId,
    mutationState: 'idle'
  }));

  // 2. Post-dispatch failure bumps mutationGeneration once and resolves submission_uncertain.
  chatQueryBehavior = 'dispatch_fail';
  const dispatchFail = await httpRequest({
    port,
    pth: '/query',
    body: { vendorId: 'chatgpt', key: 'chat-lc', chatUrl, prompt: 'fails mid dispatch' }
  });
  assert.equal(dispatchFail.status, 500);
  const genAfterDispatchFail = await store.getGenerationState(chatIdentity);
  assert.equal(genAfterDispatchFail.mutationGeneration, 1);
  assert.equal(genAfterDispatchFail.mutationState, 'submission_uncertain');

  // Retrying that uncertain non-Dot run fails closed with 409 retry_submission_uncertain.
  const runsAfterFail = await httpRequest({ port, method: 'GET', pth: '/runs/list' });
  const failedDispatchRun = runsAfterFail.data.runs.find((r) => r.status === 'error' && r.failure?.submission === 'unknown');
  assert.ok(failedDispatchRun);
  const callsBeforeBlockedRetry = chatQueryCalls;
  const blockedRetry = await httpRequest({
    port,
    pth: '/runs/retry',
    body: { runId: failedDispatchRun.id }
  });
  assert.equal(blockedRetry.status, 409);
  assert.equal(blockedRetry.data.error, 'retry_submission_uncertain');
  assert.equal(chatQueryCalls, callsBeforeBlockedRetry);

  // 3. Explicit confirmResend unlocks an uncertain retry, and a normal ChatGPT /query succeeds and advances generation.
  chatQueryBehavior = 'success';
  const confirmedRetry = await httpRequest({
    port,
    pth: '/runs/retry',
    body: { runId: failedDispatchRun.id, confirmResend: true }
  });
  assert.equal(confirmedRetry.status, 200, JSON.stringify(confirmedRetry.data));
  assert.equal((await store.getGenerationState(chatIdentity)).mutationGeneration, 2);
  assert.equal((await store.getGenerationState(chatIdentity)).mutationState, 'idle');

  const succeeded = await httpRequest({
    port,
    pth: '/query',
    body: { vendorId: 'chatgpt', key: 'chat-lc', chatUrl, prompt: 'succeeds' }
  });
  assert.equal(succeeded.status, 200);
  assert.equal((await store.getGenerationState(chatIdentity)).mutationGeneration, 3);

  // 4. Pre-send failed Gemini run IS retryable and forwards effort, surface, fast, and chatUrl without ChatGPT-only model check.
  const gemFirst = await httpRequest({
    port,
    pth: '/query',
    body: {
      vendorId: 'gemini',
      key: 'gem-lc',
      chatUrl: gemUrl,
      prompt: 'retry gemini with axes',
      modelIntent: 'Deeper analysis',
      effort: 'Medium',
      surface: 'chat',
      fast: false
    }
  });
  assert.equal(gemFirst.status, 409);
  assert.equal((await store.getGenerationState(gemIdentity)).mutationGeneration, 0);

  const runsList = await httpRequest({ port, method: 'GET', pth: '/runs/list' });
  const failedGemRun = runsList.data.runs.find((r) => r.vendorId === 'gemini' && r.status === 'error');
  assert.ok(failedGemRun);
  assert.equal(failedGemRun.failure?.submission, 'not-submitted');

  const gemRetried = await httpRequest({
    port,
    pth: '/runs/retry',
    body: { runId: failedGemRun.id }
  });
  assert.equal(gemRetried.status, 200, JSON.stringify(gemRetried.data));
  assert.equal(gemReceivedQueries.length, 2);
  assert.equal(gemReceivedQueries[1].chatUrl, gemUrl);
  assert.equal(gemReceivedQueries[1].modelIntent, 'Deeper analysis');
  assert.equal(gemReceivedQueries[1].effort, 'Medium');
  assert.equal(gemReceivedQueries[1].surface, 'chat');
  assert.strictEqual(gemReceivedQueries[1].fast, false);
  assert.equal((await store.getGenerationState(gemIdentity)).mutationGeneration, 1);

  // 5. /send and /research on ChatGPT each advance mutationGeneration by 1.
  const sendRes = await httpRequest({
    port,
    pth: '/send',
    body: { vendorId: 'chatgpt', key: 'chat-lc', chatUrl, text: 'send increments generation' }
  });
  assert.equal(sendRes.status, 200);
  assert.equal((await store.getGenerationState(chatIdentity)).mutationGeneration, 4);

  const researchRes = await httpRequest({
    port,
    pth: '/research',
    body: { key: 'chat-lc', prompt: 'research increments generation' }
  });
  assert.equal(researchRes.status, 202);
  let researchAfterRevision = 0;
  let researchWait = null;
  for (let i = 0; i < 40; i += 1) {
    researchWait = await httpRequest({
      port,
      pth: '/runs/wait',
      body: { runId: researchRes.data.runId, afterRevision: researchAfterRevision, waitTimeoutMs: 5000 }
    });
    if (researchWait.status === 200) break;
    assert.equal(researchWait.status, 202);
    researchAfterRevision = researchWait.data?.run?.revision ?? researchAfterRevision + 1;
  }
  assert.equal(researchWait?.status, 200, JSON.stringify(researchWait?.data));
  assert.equal((await store.getGenerationState(chatIdentity)).mutationGeneration, 5);

  // 6. POST /transcripts/forget removes localArtifactIndex entries, invalidates tailCache, and omits revokedLifetimeId.
  const testFile = createTurnFileDescriptor({
    identity: chatIdentity,
    turnId: 'provider:u1',
    ownership: 'assistant-artifact',
    kind: 'file',
    name: 'out.csv',
    mime: 'text/csv',
    bytes: 16,
    providerAssetId: 'file-out',
    occurrenceWithinMessage: 0,
    provenance: 'backend',
    downloadStatus: 'downloadable'
  });
  await localArtifactIndex.recordDownload({
    fileKey: testFile.fileKey,
    identity: chatIdentity,
    localArtifactId: 'art-http-forget',
    path: path.join(dir, 'out.csv'),
    name: 'out.csv',
    kind: 'file',
    mime: 'text/csv',
    bytes: 16,
    sha256: 'b'.repeat(64)
  });
  const forgetRes = await httpRequest({
    port,
    pth: '/transcripts/forget',
    body: { sourceId: chatSource.id, confirm: true }
  });
  assert.equal(forgetRes.status, 200);
  assert.equal(Object.hasOwn(forgetRes.data, 'revokedLifetimeId'), false);
  assert.equal(await localArtifactIndex.lookupByFileKey(testFile.fileKey), null);
});

test('http-transcript-query: quarantined ProviderCore tab returns HTTP 409 tab_quarantined across provider-options, navigate, and transcripts/query', async (t) => {
  assert.equal(transcriptHttpStatusForErrorCode('tab_quarantined'), 409);
  assert.equal(catalogHttpStatusForErrorCode('tab_quarantined'), 409);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-tq-quarantine-'));
  let server = null;
  t.after(async () => { await closeServerAndRemoveDir(server, dir); });

  const kimiUrl = 'https://www.kimi.ai/chat/d5119f544a4282b90a070099';
  const blobs = createPrivateLibraryBlobStore({ stateDir: dir });
  const store = createTranscriptStore({ stateDir: dir, blobs });
  await store.load();
  const tailCache = createTailCaptureCache();
  const localArtifactIndex = createLocalArtifactIndex({ stateDir: dir });
  const leases = createProviderTabOperationLeases();

  const kimiCore = new ProviderCore({
    tabId: 'tab-kimi-q',
    adapter: kimiAdapter,
    page: {
      getUrl: async () => kimiUrl,
      navigate: async () => {},
      evaluate: async () => ({})
    }
  });
  kimiCore.quarantine('navigation_timeout');

  const tabRows = [
    { id: 'tab-kimi-q', key: 'kimi-q', vendorId: 'kimi', vendorName: 'Kimi', url: kimiUrl }
  ];
  const tabs = {
    listTabs: () => tabRows,
    getControllerById: () => kimiCore,
    ensureTab: async () => 'tab-kimi-q'
  };

  const capturePort = createProviderTranscriptCapturePort({ tabs, providerTabOperations: leases });
  const transcriptQuery = createTranscriptQueryService({
    store,
    blobs,
    tailCache,
    localArtifactIndex,
    capturePort
  });

  server = await startHttpApi({
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 'tab-kimi-q',
    vendors: [{ id: 'kimi', name: 'Kimi', url: 'https://www.kimi.ai/' }],
    serverId: 'test-quarantine-srv',
    stateDir: dir,
    transcriptQuery,
    localArtifactIndex,
    providerTabOperations: leases
  });
  const { port } = server.address();

  const optsRes = await httpRequest({
    port,
    pth: '/provider-options',
    body: { vendorId: 'kimi', key: 'kimi-q' }
  });
  assert.equal(optsRes.status, 409, JSON.stringify(optsRes.data));
  assert.equal(optsRes.data.error, 'tab_quarantined');

  const navRes = await httpRequest({
    port,
    pth: '/navigate',
    body: { vendorId: 'kimi', key: 'kimi-q', url: kimiUrl }
  });
  assert.equal(navRes.status, 409, JSON.stringify(navRes.data));
  assert.equal(navRes.data.error, 'tab_quarantined');

  const queryRes = await httpRequest({
    port,
    pth: '/transcripts/query',
    body: { chatUrl: kimiUrl, key: 'kimi-q', refresh: 'full' }
  });
  assert.equal(queryRes.status, 409, JSON.stringify(queryRes.data));
  assert.equal(queryRes.data.error, 'tab_quarantined');
});

test('http-transcript-query: unified V2 capture snapshot builder handles backend-api, normalizedTranscript, filtered DOM evidence, and sparse metadata', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-tq-unified-v2-'));
  let server = null;
  t.after(async () => { await closeServerAndRemoveDir(server, dir); });

  const chatUrl = 'https://chatgpt.com/c/77777777-8888-4999-8aaa-bbbbbbbbbbbb';
  const kimiUrl = 'https://www.kimi.ai/chat/d5119f544a4282b90a0700aa';
  const tailUrl = 'https://chatgpt.com/c/88888888-9999-4aaa-8bbb-cccccccccccc';
  const chatLoc = locationFromConversationUrl(chatUrl);
  const kimiLoc = locationFromConversationUrl(kimiUrl);
  const chatIdentity = identityFromOwnedLocation('profile-main', chatLoc);
  const kimiIdentity = identityFromOwnedLocation('profile-main', kimiLoc);

  const blobs = createPrivateLibraryBlobStore({ stateDir: dir });
  const store = createTranscriptStore({ stateDir: dir, blobs });
  await store.load();
  const tailCache = createTailCaptureCache();
  const localArtifactIndex = createLocalArtifactIndex({ stateDir: dir });
  const leases = createProviderTabOperationLeases();

  const chatSource = await store.register({
    label: 'Filtered DOM + Backend API',
    tags: [],
    key: 'chat-v2-u',
    identity: chatIdentity,
    target: { kind: 'owned-conversation', location: chatLoc }
  });
  const kimiSource = await store.register({
    label: 'Kimi Pre-Normalized',
    tags: [],
    key: 'kimi-v2-u',
    identity: kimiIdentity,
    target: { kind: 'owned-conversation', location: kimiLoc }
  });

  const preNormalizedKimi = normalizeLiveCaptureV2({
    identity: kimiIdentity,
    rawTurns: [
      { role: 'user', text: 'Kimi scoped prompt' },
      { role: 'assistant', text: 'Kimi pre-normalized reply' }
    ]
  });

  const transcriptQuery = createTranscriptQueryService({
    store,
    blobs,
    tailCache,
    localArtifactIndex,
    capturePort: {
      captureFull: async ({ identity }) => {
        if (identity.provider === 'kimi') {
          return {
            complete: true,
            captureSource: 'dom',
            conversationUrl: kimiUrl,
            normalizedTranscript: preNormalizedKimi
          };
        }
        return {
          complete: true,
          captureSource: 'backend-api',
          conversationUrl: chatUrl,
          rawTurns: [
            { providerMessageId: 'm-1', role: 'user', text: 'Visible user prompt' },
            { providerMessageId: 'm-2', role: 'assistant', text: 'Visible assistant reply' }
          ],
          evidence: {
            topBoundary: true,
            bottomBoundary: true,
            orderedWindowStitching: true,
            scrollPasses: 2,
            windowCount: 3,
            messageCount: 5,
            providerIdCount: 4,
            byteCount: 999
          },
          completeness: {
            topBoundaryVerified: true,
            bottomBoundaryVerified: true,
            branchVerified: true,
            continuityVerified: true,
            byteBudgetExceeded: false,
            paginationMetadataValid: true
          },
          filesStateByTurn: {
            'provider:m-1': 'verified_empty',
            'provider:filtered-out': 'observed'
          }
        };
      },
      captureTail: async () => ({
        complete: false,
        captureSource: 'backend-api',
        conversationUrl: tailUrl,
        completeness: {
          topBoundaryVerified: false,
          bottomBoundaryVerified: true,
          branchVerified: true,
          continuityVerified: true,
          byteBudgetExceeded: false,
          paginationMetadataValid: true
        },
        hasEarlier: true,
        rawTurns: [
          { providerMessageId: 't-1', role: 'user', text: 'Tail question' },
          { providerMessageId: 't-2', role: 'assistant', text: 'Tail answer' }
        ],
        filesStateByTurn: {
          'provider:t-1': 'verified_empty',
          'provider:stale-extra': 'observed'
        }
      })
    }
  });

  server = await startHttpApi({
    port: 0,
    token: 'secret',
    tabs: { listTabs: () => [], getControllerById: () => null },
    defaultTabId: 'tab-unused',
    serverId: 'test-unified-v2',
    stateDir: dir,
    transcriptQuery,
    localArtifactIndex,
    providerTabOperations: leases
  });
  const { port } = server.address();

  const chatRes = await httpRequest({
    port,
    pth: '/transcripts/query',
    body: { chatUrl, refresh: 'full' }
  });
  assert.equal(chatRes.status, 200, JSON.stringify(chatRes.data));
  assert.equal(chatRes.data.coverage, 'complete');
  assert.equal(chatRes.data.turns.length, 2);

  const updatedChatSource = await store.getSource(chatSource.id);
  const chatSnap = await blobs.getSnapshot(updatedChatSource.latestLiveSnapshot);
  assert.equal(chatSnap.observation.captureSource, 'backend');
  assert.equal(chatSnap.origin.captureEvidence.messageCount, 2);
  assert.equal(chatSnap.origin.captureEvidence.providerIdCount, 2);
  assert.equal(chatSnap.origin.captureEvidence.scrollPasses, 2);
  assert.equal(chatSnap.origin.captureEvidence.windowCount, 3);
  assert.deepEqual(Object.keys(chatSnap.observation.filesStateByTurn).sort(), ['provider:m-1', 'provider:m-2']);
  assert.equal(chatSnap.observation.filesStateByTurn['provider:m-2'], 'verified_empty');

  const kimiRes = await httpRequest({
    port,
    pth: '/transcripts/query',
    body: { chatUrl: kimiUrl, refresh: 'full' }
  });
  assert.equal(kimiRes.status, 200, JSON.stringify(kimiRes.data));
  assert.equal(kimiRes.data.coverage, 'complete');
  assert.deepEqual(kimiRes.data.turns.map((turn) => turn.text), ['Kimi scoped prompt', 'Kimi pre-normalized reply']);
  const updatedKimiSource = await store.getSource(kimiSource.id);
  const kimiSnap = await blobs.getSnapshot(updatedKimiSource.latestLiveSnapshot);
  assert.equal(kimiSnap.contentHash, preNormalizedKimi.contentHash);

  const tailRes = await httpRequest({
    port,
    pth: '/transcripts/query',
    body: { chatUrl: tailUrl, tail: 2 }
  });
  assert.equal(tailRes.status, 200, JSON.stringify(tailRes.data));
  assert.equal(tailRes.data.coverage, 'tail-only');
  assert.equal(tailRes.data.turns.length, 2);
  const tailIdentity = identityFromOwnedLocation('profile-main', locationFromConversationUrl(tailUrl));
  const cachedTail = tailCache.get(tailIdentity, { currentGeneration: 0, sourceLifetimeId: null, mutationState: 'idle' });
  assert.equal(cachedTail?.captureSource, 'backend');
  assert.deepEqual(Object.keys(cachedTail?.filesStateByTurn || {}).sort(), ['provider:t-1', 'provider:t-2']);
});

test('http-transcript-query: scoped research retry preserves profileScopeId and retry modeIntent overrides clear conflicting picker axes across providers', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-tq-retry-modes-'));
  let server = null;
  t.after(async () => { await closeServerAndRemoveDir(server, dir); });

  const chatUrl = 'https://chatgpt.com/c/99999999-aaaa-4bbb-8ccc-dddddddddddd';
  const gemUrl = 'https://gemini.google.com/u/0/app/aaaa1111bbbb2222';
  const kimiUrl = 'https://www.kimi.ai/chat/d5119f544a4282b90a0700bb';
  const chatLoc = locationFromConversationUrl(chatUrl);
  const workChatIdentity = identityFromOwnedLocation('profile-work', chatLoc);
  const mainChatIdentity = identityFromOwnedLocation('profile-main', chatLoc);

  const blobs = createPrivateLibraryBlobStore({ stateDir: dir });
  const store = createTranscriptStore({ stateDir: dir, blobs });
  await store.load();
  const tailCache = createTailCaptureCache();
  const localArtifactIndex = createLocalArtifactIndex({ stateDir: dir });
  const leases = createProviderTabOperationLeases();

  await store.register({
    label: 'Work Research Thread',
    tags: [],
    key: 'chat-retry',
    identity: workChatIdentity,
    target: { kind: 'owned-conversation', location: chatLoc }
  });

  const transcriptQuery = createTranscriptQueryService({
    store,
    blobs,
    tailCache,
    localArtifactIndex
  });

  const calls = { chat: [], gemini: [], kimi: [] };
  const makeStub = (vendorId, url, bucket) => ({
    runExclusive: async (fn) => await fn(),
    navigate: async () => {},
    getUrl: async () => url,
    prepareChatEntry: async () => ({ url }),
    query: async (args) => {
      bucket.push(args);
      await args.recordSubmission?.('submitted');
      return {
        text: `${vendorId} ok`,
        meta: {
          vendorId,
          conversationUrl: url,
          completionEvidence: { source: 'assistant-node', observedAt: Date.now() },
          plainText: `${vendorId} ok`,
          sources: []
        }
      };
    },
    research: async ({ outDir, recordSubmission }) => {
      await recordSubmission?.('submitted');
      const mdPath = path.join(outDir, 'scoped-report.md');
      await fs.writeFile(mdPath, '# Scoped Research\n\nBody.', 'utf8');
      return {
        text: '# Scoped Research\n\nBody.',
        meta: { completionEvidence: { source: 'deep-research-report', observedAt: Date.now() } },
        research: { files: [{ path: mdPath, name: 'scoped-report.md', mime: 'text/markdown' }] },
        researchMeta: { activation: { activated: true, conversationUrl: chatUrl } }
      };
    }
  });

  const controllers = {
    'tab-chat': makeStub('chatgpt', chatUrl, calls.chat),
    'tab-gem': makeStub('gemini', gemUrl, calls.gemini),
    'tab-kimi': makeStub('kimi', kimiUrl, calls.kimi)
  };
  const tabRows = [
    { id: 'tab-chat', key: 'chat-retry', vendorId: 'chatgpt', vendorName: 'ChatGPT' },
    { id: 'tab-gem', key: 'gem-retry', vendorId: 'gemini', vendorName: 'Gemini' },
    { id: 'tab-kimi', key: 'kimi-retry', vendorId: 'kimi', vendorName: 'Kimi' }
  ];
  const tabs = {
    listTabs: () => tabRows,
    getControllerById: (id) => controllers[id] || null,
    ensureTab: async ({ key, vendorId }) => (
      tabRows.find((r) => (key && r.key === key) || (vendorId && r.vendorId === vendorId))?.id || 'tab-chat'
    )
  };

  server = await startHttpApi({
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 'tab-chat',
    vendors: [
      { id: 'chatgpt', name: 'ChatGPT', url: 'https://chatgpt.com/' },
      { id: 'gemini', name: 'Gemini', url: 'https://gemini.google.com/' },
      { id: 'kimi', name: 'Kimi', url: 'https://www.kimi.ai/' }
    ],
    serverId: 'test-retry-modes',
    stateDir: dir,
    getSettings: async () => ({
      maxInflightQueries: 4,
      maxQueriesPerMinute: 120,
      minTabGapMs: 0,
      minGlobalGapMs: 0
    }),
    transcriptQuery,
    localArtifactIndex,
    providerTabOperations: leases
  });
  const { port } = server.address();

  const waitRunTerminal = async (runId) => {
    let afterRevision = 0;
    for (let i = 0; i < 40; i += 1) {
      const waited = await httpRequest({
        port,
        pth: '/runs/wait',
        body: { runId, afterRevision, waitTimeoutMs: 5000 }
      });
      if (waited.status === 200) return waited.data.run;
      assert.equal(waited.status, 202);
      afterRevision = waited.data?.run?.revision ?? afterRevision + 1;
    }
    throw new Error('wait_run_timeout');
  };

  // 1. Scoped research persists profileScopeId and preserves it on retry.
  const researchRes = await httpRequest({
    port,
    pth: '/research',
    body: { key: 'chat-retry', prompt: 'Scoped research pass', profileScopeId: 'profile-work' }
  });
  assert.equal(researchRes.status, 202, JSON.stringify(researchRes.data));
  const finishedResearch = await waitRunTerminal(researchRes.data.runId);
  assert.equal(finishedResearch.status, 'success');
  assert.equal(finishedResearch.logicalRequest?.profileScopeId, 'profile-work');
  assert.equal((await store.getGenerationState(workChatIdentity)).mutationGeneration, 1);
  assert.equal((await store.getGenerationState(mainChatIdentity)).mutationGeneration, 0);

  const retriedResearch = await httpRequest({
    port,
    pth: '/runs/retry',
    body: { runId: researchRes.data.runId }
  });
  assert.equal(retriedResearch.status, 200, JSON.stringify(retriedResearch.data));
  const retriedResearchRec = await httpRequest({
    port,
    pth: '/runs/get',
    body: { runId: retriedResearch.data.runId }
  });
  assert.equal(retriedResearchRec.data.run.logicalRequest?.profileScopeId, 'profile-work');
  assert.equal((await store.getGenerationState(workChatIdentity)).mutationGeneration, 2);
  assert.equal((await store.getGenerationState(mainChatIdentity)).mutationGeneration, 0);

  // 2. ChatGPT { effort: 'high', surface: 'work' } retried with modeIntent: 'instant' clears conflicting axes.
  const chatOriginal = await httpRequest({
    port,
    pth: '/query',
    body: { vendorId: 'chatgpt', key: 'chat-retry', chatUrl, prompt: 'work prompt', effort: 'high', surface: 'work' }
  });
  assert.equal(chatOriginal.status, 200, JSON.stringify(chatOriginal.data));

  const chatRetryInstant = await httpRequest({
    port,
    pth: '/runs/retry',
    body: { runId: chatOriginal.data.runId, modeIntent: 'instant' }
  });
  assert.equal(chatRetryInstant.status, 200, JSON.stringify(chatRetryInstant.data));
  const chatRetryCall = calls.chat.at(-1);
  assert.equal(chatRetryCall.modeIntent, 'instant');
  assert.equal(chatRetryCall.modelIntent, null);
  assert.equal(chatRetryCall.effort, undefined);
  assert.equal(chatRetryCall.surface, undefined);
  assert.equal(chatRetryCall.pickerIntent?.legacyModeIntent, 'instant');
  assert.equal(chatRetryCall.pickerIntent?.effort, null);
  assert.equal(chatRetryCall.pickerIntent?.surface, null);

  // 3. Gemini { modelIntent: 'Detailed research' } retried with modeIntent: 'fast' replaces modelIntent cleanly.
  const gemOriginal = await httpRequest({
    port,
    pth: '/query',
    body: { vendorId: 'gemini', key: 'gem-retry', chatUrl: gemUrl, prompt: 'gem prompt', modelIntent: 'Detailed research' }
  });
  assert.equal(gemOriginal.status, 200, JSON.stringify(gemOriginal.data));

  const gemRetryFast = await httpRequest({
    port,
    pth: '/runs/retry',
    body: { runId: gemOriginal.data.runId, modeIntent: 'fast' }
  });
  assert.equal(gemRetryFast.status, 200, JSON.stringify(gemRetryFast.data));
  const gemFastCall = calls.gemini.at(-1);
  assert.equal(gemFastCall.modeIntent, 'fast');
  assert.equal(gemFastCall.modelIntent, null);
  assert.equal(gemFastCall.pickerIntent?.legacyModeIntent, 'fast');
  assert.equal(gemFastCall.pickerIntent?.model, null);

  // 4. Gemini and Kimi explicit-axis runs retried with modeIntent: 'none' opt out cleanly instead of sending literal 'none'.
  const gemAxisRun = await httpRequest({
    port,
    pth: '/query',
    body: { vendorId: 'gemini', key: 'gem-retry', chatUrl: gemUrl, prompt: 'gem axis', modelIntent: 'Deeper analysis', effort: 'Medium' }
  });
  assert.equal(gemAxisRun.status, 200, JSON.stringify(gemAxisRun.data));
  const gemOptOut = await httpRequest({
    port,
    pth: '/runs/retry',
    body: { runId: gemAxisRun.data.runId, modeIntent: 'none' }
  });
  assert.equal(gemOptOut.status, 200, JSON.stringify(gemOptOut.data));
  const gemOptOutCall = calls.gemini.at(-1);
  assert.equal(gemOptOutCall.modeIntent, null);
  assert.equal(gemOptOutCall.modelIntent, null);
  assert.equal(gemOptOutCall.pickerIntent?.optOut, true);
  assert.equal(gemOptOutCall.pickerIntent?.model, null);
  assert.equal(gemOptOutCall.pickerIntent?.effort, null);

  const kimiAxisRun = await httpRequest({
    port,
    pth: '/query',
    body: { vendorId: 'kimi', key: 'kimi-retry', chatUrl: kimiUrl, prompt: 'kimi axis', modelIntent: 'K3.1 Pro', effort: 'High' }
  });
  assert.equal(kimiAxisRun.status, 200, JSON.stringify(kimiAxisRun.data));
  const kimiOptOut = await httpRequest({
    port,
    pth: '/runs/retry',
    body: { runId: kimiAxisRun.data.runId, modeIntent: 'none' }
  });
  assert.equal(kimiOptOut.status, 200, JSON.stringify(kimiOptOut.data));
  const kimiOptOutCall = calls.kimi.at(-1);
  assert.equal(kimiOptOutCall.modeIntent, null);
  assert.equal(kimiOptOutCall.modelIntent, null);
  assert.equal(kimiOptOutCall.pickerIntent?.optOut, true);
  assert.equal(kimiOptOutCall.pickerIntent?.model, null);
  assert.equal(kimiOptOutCall.pickerIntent?.effort, null);
});
