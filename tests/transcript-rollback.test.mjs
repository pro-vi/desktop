import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { identityFromOwnedLocation } from '../conversation-identity.mjs';
import {
  createPrivateLibraryBlobStore,
  makeTranscriptSnapshot,
  makeTranscriptSnapshotV2
} from '../library-blob-store.mjs';
import { conversationUrlForLocation, locationFromConversationUrl } from '../provider-location.mjs';
import { createPrivateFileSystem } from '../private-filesystem.mjs';
import { readProjects, writeProjects } from '../state.mjs';
import { normalizeLiveCapture, normalizeLiveCaptureV2 } from '../transcript-contract.mjs';
import { createTranscriptStore } from '../transcript-store.mjs';

async function tempDir(t, name) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `agentify-rollback-${name}-`));
  t.after(async () => await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

function v2CaptureSnapshot({ url, text, capturedAt = '2026-12-17T10:00:00.000Z', scope = 'profile-main' }) {
  const location = locationFromConversationUrl(url);
  const identity = identityFromOwnedLocation(scope, location);
  const normalized = normalizeLiveCaptureV2({
    identity,
    rawTurns: [
      { providerMessageId: 'u1', exchangeId: 'e1', role: 'user', text },
      { providerMessageId: 'a1', exchangeId: 'e1', role: 'assistant', text: `Reply to ${text}` }
    ]
  });
  return makeTranscriptSnapshotV2({
    identity,
    normalizedTranscript: normalized,
    origin: {
      kind: 'live-capture',
      conversationUrl: conversationUrlForLocation(location),
      captureEvidence: {
        topBoundary: true,
        bottomBoundary: true,
        orderedWindowStitching: true,
        scrollPasses: 0,
        windowCount: 1,
        messageCount: 2,
        providerIdCount: 2,
        byteCount: 128
      }
    },
    capturedAt
  });
}

test('guarded commitComplete rejects stale generation, pending send, incomplete capture, navigation drift, and forgotten lifetime', async (t) => {
  const stateDir = await tempDir(t, 'guards');
  const blobs = createPrivateLibraryBlobStore({ stateDir });
  const store = createTranscriptStore({ stateDir, blobs });
  const url = 'https://chatgpt.com/c/6941a0b1-1234-4567-89ab-000000000001';
  const location = locationFromConversationUrl(url);
  const identity = identityFromOwnedLocation('profile-main', location);

  const source = await store.register({
    identity,
    label: 'Guard check',
    tags: [],
    key: 'guard-check',
    target: { kind: 'owned-conversation', location }
  });
  const initialGen = await store.getGenerationState(source.id);
  const snap1 = v2CaptureSnapshot({ url, text: 'First prompt' });
  const ref1 = await blobs.putSnapshot(snap1);

  // 1. Incomplete capture guard rejected.
  const a1 = await store.beginAttempt(source.id);
  await assert.rejects(
    () => store.commitComplete(a1.id, ref1, snap1.contentHash, {
      startGeneration: initialGen.mutationGeneration,
      sourceLifetimeId: initialGen.sourceLifetimeId,
      completeness: {
        topBoundaryVerified: false,
        bottomBoundaryVerified: true,
        branchVerified: true,
        continuityVerified: true,
        byteBudgetExceeded: false,
        paginationMetadataValid: true
      }
    }),
    /transcript_commit_incomplete_capture/
  );

  // 2. Mid-capture navigation drift rejected.
  await assert.rejects(
    () => store.commitComplete(a1.id, ref1, snap1.contentHash, {
      startGeneration: initialGen.mutationGeneration,
      sourceLifetimeId: initialGen.sourceLifetimeId,
      expectedDocumentUrl: url,
      actualDocumentUrl: 'https://chatgpt.com/c/6941a0b1-1234-4567-89ab-999999999999'
    }),
    /conversation_navigation_changed/
  );

  // 3. Pending send rejected until settled, and older startGeneration rejected after settlement!
  const duringSend = await store.recordMutationStart(identity, { expectedDocumentUrl: url });
  assert.equal(duringSend.mutationGeneration, initialGen.mutationGeneration + 1);
  assert.equal(duringSend.mutationState, 'pending_send');

  await assert.rejects(
    () => store.commitComplete(a1.id, ref1, snap1.contentHash, {
      startGeneration: duringSend.mutationGeneration,
      sourceLifetimeId: initialGen.sourceLifetimeId
    }),
    /transcript_mutation_pending/
  );

  await store.resolveMutationState(identity, 'idle');
  await assert.rejects(
    () => store.commitComplete(a1.id, ref1, snap1.contentHash, {
      startGeneration: initialGen.mutationGeneration,
      sourceLifetimeId: initialGen.sourceLifetimeId
    }),
    /transcript_commit_stale_generation/
  );

  // 4. Current generation commits cleanly.
  const committed = await store.commitComplete(a1.id, ref1, snap1.contentHash, {
    startGeneration: duringSend.mutationGeneration,
    sourceLifetimeId: initialGen.sourceLifetimeId,
    expectedDocumentUrl: url,
    actualDocumentUrl: url
  });
  assert.equal(committed.status, 'complete');
  assert.equal(committed.source.latestLiveSnapshot.hash, ref1.hash);

  // 5. Unchanged contentHash refresh advances freshness WITHOUT changing snapshotHash or writing a duplicate blob.
  const a2 = await store.beginAttempt(source.id);
  const unchanged = await store.commitUnchangedFreshness(a2.id, {
    contentHash: snap1.contentHash,
    guard: {
      startGeneration: duringSend.mutationGeneration,
      sourceLifetimeId: initialGen.sourceLifetimeId,
      expectedDocumentUrl: url,
      actualDocumentUrl: url
    }
  });
  assert.equal(unchanged.outcome.changed, false);
  assert.equal(unchanged.source.latestLiveSnapshot.hash, ref1.hash);

  // 6. Forget during active attempt (force: true) permanently revokes lifetime; re-track issues a new lifetime and rejects late commit from old lifetime!
  const a3 = await store.beginAttempt(source.id);
  const forgotten = await store.forget(source.id, { force: true });
  assert.equal(forgotten.revokedLifetimeId, initialGen.sourceLifetimeId);

  const retracked = await store.register({
    identity,
    label: 'Guard check retracked',
    tags: [],
    key: 'guard-check',
    target: { kind: 'owned-conversation', location }
  });
  const newGen = await store.getGenerationState(retracked.id);
  assert.notEqual(newGen.sourceLifetimeId, initialGen.sourceLifetimeId);

  await assert.rejects(
    () => store.commitComplete(a3.id, ref1, snap1.contentHash, {
      startGeneration: newGen.mutationGeneration,
      sourceLifetimeId: initialGen.sourceLifetimeId
    }),
    /transcript_source_forgotten/
  );

  const a4 = await store.beginAttempt(retracked.id);
  await assert.rejects(
    () => store.commitComplete(a4.id, ref1, snap1.contentHash, {
      startGeneration: newGen.mutationGeneration,
      sourceLifetimeId: initialGen.sourceLifetimeId
    }),
    /transcript_source_forgotten/
  );
});

test('restart with pending_send transitions durably to submission_uncertain until reconciled', async (t) => {
  const stateDir = await tempDir(t, 'restart-uncertain');
  const blobs = createPrivateLibraryBlobStore({ stateDir });
  const store1 = createTranscriptStore({ stateDir, blobs });
  const url = 'https://gemini.google.com/u/1/app/0123456789abcdef';
  const location = locationFromConversationUrl(url);
  const identity = identityFromOwnedLocation('profile-main', location);

  const source = await store1.register({
    identity,
    label: 'Gemini pending send',
    tags: [],
    key: 'gemini-pending',
    target: { kind: 'owned-conversation', location }
  });
  const started = await store1.recordMutationStart(identity, { expectedDocumentUrl: url });
  assert.equal(started.mutationState, 'pending_send');

  // Simulate process restart while mutation was still pending_send.
  const store2 = createTranscriptStore({ stateDir, blobs });
  const afterRestart = await store2.getGenerationState(source.id);
  assert.equal(afterRestart.mutationState, 'submission_uncertain');
  assert.equal(afterRestart.mutationGeneration, started.mutationGeneration);

  // Reconciling via complete capture clears submission_uncertain back to idle.
  const snap = v2CaptureSnapshot({ url, text: 'Reconciled turn' });
  const ref = await blobs.putSnapshot(snap);
  const attempt = await store2.beginAttempt(source.id);
  await store2.commitComplete(attempt.id, ref, snap.contentHash, {
    startGeneration: afterRestart.mutationGeneration,
    sourceLifetimeId: afterRestart.sourceLifetimeId
  });
  const reconciled = await store2.getGenerationState(source.id);
  assert.equal(reconciled.mutationState, 'idle');
  assert.equal(reconciled.freshnessGeneration, afterRestart.mutationGeneration);
});

test('mixed v1/v2 blobs, rollback-safe state.json schema, and legacy/vendor projects survive restart and rollback', async (t) => {
  const stateDir = await tempDir(t, 'mixed-v1-v2');
  const blobs = createPrivateLibraryBlobStore({ stateDir });
  const store = createTranscriptStore({ stateDir, blobs });

  // Populate v1 ChatGPT source & blob.
  const v1Url = 'https://chatgpt.com/c/6941a0b1-aaaa-4567-89ab-000000000002';
  const v1Loc = locationFromConversationUrl(v1Url);
  const v1Id = identityFromOwnedLocation('profile-main', v1Loc);
  const v1Source = await store.register({
    identity: v1Id,
    label: 'Legacy v1 source',
    tags: ['legacy'],
    key: 'legacy-v1',
    target: { kind: 'owned-conversation', location: v1Loc }
  });
  const v1RawTurns = [
    { ordinal: 0, providerMessageId: 'v1-u', role: 'user', text: 'Old question' },
    { ordinal: 1, providerMessageId: 'v1-a', role: 'assistant', text: 'Old answer' }
  ];
  const v1Capture = {
    status: 'complete',
    conversationUrl: v1Url,
    capturedAt: '2026-07-30T12:00:00.000Z',
    rawTurns: v1RawTurns,
    evidence: {
      topBoundary: true,
      bottomBoundary: true,
      orderedWindowStitching: true,
      scrollPasses: 1,
      windowCount: 1,
      messageCount: v1RawTurns.length,
      providerIdCount: v1RawTurns.length,
      byteCount: v1RawTurns.reduce((total, turn) =>
        total + Buffer.byteLength(turn.role) + Buffer.byteLength(turn.text) + Buffer.byteLength(turn.providerMessageId), 0)
    }
  };
  const v1Snap = makeTranscriptSnapshot({
    identity: v1Id,
    normalizedTranscript: normalizeLiveCapture(v1Capture),
    origin: { kind: 'live-capture', conversationUrl: v1Url, captureEvidence: v1Capture.evidence },
    capturedAt: v1Capture.capturedAt
  });
  const v1Ref = await blobs.putSnapshot(v1Snap);
  const v1Attempt = await store.beginAttempt(v1Source.id);
  await store.commitComplete(v1Attempt.id, v1Ref, v1Snap.contentHash);

  // Populate v2 Kimi source & blob alongside v1.
  const v2Url = 'https://www.kimi.ai/chat/d5119f544a4282b90a070002';
  const v2Loc = locationFromConversationUrl(v2Url);
  const v2Id = identityFromOwnedLocation('profile-main', v2Loc);
  const v2Source = await store.register({
    identity: v2Id,
    label: 'Kimi v2 source',
    tags: ['v2'],
    key: 'kimi-v2',
    target: { kind: 'owned-conversation', location: v2Loc }
  });
  const v2Snap = v2CaptureSnapshot({ url: v2Url, text: 'Kimi question' });
  const v2Ref = await blobs.putSnapshot(v2Snap);
  const v2Attempt = await store.beginAttempt(v2Source.id);
  const v2Gen = await store.getGenerationState(v2Source.id);
  await store.commitComplete(v2Attempt.id, v2Ref, v2Snap.contentHash, {
    startGeneration: v2Gen.mutationGeneration,
    sourceLifetimeId: v2Gen.sourceLifetimeId
  });

  // Verify persisted state.json retains exact v1 top-level and source keys (safe for older readers).
  const rawState = JSON.parse(await fs.readFile(store.statePath, 'utf8'));
  assert.deepEqual(Object.keys(rawState).sort(), ['attempts', 'deletedSources', 'revision', 'schemaVersion', 'sources']);
  assert.equal(rawState.schemaVersion, 1);
  for (const s of rawState.sources) {
    assert.equal(Object.hasOwn(s, 'mutationGeneration'), false);
    assert.equal(Object.hasOwn(s, 'sourceLifetimeId'), false);
  }

  // Simulate rollback cleanup of generations.json sidecar and restart: both v1 and v2 sources/blobs remain intact.
  await fs.rm(store.generationsPath, { force: true });
  const restarted = createTranscriptStore({ stateDir, blobs });
  const sources = await restarted.list();
  assert.equal(sources.length, 2);
  assert.equal((await blobs.getSnapshot(v1Ref)).schemaVersion, 1);
  assert.equal((await blobs.getSnapshot(v2Ref)).schemaVersion, 2);

  // Verify legacy + multi-provider projects.json round-trip cleanly.
  await writeProjects({
    'legacy-key': {
      projectUrl: 'https://chatgpt.com/g/g-p-1111/project',
      conversationUrl: v1Url
    },
    'gemini-key': {
      vendorId: 'gemini',
      conversationUrl: 'https://gemini.google.com/u/1/app/0123456789abcdef',
      modeIntent: 'deeper'
    }
  }, stateDir);
  const reloadedProjects = await readProjects(stateDir);
  assert.equal(reloadedProjects['legacy-key'].conversationUrl, v1Url);
  assert.equal(reloadedProjects['gemini-key'].vendorId, 'gemini');
  assert.equal(reloadedProjects['gemini-key'].conversationUrl, 'https://gemini.google.com/u/1/app/0123456789abcdef');
});

test('corrupt, invalid UTF-8, unsupported, symlinked, and unreadable generations.json fail closed without resetting pending sends', async (t) => {
  const stateDir = await tempDir(t, 'generations-fail-closed');
  const blobs = createPrivateLibraryBlobStore({ stateDir });
  const store = createTranscriptStore({ stateDir, blobs });
  const url = 'https://gemini.google.com/u/1/app/fedcba9876543210';
  const location = locationFromConversationUrl(url);
  const identity = identityFromOwnedLocation('profile-main', location);

  const source = await store.register({
    identity,
    label: 'Pending durability check',
    tags: [],
    key: 'pending-durability',
    target: { kind: 'owned-conversation', location }
  });
  const started = await store.recordMutationStart(identity, { expectedDocumentUrl: url });
  assert.equal(started.mutationGeneration, 1);
  assert.equal(started.mutationState, 'pending_send');

  const originalBytes = await fs.readFile(store.generationsPath);

  // 1. Corrupt JSON fails closed without rewriting bytes.
  const corruptJsonBytes = Buffer.from('{not-valid-json', 'utf8');
  await fs.writeFile(store.generationsPath, corruptJsonBytes, { mode: 0o600 });
  await fs.chmod(store.generationsPath, 0o600);
  await assert.rejects(
    () => createTranscriptStore({ stateDir, blobs }).load(),
    /transcript_store_corrupt_state/
  );
  assert.deepEqual(await fs.readFile(store.generationsPath), corruptJsonBytes);

  // 2. Invalid UTF-8 bytes fail closed without rewriting bytes.
  const invalidUtf8Bytes = Buffer.from([0xff, 0xfe, 0x7b, 0x7d]);
  await fs.writeFile(store.generationsPath, invalidUtf8Bytes, { mode: 0o600 });
  await fs.chmod(store.generationsPath, 0o600);
  await assert.rejects(
    () => createTranscriptStore({ stateDir, blobs }).load(),
    /transcript_store_corrupt_state/
  );
  assert.deepEqual(await fs.readFile(store.generationsPath), invalidUtf8Bytes);

  // 3. Unsupported schemaVersion fails closed without rewriting bytes.
  const unsupportedBytes = Buffer.from(JSON.stringify({
    schemaVersion: 99,
    byIdentity: {},
    revokedLifetimes: []
  }), 'utf8');
  await fs.writeFile(store.generationsPath, unsupportedBytes, { mode: 0o600 });
  await fs.chmod(store.generationsPath, 0o600);
  await assert.rejects(
    () => createTranscriptStore({ stateDir, blobs }).load(),
    /transcript_store_schema_unsupported/
  );
  assert.deepEqual(await fs.readFile(store.generationsPath), unsupportedBytes);

  // 4. Symlinked generations.json fails closed.
  const decoyPath = path.join(stateDir, 'decoy-generations.json');
  await fs.writeFile(decoyPath, originalBytes, { mode: 0o600 });
  await fs.rm(store.generationsPath, { force: true });
  await fs.symlink(decoyPath, store.generationsPath);
  await assert.rejects(
    () => createTranscriptStore({ stateDir, blobs }).load(),
    /transcript_store_corrupt_state/
  );

  // 5. Restore valid bytes; transient EIO on generations.json fails with transcript_store_io and recovers on retry without resetting to idle.
  await fs.rm(store.generationsPath, { force: true });
  await fs.writeFile(store.generationsPath, originalBytes, { mode: 0o600 });
  await fs.chmod(store.generationsPath, 0o600);

  const baseFs = createPrivateFileSystem();
  let failReadOnce = true;
  const ioStore = createTranscriptStore({
    stateDir,
    blobs,
    fileSystem: Object.freeze({
      ...baseFs,
      async readPrivateFile(targetPath, options) {
        if (targetPath === store.generationsPath && failReadOnce) {
          failReadOnce = false;
          throw Object.assign(new Error('injected transient read failure'), { code: 'EIO' });
        }
        return await baseFs.readPrivateFile(targetPath, options);
      }
    })
  });
  await assert.rejects(() => ioStore.load(), /transcript_store_io/);
  const recovered = await ioStore.getGenerationState(source.id);
  assert.equal(recovered.mutationGeneration, 1);
  assert.equal(recovered.mutationState, 'submission_uncertain');
});

test('generations.json replacement failures preserve in-memory state and uncertain recovery settles both metadata files', async (t) => {
  const stateDir = await tempDir(t, 'generations-replace-failure');
  const blobs = createPrivateLibraryBlobStore({ stateDir });
  const baseFs = createPrivateFileSystem();
  const settledPaths = [];
  let nextGenReplaceFailure = null;

  const fileSystem = Object.freeze({
    ...baseFs,
    async replaceFile(targetPath, bytes, options) {
      if (targetPath === store.generationsPath && nextGenReplaceFailure) {
        const failure = nextGenReplaceFailure;
        nextGenReplaceFailure = null;
        if (failure.applyBeforeThrow) {
          await baseFs.replaceFile(targetPath, bytes, options);
        }
        const error = new Error(failure.message || 'injected generations replace failure');
        error.code = failure.code;
        throw error;
      }
      return await baseFs.replaceFile(targetPath, bytes, options);
    },
    async settleReplacement(targetPath, options) {
      settledPaths.push(targetPath);
      return await baseFs.settleReplacement(targetPath, options);
    }
  });

  const store = createTranscriptStore({ stateDir, blobs, fileSystem });
  const url = 'https://chatgpt.com/c/6941a0b1-1234-4567-89ab-000000000099';
  const location = locationFromConversationUrl(url);
  const identity = identityFromOwnedLocation('profile-main', location);

  const source = await store.register({
    identity,
    label: 'Replace guard check',
    tags: [],
    key: 'replace-guard',
    target: { kind: 'owned-conversation', location }
  });
  const initialGen = await store.getGenerationState(source.id);
  assert.equal(initialGen.mutationGeneration, 0);
  assert.equal(initialGen.mutationState, 'idle');

  // 1. Pre-rename replacement failure on recordMutationStart rejects and does NOT mutate in-memory generationState.
  nextGenReplaceFailure = { code: 'private_replace_not_applied', applyBeforeThrow: false };
  await assert.rejects(
    () => store.recordMutationStart(identity, { expectedDocumentUrl: url }),
    /transcript_store_io/
  );
  const afterFailedStart = await store.getGenerationState(source.id);
  assert.equal(afterFailedStart.mutationGeneration, 0);
  assert.equal(afterFailedStart.mutationState, 'idle');

  // 2. Replacement failure on generations.json during guarded commitComplete triggers uncertain recovery across both metadata files.
  const snap = v2CaptureSnapshot({ url, text: 'Committed before sidecar failure' });
  const ref = await blobs.putSnapshot(snap);
  const attempt = await store.beginAttempt(source.id);
  nextGenReplaceFailure = { code: 'EIO', applyBeforeThrow: false };
  await assert.rejects(
    () => store.commitComplete(attempt.id, ref, snap.contentHash, {
      startGeneration: initialGen.mutationGeneration,
      sourceLifetimeId: initialGen.sourceLifetimeId
    }),
    /transcript_store_io/
  );

  settledPaths.length = 0;
  const visible = await store.getSource(source.id);
  assert.equal(visible.state, 'complete');
  assert.equal(visible.latestLiveSnapshot.hash, ref.hash);
  assert.ok(settledPaths.includes(store.statePath));
  assert.ok(settledPaths.includes(store.generationsPath));

  // 3. Replacement failure on generations.json during forget recovers cleanly and revokes the forgotten lifetime.
  const lifetimeBeforeForget = (await store.getGenerationState(source.id)).sourceLifetimeId;
  nextGenReplaceFailure = { code: 'private_replace_uncertain', applyBeforeThrow: false };
  await assert.rejects(
    () => store.forget(source.id, { force: true }),
    /transcript_store_io/
  );

  settledPaths.length = 0;
  const remaining = await store.list();
  assert.equal(remaining.length, 0);
  assert.ok(settledPaths.includes(store.statePath));
  assert.ok(settledPaths.includes(store.generationsPath));

  const retracked = await store.register({
    identity,
    label: 'Retracked after sidecar failure',
    tags: [],
    key: 'replace-guard',
    target: { kind: 'owned-conversation', location }
  });
  const newGen = await store.getGenerationState(retracked.id);
  assert.notEqual(newGen.sourceLifetimeId, lifetimeBeforeForget);

  const lateAttempt = await store.beginAttempt(retracked.id);
  await assert.rejects(
    () => store.commitComplete(lateAttempt.id, ref, snap.contentHash, {
      startGeneration: newGen.mutationGeneration,
      sourceLifetimeId: lifetimeBeforeForget
    }),
    /transcript_source_forgotten/
  );
});
