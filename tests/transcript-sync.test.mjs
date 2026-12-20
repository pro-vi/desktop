import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createTurnFileDescriptor } from '../conversation-artifact-contract.mjs';
import { identityFromOwnedLocation } from '../conversation-identity.mjs';
import { locationFromConversationUrl } from '../providers/chatgpt/location.mjs';
import { locationFromConversationUrl as providerLocationFromUrl } from '../provider-location.mjs';
import { createPrivateLibraryBlobStore } from '../library-blob-store.mjs';
import { createLocalArtifactIndex } from '../local-artifact-index.mjs';
import { createTailCaptureCache } from '../tail-capture-cache.mjs';
import {
  createProviderTranscriptCapturePort,
  createTranscriptSyncService
} from '../transcript-sync.mjs';
import { createTranscriptStore } from '../transcript-store.mjs';
import { createProviderTabOperationLeases } from '../provider-tab-operation-leases.mjs';

async function tempState(t, name) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), `agentify-sync-${name}-`));
  t.after(async () => await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return stateDir;
}

function clockAt(second = 0) {
  let tick = second;
  return () => new Date(Date.UTC(2026, 6, 30, 14, 0, tick++)).toISOString();
}

function ids(prefix) {
  let next = 0;
  return () => `${prefix}-${++next}`;
}

function completeCapture({
  thread = 'sync-thread',
  capturedAt = '2026-07-30T14:00:10.000Z',
  firstText = 'Sync fixture prompt'
} = {}) {
  const rawTurns = [
    { ordinal: 0, providerMessageId: `${thread}-message-1`, role: 'user', text: firstText },
    { ordinal: 1, providerMessageId: `${thread}-message-2`, role: 'assistant', text: 'Sync fixture reply' }
  ];
  return {
    status: 'complete',
    conversationUrl: `https://chatgpt.com/c/${thread}`,
    capturedAt,
    rawTurns,
    evidence: {
      topBoundary: true,
      bottomBoundary: true,
      orderedWindowStitching: true,
      scrollPasses: 3,
      windowCount: 2,
      messageCount: rawTurns.length,
      providerIdCount: rawTurns.length,
      byteCount: rawTurns.reduce((total, turn) =>
        total + Buffer.byteLength(turn.role) + Buffer.byteLength(turn.text) + Buffer.byteLength(turn.providerMessageId), 0)
    }
  };
}

function partialCapture(reason = 'conversation_top_not_reached') {
  const complete = completeCapture();
  return {
    ...complete,
    status: 'partial',
    reason,
    evidence: { ...complete.evidence, topBoundary: false }
  };
}

function trackInput({ thread = 'sync-thread', key = 'sync-key', scope = 'personal' } = {}) {
  const location = locationFromConversationUrl(`https://chatgpt.com/c/${thread}`);
  return {
    label: 'Sync fixture',
    tags: ['fixture'],
    key,
    identity: identityFromOwnedLocation(scope, location),
    location
  };
}

function capturePort(handler) {
  return { captureOwnedSource: handler };
}

async function realParts(t, name, handler, { onChanged = null } = {}) {
  const stateDir = await tempState(t, name);
  const blobs = createPrivateLibraryBlobStore({ stateDir });
  const store = createTranscriptStore({ stateDir, blobs, clock: clockAt(), randomId: ids(name) });
  const service = createTranscriptSyncService({
    store,
    blobs,
    capture: capturePort(handler),
    providerTabOperations: createProviderTabOperationLeases(),
    ...(onChanged ? { onChanged } : {})
  });
  return { stateDir, blobs, store, service };
}

test('transcript factories require a shared provider tab operation authority', async (t) => {
  const tabs = {
    ensureTab: async () => 'tab-1',
    getControllerById: () => null
  };
  assert.throws(
    () => createProviderTranscriptCapturePort({ tabs }),
    (error) => (
      error?.code === 'transcript_tab_operations_required' &&
      error?.message === 'transcript_tab_operations_required'
    )
  );

  const stateDir = await tempState(t, 'required-tab-operations');
  const blobs = createPrivateLibraryBlobStore({ stateDir });
  const store = createTranscriptStore({ stateDir, blobs });
  assert.throws(
    () => createTranscriptSyncService({
      store,
      blobs,
      capture: capturePort(async () => completeCapture())
    }),
    (error) => (
      error?.code === 'transcript_tab_operations_required' &&
      error?.message === 'transcript_tab_operations_required'
    )
  );
});

test('transcript capture port: recreation, navigation, and capture share one exclusive section', async () => {
  const events = [];
  const capture = completeCapture();
  const controller = {
    async runExclusive(operation) {
      events.push('exclusive:start');
      const result = await operation();
      events.push('exclusive:end');
      return result;
    },
    async prepareChatEntry(input) {
      events.push(['prepare', input]);
    },
    async captureConversation(input) {
      events.push(['capture', input]);
      return capture;
    }
  };
  const tabs = {
    async ensureTab(input) {
      events.push(['ensure', input]);
      return 'tab-1';
    },
    getControllerById(id) {
      events.push(['controller', id]);
      return controller;
    }
  };
  const port = createProviderTranscriptCapturePort({
    tabs,
    providerTabOperations: createProviderTabOperationLeases(),
    maxCaptureBytes: 123_456,
    navigationTimeoutMs: 12_000
  });
  const input = trackInput();
  const source = {
    ...input,
    target: { kind: 'owned-conversation', location: input.location }
  };

  assert.deepEqual(await port.captureOwnedSource(source), capture);
  assert.deepEqual(events.map((event) => Array.isArray(event) ? event[0] : event), [
    'ensure', 'controller', 'exclusive:start', 'prepare', 'capture', 'exclusive:end'
  ]);
  assert.deepEqual(events[0][1], {
    key: 'sync-key',
    name: 'Sync fixture',
    url: 'https://chatgpt.com/c/sync-thread',
    vendorId: 'chatgpt',
    vendorName: 'ChatGPT',
    show: false,
    projectUrl: null
  });
  assert.deepEqual(events[3][1], {
    chatUrl: 'https://chatgpt.com/c/sync-thread',
    timeoutMs: 12_000
  });
  assert.deepEqual(events[4][1], {
    mode: 'full',
    v2: true,
    preferBackend: true,
    identity: input.identity,
    maxCaptureBytes: 123_456
  });
});

