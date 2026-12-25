import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';

import { startHttpApi } from '../http-api.mjs';
import { ChatGPTController } from '../chatgpt-controller.mjs';
import { TabManager } from '../tab-manager.mjs';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { writeProjects, writeState, writeToken } from '../state.mjs';
import { identityFromOwnedLocation } from '../conversation-identity.mjs';
import { locationFromConversationUrl } from '../providers/chatgpt/location.mjs';
import { createPrivateLibraryBlobStore } from '../library-blob-store.mjs';
import { createLocalArtifactIndex } from '../local-artifact-index.mjs';
import { createProviderTabOperationLeases } from '../provider-tab-operation-leases.mjs';
import { createTranscriptStore } from '../transcript-store.mjs';
import { createRunStore } from '../run-store.mjs';
import {
  createProviderTranscriptCapturePort,
  createTranscriptSyncService
} from '../transcript-sync.mjs';
import {
  createConversationArtifactDescriptor,
  createTurnFileDescriptor
} from '../conversation-artifact-contract.mjs';
import { freshRunAttempt, recordSendGesture } from '../run-failure.mjs';
import { pickerError } from '../picker-contract.mjs';

async function req({ port, token, method, pth, body, headers = {} }) {
  const res = await fetch(`http://127.0.0.1:${port}${pth}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  return { res, data };
}

// Removes a test's state folder only after its server has stopped and written
// its last usage count. Removed first, the folder can gain that write mid-removal
// (ENOTEMPTY); node:test then skips the after hooks registered later, the server
// close among them, and the file never exits (Node 24.14.0). So no hook that
// removes a folder may come before the one that closes another server.
async function closeServer(server) {
  if (!server) return;
  server.closeAllConnections?.();
  if (server.listening) {
    await new Promise((resolve) => server.close(resolve));
  }
  await server.flushToolUsage?.();
}

async function closeServerAndRemoveState(server, stateDir) {
  try {
    await closeServer(server);
  } finally {
    await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

// Waits for something that is on its way. The limit only ends a hang, so it is
// far longer than a slow machine needs.
async function waitFor(check, { intervalMs = 10 } = {}) {
  const start = Date.now();
  while (Date.now() - start < 30_000) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error('wait_for_timeout');
}

// A successful run can still have a pending transcript. Wait on the
// server's revision and publication notifications before reading it back.
async function readFinishedRun(t, port, runId) {
  let afterRevision = 0;
  while (!t.signal.aborted) {
    const { res, data } = await req({
      port, token: 'secret', method: 'POST', pth: '/runs/wait', body: { runId, afterRevision }
    });
    if (res.status === 200) {
      if (data.run.outputManifest?.transcript?.state !== 'pending') break;
    } else {
      assert.equal(res.status, 202);
      assert.ok(data.run.revision > afterRevision);
    }
    afterRevision = data.run.revision;
  }
  t.signal.throwIfAborted();
  const { res, data } = await req({ port, token: 'secret', method: 'POST', pth: '/runs/get', body: { runId } });
  assert.equal(res.status, 200);
  return data.run;
}

test('http-api: requires the shared provider tab operation coordinator', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-required-tab-operations-'));
  t.after(async () => await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const tabs = {
    listTabs: () => [],
    ensureTab: async () => 't1',
    createTab: async () => 't1',
    closeTab: async () => true,
    getControllerById: () => ({})
  };
  const options = {
    port: 0,
    token: 't',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-required-tab-operations',
    stateDir,
    getStatus: async () => ({ ok: true })
  };
  const unexpectedServers = [];
  try {
    for (const providerTabOperations of [undefined, {}]) {
      assert.throws(() => {
        unexpectedServers.push(startHttpApi({ ...options, providerTabOperations }));
      }, (error) => {
        assert.equal(error?.code, 'http_tab_operations_required');
        assert.equal(error?.message, 'http_tab_operations_required');
        return true;
      });
    }
  } finally {
    await Promise.all(unexpectedServers.map(async (server) => {
      await new Promise((resolve) => {
        if (server.listening) return server.close(resolve);
        server.once('listening', () => server.close(resolve));
      });
    }));
  }
});

test('http-api: health is public and returns serverId', async (t) => {
  const tabs = { listTabs: () => [], ensureTab: async () => 't1', createTab: async () => 't1', closeTab: async () => true, getControllerById: () => ({}) };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 't',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir: '/tmp',
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const { res, data } = await req({ port, method: 'GET', pth: '/health' });
  assert.equal(res.status, 200);
  assert.equal(data.ok, true);
  assert.equal(data.serverId, 'sid-test');
});

test('http-api: rejects unauthorized', async (t) => {
  const tabs = { listTabs: () => [], ensureTab: async () => 't1', createTab: async () => 't1', closeTab: async () => true, getControllerById: () => ({}) };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir: '/tmp',
    getStatus: async () => ({ ok: true, url: 'x' })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const { res, data } = await req({ port, method: 'GET', pth: '/status' });
  assert.equal(res.status, 401);
  assert.equal(data.error, 'unauthorized');
});

test('http-api: releases only operation scopes that reserve reports as acquired', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-unowned-operation-scope-'));
  const releaseCalls = [];
  const providerTabOperations = {
    assertAvailable: () => {},
    reserve: () => false,
    release: (...args) => {
      releaseCalls.push(args);
      return false;
    },
    runWithOwner: async (_operationId, operation) => await operation()
  };
  const controller = {
    runExclusive: async (operation) => await operation(),
    navigate: async () => {},
    getUrl: async () => 'https://chatgpt.com/'
  };
  const tabs = {
    listTabs: () => [{ id: 't1', key: 'scope-key', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
    ensureTab: async () => 't1',
    createTab: async () => 't1',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't1',
    serverId: 'sid-unowned-operation-scope',
    stateDir,
    providerTabOperations,
    getSettings: async () => ({ showTabsByDefault: false })
  });
  t.after(() => closeServerAndRemoveState(server, stateDir));

  const result = await req({
    port: server.address().port,
    token: 'secret',
    method: 'POST',
    pth: '/navigate',
    body: { key: 'scope-key', url: 'https://chatgpt.com/' }
  });
  assert.equal(result.res.status, 200);
  assert.deepEqual(releaseCalls, []);
});

async function startTranscriptHttp(t, {
  transcriptSync,
  transcriptRead,
  currentUrl = 'https://chatgpt.com/c/thread-123',
  tabVendorId = 'chatgpt'
} = {}) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-transcripts-'));
  const state = { currentUrl, exclusiveCalls: 0, ensureTabCalls: 0 };
  const controller = {
    runExclusive: async (fn) => {
      state.exclusiveCalls += 1;
      return await fn();
    },
    getUrl: async () => state.currentUrl
  };
  const tabs = {
    listTabs: () => [{ id: 'tab-thread', key: 'thread-key', vendorId: tabVendorId, vendorName: 'ChatGPT' }],
    ensureTab: async () => {
      state.ensureTabCalls += 1;
      return 'unexpected-created-tab';
    },
    createTab: async () => 'unexpected-created-tab',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 'tab-thread',
    serverId: 'sid-transcripts',
    stateDir,
    transcriptSync,
    transcriptRead,
    getSettings: async () => ({ showTabsByDefault: false })
  });
  t.after(() => closeServer(server));
  return { port: server.address().port, state, tabs };
}

async function startCatalogHttp(t, catalogSync, { requestExportGrant } = {}) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-catalog-'));
  const tabs = {
    listTabs: () => [],
    ensureTab: async () => 'unused-tab',
    createTab: async () => 'unused-tab',
    closeTab: async () => true,
    getControllerById: () => ({})
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 'unused-tab',
    serverId: 'sid-catalog',
    stateDir,
    catalogSync,
    requestExportGrant,
    getSettings: async () => ({ showTabsByDefault: false })
  });
  t.after(() => closeServerAndRemoveState(server, stateDir));
  return { port: server.address().port };
}

test('http-api: transcript routes require auth and return exact service contracts', async (t) => {
  const calls = [];
  const trackedSource = { id: 'source-1', state: 'tracked' };
  const syncResult = { status: 'complete', source: trackedSource };
  const listed = [trackedSource];
  const deletion = { sourceId: 'source-1', recoverable: true, recoveryLocation: 'local-trash/deleted-1' };
  const transcriptSync = {
    track: async (input) => {
      calls.push(['track', input]);
      return trackedSource;
    },
    sync: async (sourceId, trigger) => {
      calls.push(['sync', sourceId, trigger]);
      return syncResult;
    },
    list: async () => {
      calls.push(['list']);
      return listed;
    },
    forget: async (sourceId) => {
      calls.push(['forget', sourceId]);
      return deletion;
    }
  };
  const { port, state } = await startTranscriptHttp(t, {
    transcriptSync,
    currentUrl: 'https://chatgpt.com/g/g-p-project/c/thread-123?temporary=ignored'
  });

  for (const request of [
    { method: 'GET', pth: '/transcripts/list' },
    { method: 'POST', pth: '/transcripts/track', body: { label: 'x', tags: [], key: 'thread-key', profileScopeId: 'scope' } },
    { method: 'POST', pth: '/transcripts/sync', body: { sourceId: 'source-1' } },
    { method: 'POST', pth: '/transcripts/forget', body: { sourceId: 'source-1', confirm: true } }
  ]) {
    const unauthorized = await req({ port, ...request });
    assert.equal(unauthorized.res.status, 401, request.pth);
    assert.deepEqual(unauthorized.data, { error: 'unauthorized' }, request.pth);
  }
  assert.deepEqual(calls, []);

  const track = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/transcripts/track',
    body: { label: 'Disposable thread', tags: ['acceptance'], key: 'thread-key', profileScopeId: 'profile-main' }
  });
  assert.equal(track.res.status, 200);
  assert.deepEqual(track.data, trackedSource);
  assert.equal(state.exclusiveCalls, 1);
  assert.equal(state.ensureTabCalls, 0);
  assert.deepEqual(calls[0], ['track', {
    label: 'Disposable thread',
    tags: ['acceptance'],
    key: 'thread-key',
    identity: {
      provider: 'chatgpt',
      profileScopeId: 'profile-main',
      providerConversationId: 'thread-123'
    },
    location: {
      kind: 'project-conversation',
      projectUrl: 'https://chatgpt.com/g/g-p-project/project',
      conversationUrl: 'https://chatgpt.com/g/g-p-project/c/thread-123'
    }
  }]);

  const sync = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/transcripts/sync',
    body: { sourceId: 'source-1' }
  });
  assert.equal(sync.res.status, 200);
  assert.deepEqual(sync.data, syncResult);
  assert.deepEqual(calls[1], ['sync', 'source-1', 'manual']);

  const list = await req({ port, token: 'secret', method: 'GET', pth: '/transcripts/list' });
  assert.equal(list.res.status, 200);
  assert.deepEqual(list.data, listed);

  const forget = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/transcripts/forget',
    body: { sourceId: 'source-1', confirm: true }
  });
  assert.equal(forget.res.status, 200);
  assert.deepEqual(forget.data, deletion);
  assert.deepEqual(calls.at(-1), ['forget', 'source-1']);
});

test('http-api: transcript retrieval is authenticated and round-trips the exact page contract', async (t) => {
  const calls = [];
  const page = {
    schemaVersion: 1,
    identity: { provider: 'chatgpt', profileScopeId: 'profile-main', providerConversationId: 'thread-123' },
    snapshot: { kind: 'snapshot', algorithm: 'sha256', hash: 'a'.repeat(64), contentHash: 'b'.repeat(64), byteLength: 123 },
    normalizationVersion: 1,
    capturedAt: '2026-07-30T12:00:00.000Z',
    startOrdinal: 0,
    endOrdinal: 1,
    totalTurns: 1,
    text: 'User\nfixture',
    structuredTurns: [],
    citations: [],
    nextCursor: null,
    liveSourceId: 'source-1',
    sourceKey: 'thread-key',
    conversationUrl: 'https://chatgpt.com/c/thread-123',
    paths: null
  };
  const transcriptRead = {
    get: async (request) => {
      calls.push(request);
      return page;
    }
  };
  const { port } = await startTranscriptHttp(t, { transcriptRead });
  const body = {
    identity: page.identity,
    snapshot: page.snapshot,
    cursor: { schemaVersion: 1, snapshotHash: 'a'.repeat(64), afterTurnId: 'provider:message-1' },
    limit: 10,
    includePaths: false
  };

  const unauthorized = await req({ port, method: 'POST', pth: '/transcripts/get', body });
  assert.equal(unauthorized.res.status, 401);
  assert.deepEqual(calls, []);

  const response = await req({ port, token: 'secret', method: 'POST', pth: '/transcripts/get', body });
  assert.equal(response.res.status, 200);
  assert.deepEqual(response.data, page);
  assert.deepEqual(calls, [body]);
});

test('http-api: transcript requests reject non-exact schemas and require literal confirmation', async (t) => {
  let calls = 0;
  const transcriptSync = {
    track: async () => { calls += 1; },
    sync: async () => { calls += 1; },
    list: async () => [],
    forget: async () => { calls += 1; }
  };
  const { port } = await startTranscriptHttp(t, { transcriptSync });

  const cases = [
    ['/transcripts/track', { label: 'Thread', tags: [], key: 'thread-key', profileScopeId: 'profile-main', tabId: 'tab-thread' }, 'transcript_request_invalid'],
    ['/transcripts/track', { label: 'Thread', tags: 'not-an-array', key: 'thread-key', profileScopeId: 'profile-main' }, 'transcript_request_invalid'],
    ['/transcripts/sync', { sourceId: 'source-1', trigger: 'post-query' }, 'transcript_request_invalid'],
    ['/transcripts/sync', { sourceId: 1 }, 'transcript_request_invalid'],
    ['/transcripts/forget', { sourceId: 'source-1' }, 'transcript_request_invalid'],
    ['/transcripts/forget', { sourceId: 'source-1', confirm: false }, 'transcript_confirmation_required'],
    ['/transcripts/forget', { sourceId: 'source-1', confirm: 'true' }, 'transcript_confirmation_required']
  ];
  for (const [pth, body, error] of cases) {
    const result = await req({ port, token: 'secret', method: 'POST', pth, body });
    assert.equal(result.res.status, 400, pth);
    assert.deepEqual(result.data, { error }, pth);
  }
  const queryExtra = await req({
    port,
    token: 'secret',
    method: 'GET',
    pth: '/transcripts/list?extra=true'
  });
  assert.equal(queryExtra.res.status, 400);
  assert.deepEqual(queryExtra.data, { error: 'transcript_request_invalid' });
  assert.equal(calls, 0);
});

test('http-api: transcript sync and forget reject unsafe source ids without exposing them', async (t) => {
  const calls = [];
  const transcriptSync = {
    track: async () => null,
    sync: async (sourceId) => { calls.push(['sync', sourceId]); },
    list: async () => [],
    forget: async (sourceId) => { calls.push(['forget', sourceId]); }
  };
  const { port } = await startTranscriptHttp(t, { transcriptSync });
  const unsafeSourceId = '../../bad/private-export.zip';

  for (const [pth, body] of [
    ['/transcripts/sync', { sourceId: unsafeSourceId }],
    ['/transcripts/forget', { sourceId: unsafeSourceId, confirm: true }]
  ]) {
    const result = await req({ port, token: 'secret', method: 'POST', pth, body });
    assert.equal(result.res.status, 400, pth);
    assert.deepEqual(result.data, { error: 'transcript_request_invalid' }, pth);
    assert.doesNotMatch(JSON.stringify(result.data), /\.\.\/|private-export\.zip/i, pth);
  }
  assert.deepEqual(calls, []);
});

test('http-api: transcript track requires an open keyed ChatGPT tab on an owned canonical route', async (t) => {
  let trackCalls = 0;
  const transcriptSync = {
    track: async () => { trackCalls += 1; },
    sync: async () => null,
    list: async () => [],
    forget: async () => null
  };
  const started = await startTranscriptHttp(t, { transcriptSync });
  const trackBody = { label: 'Thread', tags: [], key: 'thread-key', profileScopeId: 'profile-main' };

  for (const currentUrl of [
    'https://chatgpt.com/share/public-snapshot',
    'https://chatgpt.com/',
    'https://example.test/c/thread-123'
  ]) {
    started.state.currentUrl = currentUrl;
    const result = await req({
      port: started.port,
      token: 'secret',
      method: 'POST',
      pth: '/transcripts/track',
      body: trackBody
    });
    assert.equal(result.res.status, 409);
    assert.deepEqual(result.data, { error: 'owned_conversation_required' });
  }
  assert.equal(trackCalls, 0);

  const missing = await req({
    port: started.port,
    token: 'secret',
    method: 'POST',
    pth: '/transcripts/track',
    body: { ...trackBody, key: 'not-open' }
  });
  assert.equal(missing.res.status, 404);
  assert.deepEqual(missing.data, { error: 'tab_not_found' });
  assert.equal(started.state.ensureTabCalls, 0);

  const foreign = await startTranscriptHttp(t, { transcriptSync, tabVendorId: 'claude' });
  const foreignResult = await req({
    port: foreign.port,
    token: 'secret',
    method: 'POST',
    pth: '/transcripts/track',
    body: trackBody
  });
  assert.equal(foreignResult.res.status, 409);
  assert.deepEqual(foreignResult.data, { error: 'owned_conversation_required' });
  assert.equal(trackCalls, 0);
});

test('http-api: transcript service states have stable content-free HTTP mappings', async (t) => {
  function fail(code) {
    const error = new Error(code);
    error.code = code;
    error.data = { hidden: 'must-not-cross-http' };
    throw error;
  }
  const transcriptSync = {
    track: async ({ label }) => fail(label),
    sync: async (sourceId) => fail(sourceId),
    list: async () => [],
    forget: async (sourceId) => fail(sourceId)
  };
  const transcriptRead = {
    get: async ({ identity }) => fail(identity.profileScopeId)
  };
  const { port } = await startTranscriptHttp(t, { transcriptSync, transcriptRead });
  const trackBase = { tags: [], key: 'thread-key', profileScopeId: 'profile-main' };
  const getBody = (profileScopeId) => ({
    identity: { provider: 'chatgpt', profileScopeId, providerConversationId: 'thread-123' }
  });
  const cases = [
    ['/transcripts/track', { ...trackBase, label: 'transcript_source_exists' }, 409, 'transcript_source_exists'],
    ['/transcripts/track', { ...trackBase, label: 'transcript_source_key_exists' }, 409, 'transcript_source_key_exists'],
    ['/transcripts/sync', { sourceId: 'transcript_sync_active' }, 409, 'transcript_sync_active'],
    ['/transcripts/sync', { sourceId: 'tab_busy' }, 409, 'tab_busy'],
    ['/transcripts/sync', { sourceId: 'transcript_source_disabled' }, 409, 'transcript_source_disabled'],
    ['/transcripts/sync', { sourceId: 'transcript_source_not_found' }, 404, 'transcript_source_not_found'],
    ['/transcripts/forget', { sourceId: 'transcript_sync_active', confirm: true }, 409, 'transcript_sync_active'],
    ['/transcripts/get', getBody('transcript_identity_not_found'), 404, 'transcript_identity_not_found'],
    ['/transcripts/get', getBody('transcript_no_complete_snapshot'), 409, 'transcript_no_complete_snapshot'],
    ['/transcripts/get', getBody('transcript_cursor_mismatch'), 409, 'transcript_cursor_mismatch'],
    ['/transcripts/get', getBody('transcript_snapshot_identity_mismatch'), 409, 'transcript_snapshot_identity_mismatch'],
    ['/transcripts/get', getBody('transcript_page_limit'), 400, 'transcript_page_limit'],
    ['/transcripts/get', getBody('transcript_page_character_limit'), 413, 'transcript_page_character_limit'],
    ['/transcripts/get', getBody('library_blob_corrupt'), 500, 'library_blob_corrupt']
  ];
  for (const [pth, body, status, error] of cases) {
    const result = await req({ port, token: 'secret', method: 'POST', pth, body });
    assert.equal(result.res.status, status, error);
    assert.deepEqual(result.data, { error }, error);
  }

  const durableError = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/transcripts/sync',
    body: { sourceId: 'transcript_store_reload_required' }
  });
  assert.equal(durableError.res.status, 500);
  assert.deepEqual(durableError.data, { error: 'transcript_store_reload_required' });
});

test('http-api: transcript routes redact unknown exception messages and data', async (t) => {
  const transcriptSync = {
    track: async () => null,
    sync: async () => {
      const error = new Error('private transcript text /Users/private/export.zip <div data-message-id="secret">');
      error.data = { path: '/Users/private/export.zip', dom: '<div>secret</div>' };
      throw error;
    },
    list: async () => [],
    forget: async () => null
  };
  const { port } = await startTranscriptHttp(t, { transcriptSync });
  const result = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/transcripts/sync',
    body: { sourceId: 'source-1' }
  });
  assert.equal(result.res.status, 500);
  assert.deepEqual(result.data, { error: 'internal_error' });
  const serialized = JSON.stringify(result.data);
  assert.doesNotMatch(serialized, /private|export\.zip|data-message-id|secret/i);
});

test('http-api: catalog routes require auth and round-trip every closed outcome unchanged', async (t) => {
  const catalogIdentity = {
    provider: 'chatgpt',
    profileScopeId: 'profile-main',
    providerConversationId: 'catalog-thread-123'
  };
  const rawRecord = {
    kind: 'raw',
    algorithm: 'sha256',
    hash: 'a'.repeat(64),
    byteLength: 321
  };
  const snapshot = {
    kind: 'snapshot',
    algorithm: 'sha256',
    hash: 'b'.repeat(64),
    contentHash: 'c'.repeat(64),
    byteLength: 654
  };
  const importOutcomes = new Map([
    ['grant-complete', {
      status: 'complete',
      importId: 'import-complete',
      counts: { recordsSeen: 1, cataloged: 1, snapshots: 1, problems: 0 }
    }],
    ['grant-partial', {
      status: 'partial',
      importId: 'import-partial',
      counts: { recordsSeen: 2, cataloged: 1, snapshots: 1, problems: 1 },
      problems: [{ recordIndex: 1, reason: 'provider-id-missing', identity: null }],
      resume: { schemaVersion: 1, recordIndex: 2 }
    }],
    ['grant-rejected', { status: 'rejected', reason: 'unsafe-archive' }]
  ]);
  const verificationOutcomes = new Map([
    ['verify-key', {
      status: 'verified',
      identity: catalogIdentity,
      canonicalUrl: 'https://chatgpt.com/c/catalog-thread-123',
      evidence: 'direct-navigation'
    }],
    ['unavailable-key', {
      status: 'unavailable',
      identity: catalogIdentity,
      observation: {
        observedAt: '2026-07-31T12:00:00.000Z',
        reason: 'not-found',
        retryable: true
      }
    }],
    ['failed-key', { status: 'failed', reason: 'challenge' }]
  ]);
  const page = {
    items: [{
      schemaVersion: 1,
      identity: catalogIdentity,
      title: 'Catalog fixture',
      route: {
        kind: 'unverified',
        claimedConversationId: 'catalog-thread-123'
      },
      firstObservedAt: '2026-07-31T12:00:00.000Z',
      lastObservedAt: '2026-07-31T12:00:00.000Z',
      latestArchiveRecord: rawRecord,
      latestImportedSnapshot: snapshot
    }],
    nextCursor: 'catalog-v1.next-page'
  };
  const reassignment = {
    importId: 'import-complete',
    changed: true,
    previousProfileScopeId: 'profile-main',
    profileScopeId: 'profile-other',
    cursor: { schemaVersion: 1, recordIndex: 0 }
  };
  const exportGrant = {
    status: 'granted',
    grant: {
      grantId: 'grant-picker-1',
      displayName: 'private-export.zip',
      profileScopeId: 'profile-main',
      expiresAt: '2026-07-31T12:10:00.000Z'
    }
  };
  const importSummary = {
    schemaVersion: 2,
    id: 'import-complete',
    manifest: {
      archiveHash: 'd'.repeat(64),
      layout: 'single-conversations-json',
      accountHint: null
    },
    assignment: { profileScopeId: 'profile-main', confirmed: true },
    readOnlyReason: null,
    status: 'complete',
    cursor: { schemaVersion: 1, recordIndex: 1 },
    counts: { recordsSeen: 1, cataloged: 1, snapshots: 1, problems: 0 },
    problems: [],
    suspension: null,
    createdAt: '2026-07-31T12:00:00.000Z',
    updatedAt: '2026-07-31T12:01:00.000Z'
  };
  const calls = [];
  const requestExportGrant = async (request) => {
    calls.push(['grant', request]);
    return exportGrant;
  };
  const catalogSync = {
    importExport: async (request) => {
      calls.push(['import', request]);
      return importOutcomes.get(request.grantId);
    },
    verifyByNavigation: async (identity, key) => {
      calls.push(['verify', identity, key]);
      return verificationOutcomes.get(key);
    },
    reassignImportScope: async (request) => {
      calls.push(['reassign', request]);
      return reassignment;
    },
    list: async (request) => {
      calls.push(['list', request]);
      return page;
    },
    listImports: async () => {
      calls.push(['imports']);
      return [importSummary];
    }
  };
  const { port } = await startCatalogHttp(t, catalogSync, { requestExportGrant });

  const unauthorizedRequests = [
    { method: 'POST', pth: '/catalog/export-grant', body: { profileScopeId: 'profile-main' } },
    { method: 'POST', pth: '/catalog/import', body: { grantId: 'grant-complete', profileScopeId: 'profile-main' } },
    { method: 'POST', pth: '/catalog/verify', body: { identity: catalogIdentity, key: 'verify-key' } },
    { method: 'POST', pth: '/catalog/reassign', body: { importId: 'import-complete', newProfileScopeId: 'profile-other', confirm: true } },
    { method: 'GET', pth: '/catalog/list?profileScopeId=profile-main' },
    { method: 'GET', pth: '/catalog/imports' }
  ];
  for (const request of unauthorizedRequests) {
    const result = await req({ port, ...request });
    assert.equal(result.res.status, 401, request.pth);
    assert.deepEqual(result.data, { error: 'unauthorized' }, request.pth);
  }
  assert.deepEqual(calls, []);

  const grantResult = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/catalog/export-grant',
    body: { profileScopeId: 'profile-main' }
  });
  assert.equal(grantResult.res.status, 200);
  assert.deepEqual(grantResult.data, {
    status: 'granted',
    grant: {
      grantId: 'grant-picker-1',
      profileScopeId: 'profile-main',
      expiresAt: '2026-07-31T12:10:00.000Z'
    }
  });
  assert.deepEqual(calls.at(-1), ['grant', { profileScopeId: 'profile-main' }]);

  for (const [grantId, expected] of importOutcomes) {
    const request = { grantId, profileScopeId: 'profile-main' };
    const result = await req({
      port,
      token: 'secret',
      method: 'POST',
      pth: '/catalog/import',
      body: request
    });
    assert.equal(result.res.status, 200, grantId);
    assert.deepEqual(result.data, expected, grantId);
    assert.deepEqual(calls.at(-1), ['import', request]);
  }

  for (const [key, expected] of verificationOutcomes) {
    const result = await req({
      port,
      token: 'secret',
      method: 'POST',
      pth: '/catalog/verify',
      body: { identity: catalogIdentity, key }
    });
    assert.equal(result.res.status, 200, key);
    assert.deepEqual(result.data, expected, key);
    assert.deepEqual(calls.at(-1), ['verify', catalogIdentity, key]);
  }

  const reassignRequest = {
    importId: 'import-complete',
    newProfileScopeId: 'profile-other',
    confirm: true
  };
  const reassignResult = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/catalog/reassign',
    body: reassignRequest
  });
  assert.equal(reassignResult.res.status, 200);
  assert.deepEqual(reassignResult.data, reassignment);
  assert.deepEqual(calls.at(-1), ['reassign', reassignRequest]);

  const importsResult = await req({ port, token: 'secret', method: 'GET', pth: '/catalog/imports' });
  assert.equal(importsResult.res.status, 200);
  assert.deepEqual(importsResult.data, {
    items: [{
      schemaVersion: 1,
      importId: 'import-complete',
      profileScopeId: 'profile-main',
      status: 'complete',
      readOnlyReason: null,
      cursor: { schemaVersion: 1, recordIndex: 1 },
      counts: { recordsSeen: 1, cataloged: 1, snapshots: 1, problems: 0 },
      suspension: null,
      createdAt: '2026-07-31T12:00:00.000Z',
      updatedAt: '2026-07-31T12:01:00.000Z'
    }],
    truncated: false
  });
  assert.deepEqual(calls.at(-1), ['imports']);

  const listResult = await req({
    port,
    token: 'secret',
    method: 'GET',
    pth: '/catalog/list?profileScopeId=profile-main&cursor=catalog-v1.page-1&limit=25'
  });
  assert.equal(listResult.res.status, 200);
  assert.deepEqual(listResult.data, page);
  assert.deepEqual(calls.at(-1), ['list', {
    profileScopeId: 'profile-main',
    cursor: 'catalog-v1.page-1',
    limit: 25
  }]);
});

test('http-api: catalog request bodies and list query parameters are exact', async (t) => {
  const calls = [];
  const requestExportGrant = async (request) => {
    calls.push(['grant', request]);
    return { status: 'cancelled' };
  };
  const catalogSync = {
    importExport: async (request) => { calls.push(['import', request]); return { status: 'rejected', reason: 'not-a-zip' }; },
    verifyByNavigation: async (identity, key) => { calls.push(['verify', identity, key]); return { status: 'failed', reason: 'transport' }; },
    reassignImportScope: async (request) => {
      calls.push(['reassign', request]);
      if (request.confirm !== true) {
        throw Object.assign(new Error('catalog_scope_confirmation_required'), { code: 'catalog_scope_confirmation_required' });
      }
      return { ok: true };
    },
    list: async (request) => { calls.push(['list', request]); return { items: [], nextCursor: null }; },
    listImports: async () => { calls.push(['imports']); return []; }
  };
  const { port } = await startCatalogHttp(t, catalogSync, { requestExportGrant });
  const catalogIdentity = {
    provider: 'chatgpt',
    profileScopeId: 'profile-main',
    providerConversationId: 'catalog-thread-123'
  };
  const invalidRequests = [
    ['/catalog/export-grant', {}],
    ['/catalog/export-grant', { profileScopeId: 'profile-main', path: '/private/export.zip' }],
    ['/catalog/export-grant', { profileScopeId: 1 }],
    ['/catalog/import', { grantId: 'grant-1' }],
    ['/catalog/import', { grantId: 'grant-1', profileScopeId: 'profile-main', path: '/private/export.zip' }],
    ['/catalog/import', { grantId: 1, profileScopeId: 'profile-main' }],
    ['/catalog/verify', { identity: catalogIdentity }],
    ['/catalog/verify', { identity: null, key: 'route-key' }],
    ['/catalog/verify', { identity: catalogIdentity, key: 1 }],
    ['/catalog/reassign', { importId: 'import-1', newProfileScopeId: 'profile-other' }],
    ['/catalog/reassign', { importId: 'import-1', newProfileScopeId: 'profile-other', confirm: 'true' }]
  ];
  for (const [pth, body] of invalidRequests) {
    const result = await req({ port, token: 'secret', method: 'POST', pth, body });
    assert.equal(result.res.status, 400, `${pth}:${JSON.stringify(body)}`);
    assert.deepEqual(result.data, { error: 'catalog_request_invalid' });
  }
  for (const pth of [
    '/catalog/export-grant?extra=true',
    '/catalog/import?extra=true',
    '/catalog/verify?extra=true',
    '/catalog/reassign?extra=true'
  ]) {
    const body = pth.startsWith('/catalog/export-grant')
      ? { profileScopeId: 'profile-main' }
      : pth.startsWith('/catalog/import')
      ? { grantId: 'grant-1', profileScopeId: 'profile-main' }
      : pth.startsWith('/catalog/verify')
        ? { identity: catalogIdentity, key: 'route-key' }
        : { importId: 'import-1', newProfileScopeId: 'profile-other', confirm: true };
    const result = await req({ port, token: 'secret', method: 'POST', pth, body });
    assert.equal(result.res.status, 400, pth);
    assert.deepEqual(result.data, { error: 'catalog_request_invalid' }, pth);
  }
  for (const pth of [
    '/catalog/imports?extra=true',
    '/catalog/list?extra=true',
    '/catalog/list?limit=1&limit=2',
    '/catalog/list?profileScopeId=one&profileScopeId=two',
    '/catalog/list?limit=0',
    '/catalog/list?limit=001',
    '/catalog/list?limit=1000',
    '/catalog/list?limit=1.5'
  ]) {
    const result = await req({ port, token: 'secret', method: 'GET', pth });
    assert.equal(result.res.status, 400, pth);
    assert.deepEqual(result.data, { error: 'catalog_request_invalid' }, pth);
  }
  assert.deepEqual(calls, []);

  const falseConfirmation = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/catalog/reassign',
    body: { importId: 'import-1', newProfileScopeId: 'profile-other', confirm: false }
  });
  assert.equal(falseConfirmation.res.status, 400);
  assert.deepEqual(falseConfirmation.data, { error: 'catalog_scope_confirmation_required' });
  assert.deepEqual(calls, [[
    'reassign',
    { importId: 'import-1', newProfileScopeId: 'profile-other', confirm: false }
  ]]);

  const emptyList = await req({ port, token: 'secret', method: 'GET', pth: '/catalog/list' });
  assert.equal(emptyList.res.status, 200);
  assert.deepEqual(emptyList.data, { items: [], nextCursor: null });
  assert.deepEqual(calls.at(-1), ['list', {}]);
});

test('http-api: import recovery summaries are bounded and strip archive evidence', async (t) => {
  const imports = Array.from({ length: 101 }, (_, index) => ({
    schemaVersion: 2,
    id: `import-${String(index).padStart(3, '0')}`,
    manifest: {
      archiveHash: 'd'.repeat(64),
      layout: 'single-conversations-json',
      accountHint: `chatgpt-user-id:sha256:${'e'.repeat(64)}`
    },
    assignment: { profileScopeId: 'profile-main', confirmed: true },
    readOnlyReason: null,
    status: 'partial',
    cursor: { schemaVersion: 1, recordIndex: index },
    counts: { recordsSeen: index, cataloged: index, snapshots: index, problems: 0 },
    problems: [],
    suspension: { reason: 'interrupted', observedAt: '2026-07-31T12:00:00.000Z' },
    createdAt: '2026-07-31T12:00:00.000Z',
    updatedAt: new Date(Date.parse('2026-07-31T12:01:00.000Z') + index * 1_000).toISOString(),
    archivePath: '/Users/private/export.zip',
    transcript: 'PRIVATE TRANSCRIPT BODY'
  }));
  const { port } = await startCatalogHttp(t, {
    importExport: async () => ({ status: 'rejected', reason: 'not-a-zip' }),
    verifyByNavigation: async () => ({ status: 'failed', reason: 'transport' }),
    reassignImportScope: async () => ({ ok: true }),
    list: async () => ({ items: [], nextCursor: null }),
    listImports: async () => imports
  });
  const result = await req({ port, token: 'secret', method: 'GET', pth: '/catalog/imports' });
  assert.equal(result.res.status, 200);
  assert.equal(result.data.items.length, 100);
  assert.equal(result.data.truncated, true);
  assert.deepEqual(
    result.data.items.map((item) => item.importId),
    Array.from({ length: 100 }, (_, index) => `import-${String(100 - index).padStart(3, '0')}`)
  );
  const serialized = JSON.stringify(result.data);
  assert.doesNotMatch(serialized, /archiveHash|accountHint|archivePath|PRIVATE|export\.zip|chatgpt-user-id/);
});

test('http-api: catalog service states have stable content-free status mappings', async (t) => {
  const hidden = 'private transcript /Users/private/export.zip <div data-message-id="secret">';
  const catalogSync = {
    importExport: async ({ grantId }) => {
      const error = new Error(`service failed: ${hidden}`);
      error.code = grantId;
      error.data = { path: '/Users/private/export.zip', transcript: hidden };
      throw error;
    },
    verifyByNavigation: async () => ({ status: 'failed', reason: 'transport' }),
    reassignImportScope: async () => ({ ok: true }),
    list: async () => ({ items: [], nextCursor: null })
  };
  const { port } = await startCatalogHttp(t, catalogSync);
  const cases = [
    ['tab_busy', 409, 'tab_busy'],
    ['body_too_large', 413, 'body_too_large'],
    ['invalid_catalog_contract', 400, 'invalid_catalog_contract'],
    ['invalid_profile_scope_id', 400, 'invalid_profile_scope_id'],
    ['catalog_import_grant_invalid', 400, 'catalog_import_grant_invalid'],
    ['catalog_scope_confirmation_required', 400, 'catalog_scope_confirmation_required'],
    ['catalog_import_grant_unavailable', 404, 'catalog_import_grant_unavailable'],
    ['catalog_conversation_not_found', 404, 'catalog_conversation_not_found'],
    ['catalog_scope_conflict', 409, 'catalog_scope_conflict'],
    ['catalog_import_capacity_required', 409, 'catalog_import_capacity_required'],
    ['catalog_cursor_mismatch', 409, 'catalog_cursor_mismatch'],
    ['catalog_verification_identity_mismatch', 409, 'catalog_verification_identity_mismatch'],
    ['catalog_store_io', 500, 'catalog_store_io'],
    ['catalog_import_inspection_failed', 500, 'catalog_import_inspection_failed'],
    ['catalog_service_unavailable', 500, 'catalog_service_unavailable'],
    ['catalog_raw_blob_invalid', 500, 'catalog_raw_blob_invalid'],
    ['catalog_snapshot_blob_invalid', 500, 'catalog_snapshot_blob_invalid'],
    ['catalog_import_interrupted', 500, 'catalog_import_interrupted'],
    ['catalog_import_recovery_required', 500, 'catalog_import_recovery_required'],
    ['library_blob_corrupt', 500, 'library_blob_corrupt']
  ];
  for (const [code, status, expectedError] of cases) {
    const result = await req({
      port,
      token: 'secret',
      method: 'POST',
      pth: '/catalog/import',
      body: { grantId: code, profileScopeId: 'profile-main' }
    });
    assert.equal(result.res.status, status, code);
    assert.deepEqual(result.data, { error: expectedError }, code);
    assert.equal(JSON.stringify(result.data).includes(hidden), false, code);
  }
});

test('http-api: catalog routes redact unknown exception messages and data', async (t) => {
  const privateMarker = 'private transcript /Users/private/export.zip <div data-message-id="secret">';
  const acceptedLookingCodes = new Map([
    ['catalog-prefix', `catalog_store_${privateMarker}`],
    ['library-prefix', `library_blob_${privateMarker}`],
    ['invalid-suffix', `${privateMarker}_invalid`]
  ]);
  const catalogSync = {
    importExport: async ({ grantId }) => {
      const error = new Error(privateMarker);
      if (acceptedLookingCodes.has(grantId)) error.code = acceptedLookingCodes.get(grantId);
      error.data = { path: '/Users/private/export.zip', transcript: privateMarker };
      throw error;
    },
    verifyByNavigation: async () => ({ status: 'failed', reason: 'transport' }),
    reassignImportScope: async () => ({ ok: true }),
    list: async () => ({ items: [], nextCursor: null })
  };
  const { port } = await startCatalogHttp(t, catalogSync);
  for (const grantId of ['plain-private-error', ...acceptedLookingCodes.keys()]) {
    const result = await req({
      port,
      token: 'secret',
      method: 'POST',
      pth: '/catalog/import',
      body: { grantId, profileScopeId: 'profile-main' }
    });
    assert.equal(result.res.status, 500, grantId);
    assert.deepEqual(result.data, { error: 'internal_error' }, grantId);
    assert.doesNotMatch(JSON.stringify(result.data), /private|export\.zip|data-message-id|secret/i, grantId);
  }
});

test('http-api: export picker cancellation and errors stay content-free', async (t) => {
  const privateMarker = 'private transcript /Users/private/export.zip <div data-message-id="secret">';
  const requestExportGrant = async ({ profileScopeId }) => {
    if (profileScopeId === 'cancel') return { status: 'cancelled' };
    const error = new Error(privateMarker);
    error.code = profileScopeId === 'safe-error' ? 'export_grant_picker_failed' : privateMarker;
    error.data = { path: '/Users/private/export.zip', transcript: privateMarker };
    throw error;
  };
  const { port } = await startCatalogHttp(t, {
    importExport: async () => ({ status: 'rejected', reason: 'not-a-zip' }),
    verifyByNavigation: async () => ({ status: 'failed', reason: 'transport' }),
    reassignImportScope: async () => ({ ok: true }),
    list: async () => ({ items: [], nextCursor: null }),
    listImports: async () => []
  }, { requestExportGrant });

  const cancelled = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/catalog/export-grant',
    body: { profileScopeId: 'cancel' }
  });
  assert.equal(cancelled.res.status, 200);
  assert.deepEqual(cancelled.data, { status: 'cancelled' });

  for (const [profileScopeId, expected] of [
    ['safe-error', 'export_grant_picker_failed'],
    ['private-error', 'internal_error']
  ]) {
    const result = await req({
      port,
      token: 'secret',
      method: 'POST',
      pth: '/catalog/export-grant',
      body: { profileScopeId }
    });
    assert.equal(result.res.status, 500);
    assert.deepEqual(result.data, { error: expected });
    assert.doesNotMatch(JSON.stringify(result.data), /private|export\.zip|data-message-id|secret/i);
  }
});

async function startContinuationHttp(t, {
  observedUrl = 'https://chatgpt.com/c/thread-123',
  queryError = null,
  queryResultUrl = null,
  answerId = 'message-2',
  resultMeta = {},
  resolveSource = null,
  inspectTurnIds = ['message-2'],
  syncImpl = async () => ({ outcome: { kind: 'complete', snapshot: { hash: 'f'.repeat(64), contentHash: 'e'.repeat(64) } }, source: { key: 'thread-key' } }),
  maxInflightQueries = 2,
  sourcePatch = {},
  sourceTabPatch = {},
  sourceList = null,
  duplicateSource = false,
  listError = null,
  navigationResultUrl = null,
  queuedNavigationUrl = null,
  onList = null
} = {}) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-transcript-continuation-'));
  const events = [];
  let currentObservedUrl = observedUrl;
  let latestRuns = [];
  let statusAtSync = null;
  let listCalls = 0;
  let ensureTabCalls = 0;
  let createTabCalls = 0;
  let exclusiveTail = Promise.resolve();
  const controller = {
    runExclusive: queuedNavigationUrl
      ? async (fn) => {
          const operation = exclusiveTail.catch(() => {}).then(fn);
          exclusiveTail = operation.then(() => undefined, () => undefined);
          return await operation;
        }
      : async (fn) => await fn(),
    prepareChatEntry: async ({ chatUrl }) => {
      events.push(['prepare', chatUrl]);
    },
    query: async () => {
      events.push(['query']);
      if (queryError) throw queryError;
      if (queryResultUrl) currentObservedUrl = queryResultUrl;
      if (queuedNavigationUrl) {
        controller.runExclusive(async () => {
          events.push(['queued-navigate', queuedNavigationUrl]);
          currentObservedUrl = queuedNavigationUrl;
        }).catch(() => {});
      }
      return { text: 'receipt-backed continuation', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 }, providerMessageId: answerId, ...resultMeta } };
    },
    navigate: async (targetUrl) => {
      events.push(['navigate', targetUrl]);
      currentObservedUrl = navigationResultUrl || targetUrl;
    },
    getUrl: async () => {
      events.push(['get-url', currentObservedUrl]);
      return currentObservedUrl;
    }
  };
  const listedTabs = [{
    id: 'tab-thread',
    key: 'thread-key',
    vendorId: 'chatgpt',
    vendorName: 'ChatGPT',
    ...sourceTabPatch
  }];
  const tabs = {
    listTabs: () => listedTabs,
    ensureTab: async ({ key, vendorId = null }) => {
      ensureTabCalls += 1;
      const existing = listedTabs.find((tab) => tab.key === key);
      if (existing) {
        if (vendorId && existing.vendorId !== vendorId) throw new Error('key_vendor_mismatch');
        return existing.id;
      }
      const created = { id: `tab-${key}`, key, vendorId: 'chatgpt', vendorName: 'ChatGPT' };
      listedTabs.push(created);
      return created.id;
    },
    createTab: async ({ key = null } = {}) => {
      createTabCalls += 1;
      const created = { id: `tab-${listedTabs.length + 1}`, key, vendorId: 'chatgpt', vendorName: 'ChatGPT' };
      listedTabs.push(created);
      return created.id;
    },
    closeTab: async () => true,
    getControllerById: () => controller,
    updateTabMeta: (tabId, patch) => {
      const tab = listedTabs.find(({ id }) => id === tabId);
      if (tab) Object.assign(tab, patch || {});
    }
  };
  const source = {
    id: 'source-1',
    identity: {
      provider: 'chatgpt',
      profileScopeId: 'profile-main',
      providerConversationId: 'thread-123'
    },
    key: 'thread-key',
    enabled: true,
    target: {
      kind: 'owned-conversation',
      location: {
        kind: 'standalone-conversation',
        conversationUrl: 'https://chatgpt.com/c/thread-123'
      }
    },
    ...sourcePatch
  };
  const transcriptSync = {
    ...(resolveSource ? { resolveSource } : {}),
    list: async () => {
      listCalls += 1;
      events.push(['list']);
      if (listError) throw listError;
      if (onList) {
        await onList({
          count: listCalls,
          setObservedUrl: (value) => { currentObservedUrl = value; }
        });
      }
      if (duplicateSource) return [source, structuredClone(source)];
      return sourceList === null ? [source] : sourceList;
    },
    sync: async (sourceId, trigger) => {
      statusAtSync = latestRuns.find((run) => run.status === 'success')?.status || null;
      events.push(['sync', sourceId, trigger]);
      return await syncImpl();
    },
    inspectSnapshot: async () => ({
      turnIds: inspectTurnIds,
      snapshotPath: path.join(stateDir, 'snapshot-fixture.json'),
      snapshotHash: 'f'.repeat(64),
      contentHash: 'e'.repeat(64),
      turnCount: inspectTurnIds.length,
      characterCount: 42
    })
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 'tab-thread',
    serverId: 'sid-transcript-continuation',
    stateDir,
    transcriptSync,
    onRunsChanged: (runs) => { latestRuns = runs; },
    getSettings: async () => ({
      maxInflightQueries,
      maxQueriesPerMinute: 100,
      minTabGapMs: 0,
      minGlobalGapMs: 0,
      showTabsByDefault: false
    }),
    getStatus: async ({ tabId }) => ({ ok: true, tabId, url: currentObservedUrl, blocked: false, promptVisible: true, tabs: tabs.listTabs() })
  });
  t.after(() => closeServerAndRemoveState(server, stateDir));
  return {
    port: server.address().port,
    events,
    source,
    setObservedUrl: (value) => { currentObservedUrl = value; },
    patchSourceTab: (patch) => Object.assign(listedTabs[0], patch || {}),
    getTabWorkCalls: () => ({ ensureTabCalls, createTabCalls }),
    getStatusAtSync: () => statusAtSync
  };
}

test('two concurrent queries cannot claim one run ID on different tabs', async t => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-claim-id-'));
  const file = path.join(stateDir, 'plan.md');
  await fs.writeFile(file, 'first row\nsecond row\n');
  let release;
  let reached;
  const held = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { reached = resolve; });
  const calls = [];
  const tabs = {
    listTabs: () => ['first', 'second'].map(key => ({ id: key, key, vendorId: 'chatgpt' })),
    ensureTab: async ({ key }) => {
      if (key === 'first') { reached(); await held; }
      return key;
    },
    getControllerById: key => ({
      query: async ({ prompt }) => {
        calls.push({ key, prompt });
        return { text: 'Received', meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
      }
    })
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(), stateDir, tabs, port: 0, token: 'secret',
    defaultTabId: 'first', serverId: 'claim-id', getStatus: async () => ({ ok: true }),
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0 })
  });
  t.after(async () => { release(); await closeServerAndRemoveState(server, stateDir); });
  const port = server.address().port;
  const runId = crypto.randomUUID();
  const submit = (key, startLine) => req({
    port, token: 'secret', method: 'POST', pth: '/query/compose',
    body: { key, runId, prompt: key, contextSelections: [{ path: file, startLine }] }
  });
  const first = submit('first', 1);
  await entered;
  const second = await submit('second', 2);
  release();
  const accepted = await first;
  assert.equal(accepted.res.status, 200);
  assert.equal(second.res.status, 409);
  assert.equal(second.data.error, 'run_id_conflict');
  assert.deepEqual(calls.map(c => c.key), ['first']);
  const saved = await readFinishedRun(t, port, runId);
  assert.equal(saved.logicalRequest.prompt, 'first');
  assert.equal(saved.materializedReplay.prompt, calls[0].prompt);
  assert.match(calls[0].prompt, /first row/);
  assert.doesNotMatch(calls[0].prompt, /second row/);
});

test('a redirected chat URL cannot receive selected file contents', async t => {
  const { port, events, setObservedUrl } = await startContinuationHttp(t);
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-excerpt-url-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const file = path.join(folder, 'short.txt');
  await fs.writeFile(file, 'Row one\nRow two');
  const body = {
    key: 'thread-key', chatUrl: 'https://chatgpt.com/c/thread-123', prompt: 'Follow up',
    contextSelections: [{ path: file, startLine: 2 }]
  };
  const post = () => req({ port, token: 'secret', method: 'POST', pth: '/query/compose', body });
  setObservedUrl('https://chatgpt.com/c/unrelated');
  const failed = await post();
  assert.equal(failed.res.status, 409);
  assert.equal(failed.data.failure.submission, 'not-submitted');
  assert.equal(events.filter(([kind]) => kind === 'query').length, 0);
  setObservedUrl(body.chatUrl);
  assert.equal((await post()).res.status, 200);
  assert.equal(events.filter(([kind]) => kind === 'query').length, 1);
});

test('a rejected reply cannot change where the next message on the key goes', async t => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-redirect-progress-'));
  const original = 'https://chatgpt.com/c/original';
  const redirect = 'https://chatgpt.com/c/redirect';
  const urls = [];
  const api = await startWaitKindsServer({ stateDir, controller: {
    prepareChatEntry: async ({ chatUrl }) => { urls.push(chatUrl); },
    getUrl: async () => original,
    query: async ({ prompt, onProgress }) => {
      if (prompt === 'Move') {
        await onProgress({ phase: 'waiting_for_response', conversationUrl: redirect });
        throw new Error('conversation_scope_mismatch');
      }
      return { text: 'Done', meta: { conversationUrl: original, completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
    }
  } });
  t.after(() => closeServerAndRemoveState(api.server, stateDir));
  const post = async (pth, body) => req({ port: api.port, token: 'secret', method: 'POST', pth, body });
  const first = await post('/query', { prompt: 'First', key: 'wait-kinds', chatUrl: original });
  assert.equal(first.res.status, 200);
  const replyToRunId = first.data.runId;
  const rejected = await post('/query/compose', { prompt: 'Move', replyToRunId });
  assert.equal(rejected.res.status, 409);
  assert.equal(rejected.data.error, 'conversation_scope_mismatch');
  const next = await post('/query/compose', { prompt: 'Next', replyToRunId });
  assert.equal(next.res.status, 200);
  assert.deepEqual(urls, [original, original, original]);
});

test('a queued reply checks the parent again before touching its tab', async t => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-queued-reply-'));
  const target = 'https://chatgpt.com/c/reply-destination';
  let release;
  const busy = new Promise(resolve => { release = resolve; });
  const touched = [];
  const tabs = {
    listTabs: () => ['first', 'busy'].map(key => ({ id: key, key, vendorId: 'chatgpt' })),
    ensureTab: async ({ key }) => key,
    getControllerById: key => ({
      getUrl: async () => key === 'first' ? target : 'https://chatgpt.com/c/another',
      prepareChatEntry: async () => touched.push('prepare'),
      query: async ({ prompt }) => {
        if (key === 'busy') await busy;
        else touched.push(prompt);
        return { text: 'Done', meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
      }
    })
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(), stateDir, port: 0, token: 'secret',
    tabs, defaultTabId: 'first', serverId: 'queued-reply', getStatus: async () => ({ ok: true }),
    getSettings: async () => ({ maxInflightQueries: 1, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0 })
  });
  t.after(async () => {
    release();
    await closeServerAndRemoveState(server, stateDir);
  });
  const port = server.address().port;
  const post = async (pth, body) => (await req({ port, token: 'secret', method: 'POST', pth, body })).data;
  const parent = await post('/query', { key: 'first', prompt: 'Initial question' });
  assert.ok(parent.runId);
  const holder = await post('/query', { key: 'busy', prompt: 'Hold slot', fireAndForget: true });
  await waitFor(() => server.getRuntimeState().inflightQueries === 1);
  const child = await post('/query/compose', { replyToRunId: parent.runId, prompt: 'Queued question', fireAndForget: true });
  assert.ok(child.runId);
  await waitFor(() => server.getRuntimeState().providerSlots.queued.some(r => r.runId === child.runId));
  const archived = await post('/runs/archive', { runId: parent.runId });
  assert.ok(archived.archivedAt);
  release();
  assert.equal((await readFinishedRun(t, port, holder.runId)).status, 'success');
  const failed = await readFinishedRun(t, port, child.runId);
  assert.equal(failed.status, 'error');
  assert.equal(failed.failure.code, 'run_reply_unavailable');
  assert.equal(failed.failure.submission, 'not-submitted');
  assert.deepEqual(touched, ['Initial question']);
});

test('a reply retry can acquire a transcript published after the first attempt', async t => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-publishing-'));
  const target = 'https://chatgpt.com/c/source-chat';
  const location = locationFromConversationUrl(target);
  const source = {
    id: 'published-source', enabled: true, key: 'existing', identity: identityFromOwnedLocation('profile-main', location),
    target: { kind: 'owned-conversation', location }
  };
  await fs.mkdir(path.join(stateDir, 'artifacts'));
  const responsePath = path.join(stateDir, 'artifacts', 'original.md');
  await fs.writeFile(responsePath, 'answer');
  const store = createRunStore(stateDir);
  for (const key of ['existing', 'another']) {
    await store.create({ id: key, key, kind: 'query', status: 'running', vendorId: 'chatgpt' });
    await store.finalize(key, {
      status: 'success', conversationUrl: target,
      outputManifest: { transcript: { state: 'pending', providerMessageId: 'assistant' } },
      completionReceipt: { version: 1, kind: 'assistant-response', conversationUrl: target, responsePath,
        responseSha256: crypto.createHash('sha256').update('answer').digest('hex'), capturedAt: Date.now() }
    });
  }
  let publish;
  const delay = new Promise(resolve => { publish = resolve; });
  let served = 'https://chatgpt.com/c/different';
  const delivered = [];
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(), stateDir, port: 0, token: 'secret',
    tabs: {
      listTabs: () => [{ key: source.key, id: 'tab', vendorId: 'chatgpt' }],
      ensureTab: async ({ key }) => { assert.equal(key, source.key); return 'tab'; },
      getControllerById: () => ({
        getUrl: async () => served, prepareChatEntry: async () => {},
        query: async ({ prompt }) => {
          delivered.push(prompt);
          return { text: 'Done', meta: { providerMessageId: 'assistant', conversationUrl: served,
            completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
        }
      })
    },
    defaultTabId: 'tab', serverId: 'reply-source', getStatus: async () => ({ ok: true }),
    getSettings: async () => ({ maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0 }),
    transcriptSync: {
      list: async () => [source], resolveSource: async () => ({ status: 'resolved', source }),
      sync: async () => { await delay; return { source, outcome: { kind: 'complete', snapshot: {} } }; },
      inspectSnapshot: async () => ({ turnIds: ['assistant'] })
    }
  });
  t.after(async () => { publish(); await closeServerAndRemoveState(server, stateDir); });
  const port = server.address().port;
  const post = (pth, body) => req({ port, token: 'secret', method: 'POST', pth, body });
  const failed = await post('/query/compose', { replyToRunId: 'existing', prompt: 'Same source' });
  assert.equal(failed.data.failure.submission, 'not-submitted');
  publish();
  await waitFor(async () => (await server.getRun({ runId: 'another' })).outputManifest.transcript.state === 'ready');
  served = target;
  const retry = await post('/runs/retry', { runId: failed.data.runId });
  assert.equal(retry.res.status, 200);
  const alias = await post('/query/compose', { replyToRunId: 'another', prompt: 'Other key' });
  assert.equal(alias.res.status, 200);
  const saved = await readFinishedRun(t, port, alias.data.runId);
  assert.equal(saved.logicalRequest.liveSourceId, source.id);
  assert.equal(saved.key, source.key);
  source.enabled = false;
  const disabled = await post('/runs/retry', { runId: failed.data.runId });
  assert.equal(disabled.data.error, 'conversation-not-live-bound');
  assert.deepEqual(delivered, ['Same source', 'Other key']);
});

test('run replies preserve the live binding and refuse a redirected or disabled chat', async t => {
  const { port, source, events, setObservedUrl } = await startContinuationHttp(t);
  const send = (body, pth = '/query/compose') => req({ port, token: 'secret', method: 'POST', pth, body });
  const first = await send({
    prompt: 'First turn', liveSourceId: source.id, key: source.key, chatUrl: source.target.location.conversationUrl
  }, '/query');
  assert.equal(first.res.status, 200);
  const reply = { replyToRunId: first.data.runId, prompt: 'Follow up' };
  const next = await send(reply);
  assert.equal(next.res.status, 200);
  assert.notEqual(first.data.runId, next.data.runId);
  const saved = (await send({ runId: next.data.runId }, '/runs/get')).data.run;
  assert.equal(saved.logicalRequest.replyToRunId, first.data.runId);
  assert.equal(saved.logicalRequest.liveSourceId, source.id);
  assert.equal(saved.logicalRequest.key, source.key);
  assert.equal(saved.logicalRequest.chatUrl, source.target.location.conversationUrl);
  assert.equal(saved.materializedReplay.prompt, 'Follow up');
  assert.equal(saved.retryOf, null);
  setObservedUrl('https://chatgpt.com/c/other');
  const moved = await send(reply);
  assert.equal(moved.res.status, 409);
  assert.equal(moved.data.failure.submission, 'not-submitted');
  source.enabled = false;
  setObservedUrl(source.target.location.conversationUrl);
  const disabled = await send(reply);
  assert.equal(disabled.data.error, 'conversation-not-live-bound');
  assert.equal((await send({ runId: moved.data.runId }, '/runs/retry')).data.error, 'conversation-not-live-bound');
  assert.equal(events.filter(([name]) => name === 'query').length, 2);
});

test('run replies refuse unverified destinations, stale files, competing selectors and archived runs', async t => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-parent-'));
  const store = createRunStore(stateDir);
  const chatUrl = 'https://chatgpt.com/c/original';
  const text = 'Saved answer';
  await fs.mkdir(path.join(stateDir, 'artifacts'));
  const responsePath = path.join(stateDir, 'artifacts', 'result.md');
  await fs.writeFile(responsePath, text);
  for (const [id, url] of [['parent', chatUrl], ['archived', chatUrl], ['other', 'https://chatgpt.com/c/different'],
    ['shared', 'https://chatgpt.com/share/original'], ['missing', null], ['wrong-provider', 'https://gemini.google.com/app/1234']]) {
    await store.create({ id, kind: 'query', status: 'running', key: 'wait-kinds', vendorId: 'chatgpt' });
    await store.finalize(id, {
      status: 'success', conversationUrl: id === 'other' ? chatUrl : url,
      completionReceipt: { version: 1, kind: 'assistant-response', conversationUrl: url,
        responsePath, responseSha256: crypto.createHash('sha256').update(text).digest('hex'), capturedAt: Date.now() }
    });
  }
  await store.archive('archived');
  await store.create({ id: 'failed', kind: 'query', status: 'running', key: 'wait-kinds', vendorId: 'chatgpt', conversationUrl: chatUrl });
  await store.finalize('failed', { status: 'error', failure: { step: 'send', code: 'send_unconfirmed', submission: 'unknown' } });
  const sent = [];
  const navigations = [];
  let served = chatUrl;
  const api = await startWaitKindsServer({ stateDir, controller: {
    prepareChatEntry: async ({ chatUrl }) => { navigations.push(chatUrl); },
    getUrl: async () => served,
    query: async args => {
      sent.push(args);
      return { text: 'Next answer', meta: { conversationUrl: served, completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
    }
  } });
  t.after(() => closeServerAndRemoveState(api.server, stateDir));
  const reply = (extra, pth = '/query/compose') => req({
    port: api.port, token: 'secret', method: 'POST', pth, body: { prompt: 'Next', replyToRunId: 'parent', ...extra }
  });
  for (const replyToRunId of ['archived', 'other', 'shared', 'missing', 'wrong-provider', 'failed', 'absent', null, '  ']) {
    const refused = await reply({ replyToRunId });
    assert.ok([400, 404, 409].includes(refused.res.status), String(replyToRunId));
    assert.doesNotMatch(JSON.stringify(refused.data), /Saved answer|result\.md|original/);
  }
  for (const name of ['key', 'tabId', 'chatUrl', 'projectUrl', 'model', 'vendorId', 'profileScopeId', 'liveSourceId', 'imageGeneration']) {
    assert.equal((await reply({ [name]: 'other' })).data.error, 'selector_conflict', name);
  }
  assert.equal((await reply({}, '/query/compose?tabId=conflict')).data.error, 'selector_conflict');
  assert.equal((await reply({}, '/research')).data.error, 'selector_conflict');
  await fs.writeFile(responsePath, 'Edited');
  assert.equal((await reply({ replyToRunId: 'archived' })).data.error, 'run_reply_unavailable');
  assert.equal((await reply({})).data.error, 'run_answer_changed');
  assert.equal(sent.length, 0);
  assert.deepEqual(navigations, []);
  await fs.writeFile(responsePath, text);
  served = 'https://chatgpt.com/c/other';
  assert.equal((await reply({})).data.error, 'run_location_mismatch');
  assert.equal(sent.length, 0);
  served = chatUrl;
  const ok = await reply({ fireAndForget: true });
  assert.equal(ok.res.status, 202);
  const stored = await readFinishedRun(t, api.port, ok.data.runId);
  assert.equal(stored.status, 'success');
  assert.equal(stored.conversationUrl, chatUrl);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].expectedConversationUrl, chatUrl);
  assert.deepEqual(navigations, [chatUrl, chatUrl]);
});

test('http-api: receipt-backed continuation and retry invoke the same post-query sync without downgrading success', async (t) => {
  const assertLiveSequence = (events) => {
    const queryIndex = events.findIndex(([kind]) => kind === 'query');
    const lastListIndex = events.findLastIndex(([kind], index) => kind === 'list' && index < queryIndex);
    assert.equal(events.filter(([kind]) => kind === 'list').length, 2);
    assert.ok(lastListIndex >= 0 && lastListIndex < queryIndex - 1);
    assert.equal(events[queryIndex - 1][0], 'get-url');
    assert.deepEqual(events.at(-1), ['sync', 'source-1', 'post-query']);
  };
  const privateSyncError = new Error('PRIVATE transcript /Users/private/export.zip <div>secret</div>');
  privateSyncError.data = { path: '/Users/private/export.zip', transcript: 'PRIVATE' };
  const started = await startContinuationHttp(t, {
    syncImpl: async () => { throw privateSyncError; }
  });
  const query = await req({
    port: started.port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: {
      source: 'mcp',
      liveSourceId: 'source-1',
      key: 'thread-key',
      chatUrl: 'https://chatgpt.com/c/thread-123',
      prompt: 'harmless continuation'
    }
  });
  assert.equal(query.res.status, 200);
  assert.equal(query.data.result.text, 'receipt-backed continuation');
  await waitFor(() => started.getStatusAtSync() === 'success');
  assert.equal(started.getStatusAtSync(), 'success');
  assertLiveSequence(started.events);
  assert.equal(started.events.find(([kind]) => kind === 'prepare')[1], 'https://chatgpt.com/c/thread-123');
  assert.doesNotMatch(JSON.stringify(query.data), /PRIVATE|export\.zip|\/Users\/private|<div>/);

  const persisted = await req({
    port: started.port,
    token: 'secret',
    method: 'POST',
    pth: '/runs/get',
    body: { runId: query.data.runId }
  });
  assert.equal(persisted.data.run.status, 'success');
  assert.equal(persisted.data.run.completionReceipt.kind, 'assistant-response');

  const beforeRetry = started.events.length;
  const retried = await req({
    port: started.port,
    token: 'secret',
    method: 'POST',
    pth: '/runs/retry',
    body: { runId: query.data.runId, source: 'mcp' }
  });
  assert.equal(retried.res.status, 200);
  assert.equal(retried.data.result.text, 'receipt-backed continuation');
  await waitFor(() => started.events.slice(beforeRetry).some(([kind]) => kind === 'sync'));
  assertLiveSequence(started.events.slice(beforeRetry));
});

test('http-api: explicit live continuation binding fails before any provider mutation', async (t) => {
  const privateLookupError = new Error('PRIVATE transcript /Users/private/export.zip <div>secret</div>');
  privateLookupError.data = { transcript: 'PRIVATE', path: '/Users/private/export.zip' };
  const cases = [
    ['unknown source', { liveSourceId: 'source-missing', key: 'thread-key', chatUrl: 'https://chatgpt.com/c/thread-123' }, {}],
    ['disabled source', { liveSourceId: 'source-1', key: 'thread-key', chatUrl: 'https://chatgpt.com/c/thread-123' }, { sourcePatch: { enabled: false } }],
    ['key mismatch', { liveSourceId: 'source-1', key: 'wrong-key', chatUrl: 'https://chatgpt.com/c/thread-123' }, {}],
    ['padded request key', { liveSourceId: 'source-1', key: ' thread-key ', chatUrl: 'https://chatgpt.com/c/thread-123' }, {}],
    ['control-bearing request key', { liveSourceId: 'source-1', key: 'thread-key\n', chatUrl: 'https://chatgpt.com/c/thread-123' }, {}],
    ['corrupt stored key', { liveSourceId: 'source-1', key: 'thread-key', chatUrl: 'https://chatgpt.com/c/thread-123' }, {
      sourcePatch: { key: 'thread-key\n' },
      sourceTabPatch: { key: 'thread-key\n' }
    }],
    ['URL mismatch', { liveSourceId: 'source-1', key: 'thread-key', chatUrl: 'https://chatgpt.com/c/different-thread' }, {}],
    ['missing key', { liveSourceId: 'source-1', chatUrl: 'https://chatgpt.com/c/thread-123' }, {}],
    ['source target mismatch', { liveSourceId: 'source-1', key: 'thread-key', chatUrl: 'https://chatgpt.com/c/thread-123' }, {
      sourcePatch: {
        target: {
          kind: 'owned-conversation',
          location: {
            kind: 'standalone-conversation',
            conversationUrl: 'https://chatgpt.com/c/different-thread'
          }
        }
      }
    }],
    ['duplicate exact source', { liveSourceId: 'source-1', key: 'thread-key', chatUrl: 'https://chatgpt.com/c/thread-123' }, { duplicateSource: true }],
    ['private lookup failure', { liveSourceId: 'source-1', key: 'thread-key', chatUrl: 'https://chatgpt.com/c/thread-123' }, { listError: privateLookupError }]
  ];
  for (const [name, binding, options] of cases) {
    await t.test(name, async (subtest) => {
      const started = await startContinuationHttp(subtest, options);
      const response = await req({
        port: started.port,
        token: 'secret',
        method: 'POST',
        pth: '/query',
        body: { ...binding, prompt: 'must not be sent' }
      });

      assert.equal(response.res.status, 409);
      assert.deepEqual(response.data, { error: 'conversation-not-live-bound' });
      assert.doesNotMatch(JSON.stringify(response.data), /PRIVATE|export\.zip|\/Users\/private|<div>/);
      assert.equal(started.events.some(([kind]) => ['prepare', 'query', 'sync'].includes(kind)), false);
      assert.deepEqual(started.getTabWorkCalls(), { ensureTabCalls: 0, createTabCalls: 0 });
      const runs = await req({
        port: started.port,
        token: 'secret',
        method: 'POST',
        pth: '/runs/list',
        body: { includeArchived: true }
      });
      assert.equal(runs.res.status, 200);
      assert.deepEqual(runs.data.runs, []);
    });
  }
});

test('http-api: live continuation preserves safe transcript-store failures without leaking details', async (t) => {
  const privateLookupError = new Error('PRIVATE transcript /Users/private/export.zip <div>secret</div>');
  privateLookupError.code = 'transcript_store_io';
  privateLookupError.data = { transcript: 'PRIVATE', path: '/Users/private/export.zip' };
  const started = await startContinuationHttp(t, { listError: privateLookupError });

  const response = await req({
    port: started.port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: {
      liveSourceId: 'source-1',
      key: 'thread-key',
      chatUrl: 'https://chatgpt.com/c/thread-123',
      prompt: 'must not be sent'
    }
  });

  assert.equal(response.res.status, 500);
  assert.deepEqual(response.data, { error: 'transcript_store_io' });
  assert.doesNotMatch(JSON.stringify(response.data), /PRIVATE|export\.zip|\/Users\/private|<div>/);
  assert.equal(started.events.some(([kind]) => ['prepare', 'query', 'sync'].includes(kind)), false);
});

test('http-api: queued same-tab navigation cannot replace the query route before durable affinity capture', async (t) => {
  const ownedUrl = 'https://chatgpt.com/c/thread-123';
  const foreignUrl = 'https://chatgpt.com/c/foreign-queued-route';
  const started = await startContinuationHttp(t, {
    observedUrl: ownedUrl,
    queryResultUrl: ownedUrl,
    queuedNavigationUrl: foreignUrl
  });

  const response = await req({
    port: started.port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: {
      liveSourceId: 'source-1',
      key: 'thread-key',
      chatUrl: ownedUrl,
      prompt: 'harmless continuation'
    }
  });

  assert.equal(response.res.status, 200);
  const persisted = await req({
    port: started.port,
    token: 'secret',
    method: 'POST',
    pth: '/runs/get',
    body: { runId: response.data.runId }
  });
  assert.equal(persisted.data.run.conversationUrl, ownedUrl);
  assert.equal(persisted.data.run.completionReceipt.conversationUrl, ownedUrl);
  assert.deepEqual(started.events.find(([kind]) => kind === 'queued-navigate'), ['queued-navigate', foreignUrl]);
});

test('http-api: live continuation rejects competing route selectors before tab or run work', async (t) => {
  const cases = [
    ['body tab', '/query', { tabId: 'tab-other' }],
    ['query-string tab', '/query?tabId=tab-other', {}],
    ['model', '/query', { model: 'chatgpt' }],
    ['vendor', '/query', { vendorId: 'chatgpt' }],
    ['project', '/query', { projectUrl: 'https://chatgpt.com/g/g-project/project' }],
    ['image generation', '/query', { imageGeneration: true }]
  ];
  for (const [name, pth, selector] of cases) {
    await t.test(name, async (subtest) => {
      const started = await startContinuationHttp(subtest);
      const response = await req({
        port: started.port,
        token: 'secret',
        method: 'POST',
        pth,
        body: {
          liveSourceId: 'source-1',
          key: 'thread-key',
          chatUrl: 'https://chatgpt.com/c/thread-123',
          prompt: 'must not cross route authority',
          ...selector
        }
      });

      assert.equal(response.res.status, 409);
      assert.deepEqual(response.data, { error: 'conversation-not-live-bound' });
      assert.deepEqual(started.events, []);
      assert.deepEqual(started.getTabWorkCalls(), { ensureTabCalls: 0, createTabCalls: 0 });
      const runs = await req({
        port: started.port,
        token: 'secret',
        method: 'POST',
        pth: '/runs/list',
        body: { includeArchived: true }
      });
      assert.deepEqual(runs.data.runs, []);
    });
  }
});

test('http-api: live continuation rejects a non-ChatGPT tab occupying the source key before run or provider work', async (t) => {
  const started = await startContinuationHttp(t, {
    sourceTabPatch: { vendorId: 'claude', vendorName: 'Claude' }
  });
  const response = await req({
    port: started.port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: {
      liveSourceId: 'source-1',
      key: 'thread-key',
      chatUrl: 'https://chatgpt.com/c/thread-123',
      prompt: 'must stay on the tracked ChatGPT key'
    }
  });

  assert.equal(response.res.status, 409);
  assert.deepEqual(response.data, { error: 'conversation-not-live-bound' });
  assert.equal(started.events.some(([kind]) => ['prepare', 'query', 'sync'].includes(kind)), false);
  assert.deepEqual(started.getTabWorkCalls(), { ensureTabCalls: 0, createTabCalls: 0 });
  const runs = await req({
    port: started.port,
    token: 'secret',
    method: 'POST',
    pth: '/runs/list',
    body: { includeArchived: true }
  });
  assert.deepEqual(runs.data.runs, []);
});

test('http-api: live continuation rechecks the served route before provider send', async (t) => {
  const started = await startContinuationHttp(t, {
    observedUrl: 'https://chatgpt.com/c/different-thread'
  });
  const response = await req({
    port: started.port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: {
      liveSourceId: 'source-1',
      key: 'thread-key',
      chatUrl: 'https://chatgpt.com/c/thread-123',
      prompt: 'must not cross the redirect'
    }
  });

  assert.equal(response.res.status, 409);
  assert.deepEqual(response.data, { error: 'conversation-not-live-bound', runId: response.data.runId, failure: { step: 'navigate', code: 'conversation-not-live-bound', submission: 'not-submitted' } });
  const responseRun = (await req({ port: started.port, token: 'secret', method: 'POST', pth: '/runs/get', body: { runId: response.data.runId } })).data.run;
  assert.deepEqual(responseRun.failure, response.data.failure);
  assert.equal(started.events.some(([kind]) => kind === 'prepare'), true);
  assert.equal(started.events.some(([kind]) => kind === 'query' || kind === 'sync'), false);
});

test('http-api: live continuation reads the served route after the final source recheck', async (t) => {
  const started = await startContinuationHttp(t, {
    onList: async ({ count, setObservedUrl }) => {
      if (count === 2) setObservedUrl('https://chatgpt.com/c/different-thread');
    }
  });
  const response = await req({
    port: started.port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: {
      liveSourceId: 'source-1',
      key: 'thread-key',
      chatUrl: 'https://chatgpt.com/c/thread-123',
      prompt: 'must not cross a concurrent route change'
    }
  });

  assert.equal(response.res.status, 409);
  assert.deepEqual(response.data, { error: 'conversation-not-live-bound', runId: response.data.runId, failure: { step: 'navigate', code: 'conversation-not-live-bound', submission: 'not-submitted' } });
  const responseRun = (await req({ port: started.port, token: 'secret', method: 'POST', pth: '/runs/get', body: { runId: response.data.runId } })).data.run;
  assert.deepEqual(responseRun.failure, response.data.failure);
  const secondListIndex = started.events.findLastIndex(([kind]) => kind === 'list');
  const servedReadIndex = started.events.findLastIndex(([kind]) => kind === 'get-url');
  assert.ok(secondListIndex >= 0 && servedReadIndex > secondListIndex);
  assert.equal(started.events.some(([kind]) => kind === 'query' || kind === 'sync'), false);
});

test('http-api: retry persists and revalidates an explicit live continuation binding', async (t) => {
  const started = await startContinuationHttp(t);
  const query = await req({
    port: started.port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: {
      liveSourceId: 'source-1',
      key: 'thread-key',
      chatUrl: 'https://chatgpt.com/c/thread-123',
      prompt: 'valid live continuation'
    }
  });
  assert.equal(query.res.status, 200);
  const persisted = await req({
    port: started.port,
    token: 'secret',
    method: 'POST',
    pth: '/runs/get',
    body: { runId: query.data.runId }
  });
  assert.equal(persisted.data.run.logicalRequest.liveSourceId, 'source-1');

  started.source.enabled = false;
  started.events.length = 0;
  const retry = await req({
    port: started.port,
    token: 'secret',
    method: 'POST',
    pth: '/runs/retry',
    body: { runId: query.data.runId }
  });

  assert.equal(retry.res.status, 409);
  assert.deepEqual(retry.data, { error: 'conversation-not-live-bound' });
  assert.equal(started.events.some(([kind]) => ['prepare', 'query', 'sync'].includes(kind)), false);
});

test('http-api: retry rejects a non-ChatGPT tab occupying the durable source key before tab or run work', async (t) => {
  const started = await startContinuationHttp(t);
  const query = await req({
    port: started.port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: {
      liveSourceId: 'source-1',
      key: 'thread-key',
      chatUrl: 'https://chatgpt.com/c/thread-123',
      prompt: 'valid live continuation'
    }
  });
  assert.equal(query.res.status, 200);

  started.patchSourceTab({ vendorId: 'claude', vendorName: 'Claude' });
  started.events.length = 0;
  const tabWorkBefore = started.getTabWorkCalls();
  const retry = await req({
    port: started.port,
    token: 'secret',
    method: 'POST',
    pth: '/runs/retry',
    body: { runId: query.data.runId }
  });

  assert.equal(retry.res.status, 409);
  assert.deepEqual(retry.data, { error: 'conversation-not-live-bound' });
  assert.deepEqual(started.events, [['list']]);
  assert.deepEqual(started.getTabWorkCalls(), tabWorkBefore);
  const runs = await req({
    port: started.port,
    token: 'secret',
    method: 'POST',
    pth: '/runs/list',
    body: { includeArchived: true }
  });
  assert.equal(runs.data.runs.length, 1);
});

test('http-api: retry rechecks the served route before provider send', async (t) => {
  const started = await startContinuationHttp(t, {
    navigationResultUrl: 'https://chatgpt.com/c/different-thread'
  });
  const query = await req({
    port: started.port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: {
      liveSourceId: 'source-1',
      key: 'thread-key',
      chatUrl: 'https://chatgpt.com/c/thread-123',
      prompt: 'valid live continuation'
    }
  });
  assert.equal(query.res.status, 200);

  started.setObservedUrl('https://chatgpt.com/');
  started.events.length = 0;
  const retry = await req({
    port: started.port,
    token: 'secret',
    method: 'POST',
    pth: '/runs/retry',
    body: { runId: query.data.runId }
  });

  assert.equal(retry.res.status, 409);
  assert.deepEqual(retry.data, { error: 'conversation-not-live-bound', runId: retry.data.runId, retryOf: query.data.runId, failure: { step: 'navigate', code: 'conversation-not-live-bound', submission: 'not-submitted' } });
  const retryRun = (await req({ port: started.port, token: 'secret', method: 'POST', pth: '/runs/get', body: { runId: retry.data.runId } })).data.run;
  assert.deepEqual(retryRun.failure, retry.data.failure);
  assert.notEqual(retry.data.runId, query.data.runId);
  assert.equal(started.events.some(([kind]) => kind === 'navigate'), true);
  assert.equal(started.events.some(([kind]) => kind === 'query' || kind === 'sync'), false);
});

test('http-api: a live continuation refuses post-send route drift before recording success or syncing', async (t) => {
  const started = await startContinuationHttp(t, {
    queryResultUrl: 'https://chatgpt.com/c/different-thread'
  });
  const response = await req({
    port: started.port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: {
      liveSourceId: 'source-1',
      key: 'thread-key',
      chatUrl: 'https://chatgpt.com/c/thread-123',
      prompt: 'route-bound continuation'
    }
  });

  assert.equal(response.res.status, 409);
  assert.deepEqual(response.data, { error: 'conversation-not-live-bound', runId: response.data.runId, failure: { step: 'finalize', code: 'conversation-not-live-bound', submission: 'submitted' } });
  const responseRun = (await req({ port: started.port, token: 'secret', method: 'POST', pth: '/runs/get', body: { runId: response.data.runId } })).data.run;
  assert.deepEqual(responseRun.failure, response.data.failure);
  assert.equal(started.events.some(([kind]) => kind === 'query'), true);
  assert.equal(started.events.some(([kind]) => kind === 'sync'), false);
  const runs = await req({
    port: started.port,
    token: 'secret',
    method: 'POST',
    pth: '/runs/list',
    body: { includeArchived: true }
  });
  assert.equal(runs.data.runs.length, 1);
  assert.equal(runs.data.runs[0].status, 'error');
});

test('http-api: generic queries preserve non-library behavior and provider failures never sync', async (t) => {
  await t.test('a generic query beside a different thread', async (t) => {
    const generic = await startContinuationHttp(t, {
      observedUrl: 'https://chatgpt.com/c/different-thread'
    });
    const response = await req({
      port: generic.port,
      token: 'secret',
      method: 'POST',
      pth: '/query',
      body: {
        key: 'thread-key',
        chatUrl: 'https://chatgpt.com/c/thread-123',
        prompt: 'must stay exact'
      }
    });
    assert.equal(response.res.status, 200);
    assert.equal(generic.events.some(([kind]) => kind === 'list' || kind === 'sync'), false);
    const genericRun = await req({
      port: generic.port,
      token: 'secret',
      method: 'POST',
      pth: '/runs/get',
      body: { runId: response.data.runId }
    });
    assert.equal(Object.hasOwn(genericRun.data.run.logicalRequest, 'liveSourceId'), false);
  });

  await t.test('a provider failure', async (t) => {
    const providerError = new Error('timeout_waiting_for_response');
    const failed = await startContinuationHttp(t, { queryError: providerError });
    const failedResponse = await req({
      port: failed.port,
      token: 'secret',
      method: 'POST',
      pth: '/query',
      body: {
        key: 'thread-key',
        chatUrl: 'https://chatgpt.com/c/thread-123',
        prompt: 'provider failure'
      }
    });
    assert.equal(failedResponse.res.status, 408);
    assert.equal(failed.events.some(([kind]) => kind === 'list' || kind === 'sync'), false);
  });
});

test('http-api: post-query sync keeps its key reserved after releasing the provider slot', { timeout: 10_000 }, async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-key-reserved-'));
  const conversationUrl = 'https://chatgpt.com/c/44444444-4444-8444-8444-444444444444';
  const location = locationFromConversationUrl(conversationUrl);
  const providerTabOperations = createProviderTabOperationLeases();
  let releaseCapture;
  const captureGate = new Promise((resolve) => { releaseCapture = resolve; });
  const rawTurns = [
    { ordinal: 0, providerMessageId: 'message-1', role: 'user', text: 'Fixture prompt' },
    { ordinal: 1, providerMessageId: 'message-2', role: 'assistant', text: 'Fixture reply' }
  ];
  const capture = {
    status: 'complete',
    conversationUrl,
    capturedAt: '2026-08-08T12:00:00.000Z',
    rawTurns,
    evidence: {
      topBoundary: true,
      bottomBoundary: true,
      orderedWindowStitching: true,
      scrollPasses: 1,
      windowCount: 1,
      messageCount: rawTurns.length,
      providerIdCount: rawTurns.length,
      byteCount: 42
    }
  };
  const captureEntered = Promise.withResolvers();
  const controller = {
    runExclusive: async (operation) => await operation(),
    prepareChatEntry: async () => {},
    query: async () => ({ text: 'receipt-backed continuation', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } }),
    getUrl: async () => conversationUrl,
    captureConversation: async () => {
      captureEntered.resolve();
      await captureGate;
      return capture;
    }
  };
  const listedTabs = [{ id: 't0', key: 'gated-key', vendorId: 'chatgpt', vendorName: 'ChatGPT' }];
  const tabs = {
    listTabs: () => listedTabs,
    ensureTab: async ({ key }) => listedTabs.find((tab) => tab.key === key)?.id || 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller,
    updateTabMeta: () => {}
  };
  const blobs = createPrivateLibraryBlobStore({ stateDir });
  const store = createTranscriptStore({ stateDir, blobs });
  const transcriptSync = createTranscriptSyncService({
    store,
    blobs,
    capture: createProviderTranscriptCapturePort({ tabs, providerTabOperations }),
    providerTabOperations
  });
  await transcriptSync.track({
    label: 'Gated fixture',
    tags: [],
    key: 'gated-key',
    identity: identityFromOwnedLocation('profile-main', location),
    location
  });
  const server = await startHttpApi({
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-key-reserved',
    stateDir,
    transcriptSync,
    providerTabOperations,
    getSettings: async () => ({
      maxInflightQueries: 1,
      maxQueriesPerMinute: 100,
      minTabGapMs: 0,
      minGlobalGapMs: 0,
      showTabsByDefault: false
    }),
    getStatus: async () => ({ ok: true, url: conversationUrl, blocked: false })
  });
  t.after(async () => {
    releaseCapture?.();
    await closeServerAndRemoveState(server, stateDir);
  });

  const submitted = await req({
    port: server.address().port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { key: 'gated-key', chatUrl: conversationUrl, prompt: 'gated continuation', fireAndForget: true }
  });
  assert.equal(submitted.res.status, 202);
  await captureEntered.promise;
  assert.equal(server.getRuntimeState().providerSlots.activeLeases.length, 0);
  assert.ok(providerTabOperations.current('key:gated-key'));

  const conflicting = await req({
    port: server.address().port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { key: 'gated-key', chatUrl: conversationUrl, prompt: 'must wait' }
  });
  assert.equal(conflicting.res.status, 409);
  assert.equal(conflicting.data.error, 'tab_busy');

  releaseCapture();
  await waitFor(async () => {
    const status = await req({ port: server.address().port, token: 'secret', method: 'GET', pth: '/status' });
    return status.data.activeQuery === null;
  });
  await waitFor(() => providerTabOperations.snapshot().length === 0);
});

test('http-api: post-query sync re-enters shared tab ownership and publishes a real snapshot', { timeout: 20_000 }, async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-real-post-sync-'));
  const conversationUrl = 'https://chatgpt.com/c/33333333-3333-8333-8333-333333333333';
  const location = locationFromConversationUrl(conversationUrl);
  const providerTabOperations = createProviderTabOperationLeases();
  const rawTurns = [
    { ordinal: 0, providerMessageId: 'message-1', role: 'user', text: 'Fixture prompt' },
    { ordinal: 1, providerMessageId: 'message-2', role: 'assistant', text: 'Fixture reply' }
  ];
  const capture = {
    status: 'complete',
    conversationUrl,
    capturedAt: '2026-08-08T12:00:00.000Z',
    rawTurns,
    evidence: {
      topBoundary: true,
      bottomBoundary: true,
      orderedWindowStitching: true,
      scrollPasses: 2,
      windowCount: 1,
      messageCount: rawTurns.length,
      providerIdCount: rawTurns.length,
      byteCount: rawTurns.reduce((total, turn) => total +
        Buffer.byteLength(turn.role) +
        Buffer.byteLength(turn.text) +
        Buffer.byteLength(turn.providerMessageId), 0)
    }
  };
  let captureCalls = 0;
  let currentUrl = conversationUrl;
  const controller = {
    runExclusive: async (operation) => await operation(),
    prepareChatEntry: async ({ chatUrl }) => { currentUrl = chatUrl; },
    query: async () => ({
      text: rawTurns[1].text,
      codeBlocks: [],
      meta: { providerMessageId: rawTurns[1].providerMessageId, completionEvidence: { source: 'assistant-node', observedAt: 1 } }
    }),
    getUrl: async () => currentUrl,
    captureConversation: async () => {
      captureCalls += 1;
      // The key stays exclusively held while the detached publication
      // captures — by the sync's own reservation, or still by the query's
      // during the release/re-reserve transition.
      assert.ok(providerTabOperations.current('key:live-key'));
      return capture;
    }
  };
  const listedTabs = [{
    id: 't0',
    key: 'live-key',
    vendorId: 'chatgpt',
    vendorName: 'ChatGPT'
  }];
  const tabs = {
    listTabs: () => listedTabs,
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller,
    updateTabMeta: () => {}
  };
  const blobs = createPrivateLibraryBlobStore({ stateDir });
  const store = createTranscriptStore({ stateDir, blobs });
  const transcriptSync = createTranscriptSyncService({
    store,
    blobs,
    capture: createProviderTranscriptCapturePort({ tabs, providerTabOperations }),
    providerTabOperations
  });
  const source = await transcriptSync.track({
    label: 'Live fixture',
    tags: [],
    key: 'live-key',
    identity: identityFromOwnedLocation('profile-main', location),
    location
  });
  const server = await startHttpApi({
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-real-post-sync',
    stateDir,
    transcriptSync,
    providerTabOperations,
    getSettings: async () => ({
      maxInflightQueries: 1,
      maxQueriesPerMinute: 100,
      minTabGapMs: 0,
      minGlobalGapMs: 0,
      showTabsByDefault: false
    }),
    getStatus: async () => ({ ok: true, url: currentUrl, blocked: false })
  });
  t.after(() => closeServerAndRemoveState(server, stateDir));

  const response = await req({
    port: server.address().port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: {
      liveSourceId: source.id,
      key: 'live-key',
      chatUrl: conversationUrl,
      prompt: 'harmless continuation fixture'
    }
  });

  assert.equal(response.res.status, 200);
  const record = await readFinishedRun(t, server.address().port, response.data.runId);
  assert.equal(captureCalls, 1);
  const [updated] = await transcriptSync.list();
  assert.equal(updated.latestLiveSnapshot?.kind, 'snapshot');
  await waitFor(() => providerTabOperations.snapshot().length === 0);
  assert.deepEqual(providerTabOperations.snapshot(), []);

  // The run record's transcript block reaches `ready` with a real local path
  // whose file exists on disk.
  const transcript = record.outputManifest.transcript;
  assert.equal(transcript.state, 'ready');
  assert.equal(response.data.providerMessageId, rawTurns[1].providerMessageId);
  assert.equal(typeof transcript.snapshotPath, 'string');
  const snapshotFile = await fs.readFile(transcript.snapshotPath, 'utf8');
  assert.match(snapshotFile, /Fixture reply/);
  assert.equal(transcript.turnCount, 2);
});

test('http-api: status returns getStatus output', async (t) => {
  const tabs = { listTabs: () => [], ensureTab: async () => 't1', createTab: async () => 't1', closeTab: async () => true, getControllerById: () => ({}) };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir: '/tmp',
    getStatus: async () => ({ ok: true, url: 'https://chatgpt.com/', blocked: false })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const { res, data } = await req({ port, token: 'secret', method: 'GET', pth: '/status' });
  assert.equal(res.status, 200);
  assert.equal(data.ok, true);
  assert.equal(data.url, 'https://chatgpt.com/');
});

test('http-api: status surfaces active query runtime and stop can cancel it', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-status-active-'));
  let releaseQuery = null;
  let stopCalls = 0;
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async ({ onProgress }) => {
      await onProgress?.({
        phase: 'reconciling_response',
        responseDebug: {
          version: 1,
          softDeadlineMs: 1_000,
          reconcileGraceMs: 500,
          hardDeadlineMs: 1_500,
          elapsedMs: 1_200,
          count: 0,
          stop: true,
          textPreview: 'PRIVATE RESPONSE TEXT'
        }
      });
      await new Promise((_, reject) => {
        releaseQuery = () => {
          const err = new Error('query_aborted');
          err.data = { reason: 'user_stop' };
          reject(err);
        };
      });
    },
    requestStop: async () => {
      stopCalls += 1;
      releaseQuery?.();
      return { ok: true, requested: true, clicked: true };
    }
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false }),
    getStatus: async ({ tabId }) => ({ ok: true, tabId, url: 'https://chatgpt.com/', blocked: false, promptVisible: true, kind: null, tabs: tabs.listTabs() })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const qPromise = req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { prompt: 'hello from control center' }
  });
  await waitFor(() => releaseQuery);

  const st1 = await req({ port, token: 'secret', method: 'GET', pth: '/status' });
  assert.equal(st1.res.status, 200);
  assert.equal(st1.data.activeQuery?.tabId, 't0');
  assert.equal(st1.data.activeQuery?.kind, 'query');
  assert.match(st1.data.activeQuery?.promptPreview || '', /hello from control center/);
  assert.equal(st1.data.runtime?.activeQueries?.length, 1);
  const runId = st1.data.activeQuery?.id;

  const stop = await req({ port, token: 'secret', method: 'POST', pth: '/query/stop', body: {} });
  assert.equal(stop.res.status, 200);
  assert.equal(stop.data.requested, true);
  assert.equal(stop.data.clicked, true);
  assert.equal(stop.data.activeQuery?.stopRequested, true);

  const qRes = await qPromise;
  assert.equal(qRes.res.status, 409);
  assert.equal(qRes.data.error, 'query_aborted');
  assert.equal(stopCalls, 1);

  const persisted = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/runs/get',
    body: { runId }
  });
  assert.equal(persisted.data.run.status, 'stopped');
  assert.equal(persisted.data.run.responseDebug.count, 0);
  assert.equal('textPreview' in persisted.data.run.responseDebug, false);
  assert.equal(JSON.stringify(persisted.data.run).includes('PRIVATE RESPONSE TEXT'), false);

  const st2 = await req({ port, token: 'secret', method: 'GET', pth: '/status' });
  assert.equal(st2.res.status, 200);
  assert.equal(st2.data.activeQuery, null);
  assert.equal(st2.data.runtime?.activeQueries?.length, 0);
});

test('http-api: a stop that names a run acts on that run or on nothing', { timeout: 20_000 }, async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-stop-named-run-'));
  const listed = ['default', 'other'].map((key, index) => ({ id: `t${index}`, key, vendorId: 'chatgpt', vendorName: 'ChatGPT' }));
  const held = Promise.withResolvers();
  const working = [];
  const stopped = [];
  const controllers = Object.fromEntries(listed.map(({ id }) => [id, {
    query: async ({ prompt }) => {
      if (prompt === 'held') {
        working.push(id);
        await held.promise;
      }
      return answered('done');
    },
    requestStop: async () => {
      stopped.push(id);
      return { ok: true, requested: true, clicked: true };
    },
    getUrl: async () => `https://chatgpt.com/c/stop-${id}`
  }]));
  const idFor = async ({ key }) => listed.find((tab) => tab.key === key).id;
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs: { listTabs: () => listed, ensureTab: idFor, createTab: idFor, closeTab: async () => true, getControllerById: (id) => controllers[id] },
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getSettings: async () => ({ maxInflightQueries: 3, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false }),
    getStatus: async ({ tabId }) => ({ ok: true, tabId, url: 'https://chatgpt.com/', blocked: false, promptVisible: true, kind: null, tabs: listed })
  });
  t.after(async () => {
    held.resolve();
    await closeServerAndRemoveState(server, stateDir);
  });
  const { port } = server.address();
  const post = async (pth, body) => {
    const { res, data } = await req({ port, token: 'secret', method: 'POST', pth, body });
    return { status: res.status, data };
  };
  const stop = (body) => post('/query/stop', body);
  const stopRequested = () => server.getRuntimeState().activeQueries.filter((run) => run.stopRequested).map((run) => run.id);

  const ended = await post('/query', { key: 'other', prompt: 'ends' });
  assert.equal(ended.status, 200);
  // This run ends while only the first write of its record succeeds, so the record
  // still says that it runs, on a tab that it has left.
  const stranded = crypto.randomUUID();
  const writes = refuseRunRecordWrites(t, stateDir, stranded, { allowed: 1 });
  await post('/query', { runId: stranded, key: 'default', prompt: 'stranded' });
  writes.mock.restore();
  assert.equal((await server.getRun({ runId: stranded })).status, 'running');
  const onDefault = await post('/query', { key: 'default', prompt: 'held', fireAndForget: true });
  const onOther = await post('/query', { key: 'other', prompt: 'held', fireAndForget: true });
  await waitFor(() => working.length === 2);

  await t.test('a run that has ended is reported as ended, whatever tab the request names', async () => {
    for (const tab of [{}, { key: 'default' }, { tabId: 't1' }]) {
      const { status, data } = await stop({ runId: ended.data.runId, ...tab });
      assert.equal(status, 200);
      const { ok, tabId, runId, requested, clicked, runStatus, activeQuery } = data;
      assert.deepEqual(
        { ok, tabId, runId, requested, clicked, runStatus, activeQuery },
        { ok: true, tabId: 't1', runId: ended.data.runId, requested: false, clicked: false, runStatus: 'success', activeQuery: null }
      );
    }
    // The Control Center's Stop button sends the tab together with the run it showed.
    const fromWindow = await server.stopActiveQuery({ tabId: 't1', runId: ended.data.runId });
    assert.equal(fromWindow.requested, false);
    assert.equal(fromWindow.runStatus, 'success');
    assert.deepEqual(stopped, []);
    assert.deepEqual(stopRequested(), []);
  });

  await t.test('an unknown run and an empty run ID are refused', async () => {
    const unknown = await stop({ runId: crypto.randomUUID() });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.data.error, 'run_not_found');
    for (const runId of ['', '  ']) {
      const empty = await stop({ runId, key: 'other' });
      assert.equal(empty.status, 400);
      assert.equal(empty.data.error, 'missing_run_id');
    }
    assert.deepEqual(stopped, []);
    assert.deepEqual(stopRequested(), []);
  });

  await t.test('a run that left its tab without a final status does not end the run working there', async () => {
    const { data } = await stop({ runId: stranded });
    assert.equal(data.error, 'run_status_unconfirmed');
    assert.deepEqual(stopped, []);
    assert.deepEqual(stopRequested(), []);
  });

  await t.test('a running run is stopped on its own tab, whatever tab the request names', async () => {
    const reply = await server.stopActiveQuery({ tabId: 't0', runId: onOther.data.runId });
    assert.equal(reply.requested, true);
    assert.equal(reply.tabId, 't1');
    assert.deepEqual(stopped, ['t1']);
    assert.deepEqual(stopRequested(), [onOther.data.runId]);
  });

  await t.test('a stop that names only a tab still acts on its run', async () => {
    const { status, data } = await stop({ tabId: 't0' });
    assert.equal(status, 200);
    assert.equal(data.requested, true);
    assert.equal(data.activeQuery.id, onDefault.data.runId);
    assert.deepEqual(stopped, ['t1', 't0']);
  });

  held.resolve();
  for (const run of [onDefault, onOther]) await readFinishedRun(t, port, run.data.runId);
});

test('http-api: a stop whose run ends meanwhile does not answer with the next run on the tab', { timeout: 20_000 }, async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-stop-ending-run-'));
  const gates = [Promise.withResolvers(), Promise.withResolvers()];
  const working = [];
  const controller = {
    query: async () => {
      const gate = gates[working.length];
      working.push(gate);
      await gate.promise;
      return answered('done');
    },
    // The run ends and the next one starts while the page's stop button is clicked.
    requestStop: async () => {
      gates[0].resolve();
      await waitFor(() => api.server.getRuntimeState().activeQueries.length === 0);
      await api.submit();
      await waitFor(() => working.length === 2);
      return { ok: true, requested: true, clicked: true };
    },
    getUrl: async () => 'https://chatgpt.com/c/stop-ending-run'
  };
  const api = await startWaitKindsServer({ stateDir, controller });
  t.after(async () => {
    for (const gate of gates) gate.resolve();
    await closeAndRemove(api, stateDir);
  });
  const runId = await api.submit();
  await waitFor(() => working.length === 1);
  const reply = await api.server.stopActiveQuery({ runId });
  assert.equal(reply.requested, true);
  assert.equal(reply.runId, runId);
  assert.equal(reply.activeQuery.id, runId);
  const [next] = api.server.getRuntimeState().activeQueries;
  assert.notEqual(next.id, runId);
  assert.equal(next.stopRequested, false);
  gates[1].resolve();
  await readFinishedRun(t, api.port, next.id);
});

test('http-api: a stop right after a start waits for the saved runs', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-stop-at-start-'));
  const controller = { query: async () => answered('done'), getUrl: async () => 'https://chatgpt.com/c/stop-at-start' };
  const first = await startWaitKindsServer({ stateDir, controller });
  let second = null;
  t.after(async () => {
    await second?.close();
    await closeAndRemove(first, stateDir);
  });
  const runId = await first.submit();
  await readFinishedRun(t, first.port, runId);
  await first.close();
  const loading = Promise.withResolvers();
  const readdir = fs.readdir;
  t.mock.method(fs, 'readdir', async (dir, ...args) => {
    if (dir === path.join(stateDir, 'runs')) await loading.promise;
    return await readdir(dir, ...args);
  });
  second = await startWaitKindsServer({ stateDir, controller });
  const stop = second.server.stopActiveQuery({ runId });
  loading.resolve();
  assert.equal((await stop).runStatus, 'success');
});

test('http-api: a stop for a run whose answer is saved leaves its open request alone', { timeout: 20_000 }, async (t) => {
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve());
  const http = await startContinuationHttp(t, {
    syncImpl: async () => {
      entered.resolve();
      await gate.promise;
      return { outcome: { kind: 'complete', snapshot: { hash: 'f'.repeat(64), contentHash: 'e'.repeat(64) } }, source: { key: 'thread-key' } };
    }
  });
  const runId = crypto.randomUUID();
  // The run ends when its answer is saved; its request then waits for the transcript.
  const answer = req({
    port: http.port, token: 'secret', method: 'POST', pth: '/query',
    body: { runId, liveSourceId: 'source-1', key: 'thread-key', chatUrl: 'https://chatgpt.com/c/thread-123', prompt: 'saved before its transcript' }
  });
  await entered.promise;
  const stop = await req({ port: http.port, token: 'secret', method: 'POST', pth: '/query/stop', body: { runId } });
  gate.resolve();
  assert.equal(stop.res.status, 200);
  assert.equal(stop.data.requested, false);
  assert.equal(stop.data.runStatus, 'success');
  assert.equal((await answer).res.status, 200);
});

test('http-api: status surfaces source, phase, blocked state, and last outcome for runs', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-runtime-status-'));
  let releaseQuery = null;
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async ({ onProgress }) => {
      await onProgress?.({ phase: 'typing_prompt' });
      await onProgress?.({ phase: 'awaiting_user', blocked: true, blockedKind: 'login', blockedTitle: 'Needs sign-in' });
      await new Promise((resolve) => {
        releaseQuery = resolve;
      });
      await onProgress?.({ phase: 'waiting_for_response', blocked: false, blockedKind: null, blockedTitle: null });
      return { text: 'final answer', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
    }
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false }),
    getStatus: async ({ tabId }) => ({ ok: true, tabId, url: 'https://chatgpt.com/', blocked: false, promptVisible: true, kind: null, tabs: tabs.listTabs() })
  });
  t.after(async () => {
    releaseQuery?.();
    await closeServerAndRemoveState(server, stateDir);
  });
  const port = server.address().port;

  const qPromise = req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { prompt: 'show runtime', source: 'mcp' }
  });

  const st1 = await waitFor(async () => {
    const status = await req({ port, token: 'secret', method: 'GET', pth: '/status' });
    return status.data?.activeQuery?.phase === 'awaiting_user' ? status : null;
  });
  assert.equal(st1.res.status, 200);
  assert.equal(st1.data.activeQuery?.source, 'mcp');
  assert.equal(st1.data.activeQuery?.phase, 'awaiting_user');
  assert.equal(st1.data.activeQuery?.blocked, true);
  assert.equal(st1.data.activeQuery?.blockedKind, 'login');
  assert.equal(st1.data.activeQuery?.blockedTitle, 'Needs sign-in');

  releaseQuery?.();
  const qRes = await qPromise;
  assert.equal(qRes.res.status, 200);

  const st2 = await req({ port, token: 'secret', method: 'GET', pth: '/status' });
  assert.equal(st2.res.status, 200);
  assert.equal(st2.data.activeQuery, null);
  assert.equal(st2.data.runtime?.lastOutcomes?.[0]?.tabId, 't0');
  assert.equal(st2.data.runtime?.lastOutcomes?.[0]?.status, 'success');
  assert.equal(st2.data.runtime?.lastOutcomes?.[0]?.source, 'mcp');
  assert.equal(st2.data.runtime?.lastOutcomes?.[0]?.label, 'Response received');
});

test('http-api: query returns runId and persists durable run state', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-runs-sync-'));
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async ({ onProgress, modeIntent, modelIntent }) => {
      assert.equal(modeIntent, 'extended-pro');
      assert.equal(modelIntent, null);
      await onProgress?.({
        phase: 'mode_intent_confirmed',
        modeIntent: 'extended-pro',
        modeIntentProvenance: {
          requestedIntent: 'extended-pro',
          targetIntent: 'extended-pro',
          activeIntent: 'extended-pro',
          confirmed: true,
          reason: 'mode_already_active',
          label: 'Extended Pro',
          clicked: false,
          attempts: [],
          stage: 'before_send',
          confirmedAt: '2026-04-26T12:00:00.000Z'
        }
      });
      return {
        text: 'durable answer',
        codeBlocks: [],
        meta: { recoveredBy: 'structured_conversation_capture', completionEvidence: { source: 'structured-recovery', observedAt: 1 } },
        recovery: {
          status: 'complete',
          reason: 'structured_conversation_capture',
          assistantCount: 1,
          advanced: true
        }
      };
    },
    getUrl: async () => 'https://chatgpt.com/c/durable-run'
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false }),
    getStatus: async ({ tabId }) => ({ ok: true, tabId, url: 'https://chatgpt.com/', blocked: false, promptVisible: true, kind: null, tabs: tabs.listTabs() })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const response = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { prompt: 'make this durable', source: 'mcp' }
  });
  assert.equal(response.res.status, 200);
  assert.equal(typeof response.data.runId, 'string');

  const runPath = path.join(stateDir, 'runs', `${response.data.runId}.json`);
  const persisted = JSON.parse(await fs.readFile(runPath, 'utf8'));
  assert.equal(persisted.id, response.data.runId);
  assert.equal(persisted.kind, 'query');
  assert.equal(persisted.status, 'success');
  assert.equal(persisted.completionReceipt?.kind, 'assistant-response');
  assert.match(persisted.completionReceipt?.responseSha256 || '', /^[a-f0-9]{64}$/);
  assert.equal(persisted.source, 'mcp');
  assert.equal(persisted.logicalRequest?.prompt, 'make this durable');
  assert.equal(persisted.logicalRequest?.modelIntent, null);
  assert.equal(persisted.materializedReplay?.prompt, 'make this durable');
  assert.equal(persisted.conversationUrl, 'https://chatgpt.com/c/durable-run');
  assert.equal(persisted.promptPreview, 'make this durable');
  assert.equal(persisted.modeIntent, 'extended-pro');
  assert.equal(persisted.modelIntent, null);
  assert.equal(persisted.modeIntentProvenance?.confirmed, true);
  assert.equal(persisted.modeIntentProvenance?.stage, 'before_send');
  assert.equal(persisted.modelIntentProvenance, null);
  assert.deepEqual(persisted.recovery, {
    status: 'complete',
    reason: 'structured_conversation_capture',
    assistantCount: 1,
    advanced: true
  });
  assert.equal(typeof persisted.finishedAt, 'number');
  assert.equal(path.basename(persisted.outputManifest?.responsePath || ''), 'assistant_response.md');
  assert.equal(path.basename(persisted.outputManifest?.metadataPath || ''), 'metadata.json');
  assert.equal(await fs.readFile(persisted.outputManifest.responsePath, 'utf8'), 'durable answer\n');
  const outputMetadata = JSON.parse(await fs.readFile(persisted.outputManifest.metadataPath, 'utf8'));
  assert.equal(outputMetadata.runId, response.data.runId);
  assert.equal(outputMetadata.conversationUrl, 'https://chatgpt.com/c/durable-run');
  const fetched = await req({ port, token: 'secret', method: 'POST', pth: '/runs/get', body: { runId: response.data.runId } });
  assert.equal(fetched.data.run.outputManifest.responsePath, persisted.outputManifest.responsePath);
});

test('http-api: query takes the caller\'s run id, and refuses a malformed or used one', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-requested-run-id-'));
  let queries = 0;
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async () => {
      queries += 1;
      return { text: 'answer', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
    },
    getUrl: async () => 'https://chatgpt.com/c/requested-run-id'
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false }),
    getStatus: async ({ tabId }) => ({ ok: true, tabId, url: 'https://chatgpt.com/', blocked: false, promptVisible: true, kind: null, tabs: tabs.listTabs() })
  });
  t.after(() => closeServerAndRemoveState(server, stateDir));
  const port = server.address().port;
  const runId = '0f6e2c0a-9d3b-4c55-8a41-5b7f3e2d1c09';

  const accepted = await req({ port, token: 'secret', method: 'POST', pth: '/query', body: { prompt: 'first', source: 'mcp', runId: runId.toUpperCase() } });
  assert.equal(accepted.res.status, 200);
  assert.equal(accepted.data.runId, runId);
  assert.equal(JSON.parse(await fs.readFile(path.join(stateDir, 'runs', `${runId}.json`), 'utf8')).id, runId);

  const reused = await req({ port, token: 'secret', method: 'POST', pth: '/query', body: { prompt: 'second', source: 'mcp', runId } });
  assert.equal(reused.res.status, 409);
  assert.equal(reused.data.error, 'run_id_conflict');
  const malformed = await req({ port, token: 'secret', method: 'POST', pth: '/query', body: { prompt: 'third', source: 'mcp', runId: '../escape' } });
  assert.equal(malformed.res.status, 400);
  assert.equal(malformed.data.error, 'invalid_run_id');
  assert.equal(queries, 1);
});

test('http-api: a query result without controller completion evidence creates no artifact, receipt, or success', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-evidence-missing-'));
  const compatibilityTerminals = [];
  const controller = {
    runExclusive: async (fn) => await fn(),
    finalizeCompatibilityTerminal: async (capabilityId, terminal) => {
      compatibilityTerminals.push({ capabilityId, ...terminal });
      return { accepted: true };
    },
    // Bare nonempty text with no completion evidence: exactly what a
    // transient capture would look like if it slipped past the controller.
    query: async () => ({ text: 'Pro thinking', codeBlocks: [], meta: {} }),
    getUrl: async () => 'https://chatgpt.com/c/evidence-missing'
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false }),
    getStatus: async ({ tabId }) => ({ ok: true, tabId, url: 'https://chatgpt.com/', blocked: false, promptVisible: true, kind: null, tabs: tabs.listTabs() })
  });
  t.after(() => closeServerAndRemoveState(server, stateDir));
  const port = server.address().port;

  const started = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { prompt: 'make this durable', source: 'mcp', fireAndForget: true }
  });
  assert.equal(started.res.status, 202);

  const finished = await waitFor(async () => {
    const run = await req({ port, token: 'secret', method: 'POST', pth: '/runs/get', body: { runId: started.data.runId } });
    return run.data.run?.status === 'error' ? run : null;
  });

  const run = finished.data.run;
  assert.equal(run.kind, 'query');
  assert.equal(run.outputManifest, null);
  assert.equal(run.completionReceipt, null);
  // The receipt-backed compatibility terminal was never satisfied.
  assert.equal(compatibilityTerminals.some((item) => item.capabilityId === 'response' && item.status === 'satisfied'), false);
  assert.equal(compatibilityTerminals.some((item) => item.capabilityId === 'response' && item.status === 'failed'), true);
  // No response artifact was written under the artifacts root.
  const artifactsDir = path.join(stateDir, 'artifacts');
  assert.equal(await fs.readdir(artifactsDir).then(() => true).catch(() => false), false);
});

test('http-api: fire-and-forget query finalizes durable run on async error', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-runs-async-'));
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async () => {
      const err = new Error('timeout_waiting_for_response');
      err.data = { conversationUrl: 'https://chatgpt.com/c/slow-run' };
      throw err;
    }
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false }),
    getStatus: async ({ tabId }) => ({ ok: true, tabId, url: 'https://chatgpt.com/', blocked: false, promptVisible: true, kind: null, tabs: tabs.listTabs() })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const response = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { prompt: 'let this fail later', fireAndForget: true }
  });
  assert.equal(response.res.status, 202);
  assert.equal(response.data.async, true);
  assert.equal(typeof response.data.runId, 'string');

  const runPath = path.join(stateDir, 'runs', `${response.data.runId}.json`);
  const persisted = await waitFor(async () => {
    try {
      const run = JSON.parse(await fs.readFile(runPath, 'utf8'));
      return run.finishedAt ? run : null;
    } catch {
      return null;
    }
  });
  assert.equal(persisted.status, 'error');
  assert.equal(persisted.label, 'Response timed out');
  assert.equal(persisted.conversationUrl, 'https://chatgpt.com/c/slow-run');
  assert.equal(typeof persisted.finishedAt, 'number');
});

test('http-api: query setup failures release the active query and every scope', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-pre-detach-failure-'));
  let queryCalls = 0;
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async () => {
      queryCalls += 1;
      return { text: 'recovered', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
    },
    getUrl: async () => 'https://chatgpt.com/c/11111111-1111-8111-8111-111111111111'
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'shared', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getStatus: async () => ({ ok: true }),
    getSettings: async () => ({
      maxInflightQueries: 1,
      maxQueriesPerMinute: 999,
      minTabGapMs: 0,
      minGlobalGapMs: 0,
      showTabsByDefault: false
    })
  });
  t.after(() => closeServerAndRemoveState(server, stateDir));
  const port = server.address().port;

  const failed = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { key: 'shared', prompt: 'fail before detach', bundleName: 'missing', fireAndForget: true }
  });
  assert.equal(failed.res.status, 404);
  assert.equal(failed.data.error, 'bundle_not_found');

  const retried = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { key: 'shared', prompt: 'retry after cleanup' }
  });
  assert.equal(retried.res.status, 200);
  assert.equal(retried.data.result.text, 'recovered');
  assert.equal(queryCalls, 1);

  const status = await req({ port, token: 'secret', method: 'GET', pth: '/status?tabId=t0' });
  assert.equal(status.res.status, 200);
  assert.equal(status.data.activeQuery, null);
  assert.deepEqual(status.data.runtime?.activeQueries, []);

  const runsDir = path.join(stateDir, 'runs');
  let writeFailure;
  await fs.chmod(runsDir, 0o500);
  try {
    writeFailure = await req({
      port,
      token: 'secret',
      method: 'POST',
      pth: '/query',
      body: { key: 'shared', prompt: 'fail the durable run write' }
    });
  } finally {
    await fs.chmod(runsDir, 0o700);
  }
  assert.equal(writeFailure.res.status, 500);

  const afterWriteFailure = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { key: 'shared', prompt: 'retry after write cleanup' }
  });
  assert.equal(afterWriteFailure.res.status, 200);
  assert.equal(afterWriteFailure.data.result.text, 'recovered');
  assert.equal(queryCalls, 2);

  const finalStatus = await req({ port, token: 'secret', method: 'GET', pth: '/status?tabId=t0' });
  assert.equal(finalStatus.data.activeQuery, null);
  assert.deepEqual(finalStatus.data.runtime?.activeQueries, []);
});

test('http-api: runs/wait follows a reconciling background query through durable success', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-runs-wait-'));
  const answer = Promise.withResolvers();
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async ({ onProgress, durableObservation }) => {
      assert.equal(durableObservation, true);
      await onProgress?.({ phase: 'reconciling_response', responseDebug: { softDeadlineMs: 10 } });
      await answer.promise;
      return { text: 'late but complete', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
    },
    getUrl: async () => 'https://chatgpt.com/c/late-complete'
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false }),
    getStatus: async ({ tabId }) => ({ ok: true, tabId, url: 'https://chatgpt.com/', blocked: false, promptVisible: true, tabs: tabs.listTabs() })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const submitted = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { prompt: 'finish after soft deadline', fireAndForget: true, timeoutMs: 10 }
  });
  assert.equal(submitted.res.status, 202);

  const reconciling = await waitFor(async () => {
    const snapshot = await req({ port, token: 'secret', method: 'POST', pth: '/runs/get', body: { runId: submitted.data.runId } });
    return snapshot.data.run?.phase === 'reconciling_response' ? snapshot.data.run : null;
  });
  assert.equal(reconciling.finishedAt, null);

  const waiting = req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/runs/wait',
    body: { runId: submitted.data.runId, afterRevision: reconciling.revision, waitTimeoutMs: 30_000, includeOutputText: true }
  });
  await waitFor(async () => {
    const usage = await req({ port, token: 'secret', method: 'GET', pth: '/usage' });
    return usage.data.waitRequestKinds.maxWaitersOnOneRun === 1;
  });
  answer.resolve();
  const waited = await waiting;
  assert.equal(waited.res.status, 200);
  assert.equal(waited.data.run.status, 'success');
  assert.equal(waited.data.outputText, 'late but complete\n');
  assert.ok(waited.data.run.revision > reconciling.revision);
});

test('http-api: reconciliation timeout persists diagnostics and releases its provider slot', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-reconcile-timeout-'));
  let queryCalls = 0;
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async ({ durableObservation }) => {
      assert.equal(durableObservation, true);
      queryCalls += 1;
      if (queryCalls === 1) {
        const error = new Error('response_reconcile_timeout');
        error.data = {
          conversationUrl: 'https://chatgpt.com/c/reconcile-timeout',
          responseDebug: {
            version: 1,
            softDeadlineMs: 1_000,
            reconcileGraceMs: 500,
            hardDeadlineMs: 1_500,
            elapsedMs: 1_500,
            count: 0,
            usedFallback: true,
            stop: true,
            rawStop: true,
            stopCount: 1,
            baselineStopCount: 0,
            sendFound: false,
            sendEnabled: false,
            thinking: false,
            hasContinue: false,
            hasError: false,
            pageTextChanged: false,
            textPreview: 'PRIVATE RESPONSE TEXT'
          },
          recovery: { status: 'partial', reason: 'conversation_generation_active' }
        };
        throw error;
      }
      return { text: 'slot reused', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
    },
    getUrl: async () => 'https://chatgpt.com/c/slot-reused'
  };
  const tabs = {
    listTabs: () => [
      { id: 't0', key: 'first', vendorId: 'chatgpt', vendorName: 'ChatGPT' },
      { id: 't1', key: 'second', vendorId: 'chatgpt', vendorName: 'ChatGPT' }
    ],
    ensureTab: async ({ key }) => key === 'second' ? 't1' : 't0',
    createTab: async ({ key }) => key === 'second' ? 't1' : 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getSettings: async () => ({ maxInflightQueries: 1, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false }),
    getStatus: async ({ tabId }) => ({ ok: true, tabId, url: 'https://chatgpt.com/', blocked: false, promptVisible: true, tabs: tabs.listTabs() })
  });
  t.after(() => closeServerAndRemoveState(server, stateDir));
  const port = server.address().port;

  const first = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { key: 'first', prompt: 'stall', fireAndForget: true }
  });
  assert.equal(first.res.status, 202);
  const terminal = await waitFor(async () => {
    const snapshot = await req({ port, token: 'secret', method: 'POST', pth: '/runs/get', body: { runId: first.data.runId } });
    return snapshot.data.run?.status === 'error' ? snapshot.data.run : null;
  });
  assert.equal(terminal.label, 'Response reconciliation timed out');
  assert.equal(terminal.providerSlot.status, 'released');
  assert.equal(terminal.responseDebug.count, 0);
  // An unchanged page keeps the plain deadline wording.
  assert.equal(terminal.detail, 'No complete new assistant turn was available before the service hard deadline.');
  assert.deepEqual(terminal.recovery, {
    status: 'partial',
    reason: 'conversation_generation_active',
    assistantCount: null,
    advanced: null
  });
  assert.equal('textPreview' in terminal.responseDebug, false);
  assert.equal(JSON.stringify(terminal).includes('PRIVATE RESPONSE TEXT'), false);

  const second = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { key: 'second', prompt: 'reuse slot' }
  });
  assert.equal(second.res.status, 200);
  assert.equal(second.data.result.text, 'slot reused');
  assert.equal(queryCalls, 2);
});

test('http-api: synchronous reconciliation timeout is typed and content-free', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-sync-reconcile-timeout-'));
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async () => {
      const error = new Error('response_reconcile_timeout');
      error.data = {
        conversationUrl: 'https://chatgpt.com/c/sync-timeout',
        responseDebug: {
          version: 1,
          softDeadlineMs: 1_000,
          reconcileGraceMs: 500,
          hardDeadlineMs: 1_500,
          elapsedMs: 1_500,
          count: 0,
          stop: true,
          pageTextChanged: true,
          preSendPageTextChars: 46_000,
          pageTextChars: 69_682,
          textPreview: 'PRIVATE RESPONSE TEXT',
          currentUrl: 'https://chatgpt.com/c/private-debug-url'
        },
        recovery: { status: 'partial', reason: 'conversation_generation_active', assistantCount: 0, advanced: false }
      };
      throw error;
    },
    getUrl: async () => 'https://chatgpt.com/c/sync-timeout'
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getSettings: async () => ({ maxInflightQueries: 1, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false }),
    getStatus: async ({ tabId }) => ({ ok: true, tabId, url: 'https://chatgpt.com/', blocked: false, promptVisible: true, tabs: tabs.listTabs() })
  });
  t.after(() => closeServerAndRemoveState(server, stateDir));

  const { res, data } = await req({
    port: server.address().port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { prompt: 'stall synchronously' }
  });
  assert.equal(res.status, 408);
  assert.equal(data.error, 'response_reconcile_timeout');
  assert.equal(data.data.responseDebug.count, 0);
  // A page that changed while no assistant turn was recognised says so in the
  // detail: the caller can tell an unrecognised answer from none at all.
  assert.equal(
    data.data.detail,
    'The page text changed after send from 46000 to 69682 chars but no complete assistant turn was recognised before the service hard deadline (assistant nodes: 0).'
  );
  assert.equal('textPreview' in data.data.responseDebug, false);
  assert.equal('currentUrl' in data.data.responseDebug, false);
  assert.equal(JSON.stringify(data).includes('PRIVATE RESPONSE TEXT'), false);
  assert.equal(JSON.stringify(data).includes('private-debug-url'), false);
});

test('http-api: query forwards explicit model intent without persisting it as key meta', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-model-project-'));
  let controllerCalled = false;
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async ({ modelIntent, onProgress }) => {
      controllerCalled = true;
      assert.equal(modelIntent, 'gpt-5.4-pro');
      await onProgress?.({
        phase: 'model_intent_confirmed',
        modelIntent: 'gpt-5.4-pro',
        modelIntentProvenance: {
          requestedIntent: 'gpt-5.4-pro',
          targetIntent: 'gpt-5.4-pro',
          activeIntent: 'gpt-5.4-pro',
          confirmed: true,
          reason: 'model_selected',
          stage: 'before_prompt'
        }
      });
      return { text: 'project answer', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
    },
    getUrl: async () => 'https://chatgpt.com/g/g-p-agentify/c/model-intent-run',
    navigate: async () => {},
    ensureReady: async () => ({ ok: true })
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    updateTabMeta: () => {},
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getSettings: async () => ({
      maxInflightQueries: 2,
      maxQueriesPerMinute: 100,
      minTabGapMs: 0,
      minGlobalGapMs: 0,
      showTabsByDefault: false,
      defaultProjectUrl: 'https://chatgpt.com/g/g-p-agentify/project'
    }),
    getStatus: async ({ tabId }) => ({ ok: true, tabId, url: 'https://chatgpt.com/', blocked: false, promptVisible: true, kind: null, tabs: tabs.listTabs() })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const response = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { prompt: 'project route this', source: 'mcp', modelIntent: 'gpt-5.4-pro' }
  });
  assert.equal(response.res.status, 200);
  assert.equal(controllerCalled, true);
  const runPath = path.join(stateDir, 'runs', `${response.data.runId}.json`);
  const persisted = JSON.parse(await fs.readFile(runPath, 'utf8'));
  assert.equal(persisted.modelIntent, 'gpt-5.4-pro');
  assert.equal(persisted.logicalRequest?.modelIntent, 'gpt-5.4-pro');
  assert.equal(persisted.modelIntentProvenance?.confirmed, true);
  assert.equal(persisted.conversationUrl, 'https://chatgpt.com/g/g-p-agentify/c/model-intent-run');
  const projectsPath = path.join(stateDir, 'projects.json');
  const projectText = await fs.readFile(projectsPath, 'utf8').catch(() => '{}');
  assert.equal(JSON.parse(projectText).default?.modelIntent, undefined);
});

test('http-api: explicit model intent fails if controller returns without confirmation provenance', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-model-unconfirmed-'));
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async ({ modelIntent }) => {
      assert.equal(modelIntent, 'gpt-5.4-pro');
      return { text: 'unconfirmed model answer', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
    },
    getUrl: async () => 'https://chatgpt.com/g/g-p-agentify/c/unconfirmed-model',
    navigate: async () => {},
    ensureReady: async () => ({ ok: true })
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    updateTabMeta: () => {},
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getSettings: async () => ({
      maxInflightQueries: 2,
      maxQueriesPerMinute: 100,
      minTabGapMs: 0,
      minGlobalGapMs: 0,
      showTabsByDefault: false,
      defaultProjectUrl: 'https://chatgpt.com/g/g-p-agentify/project'
    }),
    getStatus: async ({ tabId }) => ({ ok: true, tabId, url: 'https://chatgpt.com/', blocked: false, promptVisible: true, kind: null, tabs: tabs.listTabs() })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const response = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { prompt: 'must confirm model', source: 'mcp', modelIntent: 'gpt-5.4-pro' }
  });
  assert.equal(response.res.status, 409);
  assert.equal(response.data.error, 'model_intent_activation_failed');

  const runs = await req({ port, token: 'secret', method: 'POST', pth: '/runs/list', body: { includeArchived: true } });
  assert.equal(runs.res.status, 200);
  assert.equal(runs.data.runs[0]?.status, 'error');
  assert.equal(runs.data.runs[0]?.phase, 'failed');
  assert.equal(runs.data.runs[0]?.modelIntent, 'gpt-5.4-pro');
  // This failure comes after the answer arrived, so the prompt was sent.
  const run = (await req({ port, token: 'secret', method: 'POST', pth: '/runs/get', body: { runId: runs.data.runs[0].id } })).data.run;
  assert.equal(run.failureStage, null);
  assert.equal(run.modelIntentProvenance, null);
});

test('http-api: a model selection that fails before the prompt keeps its record', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-model-selection-failed-'));
  const provenance = {
    requestedIntent: 'gpt-5.4-pro',
    targetIntent: 'gpt-5.4-pro',
    confirmed: false,
    reason: 'model_activation_timeout',
    clicked: true,
    attempts: [{ action: 'pointer_trigger', label: 'select chatgpt model' }],
    stage: 'before_prompt',
    failedAt: '2026-12-14T14:00:00.000Z',
    lastState: { action: 'none', menuOpen: true, menuText: 'Pro', optionHints: ['pro'] }
  };
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async () => {
      const err = new Error('model_intent_activation_failed');
      err.data = { reason: 'model_activation_timeout', targetIntent: 'gpt-5.4-pro', attempts: provenance.attempts, state: { menuOpen: true }, stage: 'before_send', modelIntentProvenance: provenance };
      throw err;
    },
    getUrl: async () => 'https://chatgpt.com/',
    navigate: async () => {},
    ensureReady: async () => ({ ok: true })
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    updateTabMeta: () => {},
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false }),
    getStatus: async ({ tabId }) => ({ ok: true, tabId, url: 'https://chatgpt.com/', blocked: false, promptVisible: true, kind: null, tabs: tabs.listTabs() })
  });
  t.after(() => closeServerAndRemoveState(server, stateDir));
  const port = server.address().port;

  const response = await req({ port, token: 'secret', method: 'POST', pth: '/query', body: { prompt: 'needs the legacy model', source: 'mcp', modelIntent: 'gpt-5.4-pro' } });
  assert.equal(response.res.status, 409);
  const runs = await req({ port, token: 'secret', method: 'POST', pth: '/runs/list', body: {} });
  const run = (await req({ port, token: 'secret', method: 'POST', pth: '/runs/get', body: { runId: runs.data.runs[0].id } })).data.run;
  assert.equal(run.label, 'ChatGPT model unavailable');
  assert.equal(run.failureStage, 'before_send');
  assert.deepEqual(run.modelIntentProvenance, provenance);
});

test('http-api: response verification controls downgrade errors and saved-answer notices', async (t) => {
  for (const scenario of [
    { name: 'bound downgrade', expectedStatus: 409 },
    { name: 'captured URL survives an unavailable later URL', capturedUrl: true, rejectUrl: true, expectedStatus: 409 },
    { name: 'unbound metadata clears mode claims and reports unverified', capturedUrl: true, wrongEvidence: true, expectedStatus: 200 },
    { name: 'unavailable metadata keeps the reader reason', capturedUrl: true, unavailableReason: 'conversation_response_not_seen', expectedStatus: 200 },
    {
      name: 'three failed reads reach the record, the metadata file and the caller',
      capturedUrl: true,
      unavailableReason: 'conversation_body_unreadable',
      readFailures: [{ reason: 'page_reload_failed', detail: null }, { reason: 'conversation_response_not_seen', detail: null }, { reason: 'conversation_body_unreadable', detail: 'No resource with given identifier found' }],
      expectedStatus: 200
    },
    {
      name: 'a mode read on the second try is observed and keeps the first failure',
      capturedUrl: true,
      modelSlug: 'gpt-5-6-pro',
      readFailures: [{ reason: 'conversation_body_unreadable', detail: 'No resource with given identifier found' }],
      expectedStatus: 200
    },
    {
      name: 'malformed and surplus failed reads are dropped where the result is saved',
      capturedUrl: true,
      unavailableReason: 'conversation_body_unreadable',
      readFailures: [{ reason: 'Not A Code', detail: 'x' }, 'not-an-entry', { reason: 'first_kept', detail: 7 }, { reason: 'second_kept', detail: 'y'.repeat(300) }, { reason: 'third_kept' }, { reason: 'over_the_limit', detail: null }],
      expectedFailures: [{ reason: 'first_kept', detail: null }, { reason: 'second_kept', detail: 'y'.repeat(200) }, { reason: 'third_kept', detail: null }],
      expectedStatus: 200
    },
    {
      name: 'failed reads with no usable entry are saved nowhere and do not reach the caller',
      capturedUrl: true,
      unavailableReason: 'conversation_body_unreadable',
      readFailures: [{ reason: 'Not A Code', detail: 'x' }, 'not-an-entry'],
      expectedFailures: null,
      expectedStatus: 200
    }
  ]) await t.test(scenario.name, async (t) => {
  const unverified = Boolean(scenario.wrongEvidence || scenario.unavailableReason);
  const verifiedPro = scenario.modelSlug === 'gpt-5-6-pro' && !unverified;
  const answeredSlug = scenario.modelSlug || 'gpt-6-thinking';
  const expectedFailures = Object.hasOwn(scenario, 'expectedFailures') ? scenario.expectedFailures : scenario.readFailures ?? null;
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-mode-downgrade-'));
  let urlReads = 0;
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async ({ modeIntent }) => {
      assert.equal(modeIntent, 'extended-pro');
      // The address was read before Send, for the run's record.
      urlReads = 0;
      const unavailable = scenario.unavailableReason
        ? { modeUsed: null, actualModeIntent: null, actualModeSource: null, modeVerification: 'unverified', modeVerificationReason: scenario.unavailableReason, degradedFrom: null, responseModeEvidence: null }
        : {};
      return {
        text: 'The completed answer.',
        codeBlocks: [],
        meta: {
          providerMessageId: 'downgraded-answer',
          modeUsed: verifiedPro ? 'extended-pro' : 'thinking',
          actualModeIntent: verifiedPro ? 'extended-pro' : 'thinking',
          actualModeSource: 'response_metadata',
          conversationUrl: scenario.capturedUrl ? 'https://chatgpt.com/c/mode-downgraded' : null,
          modeVerification: 'observed',
          degradedFrom: verifiedPro ? null : { modeIntent: 'extended-pro' },
          responseModeEvidence: { source: 'response_metadata', conversationId: scenario.wrongEvidence ? 'another-conversation' : 'mode-downgraded', providerMessageId: 'downgraded-answer', modelSlug: answeredSlug, requestedModelSlug: 'gpt-5-6-pro' },
          completionEvidence: { version: 1, source: 'assistant-node', observedAt: Date.now() },
          ...unavailable,
          ...(scenario.readFailures ? { modeReadFailures: scenario.readFailures } : {})
        }
      };
    },
    getUrl: async () => { urlReads++; if (scenario.rejectUrl) throw new Error('browser_url_unavailable'); return 'https://chatgpt.com/c/mode-downgraded'; }
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    updateTabMeta: () => {},
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getSettings: async () => ({
      maxInflightQueries: 2,
      maxQueriesPerMinute: 100,
      minTabGapMs: 0,
      minGlobalGapMs: 0,
      showTabsByDefault: false
    }),
    getStatus: async ({ tabId }) => ({ ok: true, tabId, url: 'https://chatgpt.com/', blocked: false, promptVisible: true, kind: null, tabs: tabs.listTabs() })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const response = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { prompt: 'must stay pro', source: 'mcp', modeIntent: 'extended-pro' }
  });
  assert.equal(response.res.status, scenario.expectedStatus);
  if (scenario.expectedStatus === 409) {
    assert.equal(response.data.error, 'mode_intent_activation_failed');
    assert.equal(response.data.data?.reason, 'mode_intent_downgrade_detected');
    assert.equal(response.data.data?.state?.activeIntent, 'thinking');
  }
  if (scenario.rejectUrl) assert.equal(urlReads, 0);
  const outputManifest = response.data.data?.outputManifest || response.data.result?.meta?.outputManifest;
  assert.ok(outputManifest?.responsePath);
  assert.equal(await fs.readFile(outputManifest.responsePath, 'utf8'), 'The completed answer.\n');
  assert.equal(outputManifest.responseModeEvidence?.modelSlug || null, unverified ? null : answeredSlug);
  const expectedReason = scenario.wrongEvidence ? 'evidence_identity_mismatch' : scenario.unavailableReason || null;
  assert.equal(outputManifest.modeVerificationReason, expectedReason);
  const savedMetadata = JSON.parse(await fs.readFile(outputManifest.metadataPath, 'utf8'));
  assert.equal(savedMetadata.modeVerificationReason, expectedReason);
  // The failed reads are saved as parsed, in both files, and the key is absent when no read failed.
  assert.deepEqual(outputManifest.modeReadFailures ?? null, expectedFailures);
  assert.deepEqual(savedMetadata.modeReadFailures ?? null, expectedFailures);
  assert.equal(Object.hasOwn(outputManifest, 'modeReadFailures'), Boolean(expectedFailures));
  assert.equal(Object.hasOwn(savedMetadata, 'modeReadFailures'), Boolean(expectedFailures));
  // When every read failed, the run's reason is the last failed read's reason.
  if (unverified && scenario.readFailures && !Object.hasOwn(scenario, 'expectedFailures')) assert.equal(outputManifest.modeVerificationReason, scenario.readFailures.at(-1).reason);

  const runs = await req({ port, token: 'secret', method: 'POST', pth: '/runs/list', body: { includeArchived: true } });
  assert.equal(runs.res.status, 200);
  assert.equal(runs.data.runs[0]?.status, unverified || verifiedPro ? 'success' : 'error');
  assert.equal(runs.data.runs[0]?.phase, unverified || verifiedPro ? 'completed' : 'failed');
  assert.equal(runs.data.runs[0]?.modeIntent, 'extended-pro');
  assert.equal(runs.data.runs[0]?.modeUsed, unverified ? null : verifiedPro ? 'extended-pro' : 'thinking');
  assert.deepEqual(runs.data.runs[0]?.degradedFrom, unverified || verifiedPro ? null : { modeIntent: 'extended-pro' });
  assert.equal(runs.data.runs[0]?.outputManifest.responsePath, outputManifest.responsePath);
  assert.deepEqual(runs.data.runs[0]?.outputManifest.modeReadFailures ?? null, expectedFailures);
  if (response.data.result) {
    assert.deepEqual(response.data.result.meta.modeReadFailures ?? null, expectedFailures);
    assert.equal(Object.hasOwn(response.data.result.meta, 'modeReadFailures'), Boolean(expectedFailures));
  }
  if (verifiedPro) {
    assert.ok(runs.data.runs[0]?.completionReceipt);
    assert.equal(outputManifest.modeVerification, 'observed');
    assert.equal(response.data.result.meta.modeVerification, 'observed');
    assert.equal(response.data.result.meta.modeUsed, 'extended-pro');
    assert.doesNotMatch(runs.data.runs[0]?.label, /mode unverified/);
  } else if (unverified) {
    assert.ok(runs.data.runs[0]?.completionReceipt);
    assert.equal(outputManifest.modeVerification, 'unverified');
    assert.equal(runs.data.runs[0]?.outputManifest.modeVerificationReason, expectedReason);
    assert.equal(response.data.result.meta.modeVerificationReason, expectedReason);
    assert.match(runs.data.runs[0]?.label, /mode unverified/);
    assert.equal(response.data.result.meta.modeVerification, 'unverified');
    assert.equal(response.data.result.meta.actualModeIntent, null);
    assert.equal(response.data.result.meta.actualModeLabel, null);
    assert.equal(response.data.result.meta.actualModeSource, null);
    assert.equal(response.data.result.meta.responseModeEvidence, null);
  } else assert.equal(runs.data.runs[0]?.completionReceipt, null);
  const waited = await req({ port, token: 'secret', method: 'POST', pth: '/runs/wait', body: { runId: runs.data.runs[0].id, includeOutputText: true } });
  assert.equal(waited.data.run.status, unverified || verifiedPro ? 'success' : 'error');
  assert.equal(waited.data.outputText, 'The completed answer.\n');
  const fetched = await req({ port, token: 'secret', method: 'POST', pth: '/runs/get', body: { runId: runs.data.runs[0].id } });
  assert.deepEqual(fetched.data.run.outputManifest.modeReadFailures ?? null, expectedFailures);
  });
});

// A run refused before Send because its mode could not be selected keeps the
// selection's record, and is replayed at another mode without its prompt being
// sent again by the caller.
test('http-api: a failed mode selection keeps its record and a retry can name another mode', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-mode-failure-retry-'));
  const queries = [];
  const failedProvenance = {
    requestedIntent: 'extended-pro',
    targetIntent: 'extended-pro',
    confirmed: false,
    reason: 'mode_controls_not_found',
    clicked: true,
    attempts: [{ action: 'pointer_trigger', label: 'select chatgpt model medium' }, { action: 'pointer_trigger', label: 'select chatgpt model medium' }],
    stage: 'before_send',
    failedAt: '2026-12-14T13:37:00.000Z',
    lastState: { action: 'none', menuOpen: false, menuText: null, composerHints: ['project sidebar options', 'add new project'] }
  };
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async ({ prompt, modeIntent }) => {
      queries.push({ prompt, modeIntent });
      if (modeIntent === 'extended-pro') {
        const err = new Error('mode_intent_activation_failed');
        err.data = {
          reason: 'mode_controls_not_found',
          targetIntent: 'extended-pro',
          attempts: failedProvenance.attempts,
          state: { menuOpen: false, composerHints: failedProvenance.lastState.composerHints },
          stage: 'before_send',
          modeIntentProvenance: failedProvenance
        };
        throw err;
      }
      return {
        text: 'Answered at the replacement mode.',
        codeBlocks: [],
        meta: { providerMessageId: 'retry-answer', conversationUrl: 'https://chatgpt.com/c/mode-retry', completionEvidence: { version: 1, source: 'assistant-node', observedAt: Date.now() } }
      };
    },
    getUrl: async () => 'https://chatgpt.com/c/mode-retry'
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    updateTabMeta: () => {},
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false }),
    getStatus: async ({ tabId }) => ({ ok: true, tabId, url: 'https://chatgpt.com/', blocked: false, promptVisible: true, kind: null, tabs: tabs.listTabs() })
  });
  t.after(() => closeServerAndRemoveState(server, stateDir));
  const port = server.address().port;

  const failed = await req({ port, token: 'secret', method: 'POST', pth: '/query', body: { prompt: 'a long reply, sent once', source: 'mcp', modeIntent: 'extended-pro' } });
  assert.equal(failed.res.status, 409);
  const runs = await req({ port, token: 'secret', method: 'POST', pth: '/runs/list', body: {} });
  const failedRunId = runs.data.runs[0].id;
  const failedRun = (await req({ port, token: 'secret', method: 'POST', pth: '/runs/get', body: { runId: failedRunId } })).data.run;
  assert.equal(failedRun.label, 'ChatGPT mode unavailable');
  assert.equal(failedRun.failureStage, 'before_send');
  assert.deepEqual(failedRun.modeIntentProvenance, failedProvenance);

  const refused = await req({ port, token: 'secret', method: 'POST', pth: '/runs/retry', body: { runId: failedRunId, modeIntent: 'medium-ish' } });
  assert.equal(refused.res.status, 400);
  assert.equal(refused.data.error, 'mode_intent_unsupported');
  assert.deepEqual(refused.data.data, { vendorId: 'chatgpt', modeIntent: 'medium-ish', supported: ['extended-pro', 'thinking', 'instant', 'none'] });
  assert.equal(queries.length, 1);
  assert.equal((await req({ port, token: 'secret', method: 'POST', pth: '/runs/list', body: {} })).data.runs.length, 1);

  const retried = await req({ port, token: 'secret', method: 'POST', pth: '/runs/retry', body: { runId: failedRunId, modeIntent: 'thinking' } });
  assert.equal(retried.res.status, 200);
  assert.deepEqual(queries[1], { prompt: 'a long reply, sent once', modeIntent: 'thinking' });
  const retriedRun = (await req({ port, token: 'secret', method: 'POST', pth: '/runs/get', body: { runId: retried.data.runId } })).data.run;
  assert.equal(retriedRun.retryOf, failedRunId);
  assert.equal(retriedRun.modeIntent, 'thinking');
  assert.equal(retriedRun.logicalRequest.modeIntent, 'thinking');

  await req({ port, token: 'secret', method: 'POST', pth: '/runs/retry', body: { runId: failedRunId, modeIntent: 'none' } });
  assert.deepEqual(queries[2], { prompt: 'a long reply, sent once', modeIntent: null });
});

test('verified research answers preserve the UTF-8 signature and reject malformed bytes', async t => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-report-bytes-'));
  const artifacts = path.join(stateDir, 'artifacts');
  await fs.mkdir(artifacts);
  const store = createRunStore(stateDir);
  for (const [id, bytes] of [
    ['valid', Buffer.from('\ufeffReport.\n')],
    ['invalid', Buffer.from([65, 255, 66])],
    ['withheld', Buffer.from('https://oaiusercontent.com/file-fixture')]
  ]) {
    const responsePath = path.join(artifacts, id + '.md');
    await fs.writeFile(responsePath, bytes);
    await store.create({ id, kind: 'research', status: 'running' });
    await store.finalize(id, {
      status: 'success',
      completionReceipt: {
        version: 1, kind: 'research-report', responsePath,
        responseSha256: crypto.createHash('sha256').update(bytes).digest('hex'), capturedAt: Date.now()
      }
    });
  }
  const server = await startHttpApi({
    port: 0, token: 'secret', stateDir, serverId: 'research-bytes',
    providerTabOperations: createProviderTabOperationLeases(), tabs: { listTabs: () => [] },
    defaultTabId: 't0', getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServerAndRemoveState(server, stateDir));
  const read = async runId => (await req({
    port: server.address().port, token: 'secret', method: 'POST', pth: '/runs/get',
    body: { runId, view: 'answer' }
  })).data;
  assert.equal((await read('valid')).outputText, '\ufeffReport.\n');
  assert.equal((await read('withheld')).error, 'privacy_projection_forbidden');
  assert.deepEqual(await read('invalid'), { error: 'run_answer_unavailable' });
});

test('verified answer reads use the saved reply, respect Unicode and never return a changed file', async t => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-run-answer-'));
  const artifacts = path.join(stateDir, 'artifacts');
  await fs.mkdir(artifacts);
  const responsePath = path.join(artifacts, 'response.md');
  const text = 'A🦉B until tomorrow.\n';
  await fs.writeFile(responsePath, text);
  const store = createRunStore(stateDir);
  const receipt = {
    version: 1, kind: 'assistant-response', responsePath,
    responseSha256: crypto.createHash('sha256').update(text).digest('hex'), capturedAt: Date.now()
  };
  for (const id of ['reply', 'overview', 'no-answer', 'outside']) {
    const research = id === 'overview';
    await store.create({ id, kind: research ? 'research' : 'query', status: 'running',
      logicalRequest: { prompt: 'Internal request' }, promptPreview: 'Internal request' });
    if (id === 'no-answer') {
      await store.finalize(id, { status: 'error', failure: { step: 'send', code: 'send_unconfirmed', submission: 'unknown' } });
      continue;
    }
    const outside = path.join(stateDir, 'private.md');
    if (id === 'outside') await fs.writeFile(outside, text);
    await store.finalize(id, {
      status: 'success', completionReceipt: {
        ...receipt, kind: research ? 'research-report' : 'assistant-response',
        responsePath: id === 'outside' ? outside : responsePath
      },
      outputManifest: { responsePath, modeVerification: 'unverified', captureNotes: { sourcesComplete: false } },
      promptDelivery: { checked: true, complete: false, firstMissingLine: 'Internal line' },
      responseDebug: { version: 1, providerMessageId: 'draft' }
    });
  }
  const server = await startHttpApi({
    port: 0, token: 'secret', stateDir, serverId: 'verified-answer',
    providerTabOperations: createProviderTabOperationLeases(), tabs: { listTabs: () => [] },
    defaultTabId: 't0', getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServerAndRemoveState(server, stateDir));
  const get = (args = {}) => req({
    port: server.address().port, token: 'secret', method: 'POST', pth: '/runs/get',
    body: { runId: 'reply', view: 'answer', ...args }
  });
  const first = (await get({ maxOutputChars: 2 })).data;
  assert.equal(first.outputText, 'A');
  assert.equal(first.answerVerified, true);
  assert.equal(first.outputTruncated, true);
  assert.equal(first.run.promptDeliveryIncomplete, true);
  assert.equal(first.run.modeUnverified, true);
  assert.equal(first.run.sourcesIncomplete, true);
  assert.doesNotMatch(JSON.stringify(first), /Internal|draft|responsePath|outputManifest|promptPreview|logicalRequest/);
  const rest = (await get({ textStart: first.outputText.length })).data;
  assert.equal(first.outputText + rest.outputText, text);
  assert.equal(rest.outputChars, text.length);
  assert.equal(rest.outputTruncated, false);
  assert.equal((await get({ runId: 'overview' })).data.outputText, text);
  for (const args of [{ textStart: 2 }, { textStart: -1 }, { textStart: text.length + 1 }, { maxOutputChars: 0 }]) {
    assert.equal((await get(args)).res.status, 400);
  }
  for (const runId of ['outside', 'no-answer']) {
    const unavailable = await get({ runId });
    assert.equal(unavailable.res.status, 409);
    assert.equal(unavailable.data.error, 'run_answer_unavailable');
    assert.doesNotMatch(JSON.stringify(unavailable.data), /tomorrow|private\.md/);
  }
  await fs.writeFile(responsePath, text.replace('tomorrow', 'Thursday'));
  const changed = await get({ maxOutputChars: 2 });
  assert.equal(changed.res.status, 409);
  assert.equal(changed.data.error, 'run_answer_changed');
  assert.equal(changed.data.outputText, undefined);
});

test('answer search reads one verified run, including repeated phrases and archived research', async t => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-answer-search-'));
  const root = path.join(stateDir, 'artifacts');
  await fs.mkdir(root);
  const store = createRunStore(stateDir);
  const text = 'a.a.a ' + '🌙'.repeat(300) + 'A.A  retry\n' + ' '.repeat(500) + 'interval 🦉';
  const file = id => path.join(root, id + '.md');
  for (const id of ['reply', 'report', 'private', 'failed']) {
    const research = id === 'report';
    const bytes = id === 'private' ? text + ' https://oaiusercontent.com/file-fixture' : text;
    await fs.writeFile(file(id), bytes);
    await store.create({ id, kind: research ? 'research' : 'query', status: 'running',
      key: 'shared', logicalRequest: { prompt: 'Unrelated request' } });
    if (id === 'failed') {
      await store.finalize(id, { status: 'error', failure: { step: 'send', code: 'send_unconfirmed', submission: 'unknown' } });
      continue;
    }
    await store.finalize(id, {
      status: 'success', detail: 'Unrelated preview', outputManifest: { responsePath: file('private'), modeVerification: 'unverified' },
      completionReceipt: { version: 1, kind: research ? 'research-report' : 'assistant-response',
        responsePath: file(id), responseSha256: crypto.createHash('sha256').update(bytes).digest('hex'), capturedAt: 1 }
    });
    if (research) await store.archive(id);
  }
  const api = await startWaitKindsServer({ stateDir, controller: {} });
  t.after(() => closeServerAndRemoveState(api.server, stateDir));
  const read = (extra = {}) => req({
    port: api.port, token: 'secret', method: 'POST', pth: '/runs/get',
    body: { view: 'answer-match', runId: 'reply', search: 'a.a', ...extra }
  });
  const first = (await read()).data;
  assert.equal(first.answerVerified, true);
  assert.deepEqual(first.run, { id: 'reply', kind: 'query', status: 'success', modeUnverified: true });
  assert.equal(first.outputChars, text.length);
  assert.deepEqual(first.answerMatch, {
    textStart: 0, matchStart: 0, matchEnd: 3, occurrence: 1, nextMatchStart: 2, text: text.slice(0, 384)
  });
  assert.doesNotMatch(JSON.stringify(first), /Unrelated|outputText|responsePath|outputManifest|logicalRequest/);
  const second = (await read({ matchStart: first.answerMatch.nextMatchStart, maxOutputChars: 5 })).data.answerMatch;
  assert.deepEqual(second, { textStart: 1, matchStart: 2, matchEnd: 5, nextMatchStart: text.indexOf('A.A'), text: '.a.a ' });
  assert.equal((await read({ occurrence: 2 })).data.answerMatch.matchStart, 2);
  const last = (await read({ runId: 'report', occurrence: 'last', maxOutputChars: 8 })).data;
  assert.equal(last.run.kind, 'research');
  assert.equal(last.answerMatch.occurrence, 3);
  assert.equal(last.answerMatch.matchStart, text.indexOf('A.A'));
  assert.equal(last.answerMatch.nextMatchStart, undefined);
  assert.ok(last.answerMatch.text.isWellFormed() && last.answerMatch.text.length <= 8);
  for (const options of [{ search: 'Unrelated' }, { search: 'retry interval' }, { occurrence: 4 }, { matchStart: 1 }]) {
    const miss = (await read(options)).data;
    assert.deepEqual(miss, { ok: true, run: first.run, answerVerified: true, outputChars: text.length, answerMatch: null });
  }
  const search = { search: 'retry interval', flexibleWhitespace: true };
  const clipped = (await read(search)).data;
  assert.equal(clipped.flexibleWhitespace, true);
  const { matchStart, matchEnd, matchTruncated } = clipped.answerMatch;
  assert.equal(matchTruncated, true);
  assert.equal(matchStart, text.indexOf('retry'));
  assert.equal(matchEnd, text.indexOf(' 🦉'));
  const whole = (await read({ ...search, matchStart, maxOutputChars: matchEnd - matchStart })).data.answerMatch;
  assert.equal(whole.text, text.slice(matchStart, matchEnd));
  assert.equal(whole.matchTruncated, undefined);
  for (const invalid of [
    { search: '' }, { search: '  ' }, { search: 'x'.repeat(385) }, { search: '\ud800' }, { search: null },
    { flexibleWhitespace: 'true' }, { occurrence: 0 }, { occurrence: '2' }, { occurrence: 1.5 },
    { matchStart: -1 }, { matchStart: 2 ** 53 }, { matchStart: 0, occurrence: 1 },
    { maxOutputChars: 2 }, { maxOutputChars: 1_000_001 }, { textStart: 0 }, { full: true }, { view: 'answer' }
  ]) {
    const result = await read(invalid);
    assert.equal(result.res.status, 400, JSON.stringify(invalid));
    assert.deepEqual(result.data, { error: 'invalid_answer_range' });
  }
  await fs.writeFile(file('reply'), text + 'edited after the matching passage');
  await fs.unlink(file('report'));
  for (const [runId, error] of [
    ['reply', 'run_answer_changed'], ['report', 'run_answer_unavailable'], ['failed', 'run_answer_unavailable'],
    ['private', 'privacy_projection_forbidden'], ['unknown', 'run_not_found']
  ]) {
    for (const search of ['a.a', 'absent']) assert.deepEqual((await read({ runId, search })).data, { error });
  }
});

test('wait and get verify the entire saved output before returning even a preview', async t => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-wait-files-'));
  const artifacts = path.join(stateDir, 'artifacts');
  await fs.mkdir(artifacts);
  const store = createRunStore(stateDir);
  const text = 'A🌙B.\n';
  const pathFor = id => path.join(artifacts, id + '.md');
  for (const id of ['reply', 'report', 'missing', 'edited', 'outside', 'withheld', 'invalid']) {
    const report = id === 'report';
    const bytes = id === 'withheld' ? Buffer.from('A https://oaiusercontent.com/file-fixture')
      : id === 'invalid' ? Buffer.from([65, 255]) : Buffer.from(text);
    const responsePath = id === 'outside' ? path.join(stateDir, 'outside.md') : pathFor(id);
    if (id !== 'missing') await fs.writeFile(responsePath, id === 'edited' ? text.replace('B', 'C') : bytes);
    await store.create({ id, kind: report ? 'research' : 'query', status: 'running' });
    await store.finalize(id, {
      status: 'success', detail: 'stored preview',
      outputManifest: { responsePath: report ? pathFor('edited') : responsePath },
      completionReceipt: {
        version: 1, kind: report ? 'research-report' : 'assistant-response', responsePath,
        responseSha256: crypto.createHash('sha256').update(bytes).digest('hex'), capturedAt: 1
      }
    });
  }
  const api = await startWaitKindsServer({ stateDir, controller: {} });
  t.after(() => closeServerAndRemoveState(api.server, stateDir));
  for (const pth of ['/runs/wait', '/runs/get']) {
    const read = (runId, extra) => req({
      port: api.port, token: 'secret', method: 'POST', pth,
      body: { runId, view: 'summary', includeOutputText: true, maxOutputChars: 2, ...extra }
    });
    for (const id of ['reply', 'report']) {
      await t.test(pth + ' ' + id, async () => {
        const { res, data } = await read(id);
        assert.equal(res.status, 200);
        assert.equal(data.outputText, 'A');
        assert.doesNotMatch(JSON.stringify(data), /stored preview/);
        assert.equal(data.outputTruncated, true);
        assert.equal(data.outputChars, text.length);
        assert.equal(data.outputPath, data.run.completionReceipt.responsePath);
        assert.equal((await read(id, { maxOutputChars: 50 })).data.outputText, text);
      });
    }
    for (const [id, error] of [
      ['edited', 'run_answer_changed'], ['outside', 'run_answer_unavailable'], ['missing', 'run_answer_unavailable'],
      ['invalid', 'run_answer_unavailable'], ['withheld', 'privacy_projection_forbidden']
    ]) {
      await t.test(pth + ' ' + id, async () => {
        const response = await read(id);
        assert.equal(response.res.ok, false);
        assert.deepEqual(response.data, { error });
        const metadata = await read(id, { includeOutputText: false });
        assert.equal(metadata.data.run.status, 'success');
        assert.doesNotMatch(JSON.stringify(metadata.data), /stored preview/);
        assert.equal(metadata.data.outputText, undefined);
      });
    }
  }
});

test('the standalone waiter distinguishes unreadable output from invalid usage', async t => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-wait-exit-'));
  const api = await startWaitKindsServer({ stateDir, controller: {
    runExclusive: fn => fn(), getUrl: async () => 'https://chatgpt.com/c/wait-exit',
    query: async () => ({ text: 'Saved text', meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } })
  } });
  t.after(() => closeServerAndRemoveState(api.server, stateDir));
  await writeToken('secret', stateDir);
  await writeState({ port: api.port, serverId: 'sid-wait-kinds' }, stateDir);
  const runId = await api.submit();
  const script = fileURLToPath(new URL('../wait-run.mjs', import.meta.url));
  const run = (...args) => new Promise(resolve => {
    execFile(process.execPath, [script, runId, ...args], {
      env: { ...process.env, AGENTIFY_DESKTOP_STATE_DIR: stateDir }, timeout: 15_000
    }, (error, stdout, stderr) => resolve({ exit: error?.code ?? 0, stdout, stderr: stderr.trim() }));
  });
  const ok = await run();
  assert.equal(ok.exit, 0);
  const answer = JSON.parse(ok.stdout);
  assert.equal(answer.outputText, 'Saved text\n');
  assert.equal((await run('--invalid')).exit, 64);
  await fs.writeFile(answer.outputPath, 'Other text\n');
  await t.test('edited file', async () => {
    assert.deepEqual(await run(), { exit: 2, stdout: '', stderr: 'run_answer_changed' });
  });
  await fs.unlink(answer.outputPath);
  await t.test('missing file', async () => {
    assert.deepEqual(await run(), { exit: 2, stdout: '', stderr: 'run_answer_unavailable' });
  });
  const status = await run('--no-output');
  assert.equal(status.exit, 0);
  assert.doesNotMatch(status.stdout, /Saved text|Other text/);
});

test('progress waits omit prompt and answer text while preserving the revision and receipt', async t => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-wait-progress-'));
  const { promise, resolve } = Promise.withResolvers();
  const api = await startWaitKindsServer({ stateDir, controller: {
    runExclusive: fn => fn(), query: () => promise, getUrl: async () => 'https://chatgpt.com/c/wait-progress'
  } });
  t.after(() => closeServerAndRemoveState(api.server, stateDir));
  const runId = await api.submit();
  const wait = afterRevision => api.wait({ runId, afterRevision, view: 'progress', compact: true });
  const start = await wait(0);
  resolve({ text: 'Private answer', meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } });
  assert.equal(start.res.status, 202);
  assert.ok(start.data.run.revision > 0);
  assert.doesNotMatch(JSON.stringify(start.data), /count waits|promptPreview|logicalRequest/);
  let r = start;
  while (r.res.status === 202) r = await wait(r.data.run.revision);
  assert.equal(r.res.status, 200);
  assert.equal(r.data.run.id, runId);
  assert.equal(r.data.run.status, 'success');
  assert.equal(r.data.run.completionReceipt.kind, 'assistant-response');
  assert.doesNotMatch(JSON.stringify(r.data), /Private answer|detail|promptPreview|outputManifest/);
});

test('answer search checks saved bytes, counts gaps and pages matching conversations only', async t => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-answer-search-'));
  await fs.mkdir(path.join(stateDir, 'artifacts'));
  await fs.mkdir(path.join(stateDir, 'runs'));
  const phrase = '[Pier.3] 🦉';
  const text = '🌄'.repeat(300) + phrase + ' at noon\n' + 'a'.repeat(500) + phrase;
  const paths = new Map();
  const rows = [
    ['first', text], ['prompt-only', 'other text'], ['research', text.toUpperCase()],
    ['missing', text], ['changed', text], ['invalid', Buffer.from([255])],
    ['private', text + ' https://oaiusercontent.com/file-fixture'], ['old', text],
    ['outside', text], ['archived', text], ['wrong-key', text]
  ];
  for (const [i, [id, bytes]] of rows.entries()) {
    const responsePath = path.join(stateDir, id === 'outside' ? '' : 'artifacts', id + '.md');
    paths.set(id, responsePath);
    if (id !== 'missing') await fs.writeFile(responsePath, id === 'changed' ? 'edited ' + text : bytes);
    const research = id === 'research';
    await fs.writeFile(path.join(stateDir, 'runs', id + '.json'), JSON.stringify({
      id, status: 'success', kind: research ? 'research' : 'query', key: id === 'wrong-key' ? 'bay-2' : 'bay',
      vendorId: 'chatgpt', updatedAt: 500 - i, finishedAt: 500 - i, startedAt: 1, archivedAt: id === 'archived' ? 700 : null,
      logicalRequest: { prompt: id === 'prompt-only' ? phrase : 'Request about ' + id },
      promptPreview: id === 'prompt-only' ? phrase : 'Request about ' + id,
      materializedReplay: { prompt: 'Private packed material' }, outputManifest: { modeVerification: 'unverified' },
      completionReceipt: id === 'old' ? null : {
        version: 1, kind: research ? 'research-report' : 'assistant-response', responsePath, capturedAt: 500 - i,
        responseSha256: crypto.createHash('sha256').update(bytes).digest('hex')
      }
    }));
  }
  const server = await startHttpApi({
    port: 0, token: 'secret', stateDir, serverId: 'answer-search',
    providerTabOperations: createProviderTabOperationLeases(), tabs: { listTabs: () => [] },
    defaultTabId: 't0', getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServerAndRemoveState(server, stateDir));
  const list = (extra = {}) => req({
    port: server.address().port, token: 'secret', method: 'POST', pth: '/runs/list',
    body: { key: 'bay', answerSearch: phrase.toLowerCase(), limit: 1, ...extra }
  });
  const first = (await list()).data;
  assert.equal(first.total, 2);
  assert.deepEqual(first.answerCoverage, { verified: 3, unavailable: 6 });
  assert.equal(first.runs[0].id, 'first');
  assert.equal(first.runs[0].modeUnverified, true);
  const hit = first.runs[0].answerMatch;
  assert.equal(hit.matchStart, 600);
  assert.equal(hit.outputChars, text.length);
  assert.ok(hit.text.length <= 384 && hit.text.includes(phrase) && hit.text.isWellFormed());
  assert.equal(hit.text, text.slice(hit.textStart, hit.textStart + hit.text.length));
  assert.doesNotMatch(JSON.stringify(first), /Private|Request|responsePath|edited|oaiusercontent/);
  const cursor = first.nextCursor;
  assert.ok(cursor);
  const second = (await list({ cursor })).data;
  assert.deepEqual(second.runs.map(r => r.id), ['research']);
  assert.ok(second.runs[0].answerMatch.text.includes(phrase.toUpperCase()));
  assert.equal(second.nextCursor, null);
  assert.equal((await list({ cursor, answerSearch: 'noon' })).data.error, 'run_cursor_mismatch');
  const both = (await list({ search: 'about research', view: 'preview' })).data;
  assert.deepEqual(both.runs.map(r => r.id), ['research']);
  assert.deepEqual(both.answerCoverage, { verified: 1, unavailable: 0 });
  assert.equal(both.runs[0].promptPreview, 'Request about research');
  const flexible = { search: 'about\tresearch', answerSearch: '[Pier.3]\r\n🦉' };
  assert.equal((await list(flexible)).data.total, 0);
  const result = (await list({ ...flexible, flexibleWhitespace: true })).data;
  assert.equal(result.flexibleWhitespace, true);
  assert.deepEqual(result.runs.map(r => r.id), ['research']);
  assert.equal(result.runs[0].answerMatch.matchEnd, 600 + phrase.length);
  assert.deepEqual(result.answerCoverage, { verified: 1, unavailable: 0 });
  assert.equal((await list({ includeArchived: true })).data.total, 3);
  assert.equal((await list({ kind: 'research' })).data.total, 1);
  assert.equal((await list({ answerSearch: 'not present' })).data.total, 0);
  for (const answerSearch of [null, [], '', '  ', 'x'.repeat(385), '\udfff']) {
    assert.equal((await list({ answerSearch })).data.error, 'invalid_run_filter');
  }
  const again = (await list()).data;
  await fs.writeFile(paths.get('research'), 'edited ' + text);
  assert.equal((await list({ cursor: again.nextCursor })).data.error, 'run_cursor_mismatch');
  const updated = (await list()).data;
  assert.equal(updated.total, 1);
  assert.deepEqual(updated.answerCoverage, { verified: 2, unavailable: 7 });
});

test('HTTP request matches keep run filters and pinpoint later occurrences over GET and POST', async t => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-request-match-'));
  const dir = path.join(stateDir, 'runs');
  await fs.mkdir(dir);
  const prompt = '🌕 Project port 22' + '\n'.repeat(800) + 'PROJECT\tport 42';
  for (const id of ['first', 'other']) {
    await fs.writeFile(path.join(dir, id + '.json'), JSON.stringify({
      id, key: 'local', kind: 'query', status: 'error', startedAt: 1, updatedAt: 2, vendorId: 'chatgpt',
      logicalRequest: { prompt }, promptPreview: 'Opening preview', materializedReplay: { prompt: 'Packed example' }
    }));
  }
  const server = await startHttpApi({
    port: 0, token: 'secret', stateDir, serverId: 'request-match',
    providerTabOperations: createProviderTabOperationLeases(), tabs: { listTabs: () => [] },
    defaultTabId: 't0', getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServerAndRemoveState(server, stateDir));
  const list = (body, suffix = '') => req({
    port: server.address().port, token: 'secret', method: body ? 'POST' : 'GET', pth: '/runs/list' + suffix, body
  });
  const options = { view: 'match', search: 'project port', flexibleWhitespace: true };
  const first = (await list(options)).data;
  assert.equal(first.total, 2);
  assert.equal(first.requestMatch, true);
  assert.ok(first.runs[0].requestMatch.text.includes('port 22'));
  const matchStart = first.runs[0].requestMatch.nextMatchStart;
  assert.equal(matchStart, prompt.indexOf('PROJECT'));
  const targeted = { ...options, runId: 'first', matchStart, previewChars: 24 };
  for (const occurrence of [2, 'last']) {
    const exact = { ...options, runId: 'first', occurrence };
    const ordinal = (await list(exact)).data;
    assert.equal(ordinal.total, 1);
    assert.equal(ordinal.runs[0].requestMatch.occurrence, 2);
    assert.equal(ordinal.runs[0].requestMatch.matchStart, matchStart);
    assert.deepEqual((await list(null, '?' + new URLSearchParams(exact))).data, ordinal);
    assert.equal((await list({ ...exact, matchStart })).data.error, 'invalid_run_filter');
  }
  for (const value of ['0', '-1', '2.3', 'last&occurrence=1', '', 'latest']) {
    const r = await list(null, '?view=match&search=port&runId=first&occurrence=' + value);
    assert.equal(r.data.error, 'invalid_run_filter');
  }
  const get = '?' + new URLSearchParams(targeted);
  const second = (await list(targeted)).data;
  assert.equal(second.total, 1);
  assert.deepEqual((await list(null, get)).data, second);
  assert.equal(second.runs[0].id, 'first');
  assert.ok(second.runs[0].requestMatch.text.includes('port 42') && second.runs[0].requestMatch.text.length <= 24);
  assert.doesNotMatch(JSON.stringify(second), /port 22|Packed|Opening|other/);
  assert.equal((await list({ ...targeted, key: 'elsewhere' })).data.total, 0);
  for (const q of [get + '&matchStart=1', get + '&runId=other', get + '&previewChars=90',
    get.replace('previewChars=24', 'previewChars=1e2'), get.replace('matchStart=' + matchStart, 'matchStart=')]) {
    assert.equal((await list(null, q)).data.error, 'invalid_run_filter');
  }
  for (const bad of [{ matchStart: String(matchStart) }, { runId: [] }, { previewChars: '24' }, { view: 'brief' }]) {
    assert.equal((await list({ ...targeted, ...bad })).data.error, 'invalid_run_filter');
  }
  assert.equal((await list(targeted, '?runId=other')).data.error, 'invalid_run_filter');
});

test('run pages filter at the server and leave ordinary HTTP and Control Center listings intact', async t => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-list-runs-'));
  const directory = path.join(stateDir, 'runs');
  await fs.mkdir(directory);
  const rows = [
    { id: 'first', updatedAt: 100, key: 'boats', archivedAt: 150 },
    { id: 'second', updatedAt: 200, key: 'boats' },
    { id: 'third', updatedAt: 300, key: 'boats' },
    { id: 'fourth', updatedAt: 400, key: 'boats-extra' }
  ];
  for (const row of rows) {
    await fs.writeFile(path.join(directory, row.id + '.json'), JSON.stringify({
      ...row, kind: 'query', vendorId: 'gemini', status: 'error', startedAt: 1,
      logicalRequest: { prompt: 'Start ' + 'x'.repeat(200) + ' low tide' },
      promptPreview: 'Start', detail: 'Detailed failure', attachmentDebug: { marker: 'internal-only' }
    }));
  }
  await fs.writeFile(path.join(directory, 'invalid.json'), 'incomplete');
  const server = await startHttpApi({
    port: 0, token: 'secret', stateDir, serverId: 'run-pages',
    providerTabOperations: createProviderTabOperationLeases(), tabs: { listTabs: () => [] },
    defaultTabId: 't0', getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServerAndRemoveState(server, stateDir));
  const list = (body, query = '') => req({
    port: server.address().port, token: 'secret', method: body ? 'POST' : 'GET', pth: '/runs/list' + query, body
  });
  const old = await list();
  assert.deepEqual(old.data.runs, await server.listRuns({}));
  assert.deepEqual((await list({ flexibleWhitespace: false })).data, old.data);
  assert.deepEqual((await list(null, '?flexibleWhitespace=false')).data, old.data);
  assert.equal(old.data.runs[0].attachmentDebug.marker, 'internal-only');
  const options = { view: 'brief', key: 'boats', search: 'Low Tide', limit: 1 };
  const first = await list(options);
  assert.equal(first.data.total, 2);
  assert.equal(first.data.unreadableCount, 1);
  assert.equal(first.data.runs[0].id, 'third');
  assert.equal(first.data.activeCount, 0);
  assert.doesNotMatch(JSON.stringify(first.data), /tide|Detailed failure|internal-only|Start/);
  const next = await list({ ...options, cursor: first.data.nextCursor });
  assert.deepEqual(next.data.runs.map(r => r.id), ['second']);
  assert.equal(next.data.nextCursor, null);
  const archived = await list(null, '?view=brief&includeArchived=true&key=boats');
  assert.deepEqual(archived.data.runs.map(r => r.id), ['third', 'second', 'first']);
  const url = '?key=boats&search=low%0Atide&flexibleWhitespace=';
  assert.equal((await list(null, url + 'false')).data.total, 0);
  const flexible = (await list(null, url + 'true')).data;
  assert.equal(flexible.flexibleWhitespace, true);
  assert.equal(flexible.total, 2);
  for (const value of ['', 'TRUE', '1', 'true&flexibleWhitespace=false']) {
    assert.equal((await list(null, url + value)).data.error, 'invalid_run_filter');
  }
  for (const body of [{ flexibleWhitespace: true }, { ...options, flexibleWhitespace: 'true' }]) {
    assert.equal((await list(body)).data.error, 'invalid_run_filter');
  }
  assert.equal((await list({ flexibleWhitespace: true }, url + 'false')).data.error, 'invalid_run_filter');
  const mismatch = await list({ ...options, cursor: first.data.nextCursor, status: 'active' });
  assert.equal(mismatch.res.status, 409);
  assert.equal(mismatch.data.error, 'run_cursor_mismatch');
  for (const bad of [{ status: 'invalid' }, { search: '   ' }, { key: [] }, { view: 'invalid' }, { limit: 0 }, { includeArchived: 'true' }]) {
    const invalid = await list({ ...options, ...bad });
    assert.equal(invalid.res.status, 400);
    assert.equal(invalid.data.error, 'invalid_run_filter');
  }
});

test('run pages flag a live record whose final status was lost', async t => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-list-unconfirmed-'));
  let finish;
  const gate = new Promise(resolve => { finish = resolve; });
  const controller = {
    query: async ({ onProgress }) => {
      await onProgress({ phase: 'before_failure' });
      await gate;
      throw new Error('query_failed');
    },
    getUrl: async () => 'https://chatgpt.com/c/run-unconfirmed'
  };
  const api = await startWaitKindsServer({ stateDir, controller });
  t.after(async () => {
    finish();
    await closeAndRemove(api, stateDir);
  });
  const runId = await api.submit();
  await settledRevision(api, runId, 'before_failure');
  const list = async () => (await req({
    port: api.port, token: 'secret', method: 'POST', pth: '/runs/list', body: { status: 'active' }
  })).data;
  assert.equal((await list()).runs[0].terminalStatusUnconfirmed, undefined);
  refuseRunRecordWrites(t, stateDir, runId);
  finish();
  await waitFor(async () => (await list()).runs[0]?.terminalStatusUnconfirmed === true);
  const page = await list();
  assert.equal(page.activeCount, 1);
  assert.equal(page.runs[0].id, runId);
  assert.equal(page.runs[0].label, 'Run status unconfirmed');
});

test('http-api: runs list/get/archive expose durable query history', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-runs-list-'));
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async () => ({ text: 'history answer', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } }),
    getUrl: async () => 'https://chatgpt.com/c/history-run'
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false }),
    getStatus: async ({ tabId }) => ({ ok: true, tabId, url: 'https://chatgpt.com/', blocked: false, promptVisible: true, kind: null, tabs: tabs.listTabs() })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const queried = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { prompt: 'keep this durable' }
  });
  assert.equal(queried.res.status, 200);
  const runId = queried.data.runId;

  const listed = await req({ port, token: 'secret', method: 'POST', pth: '/runs/list', body: {} });
  assert.equal(listed.res.status, 200);
  assert.equal(Array.isArray(listed.data.runs), true);
  assert.equal(listed.data.runs.some((item) => item.id === runId), true);
  assert.equal('logicalRequest' in listed.data.runs[0], false);

  const fetched = await req({ port, token: 'secret', method: 'POST', pth: '/runs/get', body: { runId } });
  assert.equal(fetched.res.status, 200);
  assert.equal(fetched.data.run.id, runId);
  assert.equal(fetched.data.run.logicalRequest.prompt, 'keep this durable');
  assert.equal(fetched.data.run.materializedReplay.prompt, 'keep this durable');

  const compact = await req({ port, token: 'secret', method: 'POST', pth: '/runs/get', body: { runId, view: 'summary' } });
  assert.equal(compact.res.status, 200);
  assert.equal(compact.data.run.id, runId);
  assert.equal('logicalRequest' in compact.data.run, false);
  assert.equal('materializedReplay' in compact.data.run, false);
  assert.equal(compact.data.run.outputManifest.responsePath, fetched.data.run.outputManifest.responsePath);

  const output = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/runs/get',
    body: { runId, view: 'summary', includeOutputText: true, maxOutputChars: 7 }
  });
  assert.equal(output.res.status, 200);
  assert.equal(output.data.run.id, runId);
  assert.equal('logicalRequest' in output.data.run, false);
  assert.equal(output.data.outputText, 'history');
  assert.equal(output.data.outputTruncated, true);
  assert.equal(output.data.outputChars, 'history answer\n'.length);

  const archived = await req({ port, token: 'secret', method: 'POST', pth: '/runs/archive', body: { runId } });
  assert.equal(archived.res.status, 200);
  assert.equal(archived.data.runId, runId);
  assert.equal(typeof archived.data.archivedAt, 'number');

  const listedAfterArchive = await req({ port, token: 'secret', method: 'POST', pth: '/runs/list', body: {} });
  assert.equal(listedAfterArchive.res.status, 200);
  assert.equal(listedAfterArchive.data.runs.some((item) => item.id === runId), false);

  const listedArchived = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/runs/list',
    body: { includeArchived: true }
  });
  assert.equal(listedArchived.res.status, 200);
  assert.equal(listedArchived.data.runs.some((item) => item.id === runId), true);
});

test('http-api: legacy unverified run history stays visible and non-successful across every run endpoint', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-runs-legacy-unverified-'));
  await fs.mkdir(path.join(stateDir, 'runs'), { recursive: true });
  await fs.writeFile(path.join(stateDir, 'runs', 'legacy-run.json'), JSON.stringify({
    id: 'legacy-run',
    kind: 'query',
    status: 'success',
    phase: 'completed',
    startedAt: 1,
    updatedAt: 2,
    finishedAt: 2
  }));
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => ({})
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-legacy-unverified',
    stateDir,
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100 }),
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const listed = await req({ port, token: 'secret', method: 'POST', pth: '/runs/list', body: {} });
  const listedRun = listed.data.runs.find((run) => run.id === 'legacy-run');
  assert.equal(listedRun.status, 'unverified');
  assert.equal(listedRun.completionVerification.reason, 'missing_completion_receipt');

  const fetched = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/runs/get',
    body: { runId: 'legacy-run', view: 'summary' }
  });
  assert.equal(fetched.data.run.status, 'unverified');

  const waited = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/runs/wait',
    body: { runId: 'legacy-run', view: 'summary', waitTimeoutMs: 20 }
  });
  assert.equal(waited.res.status, 200);
  assert.equal(waited.data.run.status, 'unverified');

  const archived = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/runs/archive',
    body: { runId: 'legacy-run' }
  });
  assert.equal(archived.res.status, 200);
  const defaultAfterArchive = await req({ port, token: 'secret', method: 'POST', pth: '/runs/list', body: {} });
  assert.equal(defaultAfterArchive.data.runs.some((run) => run.id === 'legacy-run'), false);
  const archivedList = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/runs/list',
    body: { includeArchived: true }
  });
  assert.equal(archivedList.data.runs.find((run) => run.id === 'legacy-run').status, 'unverified');
});

test('http-api: compact runs/get payload is materially smaller than full replay payload', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-runs-payload-size-'));
  const longPrompt = 'token-heavy prompt line\n'.repeat(4_000);
  const longAnswer = 'final answer line\n'.repeat(500);
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async ({ prompt }) => {
      assert.equal(prompt, longPrompt);
      return { text: longAnswer, codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
    },
    getUrl: async () => 'https://chatgpt.com/c/payload-proof'
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false }),
    getStatus: async ({ tabId }) => ({ ok: true, tabId, url: 'https://chatgpt.com/', blocked: false, promptVisible: true, kind: null, tabs: tabs.listTabs() })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const queried = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { prompt: longPrompt, source: 'mcp' }
  });
  assert.equal(queried.res.status, 200);
  const runId = queried.data.runId;

  const full = await req({ port, token: 'secret', method: 'POST', pth: '/runs/get', body: { runId } });
  const compact = await req({ port, token: 'secret', method: 'POST', pth: '/runs/get', body: { runId, view: 'summary' } });
  const compactWithOutput = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/runs/get',
    body: { runId, view: 'summary', includeOutputText: true, maxOutputChars: 1_200 }
  });

  const fullBytes = Buffer.byteLength(JSON.stringify(full.data), 'utf8');
  const compactBytes = Buffer.byteLength(JSON.stringify(compact.data), 'utf8');
  const compactWithOutputBytes = Buffer.byteLength(JSON.stringify(compactWithOutput.data), 'utf8');

  assert.equal(full.data.run.logicalRequest.prompt, longPrompt);
  assert.equal(full.data.run.materializedReplay.prompt, longPrompt);
  assert.equal('logicalRequest' in compact.data.run, false);
  assert.equal('materializedReplay' in compact.data.run, false);
  assert.equal('logicalRequest' in compactWithOutput.data.run, false);
  assert.equal('materializedReplay' in compactWithOutput.data.run, false);
  assert.equal(compactWithOutput.data.outputText, longAnswer.slice(0, 1_200));
  assert.equal(compactWithOutput.data.outputTruncated, true);
  assert.ok(fullBytes > 175_000, `expected full replay payload to be large, got ${fullBytes}`);
  assert.ok(compactBytes * 20 < fullBytes, `expected compact payload to be >20x smaller, got full=${fullBytes} compact=${compactBytes}`);
  assert.ok(compactWithOutputBytes * 10 < fullBytes, `expected compact output payload to stay >10x smaller, got full=${fullBytes} compactWithOutput=${compactWithOutputBytes}`);
});

test('http-api: runs get reloads query output manifest after restart', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-query-output-restart-'));
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async () => ({ text: 'restart durable answer', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } }),
    getUrl: async () => 'https://chatgpt.com/c/restart-output-run'
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const common = {
    providerTabOperations: createProviderTabOperationLeases(),
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    stateDir,
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false }),
    getStatus: async ({ tabId }) => ({ ok: true, tabId, url: 'https://chatgpt.com/', blocked: false, promptVisible: true, kind: null, tabs: tabs.listTabs() })
  };
  const server1 = await startHttpApi({ ...common, port: 0, serverId: 'sid-restart-1' });
  t.after(() => closeServer(server1));
  const port1 = server1.address().port;
  const response = await req({
    port: port1,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { prompt: 'persist this across restart' }
  });
  assert.equal(response.res.status, 200);
  const runId = response.data.runId;
  await closeServer(server1);

  const server2 = await startHttpApi({ ...common, port: 0, serverId: 'sid-restart-2' });
  try {
    const port2 = server2.address().port;
    const fetched = await req({ port: port2, token: 'secret', method: 'POST', pth: '/runs/get', body: { runId } });
    assert.equal(fetched.res.status, 200);
    assert.equal(fetched.data.run.id, runId);
    assert.equal(path.basename(fetched.data.run.outputManifest.responsePath), 'assistant_response.md');
    assert.equal(await fs.readFile(fetched.data.run.outputManifest.responsePath, 'utf8'), 'restart durable answer\n');
  } finally {
    await closeServer(server2);
  }
});

test('http-api: runs open saved conversations and retry exact materialized replay', { timeout: 20_000 }, async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-runs-actions-'));
  const contextDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-runs-context-'));
  await fs.writeFile(path.join(contextDir, 'notes.txt'), 'context from disk\n', 'utf8');

  let currentUrl = 'https://chatgpt.com/c/thread-1';
  const queryCalls = [];
  const navigateCalls = [];
  const ensureReadyCalls = [];
  let holdNextQuery = false;
  let markHeldQueryStarted;
  let releaseHeldQuery;
  const listedTabs = [{ id: 't0', key: 'retry-key', vendorId: 'chatgpt', vendorName: 'ChatGPT', projectUrl: null }];
  const controller = {
    runExclusive: async (fn) => await fn(),
    navigate: async (to) => {
      navigateCalls.push(to);
      currentUrl = to;
    },
    ensureReady: async ({ timeoutMs }) => {
      ensureReadyCalls.push(timeoutMs);
      return { ok: true };
    },
    query: async (args) => {
      queryCalls.push(args);
      if (holdNextQuery) {
        holdNextQuery = false;
        markHeldQueryStarted();
        await new Promise((resolve) => { releaseHeldQuery = resolve; });
      }
      return { text: `answer ${queryCalls.length}`, codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
    },
    getUrl: async () => currentUrl
  };
  const tabs = {
    listTabs: () => listedTabs,
    ensureTab: async ({ key, vendorId, vendorName, projectUrl }) => {
      const existing = listedTabs.find((item) => item.key === key);
      if (existing) {
        existing.vendorId = vendorId || existing.vendorId;
        existing.vendorName = vendorName || existing.vendorName;
        existing.projectUrl = projectUrl || existing.projectUrl || null;
        return existing.id;
      }
      const created = { id: `tab-${key}`, key, vendorId: vendorId || 'chatgpt', vendorName: vendorName || 'ChatGPT', projectUrl: projectUrl || null };
      listedTabs.push(created);
      return created.id;
    },
    createTab: async ({ vendorId, vendorName, projectUrl }) => {
      const created = { id: `tab-${listedTabs.length + 1}`, key: null, vendorId: vendorId || 'chatgpt', vendorName: vendorName || 'ChatGPT', projectUrl: projectUrl || null };
      listedTabs.push(created);
      return created.id;
    },
    updateTabMeta: (tabId, patch) => {
      const row = listedTabs.find((item) => item.id === tabId);
      if (row) Object.assign(row, patch || {});
    },
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false }),
    getStatus: async ({ tabId }) => ({ ok: true, tabId, url: currentUrl, blocked: false, promptVisible: true, kind: null, tabs: tabs.listTabs() })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const queried = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: {
      key: 'retry-key',
      prompt: 'base prompt',
      promptPrefix: 'Pinned note',
      contextPaths: [path.join(contextDir, 'notes.txt')]
    }
  });
  assert.equal(queried.res.status, 200);
  const originalRunId = queried.data.runId;
  assert.equal(queryCalls.length, 1);

  currentUrl = 'about:blank';
  const opened = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/runs/open',
    body: { runId: originalRunId }
  });
  assert.equal(opened.res.status, 200);
  assert.equal(opened.data.tabId, 't0');
  assert.equal(navigateCalls.at(-1), 'https://chatgpt.com/c/thread-1');
  assert.equal(ensureReadyCalls.at(-1), 30_000);

  currentUrl = 'about:blank';
  const retried = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/runs/retry',
    body: { runId: originalRunId, source: 'mcp' }
  });
  assert.equal(retried.res.status, 200);
  assert.equal(typeof retried.data.runId, 'string');
  assert.equal(retried.data.retryOf, originalRunId);
  assert.equal(queryCalls.length, 2);
  assert.equal(queryCalls[1].prompt, queryCalls[0].prompt);
  assert.deepEqual(queryCalls[1].attachments, queryCalls[0].attachments);
  assert.equal(navigateCalls.at(-1), 'https://chatgpt.com/c/thread-1');
  assert.equal(ensureReadyCalls.at(-1), 10 * 60_000);

  const retriedRun = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/runs/get',
    body: { runId: retried.data.runId }
  });
  assert.equal(retriedRun.res.status, 200);
  assert.equal(retriedRun.data.run.retryOf, originalRunId);
  assert.equal(retriedRun.data.run.materializedReplay.prompt, queryCalls[0].prompt);
  assert.equal(retriedRun.data.run.source, 'mcp');

  holdNextQuery = true;
  const heldQueryStarted = new Promise((resolve) => { markHeldQueryStarted = resolve; });
  const detachedRetry = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/runs/retry',
    body: { runId: originalRunId, fireAndForget: true }
  });
  assert.equal(detachedRetry.res.status, 202);
  await heldQueryStarted;

  const conflict = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { key: 'retry-key', prompt: 'must remain excluded' }
  });
  assert.equal(conflict.res.status, 409);
  assert.equal(conflict.data.error, 'tab_busy');

  releaseHeldQuery();
  const detached = await readFinishedRun(t, port, detachedRetry.data.runId);
  assert.equal(detached.status, 'success');
  const idle = await req({ port, token: 'secret', method: 'GET', pth: '/status' });
  assert.equal(idle.data.activeQuery, null);
  const afterDetachedCleanup = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { key: 'retry-key', prompt: 'after detached cleanup' }
  });
  assert.equal(afterDetachedCleanup.res.status, 200);
});

test('http-api: fire-and-forget query persists in-flight conversationUrl for reopen after restart', { timeout: 20_000 }, async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-runs-reconnect-'));
  const progressSaved = Promise.withResolvers();
  const conversationUrl = 'https://chatgpt.com/g/g-p-reconnect/c/live-thread';
  const projectUrl = 'https://chatgpt.com/g/g-p-reconnect/project';
  const listedTabs1 = [{ id: 't0', key: 'reconnect-key', vendorId: 'chatgpt', vendorName: 'ChatGPT', projectUrl: null }];
  const controller1 = {
    runExclusive: async (fn) => await fn(),
    query: async ({ onProgress }) => {
      await onProgress?.({ phase: 'waiting_for_response', conversationUrl });
      await new Promise(() => {});
    },
    getUrl: async () => conversationUrl
  };
  const tabs1 = {
    listTabs: () => listedTabs1,
    ensureTab: async ({ key, vendorId, vendorName, projectUrl: tabProjectUrl }) => {
      const existing = listedTabs1.find((item) => item.key === key) || listedTabs1[0];
      existing.vendorId = vendorId || existing.vendorId;
      existing.vendorName = vendorName || existing.vendorName;
      existing.projectUrl = tabProjectUrl || existing.projectUrl || null;
      return existing.id;
    },
    createTab: async () => 't0',
    updateTabMeta: (tabId, patch) => {
      const row = listedTabs1.find((item) => item.id === tabId);
      if (row) Object.assign(row, patch || {});
    },
    closeTab: async () => true,
    getControllerById: () => controller1
  };
  const server1 = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs: tabs1,
    defaultTabId: 't0',
    serverId: 'sid-test-1',
    stateDir,
    onRunsChanged: ([run]) => {
      if (run?.phase === 'waiting_for_response' || run?.finishedAt) progressSaved.resolve();
    },
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false }),
    getStatus: async ({ tabId }) => ({ ok: true, tabId, url: conversationUrl, blocked: false, promptVisible: true, kind: null, tabs: tabs1.listTabs() })
  });
  t.after(() => closeServer(server1));
  const port1 = server1.address().port;

  const started = await req({
    port: port1,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: {
      key: 'reconnect-key',
      prompt: 'keep waiting',
      fireAndForget: true,
      source: 'mcp',
      projectUrl
    }
  });
  assert.equal(started.res.status, 202);

  const runPath = path.join(stateDir, 'runs', `${started.data.runId}.json`);
  // Progress queues the write. Wait for its notification, then check the
  // actual file the second server will read.
  await progressSaved.promise;
  const persisted = JSON.parse(await fs.readFile(runPath, 'utf8'));
  assert.equal(persisted.status, 'running');
  assert.equal(persisted.phase, 'waiting_for_response');
  assert.equal(persisted.conversationUrl, conversationUrl);

  await closeServer(server1);

  let currentUrl2 = 'about:blank';
  const navigateCalls = [];
  const listedTabs2 = [{ id: 't-default', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT', projectUrl: null }];
  const controller2 = {
    runExclusive: async (fn) => await fn(),
    navigate: async (to) => {
      navigateCalls.push(to);
      currentUrl2 = to;
    },
    ensureReady: async () => ({ ok: true }),
    getUrl: async () => currentUrl2
  };
  const tabs2 = {
    listTabs: () => listedTabs2,
    ensureTab: async ({ key, vendorId, vendorName, projectUrl: tabProjectUrl }) => {
      const existing = listedTabs2.find((item) => item.key === key);
      if (existing) {
        existing.vendorId = vendorId || existing.vendorId;
        existing.vendorName = vendorName || existing.vendorName;
        existing.projectUrl = tabProjectUrl || existing.projectUrl || null;
        return existing.id;
      }
      const created = { id: 't-reopened', key, vendorId: vendorId || 'chatgpt', vendorName: vendorName || 'ChatGPT', projectUrl: tabProjectUrl || null };
      listedTabs2.push(created);
      return created.id;
    },
    createTab: async () => 't-created',
    updateTabMeta: (tabId, patch) => {
      const row = listedTabs2.find((item) => item.id === tabId);
      if (row) Object.assign(row, patch || {});
    },
    closeTab: async () => true,
    getControllerById: () => controller2
  };
  const server2 = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs: tabs2,
    defaultTabId: 't-default',
    serverId: 'sid-test-2',
    stateDir,
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false }),
    getStatus: async ({ tabId }) => ({ ok: true, tabId, url: currentUrl2, blocked: false, promptVisible: true, kind: null, tabs: tabs2.listTabs() })
  });
  t.after(() => closeServerAndRemoveState(server2, stateDir));
  const port2 = server2.address().port;

  const reopened = await req({
    port: port2,
    token: 'secret',
    method: 'POST',
    pth: '/runs/open',
    body: { runId: started.data.runId }
  });
  assert.equal(reopened.res.status, 200);
  assert.equal(reopened.data.run.conversationUrl, conversationUrl);
  assert.equal(navigateCalls.at(-1), conversationUrl);
});

test('http-api: keyed navigate persists conversationUrl for later query recovery after restart', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-keyed-recovery-'));
  let currentUrl1 = 'https://chatgpt.com/';
  const listedTabs1 = [];
  const controller1 = {
    runExclusive: async (fn) => await fn(),
    navigate: async (to) => {
      currentUrl1 = to;
    },
    getUrl: async () => currentUrl1
  };
  const tabs1 = {
    listTabs: () => listedTabs1,
    ensureTab: async ({ key, vendorId, vendorName, projectUrl }) => {
      const existing = listedTabs1.find((item) => item.key === key);
      if (existing) return existing.id;
      const created = { id: 't-nav', key, vendorId: vendorId || 'chatgpt', vendorName: vendorName || 'ChatGPT', projectUrl: projectUrl || null };
      listedTabs1.push(created);
      return created.id;
    },
    createTab: async () => 't-nav',
    updateTabMeta: (tabId, patch) => {
      const row = listedTabs1.find((item) => item.id === tabId);
      if (row) Object.assign(row, patch || {});
    },
    closeTab: async () => true,
    getControllerById: () => controller1
  };
  const server1 = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs: tabs1,
    defaultTabId: 't-nav',
    serverId: 'sid-test-1',
    stateDir,
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false }),
    getStatus: async ({ tabId }) => ({ ok: true, tabId, url: currentUrl1, blocked: false, promptVisible: true, kind: null, tabs: tabs1.listTabs() })
  });
  t.after(() => closeServer(server1));
  const port1 = server1.address().port;

  const recoveredConversationUrl = 'https://chatgpt.com/g/g-p-recovery/c/thread-1';
  const navigated = await req({
    port: port1,
    token: 'secret',
    method: 'POST',
    pth: '/navigate',
    body: { key: 'recovery-key', url: recoveredConversationUrl }
  });
  assert.equal(navigated.res.status, 200);
  assert.equal(navigated.data.url, recoveredConversationUrl);

  await closeServer(server1);

  let currentUrl2 = 'https://chatgpt.com/';
  const navigateCalls = [];
  const queryCalls = [];
  const listedTabs2 = [{ id: 't-default', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT', projectUrl: null }];
  const controller2 = {
    runExclusive: async (fn) => await fn(),
    navigate: async (to) => {
      navigateCalls.push(to);
      currentUrl2 = to;
    },
    ensureReady: async () => ({ ok: true }),
    getUrl: async () => currentUrl2,
    query: async ({ prompt }) => {
      queryCalls.push({ prompt, urlBeforeSend: currentUrl2 });
      return { text: 'continued', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
    }
  };
  const tabs2 = {
    listTabs: () => listedTabs2,
    ensureTab: async ({ key, vendorId, vendorName, projectUrl }) => {
      const existing = listedTabs2.find((item) => item.key === key);
      if (existing) {
        existing.vendorId = vendorId || existing.vendorId;
        existing.vendorName = vendorName || existing.vendorName;
        existing.projectUrl = projectUrl || existing.projectUrl || null;
        return existing.id;
      }
      const created = { id: 't-query', key, vendorId: vendorId || 'chatgpt', vendorName: vendorName || 'ChatGPT', projectUrl: projectUrl || null };
      listedTabs2.push(created);
      return created.id;
    },
    createTab: async () => 't-query',
    updateTabMeta: (tabId, patch) => {
      const row = listedTabs2.find((item) => item.id === tabId);
      if (row) Object.assign(row, patch || {});
    },
    closeTab: async () => true,
    getControllerById: () => controller2
  };
  const server2 = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs: tabs2,
    defaultTabId: 't-default',
    serverId: 'sid-test-2',
    stateDir,
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false }),
    getStatus: async ({ tabId }) => ({ ok: true, tabId, url: currentUrl2, blocked: false, promptVisible: true, kind: null, tabs: tabs2.listTabs() })
  });
  t.after(() => closeServer(server2));
  const port2 = server2.address().port;

  const queried = await req({
    port: port2,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { key: 'recovery-key', prompt: 'follow up' }
  });
  assert.equal(queried.res.status, 200);
  assert.equal(queryCalls.length, 1);
  assert.equal(queryCalls[0].urlBeforeSend, recoveredConversationUrl);
  assert.equal(navigateCalls.at(-1), recoveredConversationUrl);
});

test('http-api: explicit shared chat materializes outside the default project and replaces stale affinity', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-shared-chat-'));
  await writeProjects({
    external: {
      projectUrl: 'https://chatgpt.com/g/g-p-agentify/project',
      conversationUrl: null,
      modeIntent: 'extended-pro'
    }
  }, stateDir);
  let currentUrl = 'https://chatgpt.com/';
  const navigations = [];
  const tabsList = [{ id: 't-external', key: 'external', vendorId: 'chatgpt', vendorName: 'ChatGPT', projectUrl: 'https://chatgpt.com/g/g-p-agentify/project' }];
  const controller = {
    runExclusive: async (fn) => await fn(),
    prepareChatEntry: async ({ chatUrl }) => {
      navigations.push(chatUrl);
      currentUrl = chatUrl;
    },
    query: async ({ onProgress }) => {
      currentUrl = 'https://chatgpt.com/c/private-copy';
      await onProgress?.({ phase: 'conversation_materialized', conversationUrl: currentUrl });
      return { text: 'continued outside project', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
    },
    getUrl: async () => currentUrl
  };
  const tabs = {
    listTabs: () => tabsList,
    ensureTab: async () => 't-external',
    createTab: async () => 't-external',
    updateTabMeta: (tabId, patch) => Object.assign(tabsList.find((item) => item.id === tabId), patch || {}),
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't-external',
    stateDir,
    getSettings: async () => ({
      defaultProjectUrl: 'https://chatgpt.com/g/g-p-agentify/project',
      maxInflightQueries: 2,
      maxQueriesPerMinute: 100,
      minTabGapMs: 0,
      minGlobalGapMs: 0
    }),
    getStatus: async () => ({ ok: true, url: currentUrl, tabs: tabsList })
  });
  t.after(() => closeServer(server));

  const response = await req({
    port: server.address().port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: {
      key: 'external',
      chatUrl: 'https://chatgpt.com/share/source-thread',
      prompt: 'continue here'
    }
  });

  assert.equal(response.res.status, 200);
  assert.deepEqual(navigations, ['https://chatgpt.com/share/source-thread']);
  assert.equal(tabsList[0].projectUrl, null);
  const persisted = JSON.parse(await fs.readFile(path.join(stateDir, 'projects.json'), 'utf8'));
  assert.equal(persisted.external.location.kind, 'standalone-conversation');
  assert.equal(persisted.external.location.sourceUrl, 'https://chatgpt.com/share/source-thread');
  assert.equal(persisted.external.projectUrl, null);
  assert.equal(persisted.external.conversationUrl, 'https://chatgpt.com/c/private-copy');
});

test('http-api: chatUrl and projectUrl conflict before navigation', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-chat-conflict-'));
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs: { listTabs: () => [], createTab: async () => { throw new Error('should_not_navigate'); } },
    defaultTabId: 't0',
    stateDir,
    getSettings: async () => ({})
  });
  t.after(() => closeServer(server));
  const response = await req({
    port: server.address().port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: {
      chatUrl: 'https://chatgpt.com/c/a',
      projectUrl: 'https://chatgpt.com/g/g-p-a/project',
      prompt: 'conflict'
    }
  });
  assert.equal(response.res.status, 400);
  assert.equal(response.data.error, 'chatgpt_location_conflict');
});

async function startProjectQueryHttp(t, controller) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-project-entry-'));
  const tabsList = [{ id: 't-project', key: 'project-key', vendorId: 'chatgpt', vendorName: 'ChatGPT', projectUrl: null }];
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs: {
      listTabs: () => tabsList,
      ensureTab: async () => 't-project',
      updateTabMeta: (tabId, patch) => Object.assign(tabsList.find((item) => item.id === tabId), patch || {}),
      getControllerById: () => controller
    },
    defaultTabId: 't-project',
    stateDir,
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0 })
  });
  t.after(() => closeServer(server));
  return server.address().port;
}

test('http-api: a project run whose tab ends on another conversation sends nothing', async (t) => {
  const projectUrl = 'https://chatgpt.com/g/g-p-agentify/project';
  let currentUrl = 'https://chatgpt.com/';
  const queryCalls = [];
  const port = await startProjectQueryHttp(t, {
    runExclusive: async (fn) => await fn(),
    // The project route ends on a conversation that belongs to some other key.
    navigate: async () => { currentUrl = 'https://chatgpt.com/c/other-keys-thread'; },
    ensureReady: async () => ({ ok: true }),
    getUrl: async () => currentUrl,
    query: async ({ prompt }) => queryCalls.push(prompt)
  });
  const response = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { key: 'project-key', projectUrl, prompt: 'review this' }
  });
  assert.equal(response.res.status, 409, JSON.stringify(response.data));
  assert.equal(response.data.error, 'run_location_mismatch');
  assert.deepEqual(response.data.data, { expected: projectUrl, servedUrl: 'https://chatgpt.com/c/other-keys-thread' });
  assert.deepEqual(queryCalls, []);
  const runs = await req({ port, token: 'secret', method: 'POST', pth: '/runs/list', body: { includeArchived: true } });
  assert.equal(runs.data.runs[0].label, 'Tab left its chat location');
});

test('http-api: a project the provider refuses fails the query without sending', async (t) => {
  const projectUrl = 'https://chatgpt.com/g/g-p-agentify/project';
  let currentUrl = 'https://chatgpt.com/';
  const queryCalls = [];
  const port = await startProjectQueryHttp(t, {
    runExclusive: async (fn) => await fn(),
    navigate: async (to) => { currentUrl = to; },
    ensureReady: async () => {
      const error = new Error('project_unavailable');
      error.data = { url: projectUrl, projectId: 'g-p-agentify', status: 403 };
      throw error;
    },
    getUrl: async () => currentUrl,
    query: async ({ prompt }) => queryCalls.push(prompt)
  });
  const response = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { key: 'project-key', projectUrl, prompt: 'review this' }
  });
  assert.equal(response.res.status, 409, JSON.stringify(response.data));
  assert.equal(response.data.error, 'project_unavailable');
  assert.equal(response.data.data.status, 403);
  assert.deepEqual(queryCalls, []);
  const runs = await req({ port, token: 'secret', method: 'POST', pth: '/runs/list', body: { includeArchived: true } });
  assert.equal(runs.data.runs[0].label, 'Project unavailable');
});

test('http-api: a stop requested while the project page loads sends nothing', async (t) => {
  const projectUrl = 'https://chatgpt.com/g/g-p-agentify/project';
  let currentUrl = 'https://chatgpt.com/';
  let readinessEntered;
  const enteredReadiness = new Promise((resolve) => { readinessEntered = resolve; });
  let releaseReadiness;
  const readinessReleased = new Promise((resolve) => { releaseReadiness = resolve; });
  const queryCalls = [];
  const port = await startProjectQueryHttp(t, {
    runExclusive: async (fn) => await fn(),
    navigate: async (to) => { currentUrl = to; },
    ensureReady: async () => {
      readinessEntered();
      await readinessReleased;
      return { ok: true };
    },
    getUrl: async () => currentUrl,
    requestStop: async () => ({ ok: true, requested: false, clicked: false }),
    query: async ({ prompt }) => queryCalls.push(prompt)
  });
  const pending = req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { key: 'project-key', projectUrl, prompt: 'review this' }
  });
  await enteredReadiness;
  const stop = await req({ port, token: 'secret', method: 'POST', pth: '/query/stop', body: { key: 'project-key' } });
  assert.equal(stop.res.status, 200, JSON.stringify(stop.data));
  releaseReadiness();
  const response = await pending;
  assert.equal(response.res.status, 409, JSON.stringify(response.data));
  assert.equal(response.data.error, 'query_aborted');
  assert.deepEqual(queryCalls, []);
});

test('http-api: failed shared materialization preserves keyed project affinity without fallback navigation', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-shared-failure-'));
  const projectUrl = 'https://chatgpt.com/g/g-p-agentify/project';
  await writeProjects({ external: { projectUrl, conversationUrl: null } }, stateDir);
  const navigations = [];
  const tabsList = [{ id: 't-external', key: 'external', vendorId: 'chatgpt', vendorName: 'ChatGPT', projectUrl }];
  const controller = {
    runExclusive: async (fn) => await fn(),
    prepareChatEntry: async ({ chatUrl }) => navigations.push(chatUrl),
    query: async () => {
      const error = new Error('shared_chat_materialization_failed');
      error.data = { sourceUrl: 'https://chatgpt.com/share/unavailable' };
      throw error;
    },
    getUrl: async () => 'https://chatgpt.com/share/unavailable'
  };
  const tabs = {
    listTabs: () => tabsList,
    ensureTab: async () => 't-external',
    updateTabMeta: (tabId, patch) => Object.assign(tabsList.find((item) => item.id === tabId), patch || {}),
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't-external',
    stateDir,
    getSettings: async () => ({ defaultProjectUrl: projectUrl, maxInflightQueries: 2, maxQueriesPerMinute: 100 })
  });
  t.after(() => closeServer(server));

  const response = await req({
    port: server.address().port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { key: 'external', chatUrl: 'https://chatgpt.com/share/unavailable', prompt: 'continue' }
  });
  assert.equal(response.res.status, 409, JSON.stringify(response.data));
  assert.deepEqual(navigations, ['https://chatgpt.com/share/unavailable']);
  const persisted = JSON.parse(await fs.readFile(path.join(stateDir, 'projects.json'), 'utf8'));
  assert.equal(persisted.external.projectUrl, projectUrl);
  assert.equal(persisted.external.conversationUrl, null);
});

test('http-api: research is async, clamps timeout, persists outputs, and retries as research', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-research-success-'));
  const researchCalls = [];
  let currentUrl = 'https://chatgpt.com/';
  let exclusiveActive = false;
  const listedTabs = [{ id: 't0', key: 'research-key', vendorId: 'chatgpt', vendorName: 'ChatGPT', projectUrl: null }];
  const controller = {
    runExclusive: async (fn) => {
      assert.equal(exclusiveActive, false, 'HTTP composition must not re-enter the controller mutex');
      exclusiveActive = true;
      try {
        return await fn();
      } finally {
        exclusiveActive = false;
      }
    },
    navigate: async (to) => {
      currentUrl = to;
    },
    ensureReady: async () => ({ ok: true }),
    research: async ({ prompt, attachments, timeoutMs, outDir, onProgress }) => {
      assert.equal(exclusiveActive, false, 'controller.research owns its own exclusive section');
      researchCalls.push({ prompt, attachments, timeoutMs, outDir });
      currentUrl = `https://chatgpt.com/c/research-${researchCalls.length}`;
      const exportPath = path.join(outDir, `deep-research-${researchCalls.length}.md`);
      await fs.writeFile(exportPath, `# Export ${researchCalls.length}\n`, 'utf8');
      await onProgress?.({
        phase: 'activating_research_mode',
        researchMeta: {
          activation: {
            requested: true,
            activated: true,
            error: null,
            tabId: 't0',
            conversationUrl: currentUrl
          }
        }
      });
      return {
        text: `research answer ${researchCalls.length}`,
        codeBlocks: [],
        meta: { mode: 'research', completionEvidence: { source: 'deep-research-report', observedAt: 1 } },
        research: {
          files: [{ path: exportPath, name: path.basename(exportPath), mime: 'text/markdown', source: 'chatgpt_export' }],
          exportedMarkdownPath: exportPath,
          exportState: { reason: 'downloaded' }
        },
        researchMeta: {
          activation: {
            requested: true,
            activated: true,
            error: null,
            tabId: 't0',
            conversationUrl: currentUrl
          }
        }
      };
    },
    getUrl: async () => currentUrl
  };
  const tabs = {
    listTabs: () => listedTabs,
    ensureTab: async ({ key, vendorId, vendorName, projectUrl }) => {
      const existing = listedTabs.find((item) => item.key === key);
      if (existing) {
        existing.vendorId = vendorId || existing.vendorId;
        existing.vendorName = vendorName || existing.vendorName;
        existing.projectUrl = projectUrl || existing.projectUrl || null;
        return existing.id;
      }
      const created = { id: `tab-${key}`, key, vendorId: vendorId || 'chatgpt', vendorName: vendorName || 'ChatGPT', projectUrl: projectUrl || null };
      listedTabs.push(created);
      return created.id;
    },
    createTab: async ({ vendorId, vendorName, projectUrl }) => {
      const created = { id: `tab-${listedTabs.length + 1}`, key: null, vendorId: vendorId || 'chatgpt', vendorName: vendorName || 'ChatGPT', projectUrl: projectUrl || null };
      listedTabs.push(created);
      return created.id;
    },
    updateTabMeta: (tabId, patch) => {
      const row = listedTabs.find((item) => item.id === tabId);
      if (row) Object.assign(row, patch || {});
    },
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false }),
    getStatus: async ({ tabId }) => ({ ok: true, tabId, url: currentUrl, blocked: false, promptVisible: true, kind: null, tabs: tabs.listTabs() })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const started = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/research',
    body: {
      key: 'research-key',
      prompt: 'Produce the durable deep research report.',
      timeoutMs: 999 * 60_000
    }
  });
  assert.equal(started.res.status, 202);
  assert.equal(started.data.async, true);
  const originalRunId = started.data.runId;

  const finished = await waitFor(async () => {
    const run = await req({ port, token: 'secret', method: 'POST', pth: '/runs/get', body: { runId: originalRunId } });
    return run.data.run?.status === 'success' ? run : null;
  });

  assert.equal(researchCalls.length, 1);
  assert.equal(researchCalls[0].timeoutMs, 90 * 60_000);
  assert.equal(finished.data.run.kind, 'research');
  assert.equal(finished.data.run.materializedReplay.kind, 'research');
  assert.equal(finished.data.run.researchMeta.activation.activated, true);
  assert.equal(finished.data.run.researchMeta.activation.conversationUrl, 'https://chatgpt.com/c/research-1');
  assert.equal(path.basename(finished.data.run.researchMeta.outputManifest.responsePath), 'response.md');
  assert.equal(path.basename(finished.data.run.researchMeta.outputManifest.exportedMarkdownPath), 'deep-research-1.md');
  assert.equal(
    finished.data.run.researchMeta.outputManifest.files.some((item) => item.role === 'canonical_response' && item.name === 'response.md'),
    true
  );
  assert.equal(
    finished.data.run.researchMeta.outputManifest.files.some((item) => item.role === 'download' && item.name === 'deep-research-1.md'),
    true
  );
  // Under qualified completion the downloaded export is canonical, so
  // response.md and the receipt-hashed bytes are the exported markdown.
  assert.equal(await fs.readFile(finished.data.run.researchMeta.outputManifest.responsePath, 'utf8'), '# Export 1\n');

  const listed = await req({ port, token: 'secret', method: 'POST', pth: '/runs/list', body: {} });
  const summary = listed.data.runs.find((item) => item.id === originalRunId);
  assert.ok(summary);
  assert.equal('researchMeta' in summary, false);

  const compact = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/runs/get',
    body: { runId: originalRunId, view: 'summary', includeOutputText: true }
  });
  assert.equal(compact.res.status, 200);
  assert.equal('logicalRequest' in compact.data.run, false);
  assert.equal('materializedReplay' in compact.data.run, false);
  assert.equal(compact.data.run.researchMeta.activation.activated, true);
  assert.equal(path.basename(compact.data.run.researchMeta.outputManifest.responsePath), 'response.md');
  assert.equal(compact.data.outputText, '# Export 1\n');

  const retried = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/runs/retry',
    body: { runId: originalRunId, source: 'mcp' }
  });
  assert.equal(retried.res.status, 200);
  assert.equal(retried.data.retryOf, originalRunId);

  const retriedRun = await waitFor(async () => {
    const run = await req({ port, token: 'secret', method: 'POST', pth: '/runs/get', body: { runId: retried.data.runId } });
    return run.data.run?.status === 'success' ? run : null;
  });

  assert.equal(researchCalls.length, 2);
  assert.equal(retriedRun.data.run.kind, 'research');
  assert.equal(retriedRun.data.run.retryOf, originalRunId);
  assert.equal(retriedRun.data.run.materializedReplay.kind, 'research');
});

test('http-api: timed-out research navigation releases its provider slot for another tab', { timeout: 10_000 }, async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-research-navigation-timeout-'));
  let settleNavigation;
  const navigation = new Promise((resolve) => { settleNavigation = resolve; });
  const researchController = new ChatGPTController({
    page: {
      getUrl: async () => 'https://chatgpt.com/',
      navigate: async () => await navigation
    },
    selectors: {},
    navigationTimeoutMs: 5
  });
  let queryCalls = 0;
  const queryController = {
    runExclusive: async (fn) => await fn(),
    query: async () => {
      queryCalls += 1;
      return { text: 'slot recovered', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
    },
    getUrl: async () => 'https://chatgpt.com/c/recovered'
  };
  const listedTabs = [
    { id: 'research-tab', key: 'stuck-research', vendorId: 'chatgpt', vendorName: 'ChatGPT' },
    { id: 'query-tab', key: 'next-query', vendorId: 'chatgpt', vendorName: 'ChatGPT' }
  ];
  const tabs = {
    listTabs: () => listedTabs,
    ensureTab: async ({ key }) => key === 'stuck-research' ? 'research-tab' : 'query-tab',
    createTab: async () => 'query-tab',
    closeTab: async () => true,
    updateTabMeta: () => {},
    getControllerById: (tabId) => tabId === 'research-tab' ? researchController : queryController
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 'query-tab',
    serverId: 'sid-test',
    stateDir,
    getSettings: async () => ({ maxInflightQueries: 1, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false }),
    getStatus: async ({ tabId }) => ({ ok: true, tabId, url: 'https://chatgpt.com/', blocked: false, promptVisible: true, tabs: listedTabs })
  });
  t.after(async () => {
    settleNavigation?.();
    await closeServerAndRemoveState(server, stateDir);
  });
  const port = server.address().port;

  const started = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/research',
    body: {
      key: 'stuck-research',
      projectUrl: 'https://chatgpt.com/g/g-p-test/project',
      prompt: 'This must not strand the provider slot.'
    }
  });
  assert.equal(started.res.status, 202);

  const failed = await readFinishedRun(t, port, started.data.runId);
  assert.equal(failed.status, 'error');
  assert.equal(failed.label, 'Navigation timed out');
  assert.equal(failed.providerSlot.status, 'released');

  const recovered = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { key: 'next-query', prompt: 'use the released slot' }
  });
  assert.equal(recovered.res.status, 200);
  assert.equal(queryCalls, 1);
});

test('http-api: research merges saved bundle promptPrefix into packed prompt and replay', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-research-bundle-prefix-'));
  const bundleText = path.join(stateDir, 'bundle.txt');
  await fs.writeFile(bundleText, 'bundle context\n', 'utf8');

  let seenPrompt = null;
  const controller = {
    runExclusive: async (fn) => await fn(),
    ensureReady: async () => ({ ok: true }),
    research: async ({ prompt }) => {
      seenPrompt = prompt;
      return {
        text: 'done',
        codeBlocks: [],
        meta: { completionEvidence: { source: 'deep-research-report', observedAt: 1 } },
        research: { files: [], exportedMarkdownPath: null, exportState: null },
        researchMeta: {
          activation: {
            requested: true,
            activated: true,
            error: null,
            tabId: 't0',
            conversationUrl: 'https://chatgpt.com/c/research-bundle'
          }
        }
      };
    },
    getUrl: async () => 'https://chatgpt.com/c/research-bundle'
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false }),
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const savedBundle = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/bundles/save',
    body: {
      name: 'research-style',
      promptPrefix: 'Use the saved research format.',
      contextPaths: [bundleText]
    }
  });
  assert.equal(savedBundle.res.status, 200);

  const started = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/research',
    body: {
      prompt: 'Analyze this deeply.',
      bundleName: 'research-style'
    }
  });
  assert.equal(started.res.status, 202);

  const finished = await waitFor(async () => {
    const run = await req({ port, token: 'secret', method: 'POST', pth: '/runs/get', body: { runId: started.data.runId } });
    return run.data.run?.status === 'success' ? run : null;
  });

  assert.match(String(seenPrompt || ''), /Use the saved research format\./);
  assert.match(String(seenPrompt || ''), /bundle\.txt/);
  assert.match(String(finished.data.run.materializedReplay.prompt || ''), /Use the saved research format\./);
});

test('http-api: research without controller completion evidence saves no artifact and stays non-success', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-research-placeholder-'));

  const researchResult = (meta) => ({
    text: 'You said:\nInvestigate this.\n\nChatGPT said:\n\nDeep research\nApps\nSites\nChatGPT can make mistakes. Check important info.',
    codeBlocks: [],
    meta,
    research: { files: [], exportedMarkdownPath: null, exportState: { reason: 'export_controls_not_found' } },
    researchMeta: {
      activation: {
        requested: true,
        activated: true,
        error: null,
        tabId: 't0',
        conversationUrl: 'https://chatgpt.com/c/research-placeholder'
      }
    }
  });
  let recoverOnce = true;
  const controller = {
    runExclusive: async (fn) => await fn(),
    ensureReady: async () => ({ ok: true }),
    research: async () => {
      // First call: unqualified capture. Second call (retry): the same report
      // arrives through the qualified structured-recovery tail, which must
      // still finalize for a research run.
      if (recoverOnce) {
        recoverOnce = false;
        return researchResult({});
      }
      return researchResult({ completionEvidence: { source: 'structured-recovery', observedAt: 1 } });
    },
    getUrl: async () => 'https://chatgpt.com/c/research-placeholder'
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false }),
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServerAndRemoveState(server, stateDir));
  const port = server.address().port;

  const started = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/research',
    body: {
      prompt: 'Investigate this.'
    }
  });
  assert.equal(started.res.status, 202);

  const finished = await waitFor(async () => {
    const run = await req({ port, token: 'secret', method: 'POST', pth: '/runs/get', body: { runId: started.data.runId } });
    return run.data.run?.status === 'error' ? run : null;
  });

  assert.equal(finished.data.run.kind, 'research');
  assert.equal(finished.data.run.label, 'Research output incomplete');
  assert.match(String(finished.data.run.detail || ''), /completion marker/i);
  assert.equal(finished.data.run.completionReceipt, null);
  assert.equal(finished.data.run.outputManifest, null);
  assert.equal(finished.data.run.conversationUrl, 'https://chatgpt.com/c/research-placeholder');

  // Retrying the same research run through the qualified structured-recovery
  // tail finalizes normally: a recovered completed report is final output.
  const retried = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/runs/retry',
    body: { runId: started.data.runId, source: 'mcp' }
  });
  assert.equal(retried.res.status, 200);
  const recovered = await waitFor(async () => {
    const run = await req({ port, token: 'secret', method: 'POST', pth: '/runs/get', body: { runId: retried.data.runId } });
    return run.data.run?.status === 'success' ? run : null;
  });
  assert.equal(recovered.data.run.kind, 'research');
  assert.equal(recovered.data.run.completionReceipt.kind, 'research-report');
});

test('http-api: research canonical response uses exported markdown when captured text is placeholder chrome', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-research-exported-markdown-'));

  let exportedPath = null;

  const controller = {
    runExclusive: async (fn) => await fn(),
    ensureReady: async () => ({ ok: true }),
    research: async ({ outDir }) => {
      exportedPath = path.join(outDir, 'deep-research.md');
      await fs.writeFile(exportedPath, '# exported report\n\nreal body\n', 'utf8');
      return {
        text: 'You said:\nInvestigate this.\n\nChatGPT said:\n\nDeep research\nApps\nSites\nChatGPT can make mistakes. Check important info.',
        codeBlocks: [],
        meta: { completionEvidence: { source: 'deep-research-report', observedAt: 1 } },
        research: {
          files: [{ path: exportedPath, name: 'deep-research.md', mime: 'text/markdown', source: 'download://report' }],
          exportedMarkdownPath: exportedPath,
          exportState: { reason: 'downloaded' }
        },
        researchMeta: {
          activation: {
            requested: true,
            activated: true,
            error: null,
            tabId: 't0',
            conversationUrl: 'https://chatgpt.com/c/research-exported'
          }
        }
      };
    },
    getUrl: async () => 'https://chatgpt.com/c/research-exported'
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false }),
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServerAndRemoveState(server, stateDir));
  const port = server.address().port;

  const started = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/research',
    body: {
      prompt: 'Investigate this.'
    }
  });
  assert.equal(started.res.status, 202);

  const finished = await waitFor(async () => {
    const run = await req({ port, token: 'secret', method: 'POST', pth: '/runs/get', body: { runId: started.data.runId } });
    return run.data.run?.status === 'success' ? run : null;
  });

  assert.equal(
    await fs.readFile(finished.data.run.researchMeta.outputManifest.responsePath, 'utf8'),
    '# exported report\n\nreal body\n'
  );
  assert.equal(path.basename(finished.data.run.researchMeta.outputManifest.exportedMarkdownPath), 'deep-research.md');
  // The receipt hashes the exported markdown itself.
  assert.equal(finished.data.run.completionReceipt.kind, 'research-report');
  assert.equal(finished.data.run.completionReceipt.responsePath, finished.data.run.researchMeta.outputManifest.exportedMarkdownPath);
  const crypto = await import('node:crypto');
  assert.equal(
    finished.data.run.completionReceipt.responseSha256,
    crypto.createHash('sha256').update(Buffer.from('# exported report\n\nreal body\n', 'utf8')).digest('hex')
  );
});

test('http-api: research bundle resolution fails asynchronously after run creation', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-research-bundle-'));
  const controller = {
    runExclusive: async (fn) => await fn(),
    ensureReady: async () => ({ ok: true }),
    research: async () => {
      throw new Error('should_not_run');
    },
    getUrl: async () => 'https://chatgpt.com/'
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false }),
    getStatus: async ({ tabId }) => ({ ok: true, tabId, url: 'https://chatgpt.com/', blocked: false, promptVisible: true, kind: null, tabs: tabs.listTabs() })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const started = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/research',
    body: {
      prompt: 'Investigate this with the missing bundle.',
      bundleName: 'does-not-exist'
    }
  });
  assert.equal(started.res.status, 202);

  const finished = await waitFor(async () => {
    const run = await req({ port, token: 'secret', method: 'POST', pth: '/runs/get', body: { runId: started.data.runId } });
    return run.data.run?.status === 'error' ? run : null;
  });

  assert.equal(finished.data.run.kind, 'research');
  assert.equal(finished.data.run.detail, 'bundle_not_found');
});

test('http-api: research reserves the underlying tab against concurrent query calls', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-research-lock-'));
  let releaseResearch = null;
  let markResearchEntered;
  const researchEntered = new Promise((resolve) => {
    markResearchEntered = resolve;
  });
  const listedTabs = [{ id: 't1', key: 'proj', vendorId: 'chatgpt', vendorName: 'ChatGPT', projectUrl: null }];
  const controller = {
    runExclusive: async (fn) => await fn(),
    ensureReady: async () => ({ ok: true }),
    research: async () => {
      await new Promise((resolve) => {
        releaseResearch = resolve;
        markResearchEntered();
      });
      return {
        text: 'done',
        codeBlocks: [],
        meta: { completionEvidence: { source: 'deep-research-report', observedAt: 1 } },
        research: { files: [], exportedMarkdownPath: null, exportState: null },
        researchMeta: {
          activation: {
            requested: true,
            activated: true,
            error: null,
            tabId: 't1',
            conversationUrl: 'https://chatgpt.com/c/locked'
          }
        }
      };
    },
    query: async () => ({ text: 'query', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } }),
    getUrl: async () => 'https://chatgpt.com/c/locked'
  };
  const tabs = {
    listTabs: () => listedTabs,
    ensureTab: async ({ key }) => listedTabs.find((item) => item.key === key)?.id || 't1',
    createTab: async () => 't1',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't1',
    serverId: 'sid-test',
    stateDir,
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false }),
    getStatus: async ({ tabId }) => ({ ok: true, tabId, url: 'https://chatgpt.com/', blocked: false, promptVisible: true, kind: null, tabs: tabs.listTabs() })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const started = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/research',
    body: {
      key: 'proj',
      prompt: 'Lock this tab for research.'
    }
  });
  assert.equal(started.res.status, 202);

  let researchEntryTimer;
  try {
    await Promise.race([
      researchEntered,
      new Promise((_, reject) => {
        researchEntryTimer = setTimeout(() => reject(new Error('research_entry_timeout')), 10_000);
      })
    ]);
  } finally {
    clearTimeout(researchEntryTimer);
  }

  await waitFor(async () => {
    const status = await req({ port, token: 'secret', method: 'GET', pth: '/status?tabId=t1' });
    return status.data.activeQuery?.kind === 'research' ? status : null;
  });

  const blocked = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: {
      tabId: 't1',
      prompt: 'try to reuse the same tab'
    }
  });
  assert.equal(blocked.res.status, 409);
  assert.equal(blocked.data.error, 'tab_busy');

  const activeRun = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/runs/get',
    body: { runId: started.data.runId }
  });
  assert.equal(activeRun.data.run.status, 'running');
  assert.equal(typeof releaseResearch, 'function');
  releaseResearch();
  let finished = activeRun;
  const liveStatuses = new Set(['queued', 'running', 'blocked']);
  for (let transition = 0; transition < 128 && liveStatuses.has(finished.data.run.status); transition += 1) {
    const priorRevision = finished.data.run.revision;
    finished = await req({
      port,
      token: 'secret',
      method: 'POST',
      pth: '/runs/wait',
      body: {
        runId: started.data.runId,
        afterRevision: priorRevision,
        waitTimeoutMs: 30_000
      }
    });
    assert.ok(
      !liveStatuses.has(finished.data.run.status) || finished.data.run.revision > priorRevision,
      'run wait must reach a terminal state or a newer durable revision'
    );
  }
  assert.equal(finished.res.status, 200);
  assert.equal(finished.data.run.status, 'success');
});

test('http-api: detached research keeps its operation leases when writing the 202 response fails', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-research-response-failure-'));
  let releaseResearch = null;
  let markResearchEntered;
  const researchEntered = new Promise((resolve) => {
    markResearchEntered = resolve;
  });
  const leases = createProviderTabOperationLeases();
  const releaseCalls = [];
  const providerTabOperations = {
    assertAvailable: (...args) => leases.assertAvailable(...args),
    reserve: (...args) => leases.reserve(...args),
    release: (...args) => {
      releaseCalls.push(args);
      return leases.release(...args);
    },
    runWithOwner: (...args) => leases.runWithOwner(...args)
  };
  const listedTabs = [{ id: 't1', key: 'proj', vendorId: 'chatgpt', vendorName: 'ChatGPT' }];
  const controller = {
    runExclusive: async (fn) => await fn(),
    research: async () => {
      markResearchEntered();
      await new Promise((resolve) => { releaseResearch = resolve; });
      return {
        text: 'done',
        codeBlocks: [],
        meta: { completionEvidence: { source: 'deep-research-report', observedAt: 1 } },
        research: { files: [], exportedMarkdownPath: null, exportState: null },
        researchMeta: {
          activation: {
            requested: true,
            activated: true,
            error: null,
            tabId: 't1',
            conversationUrl: 'https://chatgpt.com/c/response-failure'
          }
        }
      };
    },
    getUrl: async () => 'https://chatgpt.com/c/response-failure'
  };
  const tabs = {
    listTabs: () => listedTabs,
    ensureTab: async () => 't1',
    createTab: async () => 't1',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't1',
    serverId: 'sid-research-response-failure',
    stateDir,
    providerTabOperations,
    getSettings: async () => ({
      maxInflightQueries: 2,
      maxQueriesPerMinute: 100,
      minTabGapMs: 0,
      minGlobalGapMs: 0,
      showTabsByDefault: false
    })
  });
  t.after(async () => {
    releaseResearch?.();
    await closeServerAndRemoveState(server, stateDir);
  });
  server.prependListener('request', (request, response) => {
    if (request.url !== '/research') return;
    const writeHead = response.writeHead.bind(response);
    let failAcceptedResponse = true;
    response.writeHead = (statusCode, ...args) => {
      if (failAcceptedResponse && statusCode === 202) {
        failAcceptedResponse = false;
        throw new Error('forced_research_response_failure');
      }
      return writeHead(statusCode, ...args);
    };
  });

  const failedResponse = await req({
    port: server.address().port,
    token: 'secret',
    method: 'POST',
    pth: '/research',
    body: { key: 'proj', prompt: 'Keep the worker lease after detaching.' }
  });
  assert.equal(failedResponse.res.status, 500);
  await researchEntered;
  assert.equal(leases.current('key:proj')?.kind, 'research');
  assert.equal(leases.current('tab:t1')?.kind, 'research');
  assert.deepEqual(releaseCalls, []);

  releaseResearch();
  await waitFor(() => leases.snapshot().length === 0);
});

test('http-api: research without tab/key does not lock an unrelated default non-chatgpt tab', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-research-multivendor-'));
  let releaseResearch = null;
  const listedTabs = [
    { id: 't0', key: 'default', vendorId: 'gemini', vendorName: 'Gemini' },
    { id: 't-chatgpt', key: 'vendor:chatgpt', vendorId: 'chatgpt', vendorName: 'ChatGPT' }
  ];
  const controllers = {
    't0': {
      runExclusive: async (fn) => await fn(),
      query: async () => ({ text: 'ok', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } })
    },
    't-chatgpt': {
      runExclusive: async (fn) => await fn(),
      ensureReady: async () => ({ ok: true }),
      research: async () => {
        await new Promise((resolve) => {
          releaseResearch = resolve;
        });
        return {
          text: 'done',
          codeBlocks: [],
          meta: { completionEvidence: { source: 'deep-research-report', observedAt: 1 } },
          research: { files: [], exportedMarkdownPath: null, exportState: null },
          researchMeta: {
            activation: {
              requested: true,
              activated: true,
              error: null,
              tabId: 't-chatgpt',
              conversationUrl: 'https://chatgpt.com/c/research-vendor'
            }
          }
        };
      },
      getUrl: async () => 'https://chatgpt.com/c/research-vendor'
    }
  };
  const tabs = {
    listTabs: () => listedTabs,
    ensureTab: async ({ key, vendorId, vendorName }) => {
      const existing = listedTabs.find((item) => item.key === key);
      if (existing) return existing.id;
      const created = { id: 't-chatgpt', key, vendorId: vendorId || 'chatgpt', vendorName: vendorName || 'ChatGPT' };
      listedTabs.push(created);
      return created.id;
    },
    createTab: async () => 't-chatgpt',
    closeTab: async () => true,
    getControllerById: (id) => controllers[id]
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    vendors: [
      { id: 'chatgpt', name: 'ChatGPT', url: 'https://chatgpt.com/' },
      { id: 'gemini', name: 'Gemini', url: 'https://gemini.google.com/' }
    ],
    serverId: 'sid-test',
    stateDir,
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false }),
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const started = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/research',
    body: {
      prompt: 'Run deep research on chatgpt without an explicit tab.'
    }
  });
  assert.equal(started.res.status, 202);

  const queryOnGeminiDefault = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: {
      tabId: 't0',
      prompt: 'plain query on the unrelated default tab'
    }
  });
  assert.equal(queryOnGeminiDefault.res.status, 200);

  await waitFor(() => releaseResearch ? true : null);
  releaseResearch?.();
  await waitFor(async () => {
    const run = await req({ port, token: 'secret', method: 'POST', pth: '/runs/get', body: { runId: started.data.runId } });
    return run.data.run?.status === 'success' ? run : null;
  });
});

test('http-api: an unkeyed run is reopened and retried in its own tab, or in a new one, never in another', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-runs-unkeyed-'));
  const providerTabOperations = createProviderTabOperationLeases();
  const recordedProjectUrl = 'https://chatgpt.com/g/g-p-old/project';
  const activeProjectUrl = 'https://chatgpt.com/g/g-p-active/project';
  const currentUrls = new Map([
    ['t-old', 'about:blank'],
    ['t-new', 'https://chatgpt.com/c/unrelated-thread']
  ]);
  const oldCalls = { navigate: [], ensureReady: [], query: [] };
  const newCalls = { navigate: [], ensureReady: [], query: [] };
  const controllers = {
    't-old': {
      runExclusive: async (fn) => await fn(),
      navigate: async (to) => {
        oldCalls.navigate.push(to);
        currentUrls.set('t-old', to);
      },
      ensureReady: async ({ timeoutMs }) => {
        oldCalls.ensureReady.push(timeoutMs);
        return { ok: true };
      },
      query: async (args) => {
        oldCalls.query.push(args);
        currentUrls.set('t-old', `https://chatgpt.com/c/original-${oldCalls.query.length}`);
        return { text: `old ${oldCalls.query.length}`, codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
      },
      getUrl: async () => currentUrls.get('t-old')
    },
    't-new': {
      runExclusive: async (fn) => await fn(),
      navigate: async (to) => {
        newCalls.navigate.push(to);
        currentUrls.set('t-new', to);
      },
      ensureReady: async ({ timeoutMs }) => {
        newCalls.ensureReady.push(timeoutMs);
        return { ok: true };
      },
      query: async (args) => {
        newCalls.query.push(args);
        currentUrls.set('t-new', `https://chatgpt.com/c/new-${newCalls.query.length}`);
        return { text: `new ${newCalls.query.length}`, codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
      },
      getUrl: async () => currentUrls.get('t-new')
    }
  };
  const listedTabs = [
    { id: 't-new', key: null, vendorId: 'chatgpt', vendorName: 'ChatGPT', projectUrl: null },
    { id: 't-old', key: null, vendorId: 'chatgpt', vendorName: 'ChatGPT', projectUrl: null }
  ];
  const metadataUpdates = [];
  const created = [];
  const tabs = {
    listTabs: () => listedTabs,
    ensureTab: async () => 't-old',
    createTab: async () => {
      const id = `t-created-${created.length + 1}`;
      created.push(id);
      currentUrls.set(id, 'https://chatgpt.com/');
      controllers[id] = {
        runExclusive: async (fn) => await fn(),
        navigate: async (to) => { currentUrls.set(id, to); },
        ensureReady: async () => ({ ok: true }),
        query: async () => ({ text: 'created', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } }),
        getUrl: async () => currentUrls.get(id)
      };
      listedTabs.push({ id, key: null, vendorId: 'chatgpt', vendorName: 'ChatGPT', projectUrl: null });
      return id;
    },
    updateTabMeta: (tabId, patch) => {
      metadataUpdates.push({ tabId, patch: { ...patch } });
      const row = listedTabs.find((item) => item.id === tabId);
      if (row) Object.assign(row, patch);
    },
    closeTab: async () => true,
    getControllerById: (tabId) => controllers[tabId]
  };
  const server = await startHttpApi({
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't-old',
    serverId: 'sid-test',
    stateDir,
    providerTabOperations,
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false }),
    getStatus: async ({ tabId }) => ({ ok: true, tabId, url: currentUrls.get(tabId) || '', blocked: false, promptVisible: true, kind: null, tabs: tabs.listTabs() })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const queried = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { prompt: 'unkeyed base prompt', projectUrl: recordedProjectUrl }
  });
  assert.equal(queried.res.status, 200);
  const runId = queried.data.runId;
  assert.equal(oldCalls.query.length, 1);
  assert.equal(newCalls.query.length, 0);

  currentUrls.set('t-old', 'about:blank');
  const opened = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/runs/open',
    body: { runId }
  });
  assert.equal(opened.res.status, 200);
  assert.equal(opened.data.tabId, 't-old');
  assert.equal(oldCalls.navigate.at(-1), 'https://chatgpt.com/c/original-1');
  assert.equal(newCalls.navigate.length, 0);

  currentUrls.set('t-old', 'about:blank');
  const retried = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/runs/retry',
    body: { runId }
  });
  assert.equal(retried.res.status, 200);
  assert.equal(retried.data.tabId, 't-old');
  assert.equal(oldCalls.query.length, 2);
  assert.equal(newCalls.query.length, 0);
  const durableRun = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/runs/get',
    body: { runId }
  });
  assert.equal(durableRun.res.status, 200);

  // Its own tab is closed. The one open tab belongs to a key, so the run is opened in
  // a new one, and its retry gets another.
  listedTabs.splice(0, listedTabs.length, {
    id: 't-active',
    key: 'active-key',
    vendorId: 'chatgpt',
    vendorName: 'ChatGPT',
    projectUrl: activeProjectUrl,
    modeIntent: durableRun.data.run.modeIntent || null
  });
  let releaseActiveQuery;
  let markActiveQueryStarted;
  const activeQueryStarted = new Promise((resolve) => { markActiveQueryStarted = resolve; });
  const activeQueryGate = new Promise((resolve) => { releaseActiveQuery = resolve; });
  currentUrls.set('t-active', 'https://chatgpt.com/c/active-thread');
  controllers['t-active'] = {
    runExclusive: async (operation) => await operation(),
    navigate: async (to) => { currentUrls.set('t-active', to); },
    ensureReady: async () => ({ ok: true }),
    query: async () => {
      markActiveQueryStarted();
      await activeQueryGate;
      return { text: 'active result', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
    },
    getUrl: async () => currentUrls.get('t-active')
  };
  const activeQueryPromise = req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { tabId: 't-active', prompt: 'private busy prompt sentinel' }
  });
  await Promise.race([
    activeQueryStarted,
    activeQueryPromise.then(({ res, data }) => {
      assert.fail(`active query ended before provider admission: ${res.status} ${JSON.stringify(data)}`);
    })
  ]);
  const activeTab = JSON.parse(JSON.stringify(listedTabs[0]));
  const activeUrl = currentUrls.get('t-active');
  metadataUpdates.length = 0;

  const reopened = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/runs/open',
    body: { runId }
  });
  const openedAt = currentUrls.get(reopened.data.tabId);
  const retriedAgain = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/runs/retry',
    body: { runId }
  });

  assert.equal(reopened.res.status, 200, JSON.stringify(reopened.data));
  assert.equal(retriedAgain.res.status, 200, JSON.stringify(retriedAgain.data));
  assert.equal(created.length, 2);
  assert.deepEqual([reopened.data.tabId, retriedAgain.data.tabId], created);
  assert.equal(openedAt, 'https://chatgpt.com/c/original-1');
  assert.deepEqual(listedTabs[0], activeTab);
  assert.equal(currentUrls.get('t-active'), activeUrl);
  assert.equal(metadataUpdates.some(({ tabId }) => tabId === 't-active'), false);
  releaseActiveQuery();
  assert.equal((await activeQueryPromise).res.status, 200);
});

test('http-api: same-tab query/send requests are rejected while a run is already active', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-active-tab-'));
  let releaseQuery = null;
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async () => {
      await new Promise((resolve) => {
        releaseQuery = resolve;
      });
      return { text: 'done', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
    },
    send: async () => ({ ok: true })
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getSettings: async () => ({ maxInflightQueries: 5, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false }),
    getStatus: async ({ tabId }) => ({ ok: true, tabId, url: 'https://chatgpt.com/', blocked: false, promptVisible: true, kind: null, tabs: tabs.listTabs() })
  });
  t.after(async () => {
    releaseQuery?.();
    await closeServerAndRemoveState(server, stateDir);
  });
  const port = server.address().port;

  const q1 = req({ port, token: 'secret', method: 'POST', pth: '/query', body: { prompt: 'first' } });
  await waitFor(() => releaseQuery);

  const q2 = await req({ port, token: 'secret', method: 'POST', pth: '/query', body: { prompt: 'second' } });
  assert.equal(q2.res.status, 409);
  assert.equal(q2.data.error, 'tab_busy');
  assert.equal(Object.hasOwn(q2.data.data?.activeQuery || {}, 'promptPreview'), false);
  assert.equal(JSON.stringify(q2.data).includes('first'), false);

  const s2 = await req({ port, token: 'secret', method: 'POST', pth: '/send', body: { text: 'third' } });
  assert.equal(s2.res.status, 409);
  assert.equal(s2.data.error, 'tab_busy');

  const st = await req({ port, token: 'secret', method: 'GET', pth: '/status' });
  assert.equal(st.res.status, 200);
  assert.equal(st.data.runtime?.activeQueries?.length, 1);

  releaseQuery?.();
  const q1Res = await q1;
  assert.equal(q1Res.res.status, 200);

  const st2 = await req({ port, token: 'secret', method: 'GET', pth: '/status' });
  assert.equal(st2.res.status, 200);
  assert.equal(st2.data.runtime?.activeQueries?.length, 0);
});

test('http-api: status invalid tabId returns 404', async (t) => {
  const tabs = {
    listTabs: () => [],
    ensureTab: async () => 't1',
    createTab: async () => 't1',
    closeTab: async () => true,
    getControllerById: () => {
      throw new Error('tab_not_found');
    }
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir: '/tmp',
    getStatus: async ({ tabId }) => {
      void tabId;
      throw new Error('tab_not_found');
    }
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const r = await req({ port, token: 'secret', method: 'GET', pth: '/status?tabId=nope' });
  assert.equal(r.res.status, 404);
  assert.equal(r.data.error, 'tab_not_found');
});

test('http-api: status routes key/model selectors to the requested vendor tab', async (t) => {
  const seenStatus = [];
  const tabs = {
    listTabs: () => [
      { id: 't0', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT' },
      { id: 't1', key: 'compare', vendorId: 'claude', vendorName: 'Claude', url: 'https://claude.ai/' }
    ],
    ensureTab: async () => 't1',
    createTab: async () => 't1',
    closeTab: async () => true,
    getControllerById: () => ({})
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    vendors: [
      { id: 'chatgpt', name: 'ChatGPT', url: 'https://chatgpt.com/' },
      { id: 'claude', name: 'Claude', url: 'https://claude.ai/' }
    ],
    serverId: 'sid-test',
    stateDir: '/tmp',
    getStatus: async ({ tabId }) => {
      seenStatus.push(tabId);
      return { ok: true, tabId, url: 'https://claude.ai/' };
    }
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const r = await req({
    port,
    token: 'secret',
    method: 'GET',
    pth: '/status?key=compare&model=claude'
  });
  assert.equal(r.res.status, 200);
  assert.equal(r.data.tabId, 't1');
  assert.deepEqual(seenStatus, ['t1']);
});

test('http-api: body_too_large returns 413', async (t) => {
  const tabs = {
    listTabs: () => [],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => ({ readPageText: async () => ({ text: '', truncated: false, totalChars: 0 }) })
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir: '/tmp',
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const big = 'x'.repeat(2_200_000);
  const res = await fetch(`http://127.0.0.1:${port}/read-page`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer secret' },
    body: JSON.stringify({ maxChars: 10, pad: big })
  });
  const data = await res.json().catch(() => ({}));
  assert.equal(res.status, 413);
  assert.equal(data.error, 'body_too_large');
});

test('http-api: invalid JSON returns 400', async (t) => {
  const tabs = {
    listTabs: () => [],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => ({ readPageText: async () => ({ text: '', truncated: false, totalChars: 0 }) })
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir: '/tmp',
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const res = await fetch(`http://127.0.0.1:${port}/read-page`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer secret' },
    body: '{"maxChars":10'
  });
  const data = await res.json().catch(() => ({}));
  assert.equal(res.status, 400);
  assert.equal(data.error, 'invalid_json');
});

test('http-api: tabs list/create/close', async (t) => {
  const created = [];
  const tabs = {
    listTabs: () => created.map((id) => ({ id })),
    ensureTab: async ({ key }) => {
      const id = `tab-${key}`;
      if (!created.includes(id)) created.push(id);
      return id;
    },
    createTab: async () => {
      const id = `tab-${created.length + 1}`;
      created.push(id);
      return id;
    },
    closeTab: async (id) => {
      const idx = created.indexOf(id);
      if (idx >= 0) created.splice(idx, 1);
      return true;
    },
    getControllerById: () => ({})
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir: '/tmp',
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const l1 = await req({ port, token: 'secret', method: 'GET', pth: '/tabs' });
  assert.equal(l1.res.status, 200);
  assert.deepEqual(l1.data.tabs, []);

  const c1 = await req({ port, token: 'secret', method: 'POST', pth: '/tabs/create', body: { key: 'projA' } });
  assert.equal(c1.data.tabId, 'tab-projA');

  const l2 = await req({ port, token: 'secret', method: 'GET', pth: '/tabs' });
  assert.equal(l2.data.tabs.length, 1);

  const cl = await req({ port, token: 'secret', method: 'POST', pth: '/tabs/close', body: { tabId: 'tab-projA' } });
  assert.equal(cl.res.status, 200);
});

test('http-api: tabs/create returns 409 when max tabs reached', async (t) => {
  const tabs = {
    listTabs: () => [],
    ensureTab: async () => {
      throw new Error('max_tabs_reached');
    },
    createTab: async () => {
      throw new Error('max_tabs_reached');
    },
    closeTab: async () => true,
    getControllerById: () => ({})
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir: '/tmp',
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const r = await req({ port, token: 'secret', method: 'POST', pth: '/tabs/create', body: { key: 'projA' } });
  assert.equal(r.res.status, 409);
  assert.equal(r.data.error, 'max_tabs_reached');
});

test('http-api: tabs/create routes keyed tabs to the requested vendor', async (t) => {
  let ensuredArgs = null;
  const tabs = {
    listTabs: () => [],
    ensureTab: async (args) => {
      ensuredArgs = args;
      return 'tab-claude-proj';
    },
    createTab: async () => 'tab-x',
    closeTab: async () => true,
    getControllerById: () => ({})
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    vendors: [
      { id: 'chatgpt', name: 'ChatGPT', url: 'https://chatgpt.com/' },
      { id: 'claude', name: 'Claude', url: 'https://claude.ai/' }
    ],
    serverId: 'sid-test',
    stateDir: '/tmp',
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const r = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/tabs/create',
    body: { key: 'projA', vendorId: 'claude' }
  });
  assert.equal(r.res.status, 200);
  assert.equal(ensuredArgs.key, 'projA');
  assert.equal(ensuredArgs.vendorId, 'claude');
  assert.equal(ensuredArgs.vendorName, 'Claude');
  assert.equal(ensuredArgs.url, 'https://claude.ai/');
});

test('http-api: tabs/create persists ChatGPT mode intent on keyed tabs', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-tab-mode-intent-'));
  let ensuredArgs = null;
  const tabs = {
    listTabs: () => [],
    ensureTab: async (args) => {
      ensuredArgs = args;
      return 'tab-chatgpt-main';
    },
    createTab: async () => 'tab-chatgpt-main',
    updateTabMeta: () => {},
    closeTab: async () => true,
    getControllerById: () => ({})
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const r = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/tabs/create',
    body: { key: 'main', modeIntent: 'thinking' }
  });

  assert.equal(r.res.status, 200);
  assert.equal(ensuredArgs.modeIntent, 'thinking');
  assert.equal(ensuredArgs.modelIntent, undefined);
  const persisted = JSON.parse(await fs.readFile(path.join(stateDir, 'projects.json'), 'utf8'));
  assert.equal(persisted.main.modeIntent, 'thinking');
  assert.equal(persisted.main.modelIntent, undefined);
});

test('http-api: tabs/create rejects sticky model intent defaults', async (t) => {
  const tabs = {
    listTabs: () => [],
    ensureTab: async () => {
      throw new Error('should_not_create_tab');
    },
    createTab: async () => {
      throw new Error('should_not_create_tab');
    },
    closeTab: async () => true,
    getControllerById: () => ({})
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir: '/tmp',
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const r = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/tabs/create',
    body: { key: 'main', modeIntent: 'thinking', modelIntent: 'gpt 5.5 pro' }
  });

  assert.equal(r.res.status, 400);
  assert.equal(r.data.error, 'model_intent_unsupported');
  assert.equal(r.data.data?.modelIntent, 'gpt 5.5 pro');
});

test('http-api: show creates missing key tab (and hide does not)', async (t) => {
  const created = [];
  const tabs = {
    listTabs: () => created.map((id) => ({ id, key: id.replace(/^tab-/, '') })),
    ensureTab: async ({ key }) => {
      const id = `tab-${key}`;
      if (!created.includes(id)) created.push(id);
      return id;
    },
    createTab: async () => {
      const id = `tab-${created.length + 1}`;
      created.push(id);
      return id;
    },
    closeTab: async () => true,
    getControllerById: () => ({})
  };

  let shown = [];
  let hidden = [];
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir: '/tmp',
    onShow: async ({ tabId }) => shown.push(tabId),
    onHide: async ({ tabId }) => hidden.push(tabId),
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  // show should create
  const s1 = await req({ port, token: 'secret', method: 'POST', pth: '/show', body: { key: 'projA' } });
  assert.equal(s1.res.status, 200);
  assert.equal(created.includes('tab-projA'), true);
  assert.deepEqual(shown.includes('tab-projA'), true);

  // hide should NOT create
  const h1 = await req({ port, token: 'secret', method: 'POST', pth: '/hide', body: { key: 'projB' } });
  assert.equal(h1.res.status, 404);
  assert.equal(h1.data.error, 'tab_not_found');
  assert.equal(created.includes('tab-projB'), false);

  // hide should work for existing
  const h2 = await req({ port, token: 'secret', method: 'POST', pth: '/hide', body: { key: 'projA' } });
  assert.equal(h2.res.status, 200);
  assert.deepEqual(hidden.includes('tab-projA'), true);
});

test('http-api: operations run through controller.runExclusive when available', async (t) => {
  let inExclusive = false;
  const calls = [];
  const controller = {
    runExclusive: async (fn) => {
      assert.equal(inExclusive, false);
      inExclusive = true;
      try {
        return await fn();
      } finally {
        inExclusive = false;
      }
    },
    navigate: async () => {
      assert.equal(inExclusive, true);
      calls.push('navigate');
    },
    ensureReady: async () => {
      assert.equal(inExclusive, true);
      calls.push('ensureReady');
      return { ok: true };
    },
    query: async () => {
      assert.equal(inExclusive, true);
      calls.push('query');
      return { text: 'ok' };
    },
    readPageText: async () => {
      assert.equal(inExclusive, true);
      calls.push('readPageText');
      return 'page';
    },
    downloadLastAssistantImages: async () => {
      assert.equal(inExclusive, true);
      calls.push('downloadLastAssistantImages');
      return [];
    },
    getUrl: async () => 'https://chatgpt.com/'
  };

  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir: '/tmp',
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  await req({ port, token: 'secret', method: 'POST', pth: '/navigate', body: { url: 'https://chatgpt.com/' } });
  await req({ port, token: 'secret', method: 'POST', pth: '/ensure-ready', body: { timeoutMs: 1000 } });
  await req({ port, token: 'secret', method: 'POST', pth: '/query', body: { prompt: 'hi' } });
  await req({ port, token: 'secret', method: 'POST', pth: '/read-page', body: { maxChars: 10 } });
  await req({ port, token: 'secret', method: 'POST', pth: '/download-images', body: { maxImages: 1 } });

  assert.deepEqual(calls, ['navigate', 'ensureReady', 'query', 'readPageText', 'downloadLastAssistantImages']);
});

test('http-api: read-conversation exposes complete transcript capture through the exclusive controller', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-read-conversation-'));
  let inExclusive = false;
  let received = null;
  const transcriptText = `User\n${'A'.repeat(30_000)}\n\nAssistant\n${'B'.repeat(30_000)}`;
  const controller = {
    runExclusive: async (fn) => {
      inExclusive = true;
      try {
        return await fn();
      } finally {
        inExclusive = false;
      }
    },
    readConversationText: async (args) => {
      assert.equal(inExclusive, true);
      received = args;
      return {
        text: transcriptText.slice(0, 500),
        transcriptText,
        totalChars: transcriptText.length,
        complete: true,
        truncated: true,
        previewTruncated: true,
        captureReason: null,
        reason: 'max_chars',
        messageCount: 2,
        scrollPasses: 3,
        artifactInventory: {
          status: 'complete',
          items: [{
            schemaVersion: 1,
            artifactKey: 'ca1_test',
            providerConversationId: 'conversation-1',
            providerMessageId: 'message-1',
            providerTurnIndex: 2,
            occurrenceWithinMessage: 0,
            name: 'report.md',
            kind: 'file'
          }]
        }
      };
    },
    getUrl: async () => {
      assert.equal(inExclusive, true);
      return 'https://chatgpt.com/c/6a53466c-5dc0-83e8-a29b-f34ea32724d6';
    }
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServerAndRemoveState(server, stateDir));

  const { res, data } = await req({
    port: server.address().port,
    token: 'secret',
    method: 'POST',
    pth: '/read-conversation',
    body: { maxChars: 500 }
  });

  assert.equal(res.status, 200);
  assert.deepEqual(received, { maxChars: 500, includeTranscriptText: true });
  assert.equal(data.ok, true);
  assert.equal(data.tabId, 't0');
  assert.equal(data.complete, true);
  assert.equal(data.text, transcriptText.slice(0, 500));
  assert.equal(data.preview, transcriptText.slice(0, 500));
  assert.equal(data.previewTruncated, true);
  assert.equal(data.totalChars, transcriptText.length);
  assert.equal(data.totalBytes, Buffer.byteLength(transcriptText));
  assert.match(data.sha256, /^[a-f0-9]{64}$/);
  assert.equal(path.isAbsolute(data.transcriptPath), true);
  assert.equal(await fs.readFile(data.transcriptPath, 'utf8'), transcriptText);
  assert.equal((await fs.stat(data.transcriptPath)).mode & 0o777, 0o600);
  assert.equal('transcriptText' in data, false);
  assert.equal(data.artifactInventory.status, 'complete');
  assert.deepEqual(data.artifactInventory.items.map((item) => item.name), ['report.md']);
  // The transcript file holds only turns, so the registry records which
  // conversation it came from.
  assert.equal(data.servedUrl, 'https://chatgpt.com/c/6a53466c-5dc0-83e8-a29b-f34ea32724d6');
  const registry = (await fs.readFile(path.join(stateDir, 'artifacts', 'index.jsonl'), 'utf8'))
    .trim().split('\n').map((line) => JSON.parse(line));
  const record = registry.find((row) => row.id === data.transcriptArtifactId);
  assert.equal(record.meta.servedUrl, data.servedUrl);
  assert.equal(record.meta.sha256, data.sha256);
});

test('http-api: failed transcript registration removes the unpublished file', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-read-conversation-failure-'));
  await fs.mkdir(path.join(stateDir, 'artifacts', 'index.jsonl'), { recursive: true });
  const controller = {
    runExclusive: async (fn) => await fn(),
    readConversationText: async () => ({
      text: 'User\nOne',
      transcriptText: 'User\nOne',
      totalChars: 8,
      complete: true,
      truncated: false,
      previewTruncated: false,
      captureReason: null,
      reason: null,
      messageCount: 1,
      scrollPasses: 1,
      artifactInventory: { status: 'complete', items: [] }
    })
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServerAndRemoveState(server, stateDir));

  const { res } = await req({
    port: server.address().port,
    token: 'secret',
    method: 'POST',
    pth: '/read-conversation',
    body: { maxChars: 500 }
  });
  assert.equal(res.status, 500);
  const artifactDir = path.join(stateDir, 'artifacts', 'default-t0');
  const names = await fs.readdir(artifactDir);
  assert.deepEqual(names.filter((name) => name.startsWith('conversation-transcript-')), []);
});

test('http-api: read-conversation enters a supplied chatUrl without sending anything', async (t) => {
  const calls = [];
  const controller = {
    runExclusive: async (fn) => await fn(),
    prepareChatEntry: async (args) => {
      calls.push(['prepareChatEntry', args.chatUrl]);
      return { ok: true };
    },
    // A read must never reach these. Present so a regression calls them loudly
    // rather than passing because the fixture happened to omit them.
    query: async () => {
      calls.push(['query']);
      throw new Error('read-conversation must not send a prompt');
    },
    readConversationText: async () => {
      calls.push(['readConversationText']);
      return { text: 'User\nOne', complete: true, truncated: false, reason: null, messageCount: 1, scrollPasses: 2 };
    },
    // ChatGPT may serve a standalone conversation under its project path; the
    // conversation id, not the URL text, decides whether it is the one asked for.
    getUrl: async () => 'https://chatgpt.com/g/g-p-0123456789abcdef0123456789abcdef/c/6a53466c-5dc0-83e8-a29b-f34ea32724d6'
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir: '/tmp',
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));

  const { res, data } = await req({
    port: server.address().port,
    token: 'secret',
    method: 'POST',
    pth: '/read-conversation',
    body: { chatUrl: 'https://chatgpt.com/c/6a53466c-5dc0-83e8-a29b-f34ea32724d6', maxChars: 500 }
  });

  assert.equal(res.status, 200);
  assert.equal(data.complete, true);
  assert.equal(data.servedUrl, 'https://chatgpt.com/g/g-p-0123456789abcdef0123456789abcdef/c/6a53466c-5dc0-83e8-a29b-f34ea32724d6');
  assert.deepEqual(calls, [
    ['prepareChatEntry', 'https://chatgpt.com/c/6a53466c-5dc0-83e8-a29b-f34ea32724d6'],
    ['readConversationText']
  ]);
});

test('http-api: read-conversation refuses text from a conversation other than the chatUrl', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-read-conversation-mismatch-'));
  const requested = 'https://chatgpt.com/c/6a53466c-5dc0-83e8-a29b-f34ea32724d6';
  let served = 'https://chatgpt.com/c/other-conversation-1';
  const otherText = 'User\nText of the conversation the caller did not ask for';
  const controller = {
    runExclusive: async (fn) => await fn(),
    prepareChatEntry: async () => ({ ok: true }),
    readConversationText: async () => ({
      text: otherText,
      transcriptText: otherText,
      totalChars: otherText.length,
      complete: true,
      truncated: false,
      previewTruncated: false,
      captureReason: null,
      reason: null,
      messageCount: 1,
      scrollPasses: 1,
      artifactInventory: { status: 'complete', items: [] }
    }),
    getUrl: async () => served
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServerAndRemoveState(server, stateDir));

  const { res, data } = await req({
    port: server.address().port,
    token: 'secret',
    method: 'POST',
    pth: '/read-conversation',
    body: { chatUrl: requested, maxChars: 500 }
  });

  assert.equal(res.status, 409);
  assert.equal(data.error, 'read_location_mismatch');
  assert.deepEqual(data.data, { expected: requested, servedUrl: served });
  assert.equal(JSON.stringify(data).includes('did not ask for'), false);

  // A /c/ path whose segment is not a conversation id cannot be confirmed even
  // when the served URL is just as unreadable.
  served = 'https://chatgpt.com/';
  const unconfirmed = await req({
    port: server.address().port,
    token: 'secret',
    method: 'POST',
    pth: '/read-conversation',
    body: { chatUrl: 'https://chatgpt.com/c/a.b', maxChars: 500 }
  });
  assert.equal(unconfirmed.res.status, 409);
  assert.equal(unconfirmed.data.error, 'read_location_mismatch');
  const artifactsDir = path.join(stateDir, 'artifacts');
  const saved = await fs.readdir(artifactsDir, { recursive: true }).catch(() => []);
  assert.deepEqual(saved.filter((name) => String(name).includes('conversation-transcript-')), []);
});

test('http-api: conversation artifact download registers successes and preserves per-item failures', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-conversation-artifacts-'));
  const savedDescriptor = createConversationArtifactDescriptor({
    providerConversationId: 'conversation-files',
    providerMessageId: 'message-files',
    providerTurnIndex: 4,
    occurrenceWithinMessage: 0,
    name: 'report.md'
  });
  const missingDescriptor = createConversationArtifactDescriptor({
    providerConversationId: 'conversation-files',
    providerMessageId: 'message-missing',
    providerTurnIndex: 6,
    occurrenceWithinMessage: 0,
    name: 'missing.md'
  });
  const calls = [];
  const controller = {
    runExclusive: async (fn) => await fn(),
    prepareChatEntry: async ({ chatUrl }) => calls.push(['prepareChatEntry', chatUrl]),
    downloadConversationArtifacts: async ({ artifactKeys, outDir }) => {
      calls.push(['downloadConversationArtifacts', artifactKeys]);
      const filePath = path.join(outDir, 'report.md');
      await fs.writeFile(filePath, '# report\n', 'utf8');
      return [
        {
          status: 'downloaded',
          artifactKey: savedDescriptor.artifactKey,
          filePath,
          originalName: savedDescriptor.name,
          mime: 'text/markdown',
          provenance: {
            schemaVersion: savedDescriptor.schemaVersion,
            artifactKey: savedDescriptor.artifactKey,
            conversationUrl: 'https://chatgpt.com/c/conversation-files',
            providerConversationId: savedDescriptor.providerConversationId,
            providerMessageId: savedDescriptor.providerMessageId,
            providerTurnIndex: savedDescriptor.providerTurnIndex,
            occurrenceWithinMessage: savedDescriptor.occurrenceWithinMessage,
            name: savedDescriptor.name,
            kind: savedDescriptor.kind
          }
        },
        { status: 'not_found', artifactKey: missingDescriptor.artifactKey }
      ];
    }
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServerAndRemoveState(server, stateDir));

  const { res, data } = await req({
    port: server.address().port,
    token: 'secret',
    method: 'POST',
    pth: '/conversation-artifacts/download',
    body: {
      chatUrl: 'https://chatgpt.com/c/conversation-files',
      artifactKeys: [savedDescriptor.artifactKey, missingDescriptor.artifactKey],
      maxFiles: 2,
      maxBytesPerFile: 1_024,
      timeoutMs: 2_000
    }
  });

  assert.equal(res.status, 200);
  assert.equal(data.requestedCount, 2);
  assert.equal(data.savedCount, 1);
  assert.deepEqual(data.outcomes.map((outcome) => outcome.status), ['saved', 'not_found']);
  assert.deepEqual(calls, [
    ['prepareChatEntry', 'https://chatgpt.com/c/conversation-files'],
    ['downloadConversationArtifacts', [savedDescriptor.artifactKey, missingDescriptor.artifactKey]]
  ]);
  const index = await fs.readFile(path.join(stateDir, 'artifacts', 'index.jsonl'), 'utf8');
  assert.equal(index.includes('signed'), false);
  assert.equal(index.includes('conversation-files'), true);
});

test('http-api: rejected conversation artifact cannot delete a file outside its owned directory', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-conversation-artifact-safety-'));
  const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-conversation-artifact-outside-'));
  const descriptor = createConversationArtifactDescriptor({
    providerConversationId: 'conversation-safety',
    providerMessageId: 'message-safety',
    providerTurnIndex: 2,
    occurrenceWithinMessage: 0,
    name: 'outside.md'
  });
  const outsidePath = path.join(outsideDir, 'outside.md');
  await fs.writeFile(outsidePath, 'must survive rejection\n', 'utf8');
  const controller = {
    runExclusive: async (fn) => await fn(),
    prepareChatEntry: async () => {},
    downloadConversationArtifacts: async () => [{
      status: 'downloaded',
      artifactKey: descriptor.artifactKey,
      filePath: outsidePath,
      originalName: descriptor.name,
      mime: 'text/markdown',
      provenance: {
        ...descriptor,
        conversationUrl: 'https://chatgpt.com/c/conversation-safety'
      }
    }]
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getStatus: async () => ({ ok: true })
  });
  t.after(async () => {
    await closeServerAndRemoveState(server, stateDir);
    await fs.rm(outsideDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const { res, data } = await req({
    port: server.address().port,
    token: 'secret',
    method: 'POST',
    pth: '/conversation-artifacts/download',
    body: {
      chatUrl: 'https://chatgpt.com/c/conversation-safety',
      artifactKeys: [descriptor.artifactKey],
      maxFiles: 1
    }
  });

  assert.equal(res.status, 200);
  assert.deepEqual(data.outcomes, [{
    status: 'download_failed',
    artifactKey: descriptor.artifactKey,
    reason: 'artifact_invalid'
  }]);
  assert.equal(await fs.readFile(outsidePath, 'utf8'), 'must survive rejection\n');
});

test('http-api: read-conversation rejects an unusable chatUrl before touching a tab', async (t) => {
  const calls = [];
  const controller = {
    runExclusive: async (fn) => await fn(),
    prepareChatEntry: async () => { calls.push('prepareChatEntry'); },
    readConversationText: async () => { calls.push('readConversationText'); return {}; }
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
    ensureTab: async () => { calls.push('ensureTab'); return 't0'; },
    createTab: async () => { calls.push('createTab'); return 't0'; },
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir: '/tmp',
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));

  const { res, data } = await req({
    port: server.address().port,
    token: 'secret',
    method: 'POST',
    pth: '/read-conversation',
    body: { chatUrl: 'https://chatgpt.com/g/g-p-abc/project' }
  });

  assert.equal(res.status, 400);
  assert.equal(data.error, 'invalid_chatgpt_url');
  assert.deepEqual(calls, []);
});

test('http-api: route-changing operations exclude provider work across key and tab selectors', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-read-scope-'));
  const originalUrl = 'https://chatgpt.com/c/11111111-1111-8111-8111-111111111111';
  const readUrl = 'https://chatgpt.com/c/22222222-2222-8222-8222-222222222222';
  let currentUrl = originalUrl;
  let ensureTabCalls = 0;
  let releaseFirstResolution;
  let markFirstResolutionStarted;
  let blockRead = false;
  let releaseRead;
  let markReadStarted;
  let blockNextResolution = false;
  let releaseNextResolution;
  let markNextResolutionStarted;
  let blockNavigate = false;
  let releaseNavigate;
  let markNavigateStarted;
  let blockTrack = false;
  let releaseTrack;
  let markTrackStarted;
  let trackCalls = 0;
  const firstResolutionStarted = new Promise((resolve) => { markFirstResolutionStarted = resolve; });
  const firstResolutionGate = new Promise((resolve) => { releaseFirstResolution = resolve; });
  let readStarted = new Promise((resolve) => { markReadStarted = resolve; });
  let readGate = new Promise((resolve) => { releaseRead = resolve; });
  const sentAt = [];
  const rawSentAt = [];
  const controller = {
    runExclusive: async (fn) => await fn(),
    prepareChatEntry: async ({ chatUrl }) => { currentUrl = chatUrl; },
    readConversationText: async () => {
      if (blockRead) {
        markReadStarted();
        await readGate;
      }
      return { text: 'redacted fixture', complete: true, truncated: false, reason: null, messageCount: 1, scrollPasses: 1 };
    },
    query: async () => {
      sentAt.push(currentUrl);
      return { text: 'ok', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
    },
    send: async () => {
      rawSentAt.push(currentUrl);
      return { ok: true };
    },
    readPageText: async () => ({ text: 'redacted fixture', truncated: false, totalChars: 16 }),
    ensureReady: async () => ({ ok: true }),
    getUrl: async () => currentUrl,
    navigate: async (to) => {
      if (blockNavigate) {
        markNavigateStarted();
        await new Promise((resolve) => { releaseNavigate = resolve; });
        blockNavigate = false;
      }
      currentUrl = to;
    }
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'shared', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
    ensureTab: async () => {
      ensureTabCalls += 1;
      if (ensureTabCalls === 1) {
        markFirstResolutionStarted();
        await firstResolutionGate;
      } else if (blockNextResolution) {
        markNextResolutionStarted();
        await new Promise((resolve) => { releaseNextResolution = resolve; });
        blockNextResolution = false;
      }
      return 't0';
    },
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    transcriptSync: {
      track: async (input) => {
        trackCalls += 1;
        if (blockTrack) {
          markTrackStarted();
          await new Promise((resolve) => { releaseTrack = resolve; });
          blockTrack = false;
        }
        return { id: 'source-1', identity: input.identity, key: input.key };
      }
    },
    getStatus: async () => ({ ok: true }),
    getSettings: async () => ({
      maxInflightQueries: 1,
      maxQueriesPerMinute: 999,
      minTabGapMs: 0,
      minGlobalGapMs: 0,
      showTabsByDefault: false
    })
  });
  t.after(async () => {
    releaseFirstResolution?.();
    releaseRead?.();
    releaseNextResolution?.();
    releaseNavigate?.();
    releaseTrack?.();
    await closeServerAndRemoveState(server, stateDir);
  });
  const port = server.address().port;

  // A key-selected query owns the listed tab while tab resolution is still
  // pending. An explicit-tab read must not navigate that tab in the gap.
  const firstQueryPromise = req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { key: 'shared', prompt: 'first query' }
  });
  await firstResolutionStarted;
  const readDuringQuery = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/read-conversation',
    body: { tabId: 't0', chatUrl: readUrl }
  });
  releaseFirstResolution();
  const firstQuery = await firstQueryPromise;

  assert.equal(readDuringQuery.res.status, 409);
  assert.equal(readDuringQuery.data.error, 'tab_busy');
  assert.equal(firstQuery.res.status, 200);
  assert.deepEqual(sentAt, [originalUrl]);

  // The inverse direction uses the same aliases: an explicit-tab read owns the
  // tab's key until capture finishes, so a keyed query cannot enter behind it.
  currentUrl = originalUrl;
  blockRead = true;
  readStarted = new Promise((resolve) => { markReadStarted = resolve; });
  readGate = new Promise((resolve) => { releaseRead = resolve; });
  const heldReadPromise = req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/read-conversation',
    body: { tabId: 't0', chatUrl: readUrl }
  });
  await readStarted;
  const queryDuringRead = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { key: 'shared', prompt: 'second query' }
  });
  releaseRead();
  const heldRead = await heldReadPromise;

  assert.equal(queryDuringRead.res.status, 409);
  assert.equal(queryDuringRead.data.error, 'tab_busy');
  assert.equal(heldRead.res.status, 200);
  assert.deepEqual(sentAt, [originalUrl]);

  // A key-selected URL read also claims its already-listed tab before its own
  // resolution finishes. An explicit-tab query must not enter that gap.
  blockRead = false;
  blockNextResolution = true;
  const nextResolutionStarted = new Promise((resolve) => { markNextResolutionStarted = resolve; });
  const keyedReadPromise = req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/read-conversation',
    body: { key: 'shared', chatUrl: originalUrl }
  });
  await nextResolutionStarted;
  const queryDuringReadResolution = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { tabId: 't0', prompt: 'third query' }
  });
  releaseNextResolution();
  const keyedRead = await keyedReadPromise;

  assert.equal(queryDuringReadResolution.res.status, 409);
  assert.equal(queryDuringReadResolution.data.error, 'tab_busy');
  assert.equal(keyedRead.res.status, 200);
  assert.deepEqual(sentAt, [originalUrl]);

  // Raw sends have the same ownership requirement as queries.
  currentUrl = originalUrl;
  blockNextResolution = true;
  const sendResolutionStarted = new Promise((resolve) => { markNextResolutionStarted = resolve; });
  const sendPromise = req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/send',
    body: { key: 'shared', text: 'raw send' }
  });
  await sendResolutionStarted;
  const readDuringSend = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/read-conversation',
    body: { tabId: 't0', chatUrl: readUrl }
  });
  releaseNextResolution();
  const sent = await sendPromise;

  assert.equal(readDuringSend.res.status, 409);
  assert.equal(readDuringSend.data.error, 'tab_busy');
  assert.equal(sent.res.status, 200);
  assert.deepEqual(rawSentAt, [originalUrl]);

  // A retry also owns the recorded tab before keyed tab resolution finishes.
  currentUrl = originalUrl;
  blockNextResolution = true;
  const retryResolutionStarted = new Promise((resolve) => { markNextResolutionStarted = resolve; });
  const retryPromise = req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/runs/retry',
    body: { runId: firstQuery.data.runId }
  });
  await retryResolutionStarted;
  const readDuringRetry = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/read-conversation',
    body: { tabId: 't0', chatUrl: readUrl }
  });
  releaseNextResolution();
  const retried = await retryPromise;

  assert.equal(readDuringRetry.res.status, 409);
  assert.equal(readDuringRetry.data.error, 'tab_busy');
  assert.equal(retried.res.status, 200);
  assert.deepEqual(sentAt, [originalUrl, originalUrl]);

  // Opening a durable run resolves and may navigate its recorded tab. It owns
  // that tab before resolution so an explicit-tab query cannot enter first.
  currentUrl = originalUrl;
  blockNextResolution = true;
  const openResolutionStarted = new Promise((resolve) => { markNextResolutionStarted = resolve; });
  const openPromise = req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/runs/open',
    body: { runId: firstQuery.data.runId, show: false }
  });
  await openResolutionStarted;
  const queryDuringOpen = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { tabId: 't0', prompt: 'query during open' }
  });
  releaseNextResolution();
  const opened = await openPromise;

  assert.equal(queryDuringOpen.res.status, 409);
  assert.equal(queryDuringOpen.data.error, 'tab_busy');
  assert.equal(opened.res.status, 200);
  assert.deepEqual(sentAt, [originalUrl, originalUrl]);

  // Direct navigation must also respect a query that already owns the tab.
  currentUrl = originalUrl;
  blockNextResolution = true;
  const navigateConflictResolutionStarted = new Promise((resolve) => { markNextResolutionStarted = resolve; });
  const queryBeforeNavigatePromise = req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { key: 'shared', prompt: 'query before navigate' }
  });
  await navigateConflictResolutionStarted;
  const navigateDuringQuery = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/navigate',
    body: { tabId: 't0', url: readUrl }
  });
  releaseNextResolution();
  const queryBeforeNavigate = await queryBeforeNavigatePromise;

  assert.equal(navigateDuringQuery.res.status, 409);
  assert.equal(navigateDuringQuery.data.error, 'tab_busy');
  assert.equal(queryBeforeNavigate.res.status, 200);
  assert.deepEqual(sentAt, [originalUrl, originalUrl, originalUrl]);

  // Page reads can restore a persisted route from about:blank, so they must be
  // excluded while a query owns the tab even before query resolution settles.
  currentUrl = originalUrl;
  blockNextResolution = true;
  const readPageConflictResolutionStarted = new Promise((resolve) => { markNextResolutionStarted = resolve; });
  const queryBeforeReadPagePromise = req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { key: 'shared', prompt: 'query before page read' }
  });
  await readPageConflictResolutionStarted;
  const readPageDuringQuery = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/read-page',
    body: { tabId: 't0', key: 'shared', maxChars: 100 }
  });
  const trackDuringQuery = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/transcripts/track',
    body: { label: 'Thread', tags: [], key: 'shared', profileScopeId: 'profile-main' }
  });
  releaseNextResolution();
  const queryBeforeReadPage = await queryBeforeReadPagePromise;

  assert.equal(readPageDuringQuery.res.status, 409);
  assert.equal(readPageDuringQuery.data.error, 'tab_busy');
  assert.equal(trackDuringQuery.res.status, 409);
  assert.equal(trackDuringQuery.data.error, 'tab_busy');
  assert.equal(trackCalls, 0);
  assert.equal(queryBeforeReadPage.res.status, 200);
  assert.deepEqual(sentAt, [originalUrl, originalUrl, originalUrl, originalUrl]);

  // A track request keeps the tab stable through the durable source commit.
  blockTrack = true;
  const trackStarted = new Promise((resolve) => { markTrackStarted = resolve; });
  const heldTrackPromise = req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/transcripts/track',
    body: { label: 'Thread', tags: [], key: 'shared', profileScopeId: 'profile-main' }
  });
  await trackStarted;
  const queryDuringTrack = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { tabId: 't0', prompt: 'query during track' }
  });
  releaseTrack();
  const heldTrack = await heldTrackPromise;

  assert.equal(queryDuringTrack.res.status, 409);
  assert.equal(queryDuringTrack.data.error, 'tab_busy');
  assert.equal(heldTrack.res.status, 200);
  assert.equal(trackCalls, 1);
  assert.deepEqual(sentAt, [originalUrl, originalUrl, originalUrl, originalUrl]);

  // The inverse page-read order is closed while read-page restores the saved
  // route and reads it under the same operation leases.
  currentUrl = 'about:blank';
  blockNavigate = true;
  const readPageNavigateStarted = new Promise((resolve) => { markNavigateStarted = resolve; });
  const heldReadPagePromise = req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/read-page',
    body: { key: 'shared', maxChars: 100 }
  });
  await readPageNavigateStarted;
  const queryDuringReadPage = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { tabId: 't0', prompt: 'query during page read' }
  });
  releaseNavigate();
  const heldReadPage = await heldReadPagePromise;

  assert.equal(queryDuringReadPage.res.status, 409);
  assert.equal(queryDuringReadPage.data.error, 'tab_busy');
  assert.equal(heldReadPage.res.status, 200);
  assert.deepEqual(sentAt, [originalUrl, originalUrl, originalUrl, originalUrl]);

  // The inverse order is also closed: a held navigation owns the tab's route
  // until its persistence step finishes.
  currentUrl = originalUrl;
  blockNavigate = true;
  const navigateStarted = new Promise((resolve) => { markNavigateStarted = resolve; });
  const heldNavigatePromise = req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/navigate',
    body: { tabId: 't0', url: readUrl }
  });
  await navigateStarted;
  const queryDuringNavigate = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { key: 'shared', prompt: 'query during navigate' }
  });
  releaseNavigate();
  const heldNavigate = await heldNavigatePromise;

  assert.equal(queryDuringNavigate.res.status, 409);
  assert.equal(queryDuringNavigate.data.error, 'tab_busy');
  assert.equal(heldNavigate.res.status, 200);
  assert.equal(heldNavigate.data.url, readUrl);
  assert.deepEqual(sentAt, [originalUrl, originalUrl, originalUrl, originalUrl]);
});

test('http-api: read-page rejects a contradictory explicit tabId and key before any controller work', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-readpage-conflict-'));
  const controllerCalls = [];
  const recordCalls = (label) => ({
    runExclusive: async (fn) => await fn(),
    getUrl: async () => {
      controllerCalls.push(`${label}:getUrl`);
      return `https://chatgpt.com/c/${label}`;
    },
    navigate: async (target) => {
      controllerCalls.push(`${label}:navigate`);
      return target;
    },
    ensureReady: async () => ({ ok: true }),
    readPageText: async () => {
      controllerCalls.push(`${label}:readPageText`);
      return { text: `${label} page text`, truncated: false, totalChars: `${label} page text`.length };
    }
  });
  const tabs = {
    listTabs: () => [
      { id: 't0', key: 'alpha', vendorId: 'chatgpt', vendorName: 'ChatGPT' },
      { id: 't1', key: 'beta', vendorId: 'chatgpt', vendorName: 'ChatGPT' }
    ],
    ensureTab: async ({ key }) => (key === 'beta' ? 't1' : 't0'),
    createTab: async ({ key }) => (key === 'beta' ? 't1' : 't0'),
    closeTab: async () => true,
    getControllerById: (id) => (id === 't1' ? recordCalls('t1') : recordCalls('t0'))
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false }),
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServerAndRemoveState(server, stateDir));
  const port = server.address().port;

  const conflict = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/read-page',
    body: { tabId: 't0', key: 'beta' }
  });
  assert.equal(conflict.res.status, 400);
  assert.equal(conflict.data.error, 'selector_conflict');
  assert.deepEqual(conflict.data.data, { tabId: 't0', key: 'beta', tabKey: 'alpha' });
  // Neither target was looked up, navigated, or read.
  assert.deepEqual(controllerCalls, []);

  // The URL query parameter is an explicit selector too: resolveTab accepts
  // ?tabId=, so the conflict check must read it with the same precedence or
  // the wrong-tab read the check exists to prevent comes back through it.
  const urlConflict = await fetch(`http://127.0.0.1:${port}/read-page?tabId=t0`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer secret' },
    body: JSON.stringify({ key: 'beta' })
  });
  const urlConflictData = await urlConflict.json().catch(() => ({}));
  assert.equal(urlConflict.status, 400);
  assert.equal(urlConflictData.error, 'selector_conflict');
  assert.deepEqual(urlConflictData.data, { tabId: 't0', key: 'beta', tabKey: 'alpha' });
  assert.deepEqual(controllerCalls, []);

  // An agreeing pair behaves like the tab alone: no conflict, normal read.
  const agreeing = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/read-page',
    body: { tabId: 't1', key: 'beta' }
  });
  assert.equal(agreeing.res.status, 200);
  assert.equal(agreeing.data.text, 't1 page text');

  // A URL tabId that agrees with the key still reads normally.
  const urlAgreeing = await fetch(`http://127.0.0.1:${port}/read-page?tabId=t1`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer secret' },
    body: JSON.stringify({ key: 'beta' })
  });
  const urlAgreeingData = await urlAgreeing.json().catch(() => ({}));
  assert.equal(urlAgreeing.status, 200);
  assert.equal(urlAgreeingData.text, 't1 page text');
});

test('http-api: read-page returns resolved tab identity and served URL provenance', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-readpage-provenance-'));
  const controllers = new Map([
    ['t0', {
      runExclusive: async (fn) => await fn(),
      getUrl: async () => 'https://chatgpt.com/c/tab-zero-conversation',
      readPageText: async () => ({ text: 'tab zero text', truncated: false, totalChars: 13 })
    }],
    ['t1', {
      runExclusive: async (fn) => await fn(),
      getUrl: async () => 'https://chatgpt.com/c/tab-one-conversation',
      readPageText: async () => ({ text: 'tab one text', truncated: true, totalChars: 4_000 })
    }]
  ]);
  const tabs = {
    listTabs: () => [
      { id: 't0', key: 'alpha', vendorId: 'chatgpt', vendorName: 'ChatGPT' },
      { id: 't1', key: 'beta', vendorId: 'chatgpt', vendorName: 'ChatGPT' }
    ],
    ensureTab: async ({ key }) => (key === 'beta' ? 't1' : 't0'),
    createTab: async ({ key }) => (key === 'beta' ? 't1' : 't0'),
    closeTab: async () => true,
    getControllerById: (id) => controllers.get(id)
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false }),
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServerAndRemoveState(server, stateDir));
  const port = server.address().port;

  const byTab = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/read-page',
    body: { tabId: 't1' }
  });
  assert.equal(byTab.res.status, 200);
  assert.equal(byTab.data.tabId, 't1');
  assert.equal(byTab.data.key, 'beta');
  assert.equal(byTab.data.servedUrl, 'https://chatgpt.com/c/tab-one-conversation');
  assert.equal(byTab.data.text, 'tab one text');
  assert.equal(byTab.data.truncated, true);
  assert.equal(byTab.data.totalChars, 4_000);

  const byKey = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/read-page',
    body: { key: 'alpha' }
  });
  assert.equal(byKey.res.status, 200);
  assert.equal(byKey.data.tabId, 't0');
  assert.equal(byKey.data.key, 'alpha');
  assert.equal(byKey.data.servedUrl, 'https://chatgpt.com/c/tab-zero-conversation');
  assert.equal(byKey.data.text, 'tab zero text');
});

test('http-api: a base-URL keyed tab restores only its own conversation and reports the served URL', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-readpage-restore-'));
  const conversationUrl = 'https://chatgpt.com/c/keyed-restored-conversation';
  await writeProjects({ gamma: { conversationUrl } }, stateDir);
  const navigated = [];
  let currentUrl = 'https://chatgpt.com/';
  const controller = {
    runExclusive: async (fn) => await fn(),
    getUrl: async () => currentUrl,
    navigate: async (target) => {
      navigated.push(target);
      currentUrl = target;
      return target;
    },
    ensureReady: async () => ({ ok: true }),
    readPageText: async () => ({ text: 'restored conversation text', truncated: false, totalChars: 26 })
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'gamma', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false }),
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServerAndRemoveState(server, stateDir));
  const port = server.address().port;

  const restored = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/read-page',
    body: { key: 'gamma' }
  });
  assert.equal(restored.res.status, 200);
  assert.equal(restored.data.tabId, 't0');
  assert.equal(restored.data.key, 'gamma');
  assert.equal(restored.data.servedUrl, conversationUrl);
  assert.equal(restored.data.text, 'restored conversation text');
  assert.deepEqual(navigated, [conversationUrl]);
});

test('http-api: shutdown waits for pending usage persistence before state cleanup', { timeout: 5_000 }, async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-usage-shutdown-'));
  const usageFile = path.join(stateDir, 'tool-usage.json');
  let releaseWrite;
  let notifyWrite;
  const writeGate = new Promise((resolve) => { releaseWrite = resolve; });
  const writeStarted = new Promise((resolve) => { notifyWrite = resolve; });
  const writeFile = fs.writeFile;
  fs.writeFile = async (file, ...args) => {
    if (typeof file === 'string' && file.startsWith(path.join(stateDir, '.tool-usage.json.'))) {
      notifyWrite();
      await writeGate;
    }
    return await writeFile(file, ...args);
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0, token: 'fixture', serverId: 'fixture', stateDir,
    tabs: { listTabs: () => [] }, defaultTabId: 't0',
    getStatus: async () => ({ ok: true })
  });
  t.after(async () => {
    releaseWrite();
    fs.writeFile = writeFile;
    if (server.listening) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    await server.flushToolUsage();
    await fs.rm(stateDir, { recursive: true, force: true });
  });
  const result = await req({ port: server.address().port, token: 'fixture', method: 'GET', pth: '/status' });
  assert.equal(result.res.status, 200);
  let closed = false;
  server.closeAllConnections();
  const closing = new Promise((resolve) => server.close(async () => {
    await server.flushToolUsage();
    closed = true;
    resolve();
  }));
  await writeStarted;
  assert.equal(closed, false);
  releaseWrite();
  await closing;
  const persisted = JSON.parse(await fs.readFile(usageFile, 'utf8'));
  assert.equal(persisted.counts['/status'].count, 1);
  await fs.rm(stateDir, { recursive: true, force: false });
  await new Promise((resolve) => setTimeout(resolve, 400));
  await assert.rejects(fs.access(stateDir), { code: 'ENOENT' });
});

test('http-api: usage endpoint counts per-route calls with outcomes and persists across restart', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-tool-usage-'));
  // Every server this test starts is closed even when an assertion fails, and
  // its close's usage write lands before the directory is removed, since that
  // write would make the directory again.
  const servers = [];
  t.after(async () => {
    for (const server of servers) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
      await server.flushToolUsage();
    }
    await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const controller = {
    runExclusive: async (fn) => await fn(),
    getUrl: async () => 'https://chatgpt.com/c/usage-counted',
    readPageText: async () => ({ text: 'counted page text', truncated: false, totalChars: 17 })
  };
  const tabs = {
    listTabs: () => [
      { id: 't0', key: 'alpha', vendorId: 'chatgpt', vendorName: 'ChatGPT' },
      { id: 't1', key: 'beta', vendorId: 'chatgpt', vendorName: 'ChatGPT' }
    ],
    ensureTab: async ({ key }) => (key === 'beta' ? 't1' : 't0'),
    createTab: async ({ key }) => (key === 'beta' ? 't1' : 't0'),
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const startServer = async () => {
    const server = await startHttpApi({
      providerTabOperations: createProviderTabOperationLeases(),
      port: 0,
      token: 'secret',
      tabs,
      defaultTabId: 't0',
      serverId: 'sid-test',
      stateDir,
      getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false }),
      getStatus: async () => ({ ok: true })
    });
    servers.push(server);
    return server;
  };
  const server = await startServer();
  const port = server.address().port;

  // Liveness is transport, not tool usage.
  await fetch(`http://127.0.0.1:${port}/health`);
  // Unauthorized attempts are not counted either.
  await req({ port, token: 'wrong', method: 'GET', pth: '/usage' });

  const readOk = await req({ port, token: 'secret', method: 'POST', pth: '/read-page', body: { tabId: 't0' } });
  assert.equal(readOk.res.status, 200);
  const readConflict = await req({ port, token: 'secret', method: 'POST', pth: '/read-page', body: { tabId: 't0', key: 'beta' } });
  assert.equal(readConflict.res.status, 400);

  const usage = await req({ port, token: 'secret', method: 'GET', pth: '/usage' });
  assert.equal(usage.res.status, 200);
  const counts = usage.data.counts || {};
  assert.equal(counts['/read-page']?.count, 2);
  assert.equal(counts['/read-page']?.errors, 1);
  assert.equal(typeof counts['/read-page']?.responseBytes, 'number');
  assert.ok(counts['/read-page']?.responseBytes > 0);
  assert.equal(counts['/read-page']?.lastAt > 0, true);
  // Transport noise and the usage endpoint itself stay out of the map.
  assert.equal('/health' in counts, false);
  assert.equal('/usage' in counts, false);

  // Counts survive a restart on the same state directory. Write the pending
  // counts now: a count that came after the first write waits out the write
  // gap, and the restart must read a full file.
  await server.flushToolUsage();
  const persisted = JSON.parse(await fs.readFile(path.join(stateDir, 'tool-usage.json'), 'utf8'));
  assert.equal(persisted.counts['/read-page']?.count, 2);
  // Drain keep-alive sockets before awaiting close, or close() never fires.
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  const server2 = await startServer();
  const port2 = server2.address().port;
  const usage2 = await req({ port: port2, token: 'secret', method: 'GET', pth: '/usage' });
  assert.equal(usage2.data.counts['/read-page']?.count, 2);
  assert.equal(usage2.data.counts['/read-page']?.errors, 1);
});

// A server whose one tab runs `controller`, with helpers for counting /runs/wait requests.
async function startWaitKindsServer({ stateDir, controller }) {
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'wait-kinds', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-wait-kinds',
    stateDir,
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false }),
    getStatus: async ({ tabId }) => ({ ok: true, tabId, url: 'https://chatgpt.com/', blocked: false, promptVisible: true, tabs: tabs.listTabs() })
  });
  const port = server.address().port;
  const call = (method, pth, body) => req({ port, token: 'secret', method, pth, body });
  return {
    server,
    port,
    kinds: async () => (await call('GET', '/usage')).data.waitRequestKinds,
    wait: (body) => call('POST', '/runs/wait', body),
    submit: async () => (await call('POST', '/query', { key: 'wait-kinds', prompt: 'count waits', fireAndForget: true })).data.runId,
    runOf: async (runId) => (await call('POST', '/runs/get', { runId })).data.run,
    close: async () => {
      if (!server.listening) return;
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

// The run's revision once it sits in `phase` and no write is still landing.
async function settledRevision(api, runId, phase) {
  let seen = null;
  return await waitFor(async () => {
    const run = await api.runOf(runId);
    if (run?.phase !== phase) {
      seen = null;
      return null;
    }
    if (seen === run.revision) return seen;
    seen = run.revision;
    return null;
  }, { intervalMs: 40 });
}

// Refuse every write of one run's record after the first `allowed`, so its final
// status cannot be saved.
function refuseRunRecordWrites(t, stateDir, runId, { allowed = 0 } = {}) {
  const writeFile = fs.writeFile;
  const runRecordTemp = path.join(stateDir, 'runs', `.${runId}.json.`);
  let seen = 0;
  return t.mock.method(fs, 'writeFile', async (file, ...args) => {
    if (typeof file === 'string' && file.startsWith(runRecordTemp) && ++seen > allowed) throw new Error('run record write refused by the test');
    return await writeFile(file, ...args);
  });
}

test('http-api: a query whose caller closes the request finishes its run', { timeout: 20_000 }, async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-closed-query-'));
  const working = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const api = await startWaitKindsServer({ stateDir, controller: {
    query: async () => {
      working.resolve();
      await finish.promise;
      return { text: 'answered after the caller left', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: Date.now() } } };
    },
    getUrl: async () => 'https://chatgpt.com/c/closed-query'
  } });
  t.after(() => closeServerAndRemoveState(api.server, stateDir));
  const runId = crypto.randomUUID();
  const caller = new AbortController();
  const closed = new Promise((resolve) => api.server.once('connection', (socket) => socket.once('close', resolve)));
  const call = fetch(`http://127.0.0.1:${api.port}/query`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer secret' },
    body: JSON.stringify({ key: 'wait-kinds', prompt: 'carry on without me', runId }),
    signal: caller.signal
  });
  call.catch(() => {});
  await working.promise;
  caller.abort();
  await assert.rejects(call);
  await closed;
  const { data } = await req({ port: api.port, token: 'secret', method: 'GET', pth: '/status' });
  assert.deepEqual(data.runtime.activeQueries.map(({ id, status, stopRequested }) => ({ id, status, stopRequested })), [
    { id: runId, status: 'running', stopRequested: false }
  ]);
  finish.resolve();
  const run = await readFinishedRun(t, api.port, runId);
  assert.equal(run.status, 'success');
  assert.equal(run.completionReceipt?.kind, 'assistant-response');
});

test('http-api: wait request kinds count each /runs/wait request under what it asked, how it ended and how recently the run changed', { timeout: 20_000 }, async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-wait-kinds-'));
  let releaseFirst;
  let releaseLast;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const lastGate = new Promise((resolve) => { releaseLast = resolve; });
  const servers = [];
  t.after(async () => {
    releaseFirst();
    releaseLast();
    for (const s of servers) {
      await s.close();
      await s.server.flushToolUsage?.();
    }
    await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async ({ onProgress }) => {
      await onProgress?.({ phase: 'first_step' });
      await firstGate;
      await onProgress?.({ phase: 'second_step' });
      await lastGate;
      return { text: 'counted answer', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
    },
    getUrl: async () => 'https://chatgpt.com/c/wait-kinds-conversation'
  };
  const api = await startWaitKindsServer({ stateDir, controller });
  servers.push(api);
  const runId = await api.submit();

  const r1 = await settledRevision(api, runId, 'first_step');
  assert.ok(r1 > 1, 'a revision below the current one must not read as zero');
  await api.wait({ runId });
  await api.wait({ runId, afterRevision: 0 });
  await api.wait({ runId, afterRevision: r1 - 1 });
  assert.equal((await api.kinds()).maxWaitersOnOneRun, 0, 'a request that returns at once is not a waiter');

  // The client goes away while its request waits.
  const abortController = new AbortController();
  const closing = fetch(`http://127.0.0.1:${api.port}/runs/wait`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer secret' },
    body: JSON.stringify({ runId, afterRevision: r1, waitTimeoutMs: 10_000 }),
    signal: abortController.signal
  }).catch((error) => error);
  await waitFor(async () => (await api.kinds()).maxWaitersOnOneRun === 1);
  abortController.abort();
  await closing;
  await waitFor(async () => (await api.kinds()).requests['current/closed/fresh'] === 1);

  // Two requests wait on the same run; the next revision ends both.
  const waiting = [api.wait({ runId, afterRevision: r1, waitTimeoutMs: 10_000 }), api.wait({ runId, afterRevision: r1, waitTimeoutMs: 10_000 })];
  await waitFor(async () => (await api.kinds()).maxWaitersOnOneRun === 2);
  releaseFirst();
  await Promise.all(waiting);

  // A value above the run's revision blocks like the current one.
  const r2 = await settledRevision(api, runId, 'second_step');
  await api.wait({ runId, afterRevision: r2, waitTimeoutMs: 20 });
  await api.wait({ runId, afterRevision: r2 + 5, waitTimeoutMs: 20 });

  // Seen 11 minutes on, the live run has not changed for over 10 minutes.
  const realNow = Date.now;
  const later = t.mock.method(Date, 'now', () => realNow() + 11 * 60_000);
  await api.wait({ runId, afterRevision: r2, waitTimeoutMs: 20 });
  later.mock.restore();

  releaseLast();
  await waitFor(async () => (await api.runOf(runId))?.status === 'success');
  await api.wait({ runId });

  const kinds = await api.kinds();
  assert.deepEqual(kinds.requests, {
    'missing/immediate/fresh': 1,
    'zero/immediate/fresh': 1,
    'below/immediate/fresh': 1,
    'current/closed/fresh': 1,
    'current/change/fresh': 2,
    'current/timeout/fresh': 2,
    'current/timeout/quiet': 1,
    'missing/terminal/ended': 1
  });
  assert.equal(kinds.maxWaitersOnOneRun, 2);

  // What is stored is the three fields, and every request key is one the counter defines.
  await api.server.flushToolUsage();
  const usageFile = path.join(stateDir, 'tool-usage.json');
  const persisted = JSON.parse(await fs.readFile(usageFile, 'utf8')).waitRequestKinds;
  const definedKey = /^(missing|zero|below|current)\/((immediate|change|timeout|closed|error)\/(fresh|quiet)|terminal\/ended)$/;
  assert.deepEqual(
    { fields: Object.keys(persisted).sort(), undefinedKeys: Object.keys(persisted.requests).filter((key) => !definedKey.test(key)) },
    { fields: ['maxWaitersOnOneRun', 'requests', 'since'], undefinedKeys: [] }
  );

  // A second server on the same state reads the counts back and adds to them.
  await api.close();
  const api2 = await startWaitKindsServer({ stateDir, controller });
  servers.push(api2);
  assert.deepEqual(await api2.kinds(), kinds);
  await api2.wait({ runId });
  assert.equal((await api2.kinds()).requests['missing/terminal/ended'], 2);
});

test('http-api: a wait woken because the run\'s final status could not be saved counts as error', { timeout: 20_000 }, async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-wait-kinds-error-'));
  let failQuery;
  const failGate = new Promise((resolve) => { failQuery = resolve; });
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async ({ onProgress }) => {
      await onProgress?.({ phase: 'before_failure' });
      await failGate;
      throw new Error('wait_kinds_test_failure');
    },
    getUrl: async () => 'https://chatgpt.com/c/wait-kinds-error'
  };
  const api = await startWaitKindsServer({ stateDir, controller });
  t.after(async () => {
    failQuery();
    await closeAndRemove(api, stateDir);
  });
  const runId = await api.submit();
  const revision = await settledRevision(api, runId, 'before_failure');
  const waiting = api.wait({ runId, afterRevision: revision, waitTimeoutMs: 10_000 });
  await waitFor(async () => (await api.kinds()).maxWaitersOnOneRun === 1);
  // The run's final write fails, so its waiters are woken with run_status_unconfirmed.
  refuseRunRecordWrites(t, stateDir, runId);
  failQuery();
  await waiting;
  assert.deepEqual((await api.kinds()).requests, { 'current/error/fresh': 1 });
});

test('http-api: a retried run whose final write fails wakes its waiters with run_status_unconfirmed', { timeout: 20_000 }, async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-retry-unconfirmed-'));
  let failRetry;
  const retryGate = new Promise((resolve) => { failRetry = resolve; });
  let queries = 0;
  const controller = {
    query: async ({ onProgress }) => {
      queries += 1;
      if (queries === 1) throw new Error('first_attempt_failure');
      await onProgress?.({ phase: 'before_failure' });
      await retryGate;
      throw new Error('retry_attempt_failure');
    },
    getUrl: async () => 'https://chatgpt.com/c/retry-unconfirmed'
  };
  const api = await startWaitKindsServer({ stateDir, controller });
  t.after(async () => {
    failRetry();
    await closeAndRemove(api, stateDir);
  });
  const firstRunId = await api.submit();
  await waitFor(async () => (await api.runOf(firstRunId))?.status === 'error');
  const retried = await req({ port: api.port, token: 'secret', method: 'POST', pth: '/runs/retry', body: { runId: firstRunId, fireAndForget: true } });
  assert.equal(retried.res.status, 202);
  const runId = retried.data.runId;
  const revision = await settledRevision(api, runId, 'before_failure');
  const waiting = api.wait({ runId, afterRevision: revision, waitTimeoutMs: 10_000 });
  await waitFor(async () => (await api.kinds()).maxWaitersOnOneRun === 1);
  refuseRunRecordWrites(t, stateDir, runId);
  failRetry();
  assert.equal((await waiting).data.error, 'run_status_unconfirmed');
  assert.equal((await api.kinds()).requests['current/error/fresh'], 1);
  const stop = await req({ port: api.port, token: 'secret', method: 'POST', pth: '/query/stop', body: { runId } });
  assert.equal(stop.data.error, 'run_status_unconfirmed');
});

test('http-api: a research run whose final write fails wakes its waiters with run_status_unconfirmed', { timeout: 20_000 }, async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-research-unconfirmed-'));
  let failResearch;
  const researchGate = new Promise((resolve) => { failResearch = resolve; });
  const controller = {
    runExclusive: async (fn) => await fn(),
    ensureReady: async () => ({ ok: true }),
    research: async ({ onProgress }) => {
      await onProgress?.({ phase: 'before_failure' });
      await researchGate;
      throw new Error('research_attempt_failure');
    },
    getUrl: async () => 'https://chatgpt.com/c/research-unconfirmed'
  };
  const api = await startWaitKindsServer({ stateDir, controller });
  t.after(async () => {
    failResearch();
    await closeAndRemove(api, stateDir);
  });
  const started = await req({ port: api.port, token: 'secret', method: 'POST', pth: '/research', body: { key: 'wait-kinds', prompt: 'Investigate this.' } });
  assert.equal(started.res.status, 202);
  const runId = started.data.runId;
  const revision = await settledRevision(api, runId, 'before_failure');
  const waiting = api.wait({ runId, afterRevision: revision, waitTimeoutMs: 10_000 });
  await waitFor(async () => (await api.kinds()).maxWaitersOnOneRun === 1);
  refuseRunRecordWrites(t, stateDir, runId);
  failResearch();
  assert.equal((await waiting).data.error, 'run_status_unconfirmed');
  assert.equal((await api.kinds()).requests['current/error/fresh'], 1);
});

test('http-api: tool usage is rewritten at most once per 10 seconds, and a flush writes at once', { timeout: 10_000 }, async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-usage-gap-'));
  const writeFile = fs.writeFile;
  const usageTemp = path.join(stateDir, '.tool-usage.json.');
  let writes = 0;
  t.mock.method(fs, 'writeFile', async (file, ...args) => {
    if (typeof file === 'string' && file.startsWith(usageTemp)) writes += 1;
    return await writeFile(file, ...args);
  });
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0, token: 'fixture', serverId: 'fixture', stateDir,
    tabs: { listTabs: () => [] }, defaultTabId: 't0',
    getStatus: async () => ({ ok: true })
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await server.flushToolUsage();
    await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const status = () => req({ port: server.address().port, token: 'fixture', method: 'GET', pth: '/status' });

  await status();
  await waitFor(() => writes === 1);
  await status();
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(writes, 1, 'a request within 10 seconds of the last write waits for the gap');
  await server.flushToolUsage();
  assert.equal(writes, 2, 'a flush writes the pending count at once');
  const persisted = JSON.parse(await fs.readFile(path.join(stateDir, 'tool-usage.json'), 'utf8'));
  assert.equal(persisted.counts['/status'].count, 2);
});

test('http-api: an explicit tab cannot bypass ownership of the same logical key', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-key-alias-'));
  const providerTabOperations = createProviderTabOperationLeases();
  let releaseFirst;
  let firstStarted = false;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const sends = [];
  let secondUrl = 'https://chatgpt.com/c/22222222-2222-8222-8222-222222222222';
  const controllers = new Map([
    ['t1', {
      runExclusive: async (operation) => await operation(),
      query: async () => {
        firstStarted = true;
        await firstGate;
        sends.push('t1');
        return { text: 'first', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
      },
      getUrl: async () => 'https://chatgpt.com/c/11111111-1111-8111-8111-111111111111'
    }],
    ['t2', {
      runExclusive: async (operation) => await operation(),
      query: async () => {
        sends.push('t2');
        return { text: 'second', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
      },
      navigate: async (url) => { secondUrl = url; },
      ensureReady: async () => ({ ok: true }),
      getUrl: async () => secondUrl
    }]
  ]);
  const tabs = {
    listTabs: () => [
      { id: 't1', key: 'left', vendorId: 'chatgpt', vendorName: 'ChatGPT' },
      { id: 't2', key: 'right', vendorId: 'chatgpt', vendorName: 'ChatGPT' }
    ],
    ensureTab: async () => { throw new Error('explicit tabs must not be resolved by key'); },
    createTab: async () => 't1',
    closeTab: async () => true,
    getControllerById: (tabId) => controllers.get(tabId)
  };
  const server = await startHttpApi({
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't1',
    serverId: 'sid-key-alias',
    stateDir,
    providerTabOperations,
    getSettings: async () => ({
      maxInflightQueries: 2,
      maxQueriesPerMinute: 100,
      minTabGapMs: 0,
      minGlobalGapMs: 0,
      showTabsByDefault: false
    }),
    getStatus: async () => ({ ok: true })
  });
  t.after(async () => {
    releaseFirst?.();
    await closeServerAndRemoveState(server, stateDir);
  });

  const firstPromise = req({
    port: server.address().port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { tabId: 't1', key: 'shared-key', prompt: 'first' }
  });
  await waitFor(() => firstStarted);
  assert.equal(providerTabOperations.current('key:shared-key')?.kind, 'query');
  assert.equal(providerTabOperations.current('tab:t1')?.kind, 'query');
  assert.equal(providerTabOperations.current('key:left')?.kind, 'query');
  assert.throws(
    () => providerTabOperations.reserve('key:left', { id: 'manual-sync', kind: 'transcript-sync' }),
    (error) => error?.code === 'tab_busy'
  );
  const conflict = await req({
    port: server.address().port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { tabId: 't2', key: 'shared-key', prompt: 'conflict' }
  });

  assert.equal(conflict.res.status, 409);
  assert.equal(conflict.data.error, 'tab_busy');
  assert.deepEqual(sends, []);

  releaseFirst();
  assert.equal((await firstPromise).res.status, 200);
  const afterCleanup = await req({
    port: server.address().port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { tabId: 't2', key: 'shared-key', prompt: 'after cleanup' }
  });
  assert.equal(afterCleanup.res.status, 200);
  assert.deepEqual(sends, ['t1', 't2']);

  providerTabOperations.reserve('key:left', {
    id: 'manual-sync',
    kind: 'transcript-sync',
    key: 'left',
    phase: 'capturing'
  });
  const tabOnlyConflict = await req({
    port: server.address().port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { tabId: 't1', prompt: 'must not bypass the listed key' }
  });
  assert.equal(tabOnlyConflict.res.status, 409);
  assert.equal(tabOnlyConflict.data.error, 'tab_busy');
  assert.deepEqual(sends, ['t1', 't2']);
  providerTabOperations.release('key:left', 'manual-sync');
});

test('selected context is required before dispatch and only the chosen lines enter the saved replay', async t => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-query-lines-'));
  const file = path.join(stateDir, 'source.md');
  await fs.writeFile(file, 'unrelated\nselected text\nnot selected\n');
  const requests = [];
  const api = await startWaitKindsServer({ stateDir, controller: {
    query: async ({ prompt, attachments, expectedAttachmentHashes }) => {
      requests.push({ prompt, attachments, expectedAttachmentHashes });
      return { text: 'Done', meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
    }
  } });
  t.after(() => closeServerAndRemoveState(api.server, stateDir));
  const selections = [{ path: file, startLine: 2, endLine: 2 }];
  const send = (extra, pth = '/query/compose') => req({
    port: api.port, token: 'secret', method: 'POST', pth,
    body: { prompt: 'Review', key: 'wait-kinds', contextSelections: selections, ...extra }
  });
  for (const extra of [
    { contextSelections: [{ path: file, startLine: 5 }] }, { contextSelections: [{ path: 'relative.md', section: 'A' }] },
    { contextSelections: [] }, { contextSelections: null }, { maxContextChars: 8 }, { attachments: [file] }
  ]) {
    const rejected = await send(extra);
    assert.equal(rejected.res.status, 400);
    assert.equal(rejected.data.error, 'invalid_context_selection');
    assert.ok(rejected.data.data.reason);
    assert.doesNotMatch(JSON.stringify(rejected.data), /source\.md|unrelated|selected text/);
  }
  assert.equal((await send({ contextSelections: [{ path: file, section: 'no such heading' }] }, '/research/compose')).res.status, 400);
  for (const pth of ['/query/compose', '/research/compose']) {
    assert.equal((await send({ prompt: 'p'.repeat(200_000) }, pth)).data.error, 'prompt_too_large');
    assert.equal((await send({ prompt: { text: 'Nested', replyToRunId: 'wrong' } }, pth)).res.status, 400);
  }
  assert.equal(requests.length, 0);
  assert.equal((await api.server.listRuns()).length, 0);
  const receiptFile = path.join(stateDir, 'receipt.txt');
  await fs.writeFile(receiptFile, 'approved attachment');
  const ok = await send({ attachments: [receiptFile] });
  assert.equal(ok.res.status, 200);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].attachments, [receiptFile]);
  const hashes = [crypto.createHash('sha256').update('approved attachment').digest('hex')];
  assert.deepEqual(requests[0].expectedAttachmentHashes, hashes);
  assert.match(requests[0].prompt, /selected text/);
  assert.doesNotMatch(requests[0].prompt, /unrelated|not selected/);
  const run = await api.runOf(ok.data.runId);
  assert.deepEqual(run.logicalRequest.contextSelections, selections);
  assert.equal(run.materializedReplay.prompt, requests[0].prompt);
  assert.deepEqual(run.materializedReplay.attachmentHashes, hashes);
  assert.equal(run.packedContextSummary.inlineFileCount, 1);
  assert.equal((await send({})).res.status, 200);
  assert.deepEqual(requests[1].attachments, []);
});

test('http-api: query packs context paths before forwarding to controller', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-context-'));
  await fs.writeFile(path.join(dir, 'repo.txt'), 'hello from repo\n', 'utf8');
  await fs.writeFile(path.join(dir, 'image.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]));

  let seen = null;
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async (args) => {
      seen = args;
      return { text: 'ok', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
    }
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir: dir,
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const r = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { prompt: 'Summarize this project.', contextPaths: [path.join(dir, 'repo.txt'), path.join(dir, 'image.png')], attachments: [] }
  });

  assert.equal(r.res.status, 200);
  assert.match(String(seen?.prompt || ''), /Packed Context Summary/);
  assert.ok(Array.isArray(seen?.attachments));
  assert.ok(seen.attachments.some((p) => p.endsWith('image.png')));
  assert.equal(r.data.packedContext.filesScanned >= 2, true);
  assert.equal(r.data.packedContextSummary.inlineFileCount >= 1, true);
  assert.equal(r.data.packedContextSummary.autoAttachmentCount >= 1, true);
  assert.equal(r.data.packedContextSummary.contextCharsUsed >= 1, true);
});

test('http-api: query merges saved bundle inputs', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-bundle-'));
  const bundleText = path.join(dir, 'bundle.txt');
  const extraText = path.join(dir, 'extra.txt');
  const art = path.join(dir, 'sprite.png');
  await fs.writeFile(bundleText, 'bundle content\n', 'utf8');
  await fs.writeFile(extraText, 'extra content\n', 'utf8');
  await fs.writeFile(art, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]));

  let seen = null;
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async (args) => {
      seen = args;
      return { text: 'ok', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
    }
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir: dir,
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const savedBundle = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/bundles/save',
    body: {
      name: 'repo-review',
      promptPrefix: 'Use the saved review style.',
      attachments: [art],
      contextPaths: [bundleText]
    }
  });
  assert.equal(savedBundle.res.status, 200);

  const r = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: {
      prompt: 'Now answer my question.',
      bundleName: 'repo-review',
      promptPrefix: 'Also be brief.',
      contextPaths: [extraText]
    }
  });

  assert.equal(r.res.status, 200);
  assert.match(String(seen?.prompt || ''), /Use the saved review style\./);
  assert.match(String(seen?.prompt || ''), /Also be brief\./);
  assert.match(String(seen?.prompt || ''), /bundle\.txt/);
  assert.match(String(seen?.prompt || ''), /extra\.txt/);
  assert.ok(seen.attachments.some((p) => p.endsWith('sprite.png')));
  assert.equal(r.data.bundle.name, 'repo-review');
});

test('http-api: query with keyed tab uses default vendor metadata when no model is provided', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-default-vendor-key-'));
  let ensuredArgs = null;
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async () => ({ text: 'ok', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } })
  };
  const tabs = {
    listTabs: () => [],
    ensureTab: async (args) => {
      ensuredArgs = args;
      return 't-chatgpt';
    },
    createTab: async () => 't-chatgpt',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    vendors: [
      { id: 'chatgpt', name: 'ChatGPT', url: 'https://chatgpt.com/' },
      { id: 'claude', name: 'Claude', url: 'https://claude.ai/' }
    ],
    serverId: 'sid-test',
    stateDir: dir,
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const r = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { key: 'projA', prompt: 'hi' }
  });

  assert.equal(r.res.status, 200);
  assert.equal(ensuredArgs.key, 'projA');
  assert.equal(ensuredArgs.vendorId, 'chatgpt');
  assert.equal(ensuredArgs.vendorName, 'ChatGPT');
  assert.equal(ensuredArgs.url, 'https://chatgpt.com/');
});

test('http-api: image-generation queries prefer the default image project and do not overwrite keyed routing metadata', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-image-project-'));
  const normalProjectUrl = 'https://chatgpt.com/g/g-p-normal/project';
  const normalConversationUrl = 'https://chatgpt.com/g/g-p-normal/c/thread-normal';
  const imageProjectUrl = 'https://chatgpt.com/g/g-p-image/project';
  const imageConversationUrl = 'https://chatgpt.com/g/g-p-image/c/thread-image';
  await writeProjects({
    shared: {
      projectUrl: normalProjectUrl,
      conversationUrl: normalConversationUrl
    }
  }, stateDir);

  let currentUrl = 'https://chatgpt.com/';
  const navigateCalls = [];
  const queryCalls = [];
  const tabsList = [{ id: 't0', key: 'shared', vendorId: 'chatgpt', vendorName: 'ChatGPT', projectUrl: null }];
  const controller = {
    runExclusive: async (fn) => await fn(),
    navigate: async (to) => {
      navigateCalls.push(to);
      currentUrl = to;
    },
    ensureReady: async () => ({ ok: true }),
    getUrl: async () => currentUrl,
    query: async ({ prompt }) => {
      queryCalls.push({ prompt, urlBeforeSend: currentUrl });
      currentUrl = imageConversationUrl;
      return { text: 'image ok', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
    }
  };
  const tabs = {
    listTabs: () => tabsList,
    ensureTab: async ({ key, vendorId, vendorName, projectUrl }) => {
      const existing = tabsList.find((item) => item.key === key) || tabsList[0];
      existing.vendorId = vendorId || existing.vendorId;
      existing.vendorName = vendorName || existing.vendorName;
      existing.projectUrl = projectUrl || existing.projectUrl || null;
      return existing.id;
    },
    createTab: async () => 't0',
    updateTabMeta: (tabId, patch) => {
      const row = tabsList.find((item) => item.id === tabId);
      if (row) Object.assign(row, patch || {});
    },
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getSettings: async () => ({
      maxInflightQueries: 2,
      maxQueriesPerMinute: 100,
      minTabGapMs: 0,
      minGlobalGapMs: 0,
      showTabsByDefault: false,
      defaultProjectUrl: normalProjectUrl,
      defaultImageProjectUrl: imageProjectUrl
    }),
    getStatus: async () => ({ ok: true, url: currentUrl, blocked: false, promptVisible: true, kind: null, tabs: tabs.listTabs() })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const r = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { key: 'shared', prompt: 'make an image', imageGeneration: true }
  });

  assert.equal(r.res.status, 200);
  assert.equal(navigateCalls.at(-1), imageProjectUrl);
  assert.equal(queryCalls[0]?.urlBeforeSend, imageProjectUrl);
  assert.equal(tabsList[0].projectUrl, imageProjectUrl);

  const persisted = JSON.parse(await fs.readFile(path.join(stateDir, 'projects.json'), 'utf8'));
  assert.equal(persisted.shared.projectUrl, normalProjectUrl);
  assert.equal(persisted.shared.conversationUrl, normalConversationUrl);
});

test('http-api: image-generation queries without an explicit key use the dedicated default image key tab and forward attachments', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-image-default-key-'));
  const referencePath = path.join(stateDir, 'style-reference.png');
  await fs.writeFile(referencePath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]));
  const imageProjectUrl = 'https://chatgpt.com/g/g-p-image/project';
  let currentUrlByTab = {
    t0: 'https://chatgpt.com/',
    't-image': 'https://chatgpt.com/'
  };
  const ensureTabCalls = [];
  const queryCalls = [];
  const tabsList = [
    { id: 't0', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT', projectUrl: null }
  ];
  const controllers = {
    t0: {
      runExclusive: async (fn) => await fn(),
      navigate: async (to) => {
        currentUrlByTab.t0 = to;
      },
      ensureReady: async () => ({ ok: true }),
      getUrl: async () => currentUrlByTab.t0,
      query: async ({ prompt, attachments, imageGeneration }) => {
        queryCalls.push({ tabId: 't0', prompt, attachments, imageGeneration, urlBeforeSend: currentUrlByTab.t0 });
        return { text: 'default', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
      }
    },
    't-image': {
      runExclusive: async (fn) => await fn(),
      navigate: async (to) => {
        currentUrlByTab['t-image'] = to;
      },
      ensureReady: async () => ({ ok: true }),
      getUrl: async () => currentUrlByTab['t-image'],
      query: async ({ prompt, attachments, imageGeneration }) => {
        queryCalls.push({ tabId: 't-image', prompt, attachments, imageGeneration, urlBeforeSend: currentUrlByTab['t-image'] });
        currentUrlByTab['t-image'] = 'https://chatgpt.com/g/g-p-image/c/thread-image';
        return { text: 'image ok', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
      }
    }
  };
  const tabs = {
    listTabs: () => tabsList,
    ensureTab: async ({ key, vendorId, vendorName, projectUrl }) => {
      ensureTabCalls.push({ key, vendorId, vendorName, projectUrl });
      const existing = tabsList.find((item) => item.key === key);
      if (existing) {
        existing.projectUrl = projectUrl || existing.projectUrl || null;
        return existing.id;
      }
      const created = { id: 't-image', key, vendorId: vendorId || 'chatgpt', vendorName: vendorName || 'ChatGPT', projectUrl: projectUrl || null };
      tabsList.push(created);
      return created.id;
    },
    createTab: async () => 't0',
    updateTabMeta: (tabId, patch) => {
      const row = tabsList.find((item) => item.id === tabId);
      if (row) Object.assign(row, patch || {});
    },
    closeTab: async () => true,
    getControllerById: (tabId) => controllers[tabId]
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getSettings: async () => ({
      maxInflightQueries: 2,
      maxQueriesPerMinute: 100,
      minTabGapMs: 0,
      minGlobalGapMs: 0,
      showTabsByDefault: false,
      defaultImageProjectUrl: imageProjectUrl,
      defaultImageKey: 'image-lab'
    }),
    getStatus: async () => ({ ok: true, url: currentUrlByTab.t0, blocked: false, promptVisible: true, kind: null, tabs: tabs.listTabs() })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const r = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { prompt: 'make an image', attachments: [referencePath], imageGeneration: true }
  });

  assert.equal(r.res.status, 200);
  assert.equal(r.data.tabId, 't-image');
  assert.equal(ensureTabCalls[0]?.key, 'image-lab');
  assert.equal(queryCalls[0]?.tabId, 't-image');
  assert.deepEqual(queryCalls[0]?.attachments, [referencePath]);
  assert.equal(queryCalls[0]?.imageGeneration, true);
  assert.equal(queryCalls[0]?.urlBeforeSend, imageProjectUrl);
  assert.equal(tabsList.find((item) => item.id === 't0')?.projectUrl, null);
  assert.equal(tabsList.find((item) => item.id === 't-image')?.projectUrl, imageProjectUrl);
});

test('http-api: image-generation queries use the image-key scope instead of reserving the default tab scope', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-image-scope-'));
  let releaseDefaultQuery;
  const defaultQueryDone = new Promise((resolve) => {
    releaseDefaultQuery = resolve;
  });
  const queryCalls = [];
  const tabsList = [
    { id: 't0', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT', projectUrl: null },
    { id: 't-image', key: 'image-lab', vendorId: 'chatgpt', vendorName: 'ChatGPT', projectUrl: null }
  ];
  const controllers = {
    t0: {
      runExclusive: async (fn) => await fn(),
      ensureReady: async () => ({ ok: true }),
      getUrl: async () => 'https://chatgpt.com/',
      query: async ({ prompt }) => {
        queryCalls.push({ tabId: 't0', prompt });
        await defaultQueryDone;
        return { text: 'default ok', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
      }
    },
    't-image': {
      runExclusive: async (fn) => await fn(),
      navigate: async () => {},
      ensureReady: async () => ({ ok: true }),
      getUrl: async () => 'https://chatgpt.com/g/g-p-image/project',
      query: async ({ prompt, imageGeneration }) => {
        queryCalls.push({ tabId: 't-image', prompt, imageGeneration });
        return { text: 'image ok', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
      }
    }
  };
  const tabs = {
    listTabs: () => tabsList,
    ensureTab: async ({ key }) => {
      const existing = tabsList.find((item) => item.key === key);
      return existing?.id || 't-image';
    },
    createTab: async () => 't-image',
    updateTabMeta: () => {},
    closeTab: async () => true,
    getControllerById: (tabId) => controllers[tabId]
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getSettings: async () => ({
      maxInflightQueries: 2,
      maxQueriesPerMinute: 100,
      minTabGapMs: 0,
      minGlobalGapMs: 0,
      showTabsByDefault: false,
      defaultImageProjectUrl: 'https://chatgpt.com/g/g-p-image/project',
      defaultImageKey: 'image-lab'
    }),
    getStatus: async () => ({ ok: true, url: 'https://chatgpt.com/', blocked: false, promptVisible: true, kind: null, tabs: tabs.listTabs() })
  });
  t.after(async () => {
    releaseDefaultQuery?.();
    await closeServer(server);
  });
  const port = server.address().port;

  const defaultRun = req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { key: 'default', prompt: 'normal', fireAndForget: true }
  });
  await waitFor(() => queryCalls.find((item) => item.tabId === 't0'));

  const imageRun = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { prompt: 'make image', imageGeneration: true }
  });

  releaseDefaultQuery();
  await defaultRun;

  assert.equal(imageRun.res.status, 200);
  assert.equal(imageRun.data.tabId, 't-image');
  assert.equal(queryCalls.find((item) => item.tabId === 't-image')?.imageGeneration, true);
});

test('http-api: bundle save/list/get/delete work', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-bundles-'));
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => ({ runExclusive: async (fn) => await fn() })
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const saved = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/bundles/save',
    body: { name: 'repo-review', promptPrefix: 'Review carefully.' }
  });
  assert.equal(saved.res.status, 200);

  const listed = await req({ port, token: 'secret', method: 'GET', pth: '/bundles/list' });
  assert.equal(listed.res.status, 200);
  assert.equal(listed.data.bundles.length, 1);

  const got = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/bundles/get',
    body: { name: 'repo-review' }
  });
  assert.equal(got.res.status, 200);
  assert.equal(got.data.bundle.name, 'repo-review');

  const deleted = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/bundles/delete',
    body: { name: 'repo-review' }
  });
  assert.equal(deleted.res.status, 200);
  assert.equal(deleted.data.deleted, true);
});

test('http-api: bundles/save rejects relative local paths on the direct HTTP surface', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-bundles-relative-'));
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => ({})
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const saved = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/bundles/save',
    body: { name: 'repo-review', attachments: ['./relative.txt'] }
  });
  assert.equal(saved.res.status, 400);
  assert.equal(saved.data.error, 'relative_path_not_allowed');
  assert.equal(saved.data.data?.field, 'attachments');
});

test('http-api: query returns 404 for missing bundle', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-bundle-missing-'));
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async () => ({ text: 'ok', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } })
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir: dir,
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const resp = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { prompt: 'hello', bundleName: 'missing' }
  });
  assert.equal(resp.res.status, 404);
  assert.equal(resp.data.error, 'bundle_not_found');
});

test('http-api: get bundle returns 404 when missing', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-bundle-get-missing-'));
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => ({ runExclusive: async (fn) => await fn() })
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const resp = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/bundles/get',
    body: { name: 'missing' }
  });
  assert.equal(resp.res.status, 404);
  assert.equal(resp.data.error, 'bundle_not_found');
});

test('http-api: query returns 400 for missing context path', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-context-missing-'));
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async () => ({ text: 'ok', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } })
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir: dir,
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const r = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { prompt: 'Summarize this project.', contextPaths: [path.join(dir, 'nope')] }
  });

  assert.equal(r.res.status, 400);
  assert.equal(r.data.error, 'missing_context_path');
});

test('http-api: query returns 400 for missing explicit attachment path', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-missing-attach-'));
  const missing = path.join(dir, 'missing.png');
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async () => ({ text: 'ok', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } })
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir: dir,
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const r = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { prompt: 'hi', attachments: [missing] }
  });

  assert.equal(r.res.status, 400);
  assert.equal(r.data.error, 'missing_attachment_path');
});

test('http-api: query rejects relative local paths on the direct HTTP surface', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-query-relative-'));
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async () => ({ text: 'ok', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } })
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir: dir,
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const r = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { prompt: 'hi', attachments: ['./relative.txt'] }
  });

  assert.equal(r.res.status, 400);
  assert.equal(r.data.error, 'relative_path_not_allowed');
  assert.equal(r.data.data?.field, 'attachments');
});

test('http-api: invalid query input does not consume rate-limit budget', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-budget-validation-'));
  const missing = path.join(dir, 'missing.txt');
  let queries = 0;
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async () => {
      queries += 1;
      return { text: 'ok', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
    }
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir: dir,
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 1, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false }),
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const bad = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { prompt: 'bad', attachments: [missing] }
  });
  assert.equal(bad.res.status, 400);
  assert.equal(bad.data.error, 'missing_attachment_path');

  const good = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { prompt: 'good', attachments: [] }
  });
  assert.equal(good.res.status, 200);
  assert.equal(queries, 1);
});

test('http-api: artifacts save/list/open-folder work', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-artifacts-'));
  let opened = null;
  const controller = {
    runExclusive: async (fn) => await fn(),
    downloadLastAssistantImages: async ({ outDir }) => {
      const filePath = path.join(outDir, 'sprite.png');
      await fs.writeFile(filePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      return [{ path: filePath, mime: 'image/png', source: 'https://x/img.png' }];
    },
    downloadLastAssistantFiles: async ({ outDir }) => {
      const filePath = path.join(outDir, 'spec.txt');
      await fs.writeFile(filePath, 'spec\n', 'utf8');
      return [{ path: filePath, name: 'spec.txt', mime: 'text/plain', source: 'https://x/spec.txt' }];
    }
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'repo', vendorId: 'chatgpt' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    onOpenArtifactsFolder: async ({ folderPath }) => {
      opened = folderPath;
      return true;
    },
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const saved = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/artifacts/save',
    body: { mode: 'all' }
  });
  assert.equal(saved.res.status, 200);
  assert.equal(saved.data.artifacts.length, 2);

  const listed = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/artifacts/list',
    body: { limit: 10 }
  });
  assert.equal(listed.res.status, 200);
  assert.equal(listed.data.artifacts.length, 2);

  const openedResp = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/artifacts/open-folder',
    body: {}
  });
  assert.equal(openedResp.res.status, 200);
  assert.equal(typeof opened, 'string');
});

test('http-api: artifacts open-folder ignores blank scoped selectors and opens global root', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-artifacts-open-root-'));
  let opened = null;
  const controller = {
    runExclusive: async (fn) => await fn()
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'repo', vendorId: 'chatgpt' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    onOpenArtifactsFolder: async ({ tabId, folderPath }) => {
      opened = { tabId, folderPath };
      return true;
    },
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const openedResp = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/artifacts/open-folder',
    body: { key: '   ', model: '   ' }
  });
  assert.equal(openedResp.res.status, 200);
  assert.equal(openedResp.data.tabId, null);
  assert.equal(opened?.tabId, null);
  assert.equal(opened?.folderPath, path.join(stateDir, 'artifacts'));
});

test('http-api: artifacts save rejects invalid mode', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-artifacts-mode-'));
  const controller = {
    runExclusive: async (fn) => await fn()
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'repo', vendorId: 'chatgpt' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const resp = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/artifacts/save',
    body: { mode: 'bogus' }
  });
  assert.equal(resp.res.status, 400);
  assert.equal(resp.data.error, 'invalid_artifact_mode');
});

test('http-api: artifacts save routes model hint to the requested vendor tab', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-artifacts-model-'));
  const seenEnsure = [];
  const controller = {
    runExclusive: async (fn) => await fn(),
    downloadLastAssistantImages: async ({ outDir }) => {
      const filePath = path.join(outDir, 'sprite.png');
      await fs.writeFile(filePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      return [{ path: filePath, mime: 'image/png', source: 'https://x/img.png' }];
    }
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
    ensureTab: async (args) => {
      seenEnsure.push(args);
      return 't-claude';
    },
    createTab: async () => 't-claude',
    closeTab: async () => true,
    getControllerById: (id) => {
      assert.equal(id, 't-claude');
      return controller;
    }
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    vendors: [
      { id: 'chatgpt', name: 'ChatGPT', url: 'https://chatgpt.com/' },
      { id: 'claude', name: 'Claude', url: 'https://claude.ai/' }
    ],
    serverId: 'sid-test',
    stateDir,
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const resp = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/artifacts/save',
    body: { model: 'claude', key: 'compare', mode: 'images' }
  });
  assert.equal(resp.res.status, 200);
  assert.equal(resp.data.tabId, 't-claude');
  assert.equal(seenEnsure.length, 1);
  assert.equal(seenEnsure[0].key, 'compare');
  assert.equal(seenEnsure[0].vendorId, 'claude');
  assert.equal(seenEnsure[0].url, 'https://claude.ai/');
});

test('http-api: artifacts save fails cleanly before partial writes when controller returns bad artifact path', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-artifacts-bad-path-'));
  const controller = {
    runExclusive: async (fn) => await fn(),
    downloadLastAssistantImages: async ({ outDir }) => [
      { path: path.join(outDir, 'sprite.png'), mime: 'image/png', source: 'https://x/img.png' },
      { path: '   ', mime: 'image/png', source: 'https://x/bad.png' }
    ]
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'repo', vendorId: 'chatgpt' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const saved = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/artifacts/save',
    body: { mode: 'images' }
  });
  assert.equal(saved.res.status, 500);
  assert.equal(saved.data.error, 'artifact_save_failed');

  const listed = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/artifacts/list',
    body: { limit: 10 }
  });
  assert.equal(listed.res.status, 200);
  assert.equal(listed.data.artifacts.length, 0);
});

test('http-api: artifacts save fails if controller reports a non-existent artifact file', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-artifacts-missing-file-'));
  const controller = {
    runExclusive: async (fn) => await fn(),
    downloadLastAssistantImages: async ({ outDir }) => [
      { path: path.join(outDir, 'missing.png'), mime: 'image/png', source: 'https://x/missing.png' }
    ]
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'repo', vendorId: 'chatgpt' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const saved = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/artifacts/save',
    body: { mode: 'images' }
  });
  assert.equal(saved.res.status, 500);
  assert.equal(saved.data.error, 'artifact_save_failed');
  assert.equal(saved.data.data?.reason, 'missing_artifact_file');

  const listed = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/artifacts/list',
    body: { limit: 10 }
  });
  assert.equal(listed.res.status, 200);
  assert.equal(listed.data.artifacts.length, 0);
});

test('http-api: artifacts save rejects files outside the tab artifacts directory', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-artifacts-outside-'));
  const outside = path.join(stateDir, 'outside.txt');
  await fs.writeFile(outside, 'outside\n', 'utf8');
  const controller = {
    runExclusive: async (fn) => await fn(),
    downloadLastAssistantFiles: async () => [
      { path: outside, name: 'outside.txt', mime: 'text/plain', source: 'https://x/outside.txt' }
    ]
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'repo', vendorId: 'chatgpt' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const saved = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/artifacts/save',
    body: { mode: 'files' }
  });
  assert.equal(saved.res.status, 500);
  assert.equal(saved.data.error, 'artifact_save_failed');
  assert.equal(saved.data.data?.reason, 'artifact_outside_output_dir');

  const listed = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/artifacts/list',
    body: { limit: 10 }
  });
  assert.equal(listed.res.status, 200);
  assert.equal(listed.data.artifacts.length, 0);
});

test('http-api: artifacts save rejects symlink escape outside the tab artifacts directory', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-artifacts-symlink-'));
  const outside = path.join(stateDir, 'outside.txt');
  await fs.writeFile(outside, 'outside\n', 'utf8');
  const controller = {
    runExclusive: async (fn) => await fn(),
    downloadLastAssistantFiles: async ({ outDir }) => {
      const linkPath = path.join(outDir, 'outside-link.txt');
      await fs.symlink(outside, linkPath);
      return [{ path: linkPath, name: 'outside-link.txt', mime: 'text/plain', source: 'https://x/outside.txt' }];
    }
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'repo', vendorId: 'chatgpt' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const saved = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/artifacts/save',
    body: { mode: 'files' }
  });
  assert.equal(saved.res.status, 500);
  assert.equal(saved.data.error, 'artifact_save_failed');
  assert.equal(saved.data.data?.reason, 'artifact_symlink_not_allowed');

  const listed = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/artifacts/list',
    body: { limit: 10 }
  });
  assert.equal(listed.res.status, 200);
  assert.equal(listed.data.artifacts.length, 0);
});

test('http-api: artifacts save rejects mixed candidates atomically when one is a symlink', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-artifacts-atomic-symlink-'));
  const outside = path.join(stateDir, 'outside.txt');
  await fs.writeFile(outside, 'outside\n', 'utf8');
  const controller = {
    runExclusive: async (fn) => await fn(),
    downloadLastAssistantFiles: async ({ outDir }) => {
      const goodPath = path.join(outDir, 'good.txt');
      const linkPath = path.join(outDir, 'outside-link.txt');
      await fs.writeFile(goodPath, 'good\n', 'utf8');
      await fs.symlink(outside, linkPath);
      return [
        { path: goodPath, name: 'good.txt', mime: 'text/plain', source: 'https://x/good.txt' },
        { path: linkPath, name: 'outside-link.txt', mime: 'text/plain', source: 'https://x/outside.txt' }
      ];
    }
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'repo', vendorId: 'chatgpt' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const saved = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/artifacts/save',
    body: { mode: 'files' }
  });
  assert.equal(saved.res.status, 500);
  assert.equal(saved.data.error, 'artifact_save_failed');
  assert.equal(saved.data.data?.reason, 'artifact_symlink_not_allowed');

  const listed = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/artifacts/list',
    body: { limit: 10 }
  });
  assert.equal(listed.res.status, 200);
  assert.equal(listed.data.artifacts.length, 0);
});

test('http-api: artifacts save rejects hard-link escape outside the tab artifacts directory', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-artifacts-hardlink-'));
  const outside = path.join(stateDir, 'outside.txt');
  await fs.writeFile(outside, 'outside\n', 'utf8');
  const controller = {
    runExclusive: async (fn) => await fn(),
    downloadLastAssistantFiles: async ({ outDir }) => {
      const linkPath = path.join(outDir, 'outside-hardlink.txt');
      await fs.link(outside, linkPath);
      return [{ path: linkPath, name: 'outside-hardlink.txt', mime: 'text/plain', source: 'https://x/outside.txt' }];
    }
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'repo', vendorId: 'chatgpt' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const saved = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/artifacts/save',
    body: { mode: 'files' }
  });
  assert.equal(saved.res.status, 500);
  assert.equal(saved.data.error, 'artifact_save_failed');
  assert.equal(saved.data.data?.reason, 'artifact_link_count_not_allowed');

  const listed = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/artifacts/list',
    body: { limit: 10 }
  });
  assert.equal(listed.res.status, 200);
  assert.equal(listed.data.artifacts.length, 0);
});

test('http-api: artifacts list without tab scope returns global artifacts', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-artifacts-global-'));
  const controller = {
    runExclusive: async (fn) => await fn(),
    downloadLastAssistantFiles: async ({ outDir }) => {
      const filePath = path.join(outDir, 'spec.txt');
      await fs.writeFile(filePath, 'spec\n', 'utf8');
      return [{ path: filePath, name: 'spec.txt', mime: 'text/plain', source: 'https://x/spec.txt' }];
    }
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'repo', vendorId: 'chatgpt' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/artifacts/save',
    body: { mode: 'files' }
  });

  const listed = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/artifacts/list',
    body: { limit: 10 }
  });
  assert.equal(listed.res.status, 200);
  assert.equal(listed.data.tabId, null);
  assert.equal(listed.data.artifacts.length, 1);
});

test('http-api: watch-folder list/open/scan work', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-watch-'));
  let opened = null;
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => ({ runExclusive: async (fn) => await fn() })
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    onWatchFoldersList: async () => [{ name: 'inbox', path: path.join(stateDir, 'watch-folders', 'inbox') }],
    onOpenWatchFolder: async ({ folderPath }) => {
      opened = folderPath;
      return true;
    },
    onScanWatchFolder: async () => ({ folderPath: path.join(stateDir, 'watch-folders', 'inbox'), ingested: [{ id: 'a1' }] }),
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const listed = await req({ port, token: 'secret', method: 'GET', pth: '/watch-folders/list' });
  assert.equal(listed.res.status, 200);
  assert.equal(listed.data.folders.length, 1);

  const openedResp = await req({ port, token: 'secret', method: 'POST', pth: '/watch-folders/open', body: {} });
  assert.equal(openedResp.res.status, 200);
  assert.equal(opened, path.join(stateDir, 'watch-folders', 'inbox'));

  const scanned = await req({ port, token: 'secret', method: 'POST', pth: '/watch-folders/scan', body: {} });
  assert.equal(scanned.res.status, 200);
  assert.equal(scanned.data.ingested.length, 1);
});

test('http-api: watch-folder add/delete work', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-watch-crud-'));
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => ({ runExclusive: async (fn) => await fn() })
  };
  let added = null;
  let removed = null;
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    onWatchFoldersList: async () => [{ name: 'inbox', path: path.join(stateDir, 'watch-folders', 'inbox') }],
    onAddWatchFolder: async ({ name, folderPath }) => {
      added = { name, path: folderPath };
      return { name: name || 'x', path: folderPath, isDefault: false };
    },
    onRemoveWatchFolder: async ({ name }) => {
      removed = name;
      return true;
    },
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const addResp = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/watch-folders/add',
    body: { name: 'sprites', path: '/tmp/sprites' }
  });
  assert.equal(addResp.res.status, 200);
  assert.equal(added.name, 'sprites');

  const delResp = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/watch-folders/delete',
    body: { name: 'sprites' }
  });
  assert.equal(delResp.res.status, 200);
  assert.equal(removed, 'sprites');
});

test('http-api: watch-folder add rejects filesystem root', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-watch-root-'));
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => ({ runExclusive: async (fn) => await fn() })
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    onAddWatchFolder: async () => {
      throw new Error('watch_folder_cannot_be_filesystem_root');
    },
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const resp = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/watch-folders/add',
    body: { name: 'root', path: path.parse(process.cwd()).root }
  });
  assert.equal(resp.res.status, 400);
  assert.equal(resp.data.error, 'watch_folder_cannot_be_filesystem_root');
});

test('http-api: watch-folder add rejects file paths cleanly', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-watch-file-'));
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => ({ runExclusive: async (fn) => await fn() })
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    onAddWatchFolder: async () => {
      throw new Error('watch_folder_not_directory');
    },
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const resp = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/watch-folders/add',
    body: { name: 'filey', path: '/tmp/not-a-dir.txt' }
  });
  assert.equal(resp.res.status, 400);
  assert.equal(resp.data.error, 'watch_folder_not_directory');
});

test('http-api: watch-folders/add rejects relative paths on the direct HTTP surface', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-watch-relative-'));
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => ({ runExclusive: async (fn) => await fn() })
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    onAddWatchFolder: async () => {
      throw new Error('should_not_be_called');
    },
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const resp = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/watch-folders/add',
    body: { name: 'sprites', path: './sprites' }
  });
  assert.equal(resp.res.status, 400);
  assert.equal(resp.data.error, 'relative_path_not_allowed');
  assert.equal(resp.data.data?.field, 'path');
});

test('http-api: opening unknown watch folder returns 404', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-watch-missing-'));
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => ({ runExclusive: async (fn) => await fn() })
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    onWatchFoldersList: async () => [{ name: 'inbox', path: path.join(stateDir, 'watch-folders', 'inbox') }],
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const resp = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/watch-folders/open',
    body: { name: 'missing' }
  });
  assert.equal(resp.res.status, 404);
  assert.equal(resp.data.error, 'watch_folder_not_found');
});

test('http-api: query returns vendor-specific context budget', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-budget-'));
  await fs.writeFile(path.join(dir, 'repo.txt'), 'hello from repo\n', 'utf8');
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async () => ({ text: 'ok', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } })
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'gemini' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir: dir,
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const r = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { prompt: 'Summarize this project.', contextPaths: [path.join(dir, 'repo.txt')] }
  });

  assert.equal(r.res.status, 200);
  assert.equal(r.data.packedContextBudget.maxContextChars, 90000);
});

test('http-api: query returns effective override context budget metadata', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-budget-override-'));
  await fs.writeFile(path.join(dir, 'repo.txt'), 'hello from repo\n', 'utf8');
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async () => ({ text: 'ok', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } })
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'gemini' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir: dir,
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const r = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: {
      prompt: 'Summarize this project.',
      contextPaths: [path.join(dir, 'repo.txt')],
      maxContextChars: 1234,
      maxContextChunkChars: 222,
      maxContextChunksPerFile: 3,
      maxContextInlineFiles: 4,
      maxContextAttachments: 5
    }
  });

  assert.equal(r.res.status, 200);
  assert.equal(r.data.packedContextBudget.maxContextChars, 1234);
  assert.equal(r.data.packedContextBudget.maxChunkChars, 222);
  assert.equal(r.data.packedContextBudget.maxChunksPerFile, 3);
  assert.equal(r.data.packedContextBudget.maxInlineFiles, 4);
  assert.equal(r.data.packedContextBudget.maxAttachmentFiles, 5);
});

test('http-api: query reports context limits held to their caps and derives chunks from the file limit', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-budget-capped-'));
  await fs.writeFile(path.join(dir, 'plan.md'), 'z'.repeat(40_000), 'utf8');
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async () => ({ text: 'ok', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } })
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir: dir,
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const capped = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { prompt: 'Review.', contextPaths: [path.join(dir, 'plan.md')], maxContextFileChars: 90_000, maxContextChunkChars: 90_000, maxContextChunksPerFile: 1 }
  });
  assert.equal(capped.res.status, 200);
  assert.equal(capped.data.packedContextBudget.maxChunkChars, 20_000);
  assert.deepEqual(capped.data.packedContextSummary.clampedLimits, { maxContextChunkChars: { requested: 90_000, applied: 20_000 } });
  assert.deepEqual(capped.data.packedContextSummary.truncatedFiles, [{ path: 'plan.md', inlinedChars: 20_000, fileBytes: 40_000 }]);

  // Raising only the file limit used to leave the default 3 x 6,000 chunks as
  // the real ceiling; the chunk count now follows the file limit.
  const fileOnly = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { prompt: 'Review.', contextPaths: [path.join(dir, 'plan.md')], maxContextFileChars: 50_000 }
  });
  assert.equal(fileOnly.res.status, 200);
  assert.equal(fileOnly.data.packedContextBudget.maxChunksPerFile, 9);
  assert.deepEqual(fileOnly.data.packedContextSummary.clampedLimits, {});
  assert.equal(fileOnly.data.packedContextSummary.truncatedCount, 0);
});

test('http-api: query ignores invalid non-positive context budget overrides', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-budget-invalid-'));
  await fs.writeFile(path.join(dir, 'repo.txt'), 'hello from repo\n', 'utf8');
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async () => ({ text: 'ok', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } })
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'gemini' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir: dir,
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const r = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: {
      prompt: 'Summarize this project.',
      contextPaths: [path.join(dir, 'repo.txt')],
      maxContextChars: -123,
      maxContextChunkChars: 0,
      maxContextChunksPerFile: -2,
      maxContextInlineFiles: 'nope',
      maxContextAttachments: -5
    }
  });

  assert.equal(r.res.status, 200);
  assert.equal(r.data.packedContextBudget.maxContextChars, 90000);
  assert.equal(r.data.packedContextBudget.maxChunkChars, 5500);
  assert.equal(r.data.packedContextBudget.maxChunksPerFile, 3);
  assert.equal(r.data.packedContextBudget.maxInlineFiles, 16);
  assert.equal(r.data.packedContextBudget.maxAttachmentFiles, 10);
});

test('http-api: non-positive timeoutMs values fall back to safe defaults', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-timeout-clamp-'));
  const seen = { ensureReady: [], query: [], send: [] };
  const controller = {
    runExclusive: async (fn) => await fn(),
    ensureReady: async ({ timeoutMs }) => {
      seen.ensureReady.push(timeoutMs);
      return { ok: true };
    },
    query: async ({ timeoutMs }) => {
      seen.query.push(timeoutMs);
      return { text: 'ok', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
    },
    send: async ({ timeoutMs }) => {
      seen.send.push(timeoutMs);
      return { ok: true };
    }
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir: dir,
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const ready = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/ensure-ready',
    body: { timeoutMs: -1 }
  });
  assert.equal(ready.res.status, 200);

  const queried = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { prompt: 'hi', timeoutMs: 0 }
  });
  assert.equal(queried.res.status, 200);

  const sent = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/send',
    body: { text: 'hi', timeoutMs: -50 }
  });
  assert.equal(sent.res.status, 200);

  assert.deepEqual(seen.ensureReady, [10 * 60_000]);
  assert.deepEqual(seen.query, [10 * 60_000]);
  assert.deepEqual(seen.send, [3 * 60_000]);
});

test('http-api: oversized numeric overrides are clamped to bounded ceilings', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-ceiling-clamp-'));
  await fs.writeFile(path.join(dir, 'repo.txt'), 'hello from repo\n', 'utf8');
  const seen = { query: [], read: [], images: [], files: [] };
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async ({ timeoutMs }) => {
      seen.query.push(timeoutMs);
      return { text: 'ok', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
    },
    readPageText: async ({ maxChars }) => {
      seen.read.push(maxChars);
      return { text: 'ok', truncated: false, totalChars: 2 };
    },
    downloadLastAssistantImages: async ({ maxImages, outDir }) => {
      seen.images.push(maxImages);
      const filePath = path.join(outDir, 'sprite.png');
      await fs.writeFile(filePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      return [{ path: filePath, mime: 'image/png', source: 'https://x/img.png' }];
    },
    downloadLastAssistantFiles: async ({ maxFiles, outDir }) => {
      seen.files.push(maxFiles);
      const filePath = path.join(outDir, 'spec.txt');
      await fs.writeFile(filePath, 'spec\n', 'utf8');
      return [{ path: filePath, name: 'spec.txt', mime: 'text/plain', source: 'https://x/spec.txt' }];
    }
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir: dir,
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const queried = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: {
      prompt: 'Summarize this project.',
      contextPaths: [path.join(dir, 'repo.txt')],
      timeoutMs: 999_999_999,
      maxContextChars: 9_999_999,
      maxContextFiles: 9_999,
      maxContextFileChars: 9_999_999,
      maxContextChunkChars: 9_999_999,
      maxContextChunksPerFile: 9_999,
      maxContextInlineFiles: 9_999,
      maxContextAttachments: 9_999
    }
  });
  assert.equal(queried.res.status, 200);
  assert.equal(seen.query[0], 30 * 60_000);
  assert.equal(queried.data.packedContextBudget.maxContextChars, 500_000);
  assert.equal(queried.data.packedContextBudget.maxFiles, 500);
  assert.equal(queried.data.packedContextBudget.maxFileChars, 100_000);
  assert.equal(queried.data.packedContextBudget.maxChunkChars, 20_000);
  assert.equal(queried.data.packedContextBudget.maxChunksPerFile, 20);
  assert.equal(queried.data.packedContextBudget.maxInlineFiles, 100);
  assert.equal(queried.data.packedContextBudget.maxAttachmentFiles, 50);

  const read = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/read-page',
    body: { maxChars: 9_999_999 }
  });
  assert.equal(read.res.status, 200);
  assert.equal(seen.read[0], 1_000_000);

  const saved = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/artifacts/save',
    body: { mode: 'all', maxImages: 9_999, maxFiles: 9_999 }
  });
  assert.equal(saved.res.status, 200);
  assert.equal(seen.images[0], 50);
  assert.equal(seen.files[0], 50);
});

test('http-api: research export forces the controller export path and registers the markdown artifact', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-research-export-'));

  const seen = [];
  const controller = {
    runExclusive: async (fn) => await fn(),
    exportResearchReport: async ({ maxFiles, outDir, timeoutMs }) => {
      seen.push({ maxFiles, outDir, timeoutMs });
      const filePath = path.join(outDir, 'deep-research.md');
      await fs.writeFile(filePath, '# Deep Research\n', 'utf8');
      return {
        files: [{ path: filePath, name: 'deep-research.md', mime: 'text/markdown', source: 'chatgpt_export' }],
        exportedMarkdownPath: filePath,
        state: { action: 'pointer_markdown', reason: 'clicked_markdown_option' }
      };
    }
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'research-key', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServerAndRemoveState(server, stateDir));
  const port = server.address().port;

  const exported = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/research/export',
    body: { key: 'research-key', maxFiles: 9, timeoutMs: 45_000 }
  });
  assert.equal(exported.res.status, 200);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].maxFiles, 9);
  assert.equal(seen[0].timeoutMs, 45_000);
  assert.equal(exported.data.tabId, 't0');
  assert.equal(exported.data.exportState.reason, 'clicked_markdown_option');
  assert.equal(path.basename(exported.data.exportedMarkdownPath), 'deep-research.md');
  assert.equal(exported.data.artifacts.length, 1);
  assert.equal(exported.data.artifacts[0].name, 'deep-research.md');
  assert.equal(await fs.readFile(exported.data.artifacts[0].path, 'utf8'), '# Deep Research\n');
});

test('http-api: query model hint routes to a vendor-scoped tab when default tab is another vendor', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-model-route-'));
  const seenEnsure = [];
  const seenQuery = [];
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async (args) => {
      seenQuery.push(args);
      return { text: 'ok', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
    }
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
    ensureTab: async (args) => {
      seenEnsure.push(args);
      return 't-gemini';
    },
    createTab: async () => 't-gemini',
    closeTab: async () => true,
    getControllerById: (id) => {
      assert.equal(id, 't-gemini');
      return controller;
    }
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    vendors: [
      { id: 'chatgpt', name: 'ChatGPT', url: 'https://chatgpt.com/' },
      { id: 'gemini', name: 'Gemini', url: 'https://gemini.google.com/' }
    ],
    serverId: 'sid-test',
    stateDir: dir,
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const r = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { model: 'gemini', prompt: 'hi' }
  });

  assert.equal(r.res.status, 200);
  assert.equal(seenEnsure.length, 1);
  assert.equal(seenEnsure[0].key, 'vendor:gemini');
  assert.equal(seenEnsure[0].vendorId, 'gemini');
  assert.equal(seenEnsure[0].url, 'https://gemini.google.com/');
  assert.equal(seenQuery.length, 1);
  assert.equal(r.data.tabId, 't-gemini');
});

test('http-api: query rejects unknown vendor hint', async (t) => {
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async () => ({ text: 'ok', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } })
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    vendors: [{ id: 'chatgpt', name: 'ChatGPT', url: 'https://chatgpt.com/' }],
    serverId: 'sid-test',
    stateDir: '/tmp',
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const r = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { model: 'unknown-vendor', prompt: 'hi' }
  });

  assert.equal(r.res.status, 400);
  assert.equal(r.data.error, 'invalid_vendor');
});

for (const exceptionSource of ['renderer', 'host']) {
  test(`http-api: ${exceptionSource} attachment exception evidence survives finalization and reload`, async (t) => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-attachment-evidence-'));
    const attachmentDebug = {
      stage: 'inject_files',
      inputs: [{ name: 'fixture.txt', bytes: 12, sha256: 'a'.repeat(64) }],
      exception: { source: exceptionSource, name: 'TypeError', message: 'synthetic_failure', stack: 'at inject (script 12:3:4)' }
    };
    const controller = {
      runExclusive: async fn => await fn(),
      query: async () => {
        const error = new Error(exceptionSource === 'renderer' ? 'attachment_upload_failed' : 'synthetic_debugger_transport_failure');
        if (exceptionSource === 'renderer') error.data = { reason: 'renderer_exception' };
        error.attachmentDebug = attachmentDebug;
        throw error;
      },
      getUrl: async () => 'https://chatgpt.com/'
    };
    const tabs = {
      listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt' }],
      ensureTab: async () => 't0',
      getControllerById: () => controller
    };
    const server = await startHttpApi({
      providerTabOperations: createProviderTabOperationLeases(), port: 0, token: 'test-token', tabs,
      defaultTabId: 't0', stateDir, getStatus: async () => ({ ok: true })
    });
    t.after(() => closeServerAndRemoveState(server, stateDir));
    const port = server.address().port;
    const response = await req({ port, token: 'test-token', method: 'POST', pth: '/query', body: { prompt: 'fixture' } });
    assert.equal(response.res.status, exceptionSource === 'renderer' ? 409 : 500);
    const runs = await req({ port, token: 'test-token', method: 'POST', pth: '/runs/list', body: {} });
    const run = runs.data.runs[0];
    assert.equal(run.status, 'error');
    assert.equal(run.completionReceipt, null);
    assert.deepEqual(run.attachmentDebug, attachmentDebug);
    const reloaded = createRunStore(stateDir);
    await reloaded.load();
    assert.deepEqual(reloaded.get(run.id).attachmentDebug, attachmentDebug);
  });
}

test('http-api: a successful run records whether the send pressed ChatGPT\'s Pro usage "Got it"', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-pro-usage-warning-'));
  const answers = [
    { sendDebug: { proUsageWarning: { pressed: true } } },
    {}
  ];
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async () => ({ text: 'answer', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 }, ...answers.shift() } }),
    getUrl: async () => 'https://chatgpt.com/'
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt' }],
    ensureTab: async () => 't0',
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'test-token',
    tabs,
    defaultTabId: 't0',
    stateDir,
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100 }),
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServerAndRemoveState(server, stateDir));
  const port = server.address().port;
  await req({ port, token: 'test-token', method: 'POST', pth: '/query', body: { prompt: 'held by the dialog' } });
  await req({ port, token: 'test-token', method: 'POST', pth: '/query', body: { prompt: 'no dialog' } });
  const runs = await req({ port, token: 'test-token', method: 'POST', pth: '/runs/list', body: {} });
  const byPrompt = (text) => runs.data.runs.find((run) => String(run.promptPreview || '').includes(text));
  const held = byPrompt('held by the dialog');
  assert.equal(held.status, 'success');
  assert.deepEqual(held.sendDebug, { proUsageWarning: { pressed: true } });
  const saved = JSON.parse(await fs.readFile(path.join(stateDir, 'runs', `${held.id}.json`), 'utf8'));
  assert.deepEqual(saved.sendDebug, { proUsageWarning: { pressed: true } });
  assert.equal(byPrompt('no dialog').sendDebug ?? null, null);
});

test('http-api: a send never acknowledged keeps the send debug on the run record', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-send-unacknowledged-'));
  const sendDebug = {
    stage: 'keypress_result',
    button: { label: 'send', ariaLabel: 'Send', type: 'submit' },
    acknowledged: false,
    page: { path: '/g/g-p-x/project', promptLen: 21, send: { label: 'Send', disabled: false }, stopCount: 0 },
    notices: ['Something went wrong. Try again.']
  };
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async () => {
      const error = new Error('send_not_triggered');
      error.data = { host: 'chatgpt.com', sendDebug };
      throw error;
    },
    getUrl: async () => 'https://chatgpt.com/'
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt' }],
    ensureTab: async () => 't0',
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'test-token',
    tabs,
    defaultTabId: 't0',
    stateDir,
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100 }),
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServerAndRemoveState(server, stateDir));
  const port = server.address().port;
  await req({ port, token: 'test-token', method: 'POST', pth: '/query', body: { prompt: 'The intended request' } });
  const runs = await req({ port, token: 'test-token', method: 'POST', pth: '/runs/list', body: {} });
  assert.equal(runs.data.runs.length, 1);
  assert.equal(runs.data.runs[0].label, 'Prompt not sent');
  assert.deepEqual(runs.data.runs[0].sendDebug, sendDebug);
  const saved = JSON.parse(await fs.readFile(path.join(stateDir, 'runs', `${runs.data.runs[0].id}.json`), 'utf8'));
  assert.deepEqual(saved.sendDebug, sendDebug);
});

test('http-api: composer focus, staging and disabled-send failures return conflicts without success receipts', async (t) => {
  for (const errorCode of ['prompt_focus_failed', 'prompt_staging_failed', 'composer_submit_disabled']) {
    await t.test(errorCode, async (t) => {
      const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-composer-failure-'));
      const controller = {
        runExclusive: async (fn) => await fn(),
        query: async () => {
          const error = new Error(errorCode);
          error.data = { expectedChars: 21, stagedChars: 28, firstDifference: { at: 4, line: 1, expected: 'intended request' } };
          throw error;
        },
        getUrl: async () => 'https://chatgpt.com/'
      };
      const tabs = {
        listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt' }],
        ensureTab: async () => 't0',
        getControllerById: () => controller
      };
      const server = await startHttpApi({
        providerTabOperations: createProviderTabOperationLeases(),
        port: 0,
        token: 'test-token',
        tabs,
        defaultTabId: 't0',
        stateDir,
        getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100 }),
        getStatus: async () => ({ ok: true })
      });
      t.after(() => closeServerAndRemoveState(server, stateDir));
      const port = server.address().port;
      const response = await req({ port, token: 'test-token', method: 'POST', pth: '/query', body: { prompt: 'The intended request' } });
      assert.equal(response.res.status, 409);
      assert.equal(response.data.error, errorCode);
      const runs = await req({ port, token: 'test-token', method: 'POST', pth: '/runs/list', body: {} });
      assert.equal(runs.data.runs.length, 1);
      assert.equal(runs.data.runs[0].status, 'error');
      assert.equal(runs.data.runs[0].completionReceipt ?? null, null);
      const status = await req({ port, token: 'test-token', method: 'GET', pth: '/status' });
      assert.equal(status.data.runtime.lastOutcomes[0].label, 'Prompt not sent');
      assert.match(status.data.runtime.lastOutcomes[0].detail, /No prompt was sent\./);
      if (errorCode === 'prompt_staging_failed') {
        const detail = 'The composer text did not match the requested prompt on line 1, starting at "intended request". No prompt was sent.';
        const promptStaging = { expectedChars: 21, stagedChars: 28, firstDifference: { at: 4, line: 1 } };
        assert.equal(status.data.runtime.lastOutcomes[0].detail, detail);
        assert.equal(response.data.detail, detail);
        assert.deepEqual(response.data.promptStaging, promptStaging);
        assert.equal(runs.data.runs[0].detail, detail);
        assert.deepEqual(runs.data.runs[0].promptStaging, promptStaging);
      } else {
        assert.equal(runs.data.runs[0].promptStaging, null);
      }
    });
  }
});

test('http-api: ensure-ready timeout maps to 408 with details', async (t) => {
  const controller = {
    runExclusive: async (fn) => await fn(),
    ensureReady: async () => {
      const err = new Error('timeout_waiting_for_prompt');
      err.data = { kind: 'login' };
      throw err;
    }
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir: '/tmp',
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const r = await req({ port, token: 'secret', method: 'POST', pth: '/ensure-ready', body: { timeoutMs: 1000 } });
  assert.equal(r.res.status, 408);
  assert.equal(r.data.error, 'timeout_waiting_for_prompt');
  assert.deepEqual(r.data.data, { kind: 'login' });
});

test('http-api: a query that times out waiting for a blocked prompt ends as a finished error run', { timeout: 10_000 }, async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-blocked-timeout-'));
  const controller = {
    query: async () => {
      const err = new Error('timeout_waiting_for_prompt');
      err.data = { kind: 'login' };
      throw err;
    },
    getUrl: async () => 'https://chatgpt.com/'
  };
  const api = await startWaitKindsServer({ stateDir, controller });
  t.after(() => closeAndRemove(api, stateDir));
  const runId = await api.submit();
  const run = await waitFor(async () => {
    const current = await api.runOf(runId);
    return current?.finishedAt ? current : null;
  });
  assert.equal(run.status, 'error');
  assert.equal(run.blockedKind, 'login');

  // A blocking caller gets the timeout itself, and the tab still reads blocked.
  const blocking = await req({ port: api.port, token: 'secret', method: 'POST', pth: '/query', body: { key: 'wait-kinds', prompt: 'count waits' } });
  assert.equal(blocking.res.status, 408);
  assert.equal(blocking.data.error, 'timeout_waiting_for_prompt');
  assert.equal(blocking.data.data.kind, 'login');
  const runs = (await req({ port: api.port, token: 'secret', method: 'POST', pth: '/runs/list', body: {} })).data.runs;
  assert.equal(runs.length, 2);
  for (const item of runs) assert.equal(item.status, 'error');
  const status = await req({ port: api.port, token: 'secret', method: 'GET', pth: '/status' });
  assert.equal(status.data.runtime.lastOutcomes.find((item) => item.tabId === 't0')?.status, 'blocked');
});

test('http-api: query returns 429 when maxInflightQueries exceeded', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-active-slots-'));
  let started = 0;
  let release;
  const gate = new Promise((r) => (release = r));

  const controllers = new Map();
  const getController = (id) => {
    if (!controllers.has(id)) {
      controllers.set(id, {
        runExclusive: async (fn) => await fn(),
        query: async () => {
          started += 1;
          await gate;
          return { text: 'ok', meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
        }
      });
    }
    return controllers.get(id);
  };

  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default' }, { id: 't1', key: 'q1' }, { id: 't2', key: 'q2' }],
    ensureTab: async ({ key }) => {
      if (key === 'q1') return 't1';
      if (key === 'q2') return 't2';
      return 't0';
    },
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: (id) => getController(id)
  };

  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getStatus: async () => ({ ok: true }),
    getSettings: async () => ({ maxInflightQueries: 1, maxQueriesPerMinute: 999, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false })
  });
  t.after(async () => {
    release();
    await closeServerAndRemoveState(server, stateDir);
  });
  const port = server.address().port;

  const q1 = req({ port, token: 'secret', method: 'POST', pth: '/query', body: { key: 'q1', prompt: 'hi' } });
  await waitFor(() => started === 1);

  const q2 = await req({ port, token: 'secret', method: 'POST', pth: '/query', body: { key: 'q2', prompt: 'hi2' } });
  assert.equal(q2.res.status, 429);
  assert.equal(q2.data.error, 'rate_limited');
  assert.equal(q2.data.reason, 'provider_slot');
  assert.equal(Object.hasOwn(q2.data, 'legacyReason'), false);
  assert.equal(q2.data.providerSlots.activeLeases.length, 1);

  // The first query still holds the only slot, so the server must refuse the
  // third at once. Take that answer before freeing the slot: a fixed sleep let
  // the release land first on a slow runner, and the third query took the slot.
  let refusalTimer;
  const q3 = await Promise.race([
    req({ port, token: 'secret', method: 'POST', pth: '/query', body: { key: 'q2', prompt: 'hi3' } }),
    new Promise((_, reject) => {
      refusalTimer = setTimeout(() => reject(new Error('third query was not refused while the slot was held')), 5000);
    })
  ]).finally(() => clearTimeout(refusalTimer));
  const startedBeforeRelease = started;

  release();
  const q1r = await q1;
  assert.equal(q1r.res.status, 200);
  assert.equal(startedBeforeRelease, 1);
  assert.equal(q3.res.status, 429);
  assert.equal(q3.data.reason, 'provider_slot');
  assert.equal(Object.hasOwn(q3.data, 'legacyReason'), false);
});

test('http-api: fire-and-forget query queues for provider slot and can be stopped before send', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-provider-queue-'));
  let q1Started = false;
  let releaseQ1;
  let q2Started = false;
  let stopCalls = 0;

  const controllers = new Map();
  const getController = (id) => {
    if (!controllers.has(id)) {
      controllers.set(id, {
        runExclusive: async (fn) => await fn(),
        requestStop: async () => {
          stopCalls += 1;
          return { ok: true, requested: true, clicked: true };
        },
        query: async () => {
          if (id === 't1') {
            q1Started = true;
            await new Promise((resolve) => {
              releaseQ1 = resolve;
            });
            return { text: 'q1 done', meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
          }
          if (id === 't2') {
            q2Started = true;
            return { text: 'q2 done', meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
          }
          return { text: 'ok', meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
        }
      });
    }
    return controllers.get(id);
  };

  const tabs = {
    listTabs: () => [{ id: 't1', key: 'q1', vendorId: 'chatgpt' }, { id: 't2', key: 'q2', vendorId: 'chatgpt' }],
    ensureTab: async ({ key }) => key === 'q2' ? 't2' : 't1',
    createTab: async () => 't1',
    closeTab: async () => true,
    getControllerById: (id) => getController(id)
  };

  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't1',
    serverId: 'sid-test',
    stateDir,
    getStatus: async () => ({ ok: true }),
    getSettings: async () => ({ maxInflightQueries: 1, maxQueriesPerMinute: 999, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const q1 = req({ port, token: 'secret', method: 'POST', pth: '/query', body: { key: 'q1', prompt: 'hold slot' } });
  await waitFor(() => q1Started);

  const q2 = await req({ port, token: 'secret', method: 'POST', pth: '/query', body: { key: 'q2', prompt: 'queue me', fireAndForget: true } });
  assert.equal(q2.res.status, 202);

  await waitFor(async () => {
    const st = await req({ port, token: 'secret', method: 'GET', pth: '/status' });
    return st.data.runtime?.providerSlots?.queued?.find((item) => item.runId === q2.data.runId);
  });

  const stopped = await req({ port, token: 'secret', method: 'POST', pth: '/query/stop', body: { runId: q2.data.runId } });
  assert.equal(stopped.res.status, 200);
  assert.equal(stopped.data.requested, true);
  assert.equal(stopped.data.clicked, false);
  assert.equal(stopCalls, 0);

  const stoppedRun = await waitFor(async () => {
    const raw = JSON.parse(await fs.readFile(path.join(stateDir, 'runs', `${q2.data.runId}.json`), 'utf8'));
    return raw.finishedAt ? raw : null;
  });
  assert.equal(stoppedRun.status, 'stopped');
  assert.equal(stoppedRun.providerSlot.status, 'cancelled');

  releaseQ1();
  const q1Res = await q1;
  assert.equal(stopped.data.activeQuery?.stopRequested, true);
  assert.equal(q1Res.res.status, 200);
  const q1Run = JSON.parse(await fs.readFile(path.join(stateDir, 'runs', `${q1Res.data.runId}.json`), 'utf8'));
  assert.equal(q1Run.providerSlot.status, 'released');
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(q2Started, false);
});

test('http-api: fire-and-forget query stopped before provider-slot admission never sends', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-pre-slot-stop-'));
  let settingsCalls = 0;
  let releaseAdmission;
  let admissionBlocked = false;
  const admissionGate = new Promise((resolve) => {
    releaseAdmission = resolve;
  });
  let queryStarted = false;
  let stopCalls = 0;

  const controller = {
    runExclusive: async (fn) => await fn(),
    navigate: async () => {},
    getUrl: async () => 'https://chatgpt.com/',
    requestStop: async () => {
      stopCalls += 1;
      return { ok: true, requested: false, clicked: false };
    },
    query: async () => {
      queryStarted = true;
      return { text: 'should not send' };
    }
  };
  const tabs = {
    listTabs: () => [{ id: 't1', key: 'pre-slot', vendorId: 'chatgpt' }],
    ensureTab: async () => 't1',
    createTab: async () => 't1',
    closeTab: async () => true,
    getControllerById: () => controller
  };

  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't1',
    serverId: 'sid-test',
    stateDir,
    getStatus: async () => ({ ok: true }),
    getSettings: async () => {
      settingsCalls += 1;
      if (settingsCalls === 3) {
        admissionBlocked = true;
        await admissionGate;
      }
      return { maxInflightQueries: 1, maxQueriesPerMinute: 999, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false };
    }
  });
  t.after(async () => {
    releaseAdmission?.();
    await closeServer(server);
  });
  const port = server.address().port;

  const started = await req({ port, token: 'secret', method: 'POST', pth: '/query', body: { key: 'pre-slot', prompt: 'stop before slot', fireAndForget: true } });
  assert.equal(started.res.status, 202);
  assert.equal(admissionBlocked, true);

  const stopped = await req({ port, token: 'secret', method: 'POST', pth: '/query/stop', body: { runId: started.data.runId } });
  assert.equal(stopped.res.status, 200);
  assert.equal(stopped.data.requested, true);
  assert.equal(stopped.data.clicked, false);
  assert.equal(stopCalls, 0);

  // Stop only marks the pending operation. Its tab aliases remain owned until
  // the blocked admission step unwinds through the query's lexical cleanup.
  const navigateBeforeUnwind = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/navigate',
    body: { tabId: 't1', url: 'https://chatgpt.com/' }
  });
  assert.equal(navigateBeforeUnwind.res.status, 409);
  assert.equal(navigateBeforeUnwind.data.error, 'tab_busy');

  releaseAdmission();
  assert.equal(stopped.data.activeQuery?.stopRequested, true);
  const stoppedRun = await waitFor(async () => {
    const raw = JSON.parse(await fs.readFile(path.join(stateDir, 'runs', `${started.data.runId}.json`), 'utf8'));
    return raw.finishedAt ? raw : null;
  });
  assert.equal(stoppedRun.status, 'stopped');
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(queryStarted, false);
  const navigateAfterUnwind = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/navigate',
    body: { tabId: 't1', url: 'https://chatgpt.com/' }
  });
  assert.equal(navigateAfterUnwind.res.status, 200);
});

test('http-api: research stopped before active tab resolution never sends', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-research-pre-active-stop-'));
  let releaseTabResolution;
  const tabResolutionGate = new Promise((resolve) => {
    releaseTabResolution = resolve;
  });
  let queryStarted = false;
  let stopCalls = 0;

  const controller = {
    runExclusive: async (fn) => await fn(),
    requestStop: async () => {
      stopCalls += 1;
      return { ok: true, requested: false, clicked: false };
    },
    query: async () => {
      queryStarted = true;
      return { text: 'should not research' };
    }
  };
  const tabs = {
    listTabs: () => [{ id: 't1', key: 'research-stop', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
    ensureTab: async () => {
      await tabResolutionGate;
      return 't1';
    },
    createTab: async () => 't1',
    closeTab: async () => true,
    getControllerById: () => controller
  };

  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't1',
    serverId: 'sid-test',
    stateDir,
    getStatus: async () => ({ ok: true }),
    getSettings: async () => ({ maxInflightQueries: 1, maxQueriesPerMinute: 999, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const started = await req({ port, token: 'secret', method: 'POST', pth: '/research', body: { key: 'research-stop', prompt: 'stop before tab' } });
  assert.equal(started.res.status, 202);

  const stopped = await req({ port, token: 'secret', method: 'POST', pth: '/query/stop', body: { runId: started.data.runId } });
  assert.equal(stopped.res.status, 200);
  assert.equal(stopped.data.requested, true);
  assert.equal(stopped.data.clicked, false);
  assert.equal(stopCalls, 0);

  releaseTabResolution();
  const stoppedRun = await waitFor(async () => {
    const raw = JSON.parse(await fs.readFile(path.join(stateDir, 'runs', `${started.data.runId}.json`), 'utf8'));
    return raw.finishedAt ? raw : null;
  });
  assert.equal(stoppedRun.status, 'stopped');
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(queryStarted, false);
});

test('http-api: query pacing returns 429 with retryAfterMs when max wait is 0', async (t) => {
  let calls = 0;
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async () => {
      calls += 1;
      return { text: 'ok', meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
    }
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default' }],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir: '/tmp',
    getStatus: async () => ({ ok: true }),
    getSettings: async () => ({ maxInflightQueries: 10, maxQueriesPerMinute: 999, minTabGapMs: 5_000, minGlobalGapMs: 0, showTabsByDefault: false })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const q1 = await req({ port, token: 'secret', method: 'POST', pth: '/query', body: { prompt: 'hi' } });
  assert.equal(q1.res.status, 200);

  const q2 = await req({ port, token: 'secret', method: 'POST', pth: '/query', body: { prompt: 'hi2' } });
  assert.equal(q2.res.status, 429);
  assert.equal(q2.data.error, 'rate_limited');
  assert.equal(q2.data.reason, 'tab_gap');
  assert.equal(typeof q2.data.retryAfterMs, 'number');
  assert.ok(q2.data.retryAfterMs > 0);

  assert.equal(calls, 1);
});

test('http-api: invalid tabId returns 404', async (t) => {
  const tabs = {
    listTabs: () => [],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => {
      throw new Error('tab_not_found');
    }
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir: '/tmp',
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const r = await req({ port, token: 'secret', method: 'POST', pth: '/read-page', body: { tabId: 'nope', maxChars: 10 } });
  assert.equal(r.res.status, 404);
  assert.equal(r.data.error, 'tab_not_found');
});

test('http-api: default tab cannot be closed', async (t) => {
  const tabs = {
    listTabs: () => [],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => ({})
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir: '/tmp',
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const r = await req({ port, token: 'secret', method: 'POST', pth: '/tabs/close', body: { tabId: 't0' } });
  assert.equal(r.res.status, 409);
  assert.equal(r.data.error, 'default_tab_protected');
});

test('http-api: tab_closed returns 409', async (t) => {
  const tabs = {
    listTabs: () => [],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => {
      throw new Error('tab_closed');
    }
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir: '/tmp',
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const r = await req({ port, token: 'secret', method: 'POST', pth: '/read-page', body: { tabId: 't0', maxChars: 10 } });
  assert.equal(r.res.status, 409);
  assert.equal(r.data.error, 'tab_closed');
});

test('http-api: rotate-token updates auth', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-desktop-state-'));
  const tabs = { listTabs: () => [], ensureTab: async () => 't0', createTab: async () => 't0', closeTab: async () => true, getControllerById: () => ({}) };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'old',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir: dir,
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const r1 = await req({ port, token: 'old', method: 'POST', pth: '/rotate-token' });
  assert.equal(r1.res.status, 200);

  const r2 = await req({ port, token: 'old', method: 'GET', pth: '/status' });
  assert.equal(r2.res.status, 401);
});

test('http-api: shutdown calls onShutdown', async (t) => {
  let called = 0;
  const tabs = { listTabs: () => [], ensureTab: async () => 't0', createTab: async () => 't0', closeTab: async () => true, getControllerById: () => ({}) };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir: '/tmp',
    onShutdown: async () => {
      called += 1;
    },
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const r = await req({ port, token: 'secret', method: 'POST', pth: '/shutdown', body: { scope: 'app' } });
  assert.equal(r.res.status, 200);
  assert.equal(r.data.ok, true);

  // Give the async handler a moment.
  await new Promise((r2) => setTimeout(r2, 10));
  assert.equal(called, 1);
});

test('http-api: query rate limits (qpm + inflight)', async (t) => {
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default' }, { id: 't1', key: 'q1' }, { id: 't2', key: 'q2' }],
    ensureTab: async ({ key }) => {
      if (key === 'q1') return 't1';
      if (key === 'q2') return 't2';
      return 't0';
    },
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => ({
      query: async () => ({ text: 'ok', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } })
    })
  };

  let inflightBlock = false;
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir: '/tmp',
    getStatus: async () => ({ ok: true }),
    getSettings: async () => {
      if (inflightBlock) return { maxInflightQueries: 1, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false };
      return { maxInflightQueries: 2, maxQueriesPerMinute: 1, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false };
    }
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const r1 = await req({ port, token: 'secret', method: 'POST', pth: '/query', body: { prompt: 'hi', attachments: [] } });
  assert.equal(r1.res.status, 200);

  const r2 = await req({ port, token: 'secret', method: 'POST', pth: '/query', body: { prompt: 'hi2', attachments: [] } });
  assert.equal(r2.res.status, 429);
  assert.equal(r2.data.error, 'rate_limited');
  assert.equal(r2.data.reason, 'qpm');

  // Provider slot: simulate by having controller.query hang while maxInflightQueries=1.
  inflightBlock = true;
  let resolveHang;
  const hang = new Promise((r) => (resolveHang = r));
  let markEntered;
  const entered = new Promise((r) => (markEntered = r));
  tabs.getControllerById = () => ({
    query: async () => {
      markEntered();
      await hang;
      return { text: 'ok', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
    }
  });

  const p1 = req({ port, token: 'secret', method: 'POST', pth: '/query', body: { key: 'q1', prompt: 'a', attachments: [] } });
  // The controller runs only after its run holds the provider slot, so the
  // second request starts once the first one's query has begun. A fixed wait
  // here let the second request take the slot first on a slow CI runner.
  await entered;
  const p2 = req({ port, token: 'secret', method: 'POST', pth: '/query', body: { key: 'q2', prompt: 'b', attachments: [] } });

  const p2Res = await p2;
  assert.equal(p2Res.res.status, 429);
  assert.equal(p2Res.data.reason, 'provider_slot');
  assert.equal(Object.hasOwn(p2Res.data, 'legacyReason'), false);

  resolveHang();
  const p1Res = await p1;
  assert.equal(p1Res.res.status, 200);
});

test('http-api: send uses governor too', async (t) => {
  const tabs = {
    listTabs: () => [],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => ({
      send: async () => ({ ok: true })
    })
  };

  let qpm = 1;
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir: '/tmp',
    getStatus: async () => ({ ok: true }),
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: qpm, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const r1 = await req({ port, token: 'secret', method: 'POST', pth: '/send', body: { text: 'hi', stopAfterSend: true } });
  assert.equal(r1.res.status, 200);

  // Immediately sending again should trip qpm=1.
  const r2 = await req({ port, token: 'secret', method: 'POST', pth: '/send', body: { text: 'hi2' } });
  assert.equal(r2.res.status, 429);
  assert.equal(r2.data.reason, 'qpm');

  // Increase qpm and ensure the bucket adjusts.
  qpm = 100;
  const r3 = await req({ port, token: 'secret', method: 'POST', pth: '/send', body: { text: 'hi3' } });
  assert.equal(r3.res.status, 200);
});

test('http-api: send runs the real controller inside the route lock instead of waiting on it', { timeout: 5_000 }, async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-send-lock-'));
  let pageReads = 0;
  const controller = new ChatGPTController({
    page: {
      getUrl: async () => 'https://chatgpt.com/',
      evaluate: async () => { pageReads += 1; return null; }
    },
    selectors: {}
  });
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs: {
      listTabs: () => [],
      ensureTab: async () => 't0',
      createTab: async () => 't0',
      closeTab: async () => true,
      getControllerById: () => controller
    },
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getStatus: async () => ({ ok: true }),
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false })
  });
  t.after(() => closeServer(server));
  await req({ port: server.address().port, token: 'secret', method: 'POST', pth: '/send', body: { text: 'hi', timeoutMs: 200 } });
  assert.ok(pageReads > 0, 'send never reached the page');
});

test('http-api: a run without a provider answer ID can sync its chat but cannot claim a verified transcript', async (t) => {
  const { port, events } = await startContinuationHttp(t, { answerId: null });
  const query = await req({
    port, token: 'secret', method: 'POST', pth: '/query',
    body: { liveSourceId: 'source-1', key: 'thread-key', chatUrl: 'https://chatgpt.com/c/thread-123', prompt: 'No id' }
  });
  assert.equal(query.res.status, 200);
  assert.equal(query.data.result.text, 'receipt-backed continuation');
  assert.ok(events.some(([kind]) => kind === 'sync'));
  const saved = await req({
    port, token: 'secret', method: 'POST', pth: '/runs/get', body: { runId: query.data.runId }
  });
  assert.equal(saved.data.run.status, 'success');
  assert.deepEqual(saved.data.run.outputManifest.transcript, { state: 'failed', reason: 'answer_turn_unverified', providerMessageId: null });
  assert.equal(query.data.transcript.snapshotPath, undefined);
});

test('http-api: transcript publication is answer-anchored and explicit about every state', { timeout: 20_000 }, async (t) => {
  await t.test('a snapshot without the answer turn', async (t) => {
    // The committed snapshot lacks the run's answer turn: `ready` is withheld
    // with a named reason, and the run's success is untouched.
    const anchored = await startContinuationHttp(t, { inspectTurnIds: ['message-other'] });
    const query = await req({
      port: anchored.port,
      token: 'secret',
      method: 'POST',
      pth: '/query',
      body: { liveSourceId: 'source-1', key: 'thread-key', chatUrl: 'https://chatgpt.com/c/thread-123', prompt: 'anchor check' }
    });
    assert.equal(query.res.status, 200);
    const absent = (await readFinishedRun(t, anchored.port, query.data.runId)).outputManifest.transcript;
    assert.equal(absent.state, 'failed');
    assert.equal(absent.reason, 'answer_turn_absent');
    assert.equal(absent.providerMessageId, 'message-2');
    assert.equal(absent.snapshotPath, undefined);
  });

  await t.test('a publication still in flight', async (t) => {
    // Publication still in flight: the record shows its durable `pending`
    // state, and lands a terminal state once the sync settles.
    const entered = Promise.withResolvers();
    const gate = Promise.withResolvers();
    const slow = await startContinuationHttp(t, {
      syncImpl: async () => {
        entered.resolve();
        await gate.promise;
        return { outcome: { kind: 'complete', snapshot: { hash: 'f'.repeat(64), contentHash: 'e'.repeat(64) } }, source: { key: 'thread-key' } };
      }
    });
    const slowQuery = await req({
      port: slow.port,
      token: 'secret',
      method: 'POST',
      pth: '/query',
      body: { liveSourceId: 'source-1', key: 'thread-key', chatUrl: 'https://chatgpt.com/c/thread-123', prompt: 'slow publication', fireAndForget: true }
    });
    assert.equal(slowQuery.res.status, 202);
    try {
      await entered.promise;
      const run = await req({ port: slow.port, token: 'secret', method: 'POST', pth: '/runs/get', body: { runId: slowQuery.data.runId } });
      assert.equal(run.data.run.status, 'success');
      assert.equal(run.data.run.outputManifest.transcript.state, 'pending');
      assert.equal(run.data.run.outputManifest.transcript.providerMessageId, 'message-2');
    } finally {
      gate.resolve();
    }
    const published = await readFinishedRun(t, slow.port, slowQuery.data.runId);
    assert.equal(published.outputManifest.transcript.state, 'ready');
  });

  await t.test('a snapshot with the answer turn', async (t) => {
    // A canonical conversation with the answer turn present: pending at
    // finalize, ready with the local path after publication.
    const ready = await startContinuationHttp(t, {});
    const tracked = await req({
      port: ready.port,
      token: 'secret',
      method: 'POST',
      pth: '/query',
      body: { liveSourceId: 'source-1', key: 'thread-key', chatUrl: 'https://chatgpt.com/c/thread-123', prompt: 'ready check' }
    });
    assert.equal(tracked.res.status, 200);
    assert.equal(tracked.data.providerMessageId, 'message-2');
    assert.equal(tracked.data.transcript?.state, 'ready');
    assert.equal(typeof tracked.data.transcript.snapshotPath, 'string');
    const block = (await readFinishedRun(t, ready.port, tracked.data.runId)).outputManifest.transcript;
    assert.equal(block.state, 'ready');
    assert.equal(typeof block.snapshotPath, 'string');
    assert.equal(block.providerMessageId, 'message-2');
    assert.equal(block.turnCount, 1);
  });
});

test('http-api: a run recorded as not_applicable is left alone by transcript publication', { timeout: 20_000 }, async (t) => {
  const degraded = { pickerVerification: { status: 'unverified' }, degradedFrom: { modeIntent: 'extended-pro' } };
  for (const scenario of [
    // Image runs name no chat or live source; publication resolves one.
    { name: 'image run, blocking', body: { imageGeneration: true } },
    { name: 'degraded run, blocking', body: { liveSourceId: 'source-1', chatUrl: 'https://chatgpt.com/c/thread-123' }, resultMeta: degraded },
    { name: 'image run, fire-and-forget', body: { imageGeneration: true, fireAndForget: true } }
  ]) await t.test(scenario.name, async (t) => {
    let resolved = 0;
    const http = await startContinuationHttp(t, {
      resultMeta: scenario.resultMeta,
      resolveSource: async () => { resolved += 1; return { status: 'resolved', source: { id: 'source-1' } }; }
    });
    const query = await req({
      port: http.port, token: 'secret', method: 'POST', pth: '/query',
      body: { key: 'thread-key', prompt: 'no publication', ...scenario.body }
    });
    assert.equal(query.res.status, scenario.body.fireAndForget ? 202 : 200, JSON.stringify(query.data));
    // A publication starts as soon as the run finishes. Let the tab go idle so
    // a detached one has had its turn before looking.
    await readFinishedRun(t, http.port, query.data.runId);
    await waitFor(async () => (await req({ port: http.port, token: 'secret', method: 'GET', pth: '/status' })).data.runtime.activeQueries.length === 0);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const run = await readFinishedRun(t, http.port, query.data.runId);
    assert.equal(http.events.filter(([kind]) => kind === 'sync').length, 0);
    assert.equal(resolved, 0);
    assert.deepEqual(run.outputManifest.transcript, { state: 'not_applicable', providerMessageId: 'message-2' });
  });
});

test('http-api: an Instant answer from the fallback model succeeds and says so, and a Pro request it answers fails', async (t) => {
  const { port } = await startContinuationHttp(t, {
    resultMeta: {
      responseModeEvidence: { source: 'response_metadata', conversationId: 'thread-123', providerMessageId: 'message-2', modelSlug: 'gpt-instant-fallback', resolvedModelSlug: 'gpt-instant-fallback' }
    }
  });
  const ask = async (modeIntent) => await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { liveSourceId: 'source-1', key: 'thread-key', chatUrl: 'https://chatgpt.com/c/thread-123', prompt: 'fallback check', modeIntent }
  });

  const instant = await ask('instant');
  assert.equal(instant.res.status, 200, JSON.stringify(instant.data));
  // agentify_query tells its caller from this field.
  assert.equal(instant.data.result.meta.degradedFrom?.model?.afterAnswer, 'gpt-instant-fallback');
  const run = await readFinishedRun(t, port, instant.data.runId);
  assert.deepEqual([run.status, run.label, run.modeUsed, run.modelUsed], ['success', 'Response received (mode downgraded)', 'instant', 'gpt-instant-fallback']);
  assert.deepEqual(run.degradedFrom, { model: { afterAnswer: 'gpt-instant-fallback', source: 'response_metadata' } });

  const pro = await ask('extended-pro');
  assert.equal(pro.res.status, 409);
  assert.equal(pro.data.data.reason, 'mode_intent_downgrade_detected');
});

test('http-api: a blocking query refused on a limited account says so and names what is open', async (t) => {
  const { port } = await startContinuationHttp(t, {
    queryError: pickerError('account_limited', {
      axis: 'effort', requested: 'pro', supported: ['Instant'],
      availableOptions: { accountLimited: true, models: [{ label: 'GPT-6.2 Sol', disabled: false }, { label: 'GPT-6.3 Astra', disabled: true }] }
    })
  });
  const refused = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/query',
    body: { liveSourceId: 'source-1', key: 'thread-key', chatUrl: 'https://chatgpt.com/c/thread-123', prompt: 'limited' }
  });
  assert.equal(refused.res.status, 409);
  assert.equal(refused.data.error, 'account_limited');
  assert.equal(refused.data.detail, 'ChatGPT is limiting this account, judging by its model menu, which offers credits and has GPT-6.3 Astra turned off. The level "pro" could not be selected. Levels found open: Instant. No prompt was sent.');
  const run = await readFinishedRun(t, port, refused.data.runId);
  assert.deepEqual([run.label, run.detail, run.failure.code], ['ChatGPT account limited', refused.data.detail, 'account_limited']);
});

test('http-api: idle sweep closes unused tabs but not the default tab or one whose key is leased', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-idle-close-'));
  const closed = [];
  const tabRows = [
    { id: 't0', key: 'default', vendorId: 'chatgpt' },
    { id: 't1', key: 'finished-call', vendorId: 'chatgpt' },
    { id: 't2', key: 'busy-call', vendorId: 'chatgpt' },
    { id: 't3', key: 'used-during-a-close', vendorId: 'chatgpt' }
  ];
  const open = () => tabRows.filter((row) => !closed.includes(row.id));
  const tabs = {
    listTabs: () => open(),
    // Asked with any other age than the sweep's, it lists a tab that is in use.
    idleTabIds: ({ idleMs }) => open().map((row) => row.id).filter((id) => id !== 't3' || !closed.includes('t1') || idleMs !== 1),
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async (id) => { closed.push(id); return true; },
    getControllerById: () => ({})
  };
  const providerTabOperations = createProviderTabOperationLeases();
  providerTabOperations.reserve('key:busy-call', { id: 'run-in-flight', kind: 'query' });
  const server = await startHttpApi({
    providerTabOperations,
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir: dir,
    getStatus: async () => ({ ok: true }),
    idleTabCloseMs: 1,
    idleTabSweepMs: 10
  });
  t.after(() => closeServer(server));

  await waitFor(() => closed.includes('t1'));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(closed, ['t1']);
  assert.equal(providerTabOperations.current('key:busy-call').id, 'run-in-flight');

  providerTabOperations.release('key:busy-call', 'run-in-flight');
  await waitFor(() => closed.includes('t2'));
  assert.deepEqual(closed, ['t1', 't2']);
  assert.deepEqual(providerTabOperations.snapshot(), []);
});

test('http-api: a finished query marks its tab used, so idle time starts when the query ends', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-idle-touch-'));
  const touched = [];
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async () => ({ text: 'ok', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } })
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt' }],
    idleTabIds: () => [],
    touchTab: (id) => touched.push(id),
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir: dir,
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));

  const r = await req({ port: server.address().port, token: 'secret', method: 'POST', pth: '/query', body: { prompt: 'hi' } });
  assert.equal(r.res.status, 200);
  assert.ok(touched.includes('t0'));
});

test('http-api: a query result that reports a missing prompt line keeps it on the run record', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-prompt-delivery-'));
  const promptDelivery = { checked: true, complete: false, missingLineCount: 1, firstMissingLine: '- verifiable judgment: …' };
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async () => ({ text: 'ok', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 }, promptDelivery } })
  };
  const tabs = {
    listTabs: () => [{ id: 't0', key: 'default', vendorId: 'chatgpt' }],
    idleTabIds: () => [],
    ensureTab: async () => 't0',
    createTab: async () => 't0',
    closeTab: async () => true,
    getControllerById: () => controller
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir: dir,
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServer(server));
  const port = server.address().port;

  const r = await req({ port, token: 'secret', method: 'POST', pth: '/query', body: { prompt: 'line one\nline two' } });
  assert.equal(r.res.status, 200);
  assert.deepEqual(r.data.result.meta.promptDelivery, promptDelivery);
  const got = await req({ port, token: 'secret', method: 'POST', pth: '/runs/get', body: { runId: r.data.runId } });
  assert.deepEqual((got.data.run || got.data).promptDelivery, promptDelivery);
  assert.equal((got.data.run || got.data).label, 'Response received (prompt incomplete)');
});

test('http-api: a mode recheck verifies a finished unverified run from its saved answer identity', async (t) => {
  const conversationUrl = 'https://chatgpt.com/c/recheck-conversation';
  const seedRun = async (stateDir, id, { modeIntent = 'extended-pro', modeVerification = 'unverified', preSendProviderMessageId = 'prompt-before', readFailures = null, transcript = null, savedUrl = conversationUrl } = {}) => {
    const dir = path.join(stateDir, 'artifacts', 'runs', id);
    await fs.mkdir(dir, { recursive: true });
    const responsePath = path.join(dir, 'assistant_response.md');
    const metadataPath = path.join(dir, 'metadata.json');
    await fs.writeFile(responsePath, 'APPROVE\n');
    const modeFields = {
      modeUsed: null,
      degradedFrom: null,
      responseModeEvidence: null,
      modeVerification,
      modeVerificationReason: modeVerification === 'unverified' ? readFailures?.at(-1).reason ?? 'conversation_response_not_seen' : null,
      ...(readFailures ? { modeReadFailures: readFailures } : {})
    };
    await fs.writeFile(metadataPath, `${JSON.stringify({ runId: id, conversationUrl, modeIntent, ...modeFields, responsePath }, null, 2)}\n`);
    await fs.mkdir(path.join(stateDir, 'runs'), { recursive: true });
    await fs.writeFile(path.join(stateDir, 'runs', `${id}.json`), JSON.stringify({
      id,
      kind: 'query',
      status: 'success',
      label: 'Response received (mode unverified)',
      key: 'recheck-key',
      vendorId: 'chatgpt',
      conversationUrl: savedUrl,
      modeIntent,
      startedAt: Date.now() - 2000,
      finishedAt: Date.now() - 1000,
      responseDebug: { version: 1, providerMessageId: 'answer-message', preSendProviderMessageId },
      outputManifest: { dir, responsePath, metadataPath, ...modeFields, ...(transcript ? { transcript } : {}) },
      completionReceipt: { version: 1, kind: 'assistant-response', responsePath, metadataPath, artifactIds: [], responseSha256: 'a'.repeat(64), conversationUrl, capturedAt: Date.now() - 1000 }
    }));
    return { metadataPath, runPath: path.join(stateDir, 'runs', `${id}.json`) };
  };
  const startWith = async (t, stateDir, readAnswerMode) => {
    let currentUrl = 'https://chatgpt.com/';
    const navigations = [];
    const reads = [];
    const controller = {
      runExclusive: async (fn) => await fn(),
      getUrl: async () => currentUrl,
      navigate: async (url) => { navigations.push(url); currentUrl = url; },
      ensureReady: async () => ({ ok: true }),
      readAnswerMode: async (input) => { reads.push({ ...input, servedUrl: currentUrl }); return await readAnswerMode(input); }
    };
    const tabs = {
      listTabs: () => [{ id: 't0', key: 'recheck-key', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
      ensureTab: async () => 't0',
      createTab: async () => 't0',
      updateTabMeta: () => {},
      closeTab: async () => true,
      getControllerById: () => controller
    };
    const server = await startHttpApi({
      providerTabOperations: createProviderTabOperationLeases(),
      port: 0,
      token: 'secret',
      tabs,
      defaultTabId: 't0',
      serverId: 'sid-test',
      stateDir,
      getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0, showTabsByDefault: false }),
      getStatus: async ({ tabId }) => ({ ok: true, tabId, url: currentUrl, blocked: false, promptVisible: true, kind: null, tabs: tabs.listTabs() })
    });
    t.after(() => closeServerAndRemoveState(server, stateDir));
    const port = server.address().port;
    return { navigations, reads, recheck: async (runId) => await req({ port, token: 'secret', method: 'POST', pth: '/runs/recheck-mode', body: { runId } }), get: async (runId) => await req({ port, token: 'secret', method: 'POST', pth: '/runs/get', body: { runId } }) };
  };
  const evidence = (modelSlug) => ({ responseModeEvidence: { source: 'response_metadata', conversationId: 'recheck-conversation', providerMessageId: 'answer-message', modelSlug, resolvedModelSlug: null, requestedModelSlug: null }, unverifiedReason: 'model_slug_unrecognized' });

  await t.test('a recovered answer takes precedence over the last page read', async (t) => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-recovered-mode-'));
    const transcript = { state: 'ready', providerMessageId: 'recovered-answer' };
    await seedRun(stateDir, 'recovered', { transcript, preSendProviderMessageId: 'answer-message' });
    const api = await startWith(t, stateDir, async () => {
      const observed = evidence('gpt-5-6-pro');
      observed.responseModeEvidence.providerMessageId = transcript.providerMessageId;
      return observed;
    });
    const response = await api.recheck('recovered');
    assert.equal(response.res.status, 200);
    assert.equal(response.data.modeVerification, 'observed');
    assert.deepEqual(api.reads, [{ conversationUrl, providerMessageId: 'recovered-answer', servedUrl: conversationUrl }]);
  });

  await t.test('an explicitly unidentified reply cannot reuse a stale debug turn', async (t) => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-missing-mode-'));
    await seedRun(stateDir, 'unidentified', { transcript: { state: 'pending', providerMessageId: null } });
    const api = await startWith(t, stateDir, async () => evidence('gpt-5-6-pro'));
    const response = await api.recheck('unidentified');
    assert.equal(response.res.status, 409);
    assert.equal(response.data.error, 'run_answer_identity_missing');
    assert.deepEqual(api.reads, []);
  });

  await t.test('a saved conversation at a refused address is not opened', async (t) => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-mode-recheck-'));
    await seedRun(stateDir, 'old-address', { savedUrl: 'http://chatgpt.com/c/recheck-conversation' });
    const api = await startWith(t, stateDir, async () => evidence('gpt-5-6-pro'));
    const response = await api.recheck('old-address');
    assert.deepEqual([response.res.status, response.data.error], [400, 'address_not_allowed']);
    assert.deepEqual([api.navigations, api.reads], [[], []]);
  });

  await t.test('a recheck keeps the failed reads the run recorded when it completed', async (t) => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-mode-recheck-'));
    const readFailures = [{ reason: 'page_reload_failed', detail: null }, { reason: 'conversation_body_unreadable', detail: 'No resource with given identifier found' }];
    const { metadataPath } = await seedRun(stateDir, 'run-failed-reads', { readFailures });
    const api = await startWith(t, stateDir, async () => evidence('gpt-5-6-pro'));

    const response = await api.recheck('run-failed-reads');
    assert.equal(response.res.status, 200);
    assert.equal(response.data.changed, true);
    assert.equal(response.data.modeVerification, 'observed');
    assert.equal(response.data.modeVerificationReason, null);
    assert.equal(response.data.modeRecheck.completionReason, 'conversation_body_unreadable');
    assert.equal(Object.hasOwn(response.data, 'modelUsed'), false);

    const { run } = (await api.get('run-failed-reads')).data;
    assert.equal(run.outputManifest.modeVerification, 'observed');
    assert.equal(run.outputManifest.modeUsed, 'extended-pro');
    assert.equal(run.outputManifest.modeVerificationReason, null);
    assert.deepEqual(run.outputManifest.modeReadFailures, readFailures);
    const saved = JSON.parse(await fs.readFile(metadataPath, 'utf8'));
    assert.equal(saved.modeVerification, 'observed');
    assert.deepEqual(saved.modeReadFailures, readFailures);
  });

  await t.test('a read naming Pro records the mode as observed in both files, once', async (t) => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-mode-recheck-'));
    const { metadataPath, runPath } = await seedRun(stateDir, 'run-pro');
    const api = await startWith(t, stateDir, async () => evidence('gpt-5-6-pro'));

    const response = await api.recheck('run-pro');
    assert.equal(response.res.status, 200);
    assert.equal(response.data.changed, true);
    assert.equal(response.data.modeUsed, 'extended-pro');
    assert.equal(response.data.modeVerification, 'observed');
    assert.equal(response.data.modeRecheck.completionReason, 'conversation_response_not_seen');
    assert.deepEqual(response.data.updatedPaths, [runPath, await fs.realpath(metadataPath)]);
    assert.deepEqual(api.navigations, [conversationUrl]);
    assert.deepEqual(api.reads, [{ conversationUrl, providerMessageId: 'answer-message', servedUrl: conversationUrl }]);

    const { run } = (await api.get('run-pro')).data;
    assert.equal(run.status, 'success');
    assert.equal(run.label, 'Response received');
    assert.equal(run.modeUsed, 'extended-pro');
    assert.equal(run.degradedFrom, null);
    assert.equal(run.outputManifest.modeVerification, 'observed');
    assert.equal(run.outputManifest.modeVerificationReason, null);
    assert.equal(run.outputManifest.responseModeEvidence.modelSlug, 'gpt-5-6-pro');
    assert.deepEqual(run.outputManifest.modeRecheck, response.data.modeRecheck);
    const metadata = JSON.parse(await fs.readFile(metadataPath, 'utf8'));
    assert.equal(metadata.runId, 'run-pro');
    assert.equal(metadata.modeUsed, 'extended-pro');
    assert.equal(metadata.modeVerification, 'observed');
    assert.equal(metadata.modeVerificationReason, null);
    assert.deepEqual(metadata.modeRecheck, response.data.modeRecheck);

    const again = await api.recheck('run-pro');
    assert.equal(again.data.changed, false);
    assert.equal(again.data.modeVerification, 'observed');
    assert.equal(api.reads.length, 1);
  });

  await t.test('a failed read reports its reason and changes neither file', async (t) => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-mode-recheck-'));
    const { metadataPath, runPath } = await seedRun(stateDir, 'run-unread');
    const metadataBefore = await fs.readFile(metadataPath, 'utf8');
    const recordBefore = await fs.readFile(runPath, 'utf8');
    const api = await startWith(t, stateDir, async () => ({ responseModeEvidence: null, unverifiedReason: 'answer_model_slug_missing' }));

    const response = await api.recheck('run-unread');
    assert.equal(response.res.status, 200);
    assert.equal(response.data.changed, false);
    assert.equal(response.data.reason, 'answer_model_slug_missing');
    assert.deepEqual(response.data.updatedPaths, []);
    assert.equal(await fs.readFile(metadataPath, 'utf8'), metadataBefore);
    assert.equal(await fs.readFile(runPath, 'utf8'), recordBefore);
  });

  await t.test('a read naming another mode records the downgrade without failing the run', async (t) => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-mode-recheck-'));
    await seedRun(stateDir, 'run-thinking');
    const api = await startWith(t, stateDir, async () => evidence('gpt-6-thinking'));

    const response = await api.recheck('run-thinking');
    assert.equal(response.data.modeUsed, 'thinking');
    assert.deepEqual(response.data.degradedFrom, { modeIntent: 'extended-pro' });
    const { run } = (await api.get('run-thinking')).data;
    assert.equal(run.status, 'success');
    assert.equal(run.modeUsed, 'thinking');
    assert.deepEqual(run.degradedFrom, { modeIntent: 'extended-pro' });
    assert.equal(run.label, 'Response received (mode downgraded)');
  });

  await t.test('an answer id equal to the turn before the prompt, or an unreadable metadata.json, is refused before any browser work', async (t) => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-mode-recheck-'));
    await seedRun(stateDir, 'run-stale-id', { preSendProviderMessageId: 'answer-message' });
    const { metadataPath } = await seedRun(stateDir, 'run-no-metadata');
    await fs.rm(metadataPath);
    const api = await startWith(t, stateDir, async () => evidence('gpt-5-6-pro'));

    const stale = await api.recheck('run-stale-id');
    assert.equal(stale.res.status, 409);
    assert.equal(stale.data.error, 'run_answer_identity_missing');
    const missing = await api.recheck('run-no-metadata');
    assert.equal(missing.res.status, 409);
    assert.equal(missing.data.error, 'run_metadata_unavailable');
    assert.equal(missing.data.data.reason, 'missing_artifact_file');
    assert.deepEqual(api.navigations, []);
    assert.deepEqual(api.reads, []);
  });

  await t.test('a second recheck during the first is refused busy, and both files agree afterwards', async (t) => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-mode-recheck-'));
    const { metadataPath } = await seedRun(stateDir, 'run-overlap');
    let entered;
    let release;
    const reading = new Promise((resolve) => { entered = resolve; });
    const held = new Promise((resolve) => { release = resolve; });
    t.after(() => release?.());
    const api = await startWith(t, stateDir, async () => { entered(); await held; return evidence('gpt-5-6-pro'); });

    const first = api.recheck('run-overlap');
    await reading;
    const second = await api.recheck('run-overlap');
    assert.equal(second.res.status, 409);
    assert.equal(second.data.error, 'tab_busy');
    release();
    assert.equal((await first).data.changed, true);
    assert.equal(api.reads.length, 1);
    const { run } = (await api.get('run-overlap')).data;
    assert.deepEqual(JSON.parse(await fs.readFile(metadataPath, 'utf8')).modeRecheck, run.outputManifest.modeRecheck);
  });

  await t.test('a run with no unverified mode is refused before any browser work', async (t) => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-mode-recheck-'));
    await seedRun(stateDir, 'run-no-mode', { modeVerification: null });
    const api = await startWith(t, stateDir, async () => evidence('gpt-5-6-pro'));

    const response = await api.recheck('run-no-mode');
    assert.equal(response.res.status, 409);
    assert.equal(response.data.error, 'run_mode_recheck_unsupported');
    assert.deepEqual(api.navigations, []);
    assert.deepEqual(api.reads, []);
  });

  await t.test('a recheck verifies gpt-6.3-astra-wm through its thinking_effort metadata', async (t) => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-mode-recheck-'));
    const { metadataPath } = await seedRun(stateDir, 'run-astra-wm');
    const api = await startWith(t, stateDir, async () => ({
      responseModeEvidence: {
        source: 'response_metadata',
        conversationId: 'recheck-conversation',
        providerMessageId: 'answer-message',
        modelSlug: 'gpt-6.3-astra-wm',
        resolvedModelSlug: null,
        requestedModelSlug: null,
        thinkingEffort: 'ultra'
      },
      unverifiedReason: 'model_slug_unrecognized'
    }));

    const response = await api.recheck('run-astra-wm');
    assert.equal(response.res.status, 200);
    assert.equal(response.data.changed, true);
    assert.equal(response.data.modeUsed, 'extended-pro');
    assert.equal(response.data.modeVerification, 'observed');
    assert.equal(response.data.responseModeEvidence.thinkingEffort, 'ultra');
    const saved = JSON.parse(await fs.readFile(metadataPath, 'utf8'));
    assert.equal(saved.modeUsed, 'extended-pro');
    assert.equal(saved.modeVerification, 'observed');
    assert.equal(saved.responseModeEvidence.thinkingEffort, 'ultra');
  });
});

test('http-api: a Chat surface refusal names its reason and the page it saw', async (t) => {
  const controller = {
    runExclusive: async (fn) => await fn(),
    query: async () => {
      const err = new Error('chat_surface_activation_failed');
      err.data = {
        reason: 'chat_surface_unconfirmed',
        attempts: [],
        state: { active: false, action: 'none', reason: 'chat_surface_unconfirmed', mode: null, composerLabel: 'New chat in Agentify' },
        hint: 'Agentify sends only on a ChatGPT surface (Chat or unified Work under ChatGPT mode, not Codex or legacy Composer-mode Work). Use a ChatGPT conversation or start a new one.'
      };
      throw err;
    },
    getUrl: async () => 'https://chatgpt.com/'
  };
  const port = await startProjectQueryHttp(t, controller);

  const failed = await req({ port, token: 'secret', method: 'POST', pth: '/query', body: { prompt: 'probe', source: 'mcp', modeIntent: 'none' } });
  assert.equal(failed.res.status, 409);
  assert.equal(failed.data.error, 'chat_surface_activation_failed');
  const runId = (await req({ port, token: 'secret', method: 'POST', pth: '/runs/list', body: {} })).data.runs[0].id;
  const run = (await req({ port, token: 'secret', method: 'POST', pth: '/runs/get', body: { runId } })).data.run;
  assert.equal(run.label, 'Chat mode required');
  assert.equal(run.detail, 'Agentify sends only on a ChatGPT surface (Chat or unified Work under ChatGPT mode, not Codex or legacy Composer-mode Work). Use a ChatGPT conversation or start a new one. (chat_surface_unconfirmed; composer=New chat in Agentify)');
});

// A real TabManager over stub windows, wired to the server as main.mjs wires
// them. Closing a stub window runs the onClosed callback a provider window
// runs when it closes on its own.
async function startServerOverTabManager(t, { query }) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-tab-close-'));
  const windows = new Map();
  let server = null;
  const manager = new TabManager({
    browserBackend: {
      async createSession({ tabId, onClosed }) {
        const session = {
          page: {},
          presenter: {},
          isClosed: () => false,
          close: async () => onClosed()
        };
        windows.set(tabId, session);
        return session;
      }
    },
    createController: async ({ tabId }) => ({
      runExclusive: async (fn) => await fn(),
      query: async (args) => await query({ tabId, ...args })
    }),
    onClosed: (tabId) => server.forgetTab(tabId)
  });
  const defaultTabId = await manager.createTab({ key: 'default', protectedTab: true });
  server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs: manager,
    defaultTabId,
    serverId: 'sid-test',
    stateDir,
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0 }),
    getStatus: async ({ tabId }) => ({ ok: true, tabId, tabs: manager.listTabs() })
  });
  t.after(() => closeServerAndRemoveState(server, stateDir));
  const port = server.address().port;
  const status = async () => (await req({ port, token: 'secret', method: 'GET', pth: '/status' })).data;
  return { manager, windows, defaultTabId, server, port, status };
}

const answered = (text) => ({ text, codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } });

test('http-api: a tab\'s outcome leaves /status when the tab closes, by request or by its own window', async (t) => {
  let answers = 0;
  const { windows, defaultTabId, server, port, status } = await startServerOverTabManager(t, {
    query: async () => answered(`answer ${++answers}`)
  });
  const query = async (body) => {
    const response = await req({ port, token: 'secret', method: 'POST', pth: '/query', body });
    assert.equal(response.res.status, 200);
    return response.data;
  };
  const outcomeTabIds = async () => (await status()).runtime.lastOutcomes.map((item) => item.tabId).sort();

  await query({ prompt: 'first on the default tab' });
  const closedByRequest = (await query({ prompt: 'on a keyed tab', key: 'closed-by-request' })).tabId;
  const closedByWindow = (await query({ prompt: 'on another keyed tab', key: 'closed-by-window' })).tabId;
  await query({ prompt: 'second on the default tab' });
  const before = await status();
  assert.equal(before.maxTabs, 12);
  assert.deepEqual(before.runtime.lastOutcomes.map((item) => item.tabId).sort(), [closedByRequest, closedByWindow, defaultTabId].sort());
  assert.equal(before.runtime.lastOutcomes.find((item) => item.tabId === defaultTabId).detail, 'answer 4');

  const closed = await req({ port, token: 'secret', method: 'POST', pth: '/tabs/close', body: { tabId: closedByRequest } });
  assert.equal(closed.res.status, 200);
  assert.deepEqual(await outcomeTabIds(), [closedByWindow, defaultTabId].sort());

  await windows.get(closedByWindow).close();
  assert.deepEqual(await outcomeTabIds(), [defaultTabId]);
  // Each closed tab's query time went with its outcome: nothing is left to forget.
  assert.equal(server.forgetTab(closedByRequest), false);
  assert.equal(server.forgetTab(closedByWindow), false);
});

test('http-api: a query that finishes after its tab closed leaves no outcome', async (t) => {
  let started;
  const queryStarted = new Promise((resolve) => { started = resolve; });
  let release;
  const answerReleased = new Promise((resolve) => { release = resolve; });
  const { manager, windows, server, port, status } = await startServerOverTabManager(t, {
    query: async () => {
      started();
      await answerReleased;
      return answered('late answer');
    }
  });
  t.after(() => release());

  const pending = req({ port, token: 'secret', method: 'POST', pth: '/query', body: { prompt: 'slow answer', key: 'closes-mid-run' } });
  await queryStarted;
  const tabId = manager.listTabs().find((row) => row.key === 'closes-mid-run').id;
  await windows.get(tabId).close();
  release();
  const response = await pending;
  assert.equal(response.res.status, 200);
  assert.equal(response.data.tabId, tabId);

  assert.deepEqual((await status()).runtime.lastOutcomes, []);
  assert.equal(server.forgetTab(tabId), false);
});

// A controller whose query throws `code`, stamped the way the real
// controller stamps an error leaving one of its steps.
function failingQueryController(code, stamp = null) {
  return {
    query: async () => {
      const error = new Error(code);
      if (stamp) Object.assign(error, stamp);
      throw error;
    },
    getUrl: async () => 'https://chatgpt.com/'
  };
}

async function failedSyncRun(t, controller, body = {}) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-run-failure-'));
  const api = await startWaitKindsServer({ stateDir, controller });
  t.after(() => closeAndRemove(api, stateDir));
  const response = await req({ port: api.port, token: 'secret', method: 'POST', pth: '/query', body: { key: 'wait-kinds', prompt: 'probe', ...body } });
  const runs = (await req({ port: api.port, token: 'secret', method: 'POST', pth: '/runs/list', body: {} })).data.runs;
  assert.equal(runs.length, 1);
  const status = (await req({ port: api.port, token: 'secret', method: 'GET', pth: '/status' })).data;
  const usage = (await req({ port: api.port, token: 'secret', method: 'GET', pth: '/usage' })).data;
  const saved = JSON.parse(await fs.readFile(path.join(stateDir, 'runs', `${runs[0].id}.json`), 'utf8'));
  return { response, run: runs[0], saved, outcome: status.runtime.lastOutcomes[0], usage };
}

test('http-api: staging failure after possible input reports the same uncertainty as the saved run', async (t) => {
  const controller = failingQueryController('prompt_staging_failed', {
    failureStep: 'send', failureSubmission: 'unknown',
    data: { firstDifference: { at: 2, line: 1, expected: 'probe' } }
  });
  const { response, saved } = await failedSyncRun(t, controller);
  assert.equal(response.res.status, 409);
  assert.equal(response.data.failure.submission, 'unknown');
  assert.equal(response.data.detail, saved.detail);
  assert.doesNotMatch(response.data.detail, /No prompt was sent/);
  assert.match(response.data.detail, /on line 1/);
});

test('http-api: a run that ends on a stamped error records its failure, and its label and detail claim nothing was sent only with not-submitted', async (t) => {
  const cases = [
    {
      name: 'a failure before any send gesture records not-submitted',
      error: ['mode_intent_activation_failed', { failureStep: 'mode', failureSubmission: 'not-submitted' }],
      status: 'error',
      failure: { step: 'mode', code: 'mode_intent_activation_failed', submission: 'not-submitted' },
      label: 'ChatGPT mode unavailable'
    },
    {
      name: 'controller send_not_triggered after a gesture records unknown',
      error: ['send_not_triggered', { failureStep: 'send', failureSubmission: 'unknown' }],
      status: 'error',
      failure: { step: 'send', code: 'send_not_triggered', submission: 'unknown' },
      label: 'Send not confirmed',
      detail: /may have reached the provider/
    },
    {
      // The one-shot engine raises it when it clicked nothing.
      name: 'send_not_triggered with nothing clicked records not-submitted',
      error: ['send_not_triggered'],
      status: 'error',
      failure: { step: 'send', code: 'send_not_triggered', submission: 'not-submitted' },
      label: 'Prompt not sent',
      detail: /No prompt was sent\./
    },
    {
      name: 'a composer failure after Shift+Return keeps no claim that nothing was sent',
      error: ['prompt_focus_failed', { failureStep: 'send', failureSubmission: 'unknown' }],
      status: 'error',
      failure: { step: 'send', code: 'prompt_focus_failed', submission: 'unknown' },
      label: 'Send not confirmed'
    },
    {
      name: 'a stop between the send gesture and its acknowledgement keeps unknown',
      error: ['query_aborted', { failureStep: 'send', failureSubmission: 'unknown' }],
      status: 'stopped',
      failure: { step: 'send', code: 'query_aborted', submission: 'unknown' },
      label: 'Stopped'
    },
    {
      name: 'an unregistered code keeps the code and is counted apart',
      error: ['brand_new_failure', { failureStep: 'wait', failureSubmission: 'submitted' }],
      status: 'error',
      failure: { step: 'wait', code: 'unregistered_failure', submission: 'submitted', detail: 'brand_new_failure' },
      label: 'Run failed',
      detail: /^brand_new_failure$/,
      runFailures: { explained: 0, unregistered: 1, notRecorded: 0 }
    }
  ];
  for (const item of cases) {
    await t.test(item.name, async (t) => {
      const { run, saved, outcome, usage } = await failedSyncRun(t, failingQueryController(...item.error));
      assert.equal(run.status, item.status);
      assert.deepEqual(run.failure, item.failure);
      assert.deepEqual(saved.failure, item.failure);
      assert.deepEqual(outcome.failure, item.failure);
      assert.equal(run.label, item.label);
      assert.equal(outcome.label, item.label);
      if (item.detail) assert.match(run.detail, item.detail);
      if (item.failure.submission !== 'not-submitted') assert.doesNotMatch(run.detail, /No prompt was sent|Nothing was sent/);
      assert.deepEqual(usage.runFailures, item.runFailures || { explained: 1, unregistered: 0, notRecorded: 0 });
    });
  }
});

test('http-api: a mode downgrade found at finalize records submitted', async (t) => {
  const controller = {
    query: async () => ({
      text: 'The completed answer.',
      meta: {
        providerMessageId: 'downgraded-answer',
        conversationUrl: 'https://chatgpt.com/c/mode-downgraded',
        responseModeEvidence: { source: 'response_metadata', conversationId: 'mode-downgraded', providerMessageId: 'downgraded-answer', modelSlug: 'gpt-6-thinking', requestedModelSlug: 'gpt-5-6-pro' },
        completionEvidence: { version: 1, source: 'assistant-node', observedAt: Date.now() }
      }
    }),
    getUrl: async () => 'https://chatgpt.com/c/mode-downgraded'
  };
  const { response, run } = await failedSyncRun(t, controller, { modeIntent: 'extended-pro' });
  assert.equal(response.res.status, 409);
  assert.equal(response.data.data?.reason, 'mode_intent_downgrade_detected');
  assert.equal(run.label, 'ChatGPT mode downgraded');
  assert.deepEqual(run.failure, { step: 'finalize', code: 'mode_intent_activation_failed', submission: 'submitted' });
});

// Stops a test server, waits for the tool-usage write its close starts, then
// removes its state directory. Hooks run in the order they were added, and a
// directory removed before that write would be made again by it.
async function closeAndRemove(api, stateDir) {
  await api.close();
  await api.server.flushToolUsage();
  await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// A fake producer for every entry point that can send. Each method saves what
// `save` says through the callback it was given, then fails with `code`
// unstamped, so the run's submission can come only from its record.
function recordingController({ save = [], code = 'timeout_waiting_for_response' } = {}) {
  const calls = [];
  const produce = (method) => async ({ recordSubmission }) => {
    calls.push(method);
    const states = typeof save === 'function' ? save(calls.length) : save;
    for (const state of states) await recordSubmission(state);
    throw new Error(code);
  };
  return {
    calls,
    runExclusive: async (fn) => await fn(),
    ensureReady: async () => ({ ok: true }),
    query: produce('query'),
    research: produce('research'),
    send: produce('send'),
    getUrl: async () => 'https://chatgpt.com/'
  };
}

async function savedRun(stateDir, runId) {
  return JSON.parse(await fs.readFile(path.join(stateDir, 'runs', `${runId}.json`), 'utf8'));
}

test('http-api: query, research, send and retry each save their submission evidence in their own run record', { timeout: 20_000 }, async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-submission-producers-'));
  // Every call saves unknown, then submitted, except the retry (the fourth
  // call), which fails before any gesture.
  const controller = recordingController({ save: (call) => (call === 4 ? [] : ['unknown', 'submitted']) });
  const api = await startWaitKindsServer({ stateDir, controller });
  t.after(() => closeAndRemove(api, stateDir));
  const call = (pth, body) => req({ port: api.port, token: 'secret', method: 'POST', pth, body });
  const queried = await call('/query', { key: 'wait-kinds', prompt: 'probe' });
  // A research run runs detached; it finishes before the tab takes the next.
  const researched = await call('/research', { key: 'wait-kinds', prompt: 'Investigate this.' });
  const researchRunId = researched.data.runId;
  await waitFor(async () => (await api.runOf(researchRunId))?.finishedAt);
  const sent = await call('/send', { key: 'wait-kinds', text: 'probe' });
  const retried = await call('/runs/retry', { runId: queried.data.runId });
  assert.deepEqual(controller.calls, ['query', 'research', 'send', 'query']);
  assert.deepEqual([queried.res.status, sent.res.status, retried.res.status], [408, 408, 408]);
  const failure = { step: 'wait', code: 'timeout_waiting_for_response', submission: 'submitted' };
  for (const runId of [queried.data.runId, researchRunId, sent.data.runId]) {
    const saved = await savedRun(stateDir, runId);
    assert.equal(saved.submission, 'submitted', saved.kind);
    assert.deepEqual(saved.failure, failure, saved.kind);
  }
  assert.deepEqual(queried.data.failure, failure);
  // The retry is a new run: it starts at not-submitted, not at the original's
  // evidence.
  const retry = await savedRun(stateDir, retried.data.runId);
  assert.equal(retry.retryOf, queried.data.runId);
  assert.equal(retry.submission, 'not-submitted');
  assert.deepEqual(retry.failure, { ...failure, submission: 'not-submitted' });
});

test('http-api: controller send_not_triggered after a gesture records unknown from the saved record alone', async (t) => {
  const { response, run, saved } = await failedSyncRun(t, recordingController({ save: ['unknown'], code: 'send_not_triggered' }));
  assert.equal(saved.submission, 'unknown');
  assert.deepEqual(run.failure, { step: 'send', code: 'send_not_triggered', submission: 'unknown' });
  assert.deepEqual(response.data.failure, run.failure);
  assert.equal(run.label, 'Send not confirmed');
  assert.match(run.detail, /may have reached the provider/);
});

test('http-api: a failure before any send gesture records not-submitted in the run record', async (t) => {
  const { run, saved } = await failedSyncRun(t, recordingController({ save: [], code: 'mode_intent_activation_failed' }));
  assert.equal(saved.submission, 'not-submitted');
  assert.deepEqual(run.failure, { step: 'mode', code: 'mode_intent_activation_failed', submission: 'not-submitted' });
});

test('http-api: the pre-gesture write fails, so no gesture is issued', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-submission-refused-'));
  const writeFile = fs.writeFile;
  let refuse = false;
  t.mock.method(fs, 'writeFile', async (file, ...args) => {
    if (refuse && typeof file === 'string' && file.startsWith(path.join(stateDir, 'runs', '.'))) throw new Error('run record write refused by the test');
    return await writeFile(file, ...args);
  });
  let gestures = 0;
  // A producer's send step, as the controller and the engine run it.
  const controller = {
    query: async ({ recordSubmission }) => {
      const attempt = freshRunAttempt('send', recordSubmission);
      refuse = true;
      try {
        await recordSendGesture(attempt);
        gestures += 1;
      } finally {
        refuse = false;
      }
    },
    getUrl: async () => 'https://chatgpt.com/'
  };
  const api = await startWaitKindsServer({ stateDir, controller });
  t.after(() => closeAndRemove(api, stateDir));
  const response = await req({ port: api.port, token: 'secret', method: 'POST', pth: '/query', body: { key: 'wait-kinds', prompt: 'probe' } });
  assert.equal(gestures, 0);
  assert.equal(response.data.error, 'submission_not_recorded');
  assert.equal((await savedRun(stateDir, response.data.runId)).failure.code, 'submission_not_recorded');
});

// A run cut off by a restart: the first app's producer saves `save`, then
// never returns, and a second app starts on a copy of the state directory
// taken at that moment, as a crash would leave it.
async function runAfterRestart(t, save) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-restart-before-'));
  const restartedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-restart-after-'));
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let cut;
  const reachedCut = new Promise((resolve) => { cut = resolve; });
  const controller = {
    query: async ({ recordSubmission }) => {
      for (const state of save) await recordSubmission(state);
      cut();
      await gate;
      throw new Error('cut_off_by_test');
    },
    getUrl: async () => 'https://chatgpt.com/'
  };
  const first = await startWaitKindsServer({ stateDir, controller });
  const runId = await first.submit();
  let second = null;
  // The first app's run then fails and writes its final record; that write
  // lands before its directory is removed. One hook closes both servers, for the
  // reason given at closeServer.
  t.after(async () => {
    release();
    try {
      await waitFor(async () => (await first.runOf(runId))?.finishedAt);
    } finally {
      await Promise.all([closeAndRemove(first, stateDir), second && closeAndRemove(second, restartedDir)]);
    }
  });
  await reachedCut;
  await fs.cp(path.join(stateDir, 'runs'), path.join(restartedDir, 'runs'), { recursive: true });
  second = await startWaitKindsServer({ stateDir: restartedDir, controller: { getUrl: async () => 'https://chatgpt.com/' } });
  return { run: await second.runOf(runId), saved: await savedRun(restartedDir, runId) };
}

test('http-api: a run cut off by a restart recovers the submission its record saved', { timeout: 10_000 }, async (t) => {
  for (const [name, save, submission] of [
    ['a run cut off before any send gesture recovers not-submitted', [], 'not-submitted'],
    ['a restart after the pre-gesture write recovers unknown', ['unknown'], 'unknown'],
    ['an acknowledged send recovers submitted after a restart', ['unknown', 'submitted'], 'submitted']
  ]) {
    await t.test(name, async (t) => {
      const { run, saved } = await runAfterRestart(t, save);
      assert.equal(run.status, 'interrupted');
      assert.equal(run.failure.code, 'interrupted_by_restart');
      assert.equal(run.failure.submission, submission);
      assert.deepEqual(saved.failure, run.failure);
    });
  }
});

test('http-api: conversation-artifacts/download rolls back fresh downloads and restores prior index entries on registerArtifact failure', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-art-rollback-'));
  let server = null;
  t.after(() => closeServerAndRemoveState(server, stateDir));

  const convId = '6941a0b1-aaaa-4222-8333-444455556666';
  const convUrl = `https://chatgpt.com/c/${convId}`;
  const identity = identityFromOwnedLocation('profile-main', locationFromConversationUrl(convUrl));
  const localArtifactIndex = createLocalArtifactIndex({ stateDir });

  const makeDesc = (name, assetId, occurrence) => createTurnFileDescriptor({
    identity,
    turnId: 'provider:msg-a1',
    ownership: 'assistant-artifact',
    kind: 'file',
    name,
    mime: 'text/plain',
    bytes: 12,
    providerAssetId: assetId,
    occurrenceWithinMessage: occurrence,
    provenance: 'backend',
    downloadStatus: 'downloadable'
  });

  const freshDesc = makeDesc('fresh.txt', 'file_fresh_1', 0);
  const redownloadDesc = makeDesc('report.txt', 'file_redownload_1', 1);

  let downloadSeq = 0;
  const writtenPaths = [];
  const controller = {
    runExclusive: async (fn) => await fn(),
    prepareChatEntry: async () => ({ url: convUrl }),
    getUrl: async () => convUrl,
    downloadConversationArtifacts: async ({ artifactKeys, outDir }) => {
      const outcomes = [];
      for (const artifactKey of artifactKeys) {
        downloadSeq += 1;
        const desc = artifactKey === freshDesc.fileKey ? freshDesc : redownloadDesc;
        const filePath = path.join(outDir, `dl-${downloadSeq}-${desc.name}`);
        await fs.writeFile(filePath, `payload-${downloadSeq}`, 'utf8');
        writtenPaths.push(filePath);
        outcomes.push({
          status: 'downloaded',
          artifactKey,
          filePath,
          originalName: desc.name,
          mime: desc.mime,
          bytes: Buffer.byteLength(`payload-${downloadSeq}`),
          sha256: crypto.createHash('sha256').update(`payload-${downloadSeq}`).digest('hex'),
          provenance: {
            schemaVersion: 2,
            artifactKey,
            conversationUrl: convUrl,
            provider: identity.provider,
            profileScopeId: identity.profileScopeId,
            providerConversationId: identity.providerConversationId,
            turnId: 'provider:msg-a1',
            providerMessageId: 'msg-a1',
            providerTurnIndex: 1,
            ownership: desc.ownership,
            occurrenceWithinMessage: desc.occurrenceWithinMessage,
            assetFingerprint: desc.assetFingerprint,
            name: desc.name,
            kind: desc.kind
          }
        });
      }
      return outcomes;
    }
  };

  const tabRows = [{ id: 't-art', key: 'art-key', vendorId: 'chatgpt', vendorName: 'ChatGPT' }];
  const tabs = {
    listTabs: () => tabRows,
    ensureTab: async () => 't-art',
    createTab: async () => 't-art',
    closeTab: async () => true,
    getControllerById: () => controller
  };

  server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs,
    defaultTabId: 't-art',
    vendors: [{ id: 'chatgpt', name: 'ChatGPT', url: 'https://chatgpt.com/' }],
    serverId: 'sid-art-rollback',
    stateDir,
    localArtifactIndex,
    getStatus: async () => ({ ok: true })
  });
  const port = server.address().port;

  // 1. Seed a valid initial download for redownloadDesc.
  const seeded = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/conversation-artifacts/download',
    body: { key: 'art-key', chatUrl: convUrl, artifactKeys: [redownloadDesc.fileKey] }
  });
  assert.equal(seeded.res.status, 200, JSON.stringify(seeded.data));
  assert.equal(seeded.data.savedCount, 1);
  const priorIndexed = await localArtifactIndex.lookupByFileKey(redownloadDesc.fileKey);
  assert.ok(priorIndexed);
  const priorPath = priorIndexed.path;
  await assert.doesNotReject(() => fs.access(priorPath));

  // 2. Inject registerArtifact failure (artifacts/index.jsonl append fails) for BOTH a fresh key and a re-download key.
  const origAppendFile = fs.appendFile;
  const artifactsIndexFile = path.join(stateDir, 'artifacts', 'index.jsonl');
  t.mock.method(fs, 'appendFile', async (filePath, ...rest) => {
    if (filePath === artifactsIndexFile) {
      throw new Error('simulated_artifact_store_failure');
    }
    return await origAppendFile(filePath, ...rest);
  });

  const failedBatch = await req({
    port,
    token: 'secret',
    method: 'POST',
    pth: '/conversation-artifacts/download',
    body: {
      key: 'art-key',
      chatUrl: convUrl,
      artifactKeys: [freshDesc.fileKey, redownloadDesc.fileKey]
    }
  });
  assert.equal(failedBatch.res.status, 200, JSON.stringify(failedBatch.data));
  assert.equal(failedBatch.data.savedCount, 0);
  assert.deepEqual(
    failedBatch.data.outcomes.map((o) => [o.artifactKey, o.status]),
    [
      [freshDesc.fileKey, 'download_failed'],
      [redownloadDesc.fileKey, 'download_failed']
    ]
  );

  // Fresh key was removed from localArtifactIndex and its newly downloaded file was unlinked.
  assert.equal(await localArtifactIndex.lookupByFileKey(freshDesc.fileKey), null);
  await assert.rejects(() => fs.access(writtenPaths[1]), /ENOENT/);

  // Re-download key restored its prior valid localArtifactIndex entry and kept the prior file on disk while unlinking the failed new file.
  const restored = await localArtifactIndex.lookupByFileKey(redownloadDesc.fileKey);
  assert.deepEqual(restored, priorIndexed);
  await assert.doesNotReject(() => fs.access(priorPath));
  await assert.rejects(() => fs.access(writtenPaths[2]), /ENOENT/);
});

test('http-api: a folder in context paths is refused before a tab opens or a run is recorded', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-folder-'));
  const folder = path.join(stateDir, 'project');
  await fs.mkdir(folder);
  await fs.writeFile(path.join(folder, '.env'), 'fixture\n');
  const touched = [];
  const touch = (name) => async () => { touched.push(name); throw new Error(`unexpected_${name}`); };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs: {
      listTabs: () => [],
      ensureTab: touch('ensureTab'),
      createTab: touch('createTab'),
      closeTab: async () => true,
      getControllerById: () => { touched.push('controller'); return null; }
    },
    defaultTabId: 't0',
    serverId: 'sid-test',
    stateDir,
    getStatus: async () => ({ ok: true })
  });
  t.after(() => closeServerAndRemoveState(server, stateDir));
  const port = server.address().port;
  const post = (pth, body) => req({ port, token: 'secret', method: 'POST', pth, body });
  // Saving does not look at the paths, so a bundle can name a folder.
  assert.equal((await post('/bundles/save', { name: 'old', contextPaths: [folder] })).res.status, 200);

  for (const [pth, extra] of [
    ['/query', { contextPaths: [folder] }],
    ['/query', { contextPaths: [folder], fireAndForget: true, key: 'folder' }],
    ['/query', { bundleName: 'old' }],
    ['/query', { contextPaths: [` ${folder} `] }],
    ['/research', { contextPaths: [` ${folder}`] }],
    ['/research', { contextPaths: [folder] }],
    ['/research', { bundleName: 'old' }]
  ]) {
    const refused = await post(pth, { prompt: 'Summarize.', ...extra });
    assert.equal(refused.res.status, 400, pth);
    assert.equal(refused.data.error, 'context_path_is_folder', pth);
    assert.equal(refused.data.data.path, folder);
    assert.match(refused.data.data.detail, /Name the files/);
    assert.equal(/Saved bundle "old"/.test(refused.data.data.detail), extra.bundleName === 'old', pth);
    // An MCP server that started before folders were refused shows only this.
    assert.equal(refused.data.message, `context_path_is_folder ${folder}: ${refused.data.data.detail}`, pth);
  }
  assert.deepEqual(touched, []);
  assert.deepEqual((await post('/runs/list', { includeArchived: true })).data.runs, []);
});

test('http-api: retrying a run that packed a folder sends the saved prompt and files unchanged', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-folder-retry-'));
  const folder = path.join(stateDir, 'project');
  const picture = path.join(folder, 'map.png');
  await fs.mkdir(folder);
  await fs.writeFile(picture, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]));
  const prompt = '## Packed File Contents\n### File: project/a.js\n\nSummarize.';
  const chatUrl = 'https://chatgpt.com/c/folder-chat';
  const store = createRunStore(stateDir);
  await store.create({
    id: 'folder-run', kind: 'query', status: 'running', key: 'wait-kinds', vendorId: 'chatgpt',
    destination: { kind: 'conversation', url: chatUrl },
    logicalRequest: { prompt: 'Summarize.', contextPaths: [folder] },
    materializedReplay: { kind: 'query', prompt, attachments: [picture], timeoutMs: 60_000 }
  });
  await store.finalize('folder-run', { status: 'error', failure: { step: 'send', code: 'send_not_triggered', submission: 'not-submitted' } });
  const sent = [];
  const api = await startWaitKindsServer({ stateDir, controller: {
    getUrl: async () => chatUrl,
    query: async (args) => {
      sent.push(args);
      return { text: 'ok', meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
    }
  } });
  t.after(() => closeServerAndRemoveState(api.server, stateDir));

  const retried = await req({ port: api.port, token: 'secret', method: 'POST', pth: '/runs/retry', body: { runId: 'folder-run' } });
  assert.equal(retried.res.status, 200);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].prompt, prompt);
  assert.deepEqual(sent[0].attachments, [picture]);
});