test('failed presentation stops a visible transcript read before capture and releases the tab', async () => {
  const input = trackInput();
  let failure = 'refused';
  let captures = 0;
  const controller = {
    runExclusive: async fn => fn(),
    getUrl: async () => 'https://chatgpt.com/c/sync-thread',
    captureConversation: async () => { captures++; return completeCapture(); }
  };
  const tabs = {
    ensureTab: async () => 'owned',
    getControllerById: () => controller,
    getWindowById: () => ({
      isMinimized: () => true,
      restore: async () => {
        if (failure === 'throw') throw new Error('internal presenter details');
        return !failure;
      }
    })
  };
  const port = createProviderTranscriptCapturePort({ tabs, providerTabOperations: createProviderTabOperationLeases() });
  for (failure of ['refused', 'throw']) {
    await assert.rejects(port.captureFull({ ...input, show: true }), e => e.code === 'transcript_tab_show_failed');
    assert.equal(captures, 0);
  }
  failure = null;
  await port.captureFull({ ...input, show: true });
  assert.equal(captures, 1);
});

test('visible reads show only the verified conversation inside its reservation', async () => {
  const input = trackInput();
  const events = [];
  let url = 'https://chatgpt.com/c/sync-thread';
  const controller = {
    runExclusive: async fn => {
      events.push('start');
      try { return await fn(); } finally { events.push('end'); }
    },
    prepareChatEntry: async () => { events.push('prepare'); },
    getUrl: async () => { events.push('url'); return url; },
    captureConversation: async () => { events.push('capture'); return completeCapture(); }
  };
  const tabs = {
    ensureTab: async options => {
      assert.equal(options.show, false);
      return 'owned';
    },
    getControllerById: () => controller,
    getWindowById: id => {
      assert.equal(id, 'owned');
      return { show: async () => { await Promise.resolve(); events.push('show'); } };
    }
  };
  const port = createProviderTranscriptCapturePort({ tabs, providerTabOperations: createProviderTabOperationLeases() });
  await port.captureFull(input);
  assert.deepEqual(events.splice(0), ['start', 'prepare', 'capture', 'end']);
  await port.captureFull({ ...input, show: true });
  assert.deepEqual(events.splice(0), ['start', 'prepare', 'url', 'show', 'capture', 'end']);
  for (url of ['https://chatgpt.com/c/elsewhere', '']) {
    await assert.rejects(port.captureFull({ ...input, show: true }), /conversation_scope_mismatch/);
    assert.deepEqual(events.splice(0), ['start', 'prepare', 'url', 'end']);
  }
});

test('transcript capture port: shared tab ownership rejects capture before navigation', async () => {
  const providerTabOperations = createProviderTabOperationLeases();
  providerTabOperations.reserve('tab:tab-1', {
    id: 'query-1',
    kind: 'query',
    tabId: 'tab-1',
    phase: 'preparing_context'
  });
  let ensureCalls = 0;
  const tabs = {
    listTabs: () => [{ id: 'tab-1', key: 'sync-key', vendorId: 'chatgpt' }],
    async ensureTab() {
      ensureCalls += 1;
      return 'tab-1';
    },
    getControllerById() {
      throw new Error('controller must not be resolved while the tab is busy');
    }
  };
  const port = createProviderTranscriptCapturePort({ tabs, providerTabOperations });
  const input = trackInput();

  await assert.rejects(
    () => port.captureOwnedSource({
      ...input,
      target: { kind: 'owned-conversation', location: input.location }
    }),
    (error) => error?.code === 'navigation_failed' && error?.message === 'navigation_failed'
  );
  assert.equal(ensureCalls, 0);
  assert.equal(providerTabOperations.current('key:sync-key'), null);
  assert.equal(providerTabOperations.current('tab:tab-1')?.id, 'query-1');
});

test('transcript capture port: a served route with another exact identity fails closed', async () => {
  const tabs = {
    async ensureTab() { return 'tab-1'; },
    getControllerById() {
      return {
        runExclusive: async (operation) => await operation(),
        prepareChatEntry: async () => {},
        captureConversation: async () => completeCapture({ thread: 'other-thread' })
      };
    }
  };
  const input = trackInput();
  const port = createProviderTranscriptCapturePort({
    tabs,
    providerTabOperations: createProviderTabOperationLeases()
  });
  await assert.rejects(() => port.captureOwnedSource({
    ...input,
    target: { kind: 'owned-conversation', location: input.location }
  }), /transcript_capture_identity_mismatch/);
});

test('transcript capture port: raw Electron load failures become a safe navigation code', async () => {
  const tabs = {
    async ensureTab() { return 'tab-1'; },
    getControllerById() {
      return {
        runExclusive: async (operation) => await operation(),
        prepareChatEntry: async () => { throw new Error('ERR_NAME_NOT_RESOLVED (-105)'); },
        captureConversation: async () => { throw new Error('must not capture'); }
      };
    }
  };
  const input = trackInput();
  const port = createProviderTranscriptCapturePort({
    tabs,
    providerTabOperations: createProviderTabOperationLeases()
  });

  await assert.rejects(() => port.captureOwnedSource({
    ...input,
    target: { kind: 'owned-conversation', location: input.location }
  }), (error) => {
    assert.equal(error.code, 'navigation_failed');
    assert.equal(error.message, 'navigation_failed');
    return true;
  });
});

test('transcript capture port: a tab destroyed after controller resolution remains distinct', async () => {
  let closed = false;
  const controller = {
    runExclusive: async (operation) => await operation(),
    prepareChatEntry: async () => {
      closed = true;
      throw new Error('Render frame was disposed during load');
    },
    captureConversation: async () => { throw new Error('must not capture'); }
  };
  const tabs = {
    async ensureTab() { return 'tab-1'; },
    getControllerById() {
      if (closed) throw new Error('tab_closed');
      return controller;
    }
  };
  const input = trackInput();
  const port = createProviderTranscriptCapturePort({
    tabs,
    providerTabOperations: createProviderTabOperationLeases()
  });

  await assert.rejects(() => port.captureOwnedSource({
    ...input,
    target: { kind: 'owned-conversation', location: input.location }
  }), (error) => {
    assert.equal(error.code, 'tab_closed');
    assert.equal(error.message, 'tab_closed');
    return true;
  });
});

test('transcript sync: track delegates the exact owned target and rejects extra fields', async (t) => {
  const { service, store } = await realParts(t, 'track', async () => completeCapture());
  const input = trackInput();
  const source = await service.track(input);

  assert.deepEqual(source.identity, input.identity);
  assert.deepEqual(source.target, { kind: 'owned-conversation', location: input.location });
  assert.deepEqual(await store.findSource(input.identity), source);
  await assert.rejects(() => service.track({ ...trackInput({ thread: 'extra' }), extra: true }), /transcript_track_invalid/);
});

test('transcript sync: a conflicting query rejects manual sync before an attempt begins, including from its ambient context', async (t) => {
  const stateDir = await tempState(t, 'busy-before-attempt');
  const blobs = createPrivateLibraryBlobStore({ stateDir });
  const store = createTranscriptStore({
    stateDir,
    blobs,
    clock: clockAt(),
    randomId: ids('busy-before-attempt')
  });
  const providerTabOperations = createProviderTabOperationLeases();
  let captureCalls = 0;
  const service = createTranscriptSyncService({
    store,
    blobs,
    capture: capturePort(async () => {
      captureCalls += 1;
      return completeCapture();
    }),
    providerTabOperations
  });
  const source = await service.track(trackInput());
  providerTabOperations.reserve('key:sync-key', {
    id: 'query-1',
    kind: 'query',
    key: 'sync-key',
    phase: 'preparing_context'
  });

  await assert.rejects(
    () => service.sync(source.id, 'manual'),
    (error) => error?.code === 'tab_busy' && error?.message === 'tab_busy'
  );
  await providerTabOperations.runWithOwner('query-1', async () => {
    await assert.rejects(
      () => service.sync(source.id, 'manual'),
      (error) => error?.code === 'tab_busy' && error?.message === 'tab_busy'
    );
  });
  assert.equal(captureCalls, 0);
  assert.equal(JSON.parse(await fs.readFile(store.statePath, 'utf8')).attempts.length, 0);

  providerTabOperations.release('key:sync-key', 'query-1');
  assert.equal((await service.sync(source.id, 'manual')).status, 'complete');
  assert.equal(captureCalls, 1);
});

test('transcript sync: content-free change notifications cover durable track, attempt, completion, and forget states', async (t) => {
  const changes = [];
  const { service } = await realParts(t, 'changes', async () => completeCapture(), {
    onChanged: () => changes.push('changed')
  });
  const source = await service.track(trackInput({ thread: 'changes-thread', key: 'changes-key' }));
  assert.equal(changes.length, 1);
  await service.sync(source.id);
  assert.equal(changes.length, 3);
  await service.forget(source.id);
  assert.equal(changes.length, 4);
});

test('transcript sync: complete flow is begin then capture then blob then one atomic commit', async (t) => {
  const stateDir = await tempState(t, 'ordering');
  const events = [];
  const realBlobs = createPrivateLibraryBlobStore({ stateDir });
  const realStore = createTranscriptStore({
    stateDir,
    blobs: realBlobs,
    clock: clockAt(),
    randomId: ids('ordering')
  });
  const store = {
    ...realStore,
    async beginAttempt(...args) {
      events.push('begin');
      return await realStore.beginAttempt(...args);
    },
    async commitComplete(...args) {
      events.push('commit');
      return await realStore.commitComplete(...args);
    }
  };
  const blobs = {
    ...realBlobs,
    async putSnapshot(...args) {
      events.push('blob');
      return await realBlobs.putSnapshot(...args);
    }
  };
  const service = createTranscriptSyncService({
    store,
    blobs,
    providerTabOperations: createProviderTabOperationLeases(),
    capture: capturePort(async () => {
      events.push('capture');
      return completeCapture();
    })
  });
  const source = await service.track(trackInput());

  const result = await service.sync(source.id);

  assert.deepEqual(events, ['begin', 'capture', 'blob', 'commit']);
  assert.equal(result.status, 'complete');
  assert.equal(result.outcome.changed, true);
  assert.equal(result.source.latestLiveSnapshot.contentHash, result.outcome.snapshot.contentHash);
  assert.equal((await realBlobs.getSnapshot(result.outcome.snapshot)).identity.providerConversationId, 'sync-thread');
});

test('transcript sync: only an assistant turn can verify the answer attached to a run', async (t) => {
  const { service } = await realParts(t, 'answer-ids', async () => completeCapture());
  const source = await service.track(trackInput());
  const result = await service.sync(source.id);
  const inspected = await service.inspectSnapshot(result.outcome.snapshot);
  assert.equal(inspected.turnCount, 2);
  assert.deepEqual(inspected.turnIds, ['sync-thread-message-2']);
});

test('transcript sync: partial capture is durable and never publishes a snapshot', async (t) => {
  const stateDir = await tempState(t, 'partial');
  const realBlobs = createPrivateLibraryBlobStore({ stateDir });
  let putCalls = 0;
  const blobs = {
    ...realBlobs,
    async putSnapshot(...args) {
      putCalls += 1;
      return await realBlobs.putSnapshot(...args);
    }
  };
  const store = createTranscriptStore({ stateDir, blobs: realBlobs, clock: clockAt(), randomId: ids('partial') });
  const service = createTranscriptSyncService({
    store,
    blobs,
    providerTabOperations: createProviderTabOperationLeases(),
    capture: capturePort(async () => partialCapture())
  });
  const source = await service.track(trackInput());

  const result = await service.sync(source.id);

  assert.equal(result.status, 'partial');
  assert.equal(result.outcome.reason, 'conversation_top_not_reached');
  assert.equal(result.source.latestLiveSnapshot, null);
  assert.equal(putCalls, 0);
});

test('transcript sync: unavailable message text stays partial and preserves the prior complete snapshot', async (t) => {
  const captures = [
    completeCapture(),
    partialCapture('conversation_message_text_unavailable')
  ];
  const { service } = await realParts(t, 'message-text-unavailable', async () => captures.shift());
  const source = await service.track(trackInput());

  const complete = await service.sync(source.id);
  const partial = await service.sync(source.id);

  assert.equal(partial.status, 'partial');
  assert.equal(partial.outcome.reason, 'conversation_message_text_unavailable');
  assert.equal(partial.source.latestLiveSnapshot.hash, complete.outcome.snapshot.hash);
  assert.equal(partial.source.latestLiveSnapshot.contentHash, complete.outcome.snapshot.contentHash);
});

test('transcript sync: provider and capture failures become closed content-free outcomes', async (t) => {
  const failures = [
    [Object.assign(new Error('private words'), { data: { kind: 'login', excerpt: 'private words' } }), 'login'],
    [Object.assign(new Error('private words'), { data: { kind: 'captcha', excerpt: 'private words' } }), 'challenge'],
    [Object.assign(new Error('tab_closed: private words'), { code: 'tab_closed' }), 'tab_closed'],
    [Object.assign(new Error('private words'), { code: 'ECONNRESET' }), 'provider_transport'],
    [Object.assign(new Error('private words'), { code: 'transcript_capture_identity_mismatch' }), 'compatibility_drift'],
    [Object.assign(new Error('private words'), { code: 'key_vendor_mismatch' }), 'navigation_failed'],
    [Object.assign(new Error('private words'), { code: 'invalid_transcript_contract' }), 'capture_failed'],
    [new Error('private login journal excerpt'), 'capture_failed']
  ];
  const queue = failures.map(([error]) => error);
  const { service } = await realParts(t, 'failure-map', async () => { throw queue.shift(); });
  const source = await service.track(trackInput());

  for (const [, expected] of failures) {
    const result = await service.sync(source.id);
    assert.equal(result.status, 'failed');
    assert.equal(result.outcome.reason, expected);
    assert.equal(JSON.stringify(result).includes('private words'), false);
    assert.equal(result.source.latestLiveSnapshot, null);
  }
});

test('transcript sync: blob failure is terminalized without persisting exception content', async (t) => {
  const stateDir = await tempState(t, 'blob-failure');
  const realBlobs = createPrivateLibraryBlobStore({ stateDir });
  const store = createTranscriptStore({ stateDir, blobs: realBlobs, clock: clockAt(), randomId: ids('blob-failure') });
  const service = createTranscriptSyncService({
    store,
    providerTabOperations: createProviderTabOperationLeases(),
    blobs: {
      ...realBlobs,
      async putSnapshot() {
        throw new Error('private transcript and /private/archive/path');
      }
    },
    capture: capturePort(async () => completeCapture())
  });
  const source = await service.track(trackInput());

  const result = await service.sync(source.id);

  assert.equal(result.outcome.reason, 'snapshot_write_failed');
  assert.equal(result.source.latestLiveSnapshot, null);
  assert.equal(JSON.stringify(result).includes('private transcript'), false);
  assert.equal(JSON.stringify(result).includes('/private/archive/path'), false);
});

test('transcript sync: metadata commit failure propagates and restart recovers the open attempt', async (t) => {
  const stateDir = await tempState(t, 'commit-failure');
  const blobs = createPrivateLibraryBlobStore({ stateDir });
  const realStore = createTranscriptStore({ stateDir, blobs, clock: clockAt(), randomId: ids('commit-failure') });
  const store = {
    ...realStore,
    async commitComplete() {
      throw Object.assign(new Error('injected metadata boundary'), { code: 'transcript_store_io' });
    }
  };
  const service = createTranscriptSyncService({
    store,
    blobs,
    providerTabOperations: createProviderTabOperationLeases(),
    capture: capturePort(async () => completeCapture())
  });
  const source = await service.track(trackInput());

  await assert.rejects(() => service.sync(source.id), /injected metadata boundary/);
  assert.equal((await realStore.getSource(source.id)).state, 'syncing');
  const restarted = createTranscriptStore({ stateDir, blobs, clock: clockAt(50), randomId: ids('restart') });
  assert.equal(await restarted.recoverInterrupted(), 1);
  assert.equal((await restarted.getSource(source.id)).state, 'interrupted');
  assert.equal((await restarted.getSource(source.id)).latestLiveSnapshot, null);
  const snapshotNames = await fs.readdir(path.join(blobs.root, 'snapshot', 'sha256'), { recursive: true });
  assert.equal(snapshotNames.filter((name) => String(name).endsWith('.json')).length, 1);
});

test('transcript sync: corrupt-after-publication verification failure is durable and retryable', async (t) => {
  const stateDir = await tempState(t, 'corrupt-after-put');
  const realBlobs = createPrivateLibraryBlobStore({ stateDir });
  const store = createTranscriptStore({
    stateDir,
    blobs: realBlobs,
    clock: clockAt(),
    randomId: ids('corrupt-after-put')
  });
  let tamper = true;
  const blobs = {
    ...realBlobs,
    async putSnapshot(snapshot) {
      const ref = await realBlobs.putSnapshot(snapshot);
      if (tamper) {
        tamper = false;
        await fs.writeFile(realBlobs.pathFor(ref), '{"tampered":true}', { mode: 0o600 });
      }
      return ref;
    }
  };
  const service = createTranscriptSyncService({
    store,
    blobs,
    providerTabOperations: createProviderTabOperationLeases(),
    capture: capturePort(async () => completeCapture())
  });
  const source = await service.track(trackInput());

  const first = await service.sync(source.id);
  assert.equal(first.status, 'failed');
  assert.equal(first.outcome.reason, 'snapshot_write_failed');
  assert.equal(first.source.latestLiveSnapshot, null);
  assert.equal((await store.getSource(source.id)).state, 'failed');

  const retry = await service.sync(source.id);
  assert.equal(retry.status, 'failed');
  assert.equal(retry.outcome.reason, 'snapshot_write_failed');
  assert.notEqual(retry.source.state, 'syncing');
  assert.equal(retry.source.latestLiveSnapshot, null);
});

test('transcript sync: restart and unchanged recapture preserve content hash with changed false', async (t) => {
  const stateDir = await tempState(t, 'restart');
  const firstCapture = completeCapture({ capturedAt: '2026-07-30T14:01:00.000Z' });
  const firstBlobs = createPrivateLibraryBlobStore({ stateDir });
  const firstStore = createTranscriptStore({ stateDir, blobs: firstBlobs, clock: clockAt(), randomId: ids('first') });
  const firstService = createTranscriptSyncService({
    store: firstStore,
    blobs: firstBlobs,
    providerTabOperations: createProviderTabOperationLeases(),
    capture: capturePort(async () => firstCapture)
  });
  const source = await firstService.track(trackInput());
  const first = await firstService.sync(source.id);

  const secondBlobs = createPrivateLibraryBlobStore({ stateDir });
  const secondStore = createTranscriptStore({ stateDir, blobs: secondBlobs, clock: clockAt(60), randomId: ids('second') });
  assert.equal(await secondStore.recoverInterrupted(), 0);
  const secondService = createTranscriptSyncService({
    store: secondStore,
    blobs: secondBlobs,
    providerTabOperations: createProviderTabOperationLeases(),
    capture: capturePort(async () => completeCapture({ capturedAt: '2026-07-30T14:02:00.000Z' }))
  });
  const second = await secondService.sync(source.id);

  assert.equal(second.outcome.changed, false);
  assert.equal(second.outcome.snapshot.contentHash, first.outcome.snapshot.contentHash);
  assert.notEqual(second.outcome.snapshot.hash, first.outcome.snapshot.hash);
  assert.equal((await secondStore.getSource(source.id)).latestLiveSnapshot.hash, second.outcome.snapshot.hash);
});

test('transcript sync: post-query uses the same durable attempt and publication primitive', async (t) => {
  const capture = completeCapture({ thread: 'post-query-thread' });
  const { stateDir, blobs, service } = await realParts(t, 'post-query', async () => capture);
  const source = await service.track(trackInput({ thread: 'post-query-thread', key: 'post-query-key' }));

  const result = await service.sync(source.id, 'post-query');
  assert.equal(result.status, 'complete');
  assert.equal(result.attempt.trigger, 'post-query');
  assert.equal(result.source.lastAttempt.trigger, 'post-query');
  assert.deepEqual(await blobs.getSnapshot(result.outcome.snapshot), await blobs.getSnapshot(result.source.latestLiveSnapshot));

  const reloaded = createTranscriptStore({ stateDir, blobs });
  const persisted = await reloaded.getSource(source.id);
  assert.equal(persisted.lastAttempt.trigger, 'post-query');
  assert.equal(persisted.latestLiveSnapshot.hash, result.outcome.snapshot.hash);
});

test('transcript sync: forget is local metadata work and never calls the provider port', async (t) => {
  let captureCalls = 0;
  const { service } = await realParts(t, 'forget', async () => {
    captureCalls += 1;
    return completeCapture();
  });
  const source = await service.track(trackInput());

  const forgotten = await service.forget(source.id);

  assert.equal(forgotten.recoverable, true);
  assert.equal(captureCalls, 0);
  assert.deepEqual(await service.list(), []);
});

test('transcript sync: automatic resolution is idempotent by conversation and never rebinds a key', async (t) => {
  const { service } = await realParts(t, 'resolve', async () => completeCapture());
  const location = locationFromConversationUrl('https://chatgpt.com/c/resolve-thread');

  const first = await service.resolveSource({ key: 'auto-key', location });
  assert.equal(first.status, 'resolved');
  assert.equal(first.created, true);

  const second = await service.resolveSource({ key: 'auto-key', location });
  assert.equal(second.status, 'resolved');
  assert.equal(second.created, false);
  assert.equal(second.source.id, first.source.id);

  // A source under a different profile scope stays isolated from profile-main;
  // re-resolving profile-main still returns the original profile-main source.
  const explicit = await service.track(trackInput({ thread: 'resolve-thread', key: 'explicit-key', scope: 'personal' }));
  const third = await service.resolveSource({ key: 'yet-another-key', location });
  assert.equal(third.status, 'resolved');
  assert.equal(third.created, false);
  assert.equal(third.source.id, first.source.id);
  assert.notEqual(third.source.id, explicit.id);

  // A key bound to a different conversation is never rebound.
  const elsewhere = await service.resolveSource({
    key: 'auto-key',
    location: locationFromConversationUrl('https://chatgpt.com/c/other-thread')
  });
  assert.equal(elsewhere.status, 'skipped');
  assert.equal(elsewhere.reason, 'key-bound-elsewhere');
});

test('transcript sync: a register race resolves to the concurrent same-scope winner', async () => {
  const existing = {
    id: 'source-existing',
    identity: { provider: 'chatgpt', profileScopeId: 'profile-main', providerConversationId: 'race-thread' },
    key: 'raced-key',
    enabled: true
  };
  const store = {
    register: async () => { throw new Error('transcript_source_exists'); },
    findSource: async () => null,
    list: async () => [existing],
    getSource: async () => existing,
    beginAttempt: async () => { throw new Error('unused'); },
    commitComplete: async () => { throw new Error('unused'); },
    finishIncomplete: async () => { throw new Error('unused'); },
    forget: async () => existing
  };
  const blobs = { putSnapshot: async () => { throw new Error('unused'); } };
  const service = createTranscriptSyncService({
    store,
    blobs,
    capture: capturePort(async () => completeCapture()),
    providerTabOperations: createProviderTabOperationLeases()
  });

  const outcome = await service.resolveSource({
    key: 'fresh-key',
    location: locationFromConversationUrl('https://chatgpt.com/c/race-thread')
  });
  assert.equal(outcome.status, 'resolved');
  assert.equal(outcome.created, false);
  assert.equal(outcome.source.id, 'source-existing');
});

test('transcript sync: unified capture port syncs Gemini, Kimi, and ChatGPT v2 captures and evicts tail cache on commit', async (t) => {
  const stateDir = await tempState(t, 'multi-provider-v2');
  const blobs = createPrivateLibraryBlobStore({ stateDir });
  const store = createTranscriptStore({ stateDir, blobs, clock: clockAt(), randomId: ids('mp') });
  const tailCache = createTailCaptureCache();
  const providerTabOperations = createProviderTabOperationLeases();

  const gemUrl = 'https://gemini.google.com/u/1/app/1234567890abcdef';
  const kimiUrl = 'https://www.kimi.com/chat/d5119f544a4282b90a070088';
  const chatUrl = 'https://chatgpt.com/c/6941a0b1-aaaa-4222-8333-444455556666';

  const gemLoc = providerLocationFromUrl(gemUrl);
  const kimiLoc = providerLocationFromUrl(kimiUrl);
  const chatLoc = providerLocationFromUrl(chatUrl);
  const gemId = identityFromOwnedLocation('profile-main', gemLoc);
  const kimiId = identityFromOwnedLocation('profile-main', kimiLoc);
  const chatId = identityFromOwnedLocation('profile-main', chatLoc);

  const chatAttachment = createTurnFileDescriptor({
    identity: chatId,
    turnId: 'provider:cg-u1',
    ownership: 'user-attachment',
    kind: 'file',
    name: 'brief.pdf',
    mime: 'application/pdf',
    bytes: 512,
    providerAssetId: 'file_brief_1',
    occurrenceWithinMessage: 0,
    provenance: 'backend',
    downloadStatus: 'downloadable'
  });

  const fullCompleteness = {
    topBoundaryVerified: true,
    bottomBoundaryVerified: true,
    branchVerified: true,
    continuityVerified: true,
    byteBudgetExceeded: false,
    paginationMetadataValid: true
  };

  const controllers = {
    'tab-gem': {
      runExclusive: async (fn) => await fn(),
      getUrl: async () => gemUrl,
      prepareChatEntry: async () => ({ url: gemUrl }),
      captureConversation: async () => ({
        captureSource: 'dom',
        documentUrl: gemUrl,
        completeness: fullCompleteness,
        turns: [
          {
            turnId: 'provider:g-u1',
            providerMessageId: 'g-u1',
            ordinal: 0,
            role: 'user',
            text: 'Gemini slot 1 prompt',
            attachments: [],
            artifacts: [],
            filesState: 'verified_empty'
          },
          {
            turnId: 'provider:g-a1',
            providerMessageId: 'g-a1',
            ordinal: 1,
            role: 'assistant',
            text: 'Gemini slot 1 reply',
            attachments: [],
            artifacts: [],
            filesState: 'verified_empty'
          }
        ]
      })
    },
    'tab-kimi': {
      runExclusive: async (fn) => await fn(),
      getUrl: async () => kimiUrl,
      prepareChatEntry: async () => ({ url: kimiUrl }),
      captureConversation: async () => ({
        captureSource: 'dom',
        conversationUrl: kimiUrl,
        completeness: fullCompleteness,
        turns: [
          {
            turnId: 'provider:k-u1',
            providerMessageId: 'k-u1',
            ordinal: 0,
            role: 'user',
            text: 'Kimi com prompt',
            attachments: [],
            artifacts: [],
            filesState: 'verified_empty'
          },
          {
            turnId: 'provider:k-a1',
            providerMessageId: 'k-a1',
            ordinal: 1,
            role: 'assistant',
            text: 'Kimi com reply',
            attachments: [],
            artifacts: [],
            filesState: 'verified_empty'
          }
        ]
      })
    },
    'tab-chat': {
      runExclusive: async (fn) => await fn(),
      getUrl: async () => chatUrl,
      prepareChatEntry: async () => ({ url: chatUrl }),
      captureConversation: async () => ({
        captureSource: 'backend',
        conversationUrl: chatUrl,
        completeness: fullCompleteness,
        rawTurns: [
          {
            providerMessageId: 'cg-u1',
            role: 'user',
            text: 'Prompt with attachment',
            attachments: [chatAttachment],
            artifacts: [],
            filesState: 'observed'
          },
          {
            providerMessageId: 'cg-a1',
            role: 'assistant',
            text: 'Reply acknowledging attachment',
            attachments: [],
            artifacts: [],
            filesState: 'verified_empty'
          }
        ]
      })
    }
  };

  const tabs = {
    listTabs: () => [
      { id: 'tab-gem', key: 'gem-key', vendorId: 'gemini' },
      { id: 'tab-kimi', key: 'kimi-key', vendorId: 'kimi' },
      { id: 'tab-chat', key: 'chat-key', vendorId: 'chatgpt' }
    ],
    ensureTab: async ({ key }) => (key === 'gem-key' ? 'tab-gem' : key === 'kimi-key' ? 'tab-kimi' : 'tab-chat'),
    getControllerById: (id) => controllers[id] || null
  };

  const capture = createProviderTranscriptCapturePort({ tabs, providerTabOperations });
  const service = createTranscriptSyncService({
    store,
    blobs,
    capture,
    providerTabOperations,
    tailCache
  });

  const gemSource = (await service.resolveSource({ key: 'gem-key', location: gemLoc })).source;
  const kimiSource = (await service.resolveSource({ key: 'kimi-key', location: kimiLoc })).source;
  const chatSource = (await service.resolveSource({ key: 'chat-key', location: chatLoc })).source;

  // Seed tailCache before sync so commit must evict stale live-window entries.
  const chatGen = await store.getGenerationState(chatId);
  const seededTail = tailCache.set({
    identity: chatId,
    startGeneration: chatGen.mutationGeneration,
    currentGeneration: chatGen.mutationGeneration,
    sourceLifetimeId: chatSource.sourceLifetimeId,
    captureSource: 'backend',
    turns: [{ turnId: 'provider:cg-u1', ordinal: null, windowOrdinal: 0, role: 'user', text: 'stale' }],
    hasEarlier: true,
    hasLater: false
  });
  assert.equal(seededTail.stored, true);
  assert.ok(tailCache.get(chatId, {
    currentGeneration: chatGen.mutationGeneration,
    sourceLifetimeId: chatSource.sourceLifetimeId,
    mutationState: 'idle'
  }));

  const [gemSync, kimiSync, chatSync] = [
    await service.sync(gemSource.id),
    await service.sync(kimiSource.id),
    await service.sync(chatSource.id)
  ];

  assert.equal(gemSync.status, 'complete');
  assert.equal(kimiSync.status, 'complete');
  assert.equal(chatSync.status, 'complete');

  const gemSnap = await blobs.getSnapshot(gemSync.outcome.snapshot);
  const kimiSnap = await blobs.getSnapshot(kimiSync.outcome.snapshot);
  const chatSnap = await blobs.getSnapshot(chatSync.outcome.snapshot);

  assert.equal(gemSnap.schemaVersion, 2);
  assert.equal(gemSnap.identity.profileScopeId, 'profile-main:acct-1');
  assert.equal(gemSnap.turns[1].text, 'Gemini slot 1 reply');

  assert.equal(kimiSnap.schemaVersion, 2);
  assert.equal(kimiSnap.identity.profileScopeId, 'profile-main:kimi-com');
  assert.equal(kimiSnap.turns[1].text, 'Kimi com reply');

  assert.equal(chatSnap.schemaVersion, 2);
  assert.equal(chatSnap.turns[0].attachments.length, 1);
  assert.equal(chatSnap.turns[0].attachments[0].fileKey, chatAttachment.fileKey);
  assert.equal(chatSnap.observation.filesStateByTurn['provider:cg-u1'], 'observed');
  assert.equal(
    tailCache.get(chatId, {
      currentGeneration: chatGen.mutationGeneration,
      sourceLifetimeId: chatSource.sourceLifetimeId,
      mutationState: 'idle'
    }),
    null,
    'committing a full snapshot must evict cached tail windows for that identity'
  );
});

test('transcript sync: stale generation commit guard rejects mid-capture mutations and closes attempt as interrupted', async (t) => {
  let enteredCapture;
  let releaseCapture;
  const captureReady = new Promise((resolve) => { enteredCapture = resolve; });
  const captureGate = new Promise((resolve) => { releaseCapture = resolve; });

  const { store, service } = await realParts(t, 'stale-guard', async () => {
    enteredCapture();
    await captureGate;
    return completeCapture({ thread: 'stale-guard-thread' });
  });

  const source = await service.track(trackInput({ thread: 'stale-guard-thread', key: 'stale-guard-key' }));

  const syncPromise = service.sync(source.id);
  await captureReady;

  // Mutation starts and resolves while capture is in flight, advancing mutationGeneration.
  await store.recordMutationStart(source.identity);
  await store.resolveMutationState(source.identity, 'idle');
  releaseCapture();

  await assert.rejects(
    () => syncPromise,
    (err) => err?.code === 'transcript_commit_stale_generation' || err?.message === 'transcript_commit_stale_generation'
  );

  // Attempt MUST be closed as interrupted (never stuck in syncing) so the next sync can proceed.
  const persisted = await store.getSource(source.id);
  assert.equal(persisted.state, 'interrupted');
  assert.equal(persisted.latestLiveSnapshot, null);
});

test('transcript sync: forget clears tail cache, removes local artifact index entries, invokes callback, and strips revokedLifetimeId', async (t) => {
  const stateDir = await tempState(t, 'forget-cleanup');
  const blobs = createPrivateLibraryBlobStore({ stateDir });
  const store = createTranscriptStore({ stateDir, blobs, clock: clockAt(), randomId: ids('fc') });
  const tailCache = createTailCaptureCache();
  const localArtifactIndex = createLocalArtifactIndex({ stateDir });
  const forgottenEvents = [];

  const service = createTranscriptSyncService({
    store,
    blobs,
    capture: capturePort(async () => completeCapture()),
    providerTabOperations: createProviderTabOperationLeases(),
    tailCache,
    localArtifactIndex,
    onSourceForgotten: async (event) => { forgottenEvents.push(event); }
  });

  const source = await service.track(trackInput({ thread: 'forget-cleanup-thread', key: 'forget-cleanup-key' }));
  const gen = await store.getGenerationState(source.identity);
  const seededForgetTail = tailCache.set({
    identity: source.identity,
    startGeneration: gen.mutationGeneration,
    currentGeneration: gen.mutationGeneration,
    sourceLifetimeId: source.sourceLifetimeId,
    captureSource: 'backend',
    turns: [{ turnId: 'provider:u1', ordinal: null, windowOrdinal: 0, role: 'user', text: 'cached' }],
    hasEarlier: false,
    hasLater: false
  });
  assert.equal(seededForgetTail.stored, true);
  const fileDesc = createTurnFileDescriptor({
    identity: source.identity,
    turnId: 'provider:u1',
    ownership: 'assistant-artifact',
    kind: 'image',
    name: 'plot.png',
    mime: 'image/png',
    bytes: 64,
    providerAssetId: 'img-1',
    occurrenceWithinMessage: 0,
    provenance: 'backend',
    downloadStatus: 'downloadable'
  });
  await localArtifactIndex.recordDownload({
    fileKey: fileDesc.fileKey,
    identity: source.identity,
    localArtifactId: 'art-forget-1',
    path: path.join(stateDir, 'downloads', 'plot.png'),
    name: 'plot.png',
    kind: 'image',
    mime: 'image/png',
    bytes: 64,
    sha256: 'a'.repeat(64)
  });

  const forgotten = await service.forget(source.id);
  assert.equal(forgotten.recoverable, true);
  assert.equal(Object.hasOwn(forgotten, 'revokedLifetimeId'), false);
  assert.equal(forgottenEvents.length, 1);
  assert.equal(forgottenEvents[0].identity?.providerConversationId, 'forget-cleanup-thread');
  assert.ok(forgottenEvents[0].revokedLifetimeId);
  assert.equal(
    tailCache.get(source.identity, {
      currentGeneration: gen.mutationGeneration,
      sourceLifetimeId: source.sourceLifetimeId,
      mutationState: 'idle'
    }),
    null
  );
  assert.equal(await localArtifactIndex.lookupByFileKey(fileDesc.fileKey), null);
});

for (const [reason, selector, code] of [
  ['a key for another provider', { key: 'foreign' }, 'key_vendor_mismatch'],
  ['a tab for another provider', { tabId: 'other' }, 'key_vendor_mismatch'],
  ['a conflicting key alongside a valid tab', { key: 'foreign', tabId: 'matched' }, 'key_vendor_mismatch'],
  ['a stored key now used for messaging', {}, 'recipient_conflict']
]) {
  test('transcript capture rejects ' + reason + ' before navigation', async (t) => {
    const providerTabOperations = createProviderTabOperationLeases();
    const input = trackInput();
    const tabs = {
      listTabs: () => [
        { id: 'other', key: 'foreign', vendorId: 'gemini' },
        { id: 'matched', key: 'chat', vendorId: 'chatgpt' },
        { id: 'messages', key: 'inbox', vendorId: 'chatgpt', recipient: { kind: 'dot' } }
      ],
      ensureTab: t.mock.fn(),
      getControllerById: t.mock.fn()
    };
    const port = createProviderTranscriptCapturePort({ tabs, providerTabOperations });
    const key = Object.keys(selector).length ? 'chat' : 'inbox';
    await assert.rejects(port.captureFull({
      identity: input.identity,
      location: input.location,
      source: { key, target: { kind: 'owned-conversation', location: input.location } },
      ...selector
    }), (error) => error.code === code);
    assert.equal(tabs.ensureTab.mock.callCount(), 0);
    assert.equal(tabs.getControllerById.mock.callCount(), 0);
    assert.equal(providerTabOperations.current('key:' + (selector.key || key)), null);
  });
}
