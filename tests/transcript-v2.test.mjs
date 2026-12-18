import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import * as artifactContract from '../conversation-artifact-contract.mjs';
import {
  computeAssetFingerprint,
  createConversationFileKeyV2,
  createTurnFileDescriptor,
  parseArtifactKey,
  parseTurnFileDescriptor,
  revalidationMatchesFileDescriptor
} from '../conversation-artifact-contract.mjs';
import { formatConversationIdentity, identityFromOwnedLocation } from '../conversation-identity.mjs';
import {
  LIBRARY_BLOB_SCHEMA_VERSION,
  LIBRARY_BLOB_SCHEMA_VERSION_V2,
  createPrivateLibraryBlobStore,
  makeTranscriptSnapshot,
  makeTranscriptSnapshotV2,
  projectSnapshotToQueryModel
} from '../library-blob-store.mjs';
import { createLocalArtifactIndex } from '../local-artifact-index.mjs';
import { conversationUrlForLocation, locationFromConversationUrl } from '../provider-location.mjs';
import {
  TRANSCRIPT_NORMALIZATION_VERSION_V2,
  deriveWindowComplete,
  normalizeLiveCapture,
  normalizeLiveCaptureV2
} from '../transcript-contract.mjs';
import { queryTranscript } from '../transcript-query.mjs';

async function tempDir(t, name) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `agentify-tv2-${name}-`));
  t.after(async () => await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

function makeProviderFixture(url, profileNamespace = 'profile-main') {
  const location = locationFromConversationUrl(url);
  const identity = identityFromOwnedLocation(profileNamespace, location);
  const normalized = normalizeLiveCaptureV2({
    identity,
    rawTurns: [
      {
        providerMessageId: 'msg-user-1',
        exchangeId: 'ex-1',
        role: 'user',
        createdAt: '2026-12-17T10:00:00.000Z',
        text: 'Summarize report_sig_v2.pdf',
        attachments: [
          {
            kind: 'file',
            name: 'report_sig_v2.pdf',
            mime: 'application/pdf',
            bytes: 4096,
            providerAssetId: 'file_upload_1',
            occurrenceWithinMessage: 0,
            provenance: 'backend',
            downloadStatus: 'downloadable'
          }
        ]
      },
      {
        providerMessageId: 'msg-asst-1',
        exchangeId: 'ex-1',
        parentTurnId: 'provider:msg-user-1',
        role: 'assistant',
        createdAt: '2026-12-17T10:00:12.000Z',
        text: 'Summary complete with generated chart.',
        modelMeta: { modelSlug: 'gpt-6.3-astra-wm', resolvedModelSlug: 'gpt-6.3-astra-wm', effort: 'high', surface: 'work' },
        artifacts: [
          {
            kind: 'image',
            name: 'chart.png',
            mime: 'image/png',
            bytes: 18200,
            width: 1024,
            height: 768,
            providerAssetId: 'sediment://file_out_1',
            occurrenceWithinMessage: 0,
            provenance: 'backend',
            downloadStatus: 'downloadable'
          }
        ]
      }
    ]
  });
  const origin = {
    kind: 'live-capture',
    conversationUrl: conversationUrlForLocation(location),
    captureEvidence: {
      topBoundary: true,
      bottomBoundary: true,
      orderedWindowStitching: true,
      scrollPasses: 0,
      windowCount: 1,
      messageCount: normalized.turns.length,
      providerIdCount: normalized.turns.length,
      byteCount: 256
    }
  };
  const observation = {
    captureSource: 'backend',
    completeness: {
      topBoundaryVerified: true,
      bottomBoundaryVerified: true,
      branchVerified: true,
      continuityVerified: true,
      byteBudgetExceeded: false,
      paginationMetadataValid: true
    },
    filesStateByTurn: {
      'provider:msg-user-1': 'observed',
      'provider:msg-asst-1': 'observed'
    },
    sources: { state: 'partial', reason: 'historical_turn_not_expanded' },
    toolUse: { state: 'unread', reason: 'historical_turn_not_expanded' }
  };
  return { identity, location, normalized, origin, observation };
}

test('transcript v2 stores, verifies, and projects ChatGPT, Gemini, and Kimi snapshots', async (t) => {
  const stateDir = await tempDir(t, 'multi-provider');
  const blobs = createPrivateLibraryBlobStore({ stateDir });
  const urls = [
    'https://chatgpt.com/c/6941a0b1-1111-4222-8333-444455556666',
    'https://gemini.google.com/u/1/app/0123456789abcdef',
    'https://www.kimi.com/chat/d5119f544a4282b90a070001'
  ];

  for (const url of urls) {
    const fixture = makeProviderFixture(url);
    const snapshot = makeTranscriptSnapshotV2({
      identity: fixture.identity,
      normalizedTranscript: fixture.normalized,
      origin: fixture.origin,
      observation: fixture.observation,
      capturedAt: '2026-12-17T10:01:00.000Z'
    });
    assert.equal(snapshot.schemaVersion, LIBRARY_BLOB_SCHEMA_VERSION_V2);
    assert.equal(snapshot.normalizationVersion, TRANSCRIPT_NORMALIZATION_VERSION_V2);

    const ref = await blobs.putSnapshot(snapshot);
    const loaded = await blobs.getSnapshot(ref);
    assert.deepEqual(loaded, snapshot);

    const model = projectSnapshotToQueryModel(loaded);
    assert.equal(model.identityKey, formatConversationIdentity(fixture.identity));
    assert.equal(model.turns[0].attachments.length, 1);
    assert.equal(model.turns[1].artifacts.length, 1);
    assert.match(model.turns[0].attachments[0].fileKey, /^ca2_[a-f0-9]{64}$/);
    assert.match(model.turns[1].artifacts[0].fileKey, /^ca2_[a-f0-9]{64}$/);
  }
});

test('local download registration enriches query responses without mutating contentHash or snapshotHash', async (t) => {
  const stateDir = await tempDir(t, 'local-index');
  const blobs = createPrivateLibraryBlobStore({ stateDir });
  const localIndex = createLocalArtifactIndex({ stateDir });
  const fixture = makeProviderFixture('https://chatgpt.com/c/6941a0b1-aaaa-4222-8333-444455556666');
  const snapshot = makeTranscriptSnapshotV2({
    identity: fixture.identity,
    normalizedTranscript: fixture.normalized,
    origin: fixture.origin,
    observation: fixture.observation,
    capturedAt: '2026-12-17T10:01:00.000Z'
  });
  const ref = await blobs.putSnapshot(snapshot);
  const artifactKey = snapshot.turns[1].artifacts[0].fileKey;

  const pageBefore = queryTranscript({
    ...projectSnapshotToQueryModel(snapshot),
    query: { direction: 'forward', limit: 1 }
  });
  assert.ok(pageBefore.nextCursor);

  const savedPath = path.join(stateDir, 'downloads', 'chart.png');
  await localIndex.recordDownload({
    fileKey: artifactKey,
    identity: fixture.identity,
    localArtifactId: 'art_local_01',
    path: savedPath,
    name: 'chart.png',
    kind: 'image',
    mime: 'image/png',
    bytes: 18200,
    sha256: 'a'.repeat(64)
  });

  // Snapshot blob hashes are completely unchanged after local download.
  const reloaded = await blobs.getSnapshot(ref);
  assert.equal(reloaded.contentHash, snapshot.contentHash);
  assert.equal(reloaded.snapshotHash, snapshot.snapshotHash);

  const lookupMap = await localIndex.lookupMany([artifactKey]);
  const pageAfter = queryTranscript({
    ...projectSnapshotToQueryModel(reloaded),
    localArtifactLookup: (key) => lookupMap.get(key) || null,
    query: { direction: 'forward', limit: 1, cursor: pageBefore.nextCursor }
  });
  assert.equal(pageAfter.turns.length, 1);
  assert.equal(pageAfter.turns[0].artifacts[0].localDownload.localArtifactId, 'art_local_01');
  assert.equal(pageAfter.turns[0].artifacts[0].localDownload.path, savedPath);
});

test('improving observation metadata keeps conversation contentHash identical', () => {
  const fixture = makeProviderFixture('https://gemini.google.com/app/abcdef0123456789');
  const snapA = makeTranscriptSnapshotV2({
    identity: fixture.identity,
    normalizedTranscript: fixture.normalized,
    origin: fixture.origin,
    observation: {
      ...fixture.observation,
      sources: { state: 'partial', reason: 'historical_turn_not_expanded' }
    },
    capturedAt: '2026-12-17T10:01:00.000Z'
  });
  const snapB = makeTranscriptSnapshotV2({
    identity: fixture.identity,
    normalizedTranscript: fixture.normalized,
    origin: fixture.origin,
    observation: {
      ...fixture.observation,
      sources: { state: 'complete', reason: null }
    },
    capturedAt: '2026-12-17T10:01:00.000Z'
  });
  assert.equal(snapA.contentHash, snapB.contentHash);
  assert.notEqual(snapA.snapshotHash, snapB.snapshotHash);
});

test('ca2 file keys isolate accounts, detect replacement assetFingerprint drift, and forbid guess provenance', () => {
  const kimiAi = identityFromOwnedLocation('profile-main', locationFromConversationUrl('https://www.kimi.ai/chat/shared-id'));
  const kimiCom = identityFromOwnedLocation('profile-main', locationFromConversationUrl('https://www.kimi.com/chat/shared-id'));

  const fpA = computeAssetFingerprint({ providerAssetId: 'f1', name: 'spec.md', mime: 'text/markdown', bytes: 100 });
  const fpB = computeAssetFingerprint({ providerAssetId: 'f2', name: 'spec.md', mime: 'text/markdown', bytes: 105 });
  assert.notEqual(fpA, fpB);

  const keyAi = createConversationFileKeyV2({
    identity: kimiAi,
    turnId: 'provider:m1',
    ownership: 'user-attachment',
    kind: 'file',
    occurrenceWithinMessage: 0,
    assetFingerprint: fpA
  });
  const keyCom = createConversationFileKeyV2({
    identity: kimiCom,
    turnId: 'provider:m1',
    ownership: 'user-attachment',
    kind: 'file',
    occurrenceWithinMessage: 0,
    assetFingerprint: fpA
  });
  assert.notEqual(keyAi, keyCom);
  assert.equal(parseArtifactKey(keyAi), keyAi);
  assert.equal(parseArtifactKey(`ca1_${'b'.repeat(64)}`), `ca1_${'b'.repeat(64)}`);

  const descA = createTurnFileDescriptor({
    identity: kimiAi,
    turnId: 'provider:m1',
    ownership: 'user-attachment',
    kind: 'file',
    name: 'spec.md',
    mime: 'text/markdown',
    bytes: 100,
    providerAssetId: 'f1',
    occurrenceWithinMessage: 0,
    provenance: 'backend',
    downloadStatus: 'downloadable'
  });
  const descReplaced = createTurnFileDescriptor({
    identity: kimiAi,
    turnId: 'provider:m1',
    ownership: 'user-attachment',
    kind: 'file',
    name: 'spec.md',
    mime: 'text/markdown',
    bytes: 105,
    providerAssetId: 'f2',
    occurrenceWithinMessage: 0,
    provenance: 'backend',
    downloadStatus: 'downloadable'
  });
  assert.equal(revalidationMatchesFileDescriptor(descA, descA), true);
  assert.equal(revalidationMatchesFileDescriptor(descA, descReplaced), false);

  assert.throws(
    () => parseTurnFileDescriptor({ ...descA, provenance: 'guess' }, { expectedIdentity: kimiAi, expectedTurnId: 'provider:m1' }),
    /invalid_provenance/
  );
  assert.throws(
    () => createTurnFileDescriptor({
      identity: kimiAi,
      turnId: 'provider:m1',
      ownership: 'user-attachment',
      kind: 'file',
      name: 'https://files.oaiusercontent.com/file?sig=secret',
      provenance: 'backend',
      downloadStatus: 'downloadable'
    }),
    /privacy_projection_forbidden/
  );
});

test('deriveWindowComplete requires every completeness invariant and rejects incomplete v2 live snapshots', () => {
  const allTrue = {
    topBoundaryVerified: true,
    bottomBoundaryVerified: true,
    branchVerified: true,
    continuityVerified: true,
    byteBudgetExceeded: false,
    paginationMetadataValid: true
  };
  assert.equal(deriveWindowComplete(allTrue), true);
  assert.equal(deriveWindowComplete({ ...allTrue, topBoundaryVerified: false }), false);
  assert.equal(deriveWindowComplete({ ...allTrue, bottomBoundaryVerified: false }), false);
  assert.equal(deriveWindowComplete({ ...allTrue, branchVerified: false }), false);
  assert.equal(deriveWindowComplete({ ...allTrue, continuityVerified: false }), false);
  assert.equal(deriveWindowComplete({ ...allTrue, byteBudgetExceeded: true }), false);
  assert.equal(deriveWindowComplete({ ...allTrue, paginationMetadataValid: false }), false);

  const fixture = makeProviderFixture('https://chatgpt.com/c/6941a0b1-bbbb-4222-8333-444455556666');
  assert.throws(() => makeTranscriptSnapshotV2({
    identity: fixture.identity,
    normalizedTranscript: fixture.normalized,
    origin: fixture.origin,
    observation: {
      ...fixture.observation,
      completeness: { ...allTrue, topBoundaryVerified: false }
    },
    capturedAt: '2026-12-17T10:01:00.000Z'
  }), /library_blob_invalid_snapshot/);
});

test('v1 blobs verify original bytes and hashes unchanged before query projection', async (t) => {
  const stateDir = await tempDir(t, 'v1-compat');
  const blobs = createPrivateLibraryBlobStore({ stateDir });
  const rawTurns = [
    { ordinal: 0, providerMessageId: 'v1-m1', role: 'user', text: 'Legacy prompt' },
    { ordinal: 1, providerMessageId: 'v1-m2', role: 'assistant', text: 'Legacy reply' }
  ];
  const capture = {
    status: 'complete',
    conversationUrl: 'https://chatgpt.com/c/legacy-v1-thread',
    capturedAt: '2026-07-30T12:00:00.000Z',
    rawTurns,
    evidence: {
      topBoundary: true,
      bottomBoundary: true,
      orderedWindowStitching: true,
      scrollPasses: 1,
      windowCount: 1,
      messageCount: rawTurns.length,
      providerIdCount: rawTurns.length,
      byteCount: rawTurns.reduce((total, turn) =>
        total + Buffer.byteLength(turn.role) + Buffer.byteLength(turn.text) + Buffer.byteLength(turn.providerMessageId), 0)
    }
  };
  const identity = identityFromOwnedLocation('profile-main', locationFromConversationUrl(capture.conversationUrl));
  const v1 = makeTranscriptSnapshot({
    identity,
    normalizedTranscript: normalizeLiveCapture(capture),
    origin: {
      kind: 'live-capture',
      conversationUrl: capture.conversationUrl,
      captureEvidence: capture.evidence
    },
    capturedAt: capture.capturedAt
  });
  assert.equal(v1.schemaVersion, LIBRARY_BLOB_SCHEMA_VERSION);
  const ref = await blobs.putSnapshot(v1);
  const loaded = await blobs.getSnapshot(ref);
  assert.deepEqual(loaded, v1);

  const projected = projectSnapshotToQueryModel(loaded);
  const queried = queryTranscript({ ...projected, query: { turnId: 'v1-m1', includeReply: true } });
  assert.equal(queried.turns.length, 2);
  assert.equal(queried.turns[0].filesState, 'enumeration_unverified');
  assert.deepEqual(queried.turns[0].attachments, []);
});

test('v2 surfaces enforce strict ca2 keys, local artifact index batches and refreshes on external disk changes, and blob cache preserves tamper detection', async (t) => {
  assert.equal(Object.hasOwn(artifactContract, 'createConversationArtifactKeyV2'), false);

  const stateDir = await tempDir(t, 'strict-ca2-and-cache');
  const blobs = createPrivateLibraryBlobStore({ stateDir });
  const localIndex = createLocalArtifactIndex({ stateDir });
  const fixture = makeProviderFixture('https://chatgpt.com/c/6941a0b1-eeee-4222-8333-444455556666');

  const validDesc = createTurnFileDescriptor({
    identity: fixture.identity,
    turnId: 'provider:msg-asst-1',
    ownership: 'assistant-artifact',
    kind: 'image',
    name: 'chart.png',
    mime: 'image/png',
    bytes: 1024,
    providerAssetId: 'file_1',
    occurrenceWithinMessage: 0,
    provenance: 'backend',
    downloadStatus: 'downloadable'
  });

  // 1. parseTurnFileDescriptor rejects ca1 keys and forged ca2 keys when identity/turnId are provided.
  assert.throws(
    () => parseTurnFileDescriptor(
      { ...validDesc, fileKey: `ca1_${'a'.repeat(64)}` },
      { expectedIdentity: fixture.identity, expectedTurnId: 'provider:msg-asst-1' }
    ),
    /invalid_artifact_key/
  );
  assert.throws(
    () => parseTurnFileDescriptor(
      { ...validDesc, fileKey: `ca2_${'f'.repeat(64)}` },
      { expectedIdentity: fixture.identity, expectedTurnId: 'provider:msg-asst-1' }
    ),
    /contradictory_artifact_key/
  );

  // 2. localArtifactIndex rejects ca1 keys, supports batched recordDownloads, and refreshes RAM cache after external disk edits.
  await assert.rejects(
    () => localIndex.recordDownload({
      fileKey: `ca1_${'b'.repeat(64)}`,
      identity: fixture.identity,
      localArtifactId: 'art_legacy',
      path: path.join(stateDir, 'downloads', 'legacy.bin'),
      name: 'legacy.bin',
      kind: 'file',
      mime: 'application/octet-stream',
      bytes: 12,
      sha256: 'c'.repeat(64)
    }),
    (err) => err?.code === 'invalid_local_artifact_record' && err?.data?.field === 'fileKey'
  );

  const secondDesc = createTurnFileDescriptor({
    identity: fixture.identity,
    turnId: 'provider:msg-asst-1',
    ownership: 'assistant-artifact',
    kind: 'file',
    name: 'data.csv',
    mime: 'text/csv',
    bytes: 256,
    providerAssetId: 'file_2',
    occurrenceWithinMessage: 1,
    provenance: 'backend',
    downloadStatus: 'downloadable'
  });
  const savedBatch = await localIndex.recordDownloads([
    {
      fileKey: validDesc.fileKey,
      identity: fixture.identity,
      localArtifactId: 'art_batch_1',
      path: path.join(stateDir, 'downloads', 'chart.png'),
      name: 'chart.png',
      kind: 'image',
      mime: 'image/png',
      bytes: 1024,
      sha256: '1'.repeat(64)
    },
    {
      fileKey: secondDesc.fileKey,
      identity: fixture.identity,
      localArtifactId: 'art_batch_2',
      path: path.join(stateDir, 'downloads', 'data.csv'),
      name: 'data.csv',
      kind: 'file',
      mime: 'text/csv',
      bytes: 256,
      sha256: '2'.repeat(64)
    }
  ]);
  assert.equal(savedBatch.length, 2);
  const lookedUp = await localIndex.lookupMany([validDesc.fileKey, secondDesc.fileKey]);
  assert.equal(lookedUp.get(validDesc.fileKey)?.localArtifactId, 'art_batch_1');
  assert.equal(lookedUp.get(secondDesc.fileKey)?.localArtifactId, 'art_batch_2');

  // External writer mutates index.json; existing localIndex instance observes the change without stale cache.
  const externalIndex = createLocalArtifactIndex({ stateDir });
  await externalIndex.recordDownload({
    fileKey: validDesc.fileKey,
    identity: fixture.identity,
    localArtifactId: 'art_external_override',
    path: path.join(stateDir, 'downloads', 'chart-v2.png'),
    name: 'chart-v2.png',
    kind: 'image',
    mime: 'image/png',
    bytes: 2048,
    sha256: '3'.repeat(64)
  });
  const refreshed = await localIndex.lookupByFileKey(validDesc.fileKey);
  assert.equal(refreshed?.localArtifactId, 'art_external_override');
  assert.equal(refreshed?.name, 'chart-v2.png');

  // 3. Blob store caches verified snapshots and still detects on-disk tampering.
  const snapshot = makeTranscriptSnapshotV2({
    identity: fixture.identity,
    normalizedTranscript: fixture.normalized,
    origin: fixture.origin,
    observation: fixture.observation,
    capturedAt: '2026-12-17T10:01:00.000Z'
  });
  const ref = await blobs.putSnapshot(snapshot);
  const read1 = await blobs.getSnapshot(ref);
  const read2 = await blobs.getSnapshot(ref);
  assert.strictEqual(read1, read2);

  const blobPath = blobs.pathFor(ref);
  const tamperedBytes = Buffer.from(await fs.readFile(blobPath));
  tamperedBytes[tamperedBytes.length - 1] = tamperedBytes[tamperedBytes.length - 1] === 0x7d ? 0x20 : 0x7d;
  await fs.chmod(blobPath, 0o600);
  await fs.writeFile(blobPath, tamperedBytes, { mode: 0o600 });
  await assert.rejects(() => blobs.getSnapshot(ref), /library_blob_corrupt/);
});

test('localArtifactIndex serializes concurrent readers and writers, guards cache against overlapping external writes, and supports removeByFileKey', async (t) => {
  const stateDir = await tempDir(t, 'local-index-concurrency');
  const localIndex = createLocalArtifactIndex({ stateDir });
  const externalIndex = createLocalArtifactIndex({ stateDir });
  const fixture = makeProviderFixture('https://chatgpt.com/c/6941a0b1-ffff-4222-8333-444455556666');

  const descA = createTurnFileDescriptor({
    identity: fixture.identity,
    turnId: 'provider:msg-asst-1',
    ownership: 'assistant-artifact',
    kind: 'image',
    name: 'a.png',
    mime: 'image/png',
    bytes: 512,
    providerAssetId: 'file_a',
    occurrenceWithinMessage: 0,
    provenance: 'backend',
    downloadStatus: 'downloadable'
  });
  const descB = createTurnFileDescriptor({
    identity: fixture.identity,
    turnId: 'provider:msg-asst-1',
    ownership: 'assistant-artifact',
    kind: 'file',
    name: 'b.csv',
    mime: 'text/csv',
    bytes: 256,
    providerAssetId: 'file_b',
    occurrenceWithinMessage: 1,
    provenance: 'backend',
    downloadStatus: 'downloadable'
  });

  await localIndex.recordDownload({
    fileKey: descA.fileKey,
    identity: fixture.identity,
    localArtifactId: 'art_a_v1',
    path: path.join(stateDir, 'downloads', 'a-v1.png'),
    name: 'a-v1.png',
    kind: 'image',
    mime: 'image/png',
    bytes: 512,
    sha256: '1'.repeat(64)
  });

  // 1. Interleaved concurrent reads and writes on the same instance never lose updates or return stale cached entries.
  const ops = [];
  for (let i = 0; i < 6; i += 1) {
    ops.push(localIndex.lookupByFileKey(descA.fileKey));
    ops.push(localIndex.recordDownload({
      fileKey: descA.fileKey,
      identity: fixture.identity,
      localArtifactId: `art_a_v${i + 2}`,
      path: path.join(stateDir, 'downloads', `a-v${i + 2}.png`),
      name: `a-v${i + 2}.png`,
      kind: 'image',
      mime: 'image/png',
      bytes: 512 + i,
      sha256: String(i + 2).repeat(64)
    }));
    ops.push(localIndex.lookupMany([descA.fileKey, descB.fileKey]));
  }
  await Promise.all(ops);
  assert.equal((await localIndex.lookupByFileKey(descA.fileKey))?.localArtifactId, 'art_a_v7');

  // 2. If an external writer updates index.json while localIndex is mid-read, localIndex does NOT cache the stale snapshot under the new stat signature.
  const freshReader = createLocalArtifactIndex({ stateDir });
  const origReadFile = fs.readFile;
  let injectedExternalWrite = false;
  t.mock.method(fs, 'readFile', async (filePath, ...rest) => {
    const content = await origReadFile(filePath, ...rest);
    if (!injectedExternalWrite && filePath === freshReader.indexPath) {
      injectedExternalWrite = true;
      await externalIndex.recordDownload({
        fileKey: descA.fileKey,
        identity: fixture.identity,
        localArtifactId: 'art_a_external_mid_read',
        path: path.join(stateDir, 'downloads', 'a-ext.png'),
        name: 'a-ext.png',
        kind: 'image',
        mime: 'image/png',
        bytes: 999,
        sha256: '9'.repeat(64)
      });
    }
    return content;
  });
  await freshReader.lookupByFileKey(descA.fileKey);
  assert.equal(injectedExternalWrite, true);
  // Subsequent lookup must observe the newer external write rather than stale RAM cache.
  const afterMidReadWrite = await freshReader.lookupByFileKey(descA.fileKey);
  assert.equal(afterMidReadWrite?.localArtifactId, 'art_a_external_mid_read');

  // 3. Direct removeByFileKey removes only the targeted entry, persists to disk, and returns false on absent/invalid keys.
  await localIndex.recordDownload({
    fileKey: descB.fileKey,
    identity: fixture.identity,
    localArtifactId: 'art_b_1',
    path: path.join(stateDir, 'downloads', 'b.csv'),
    name: 'b.csv',
    kind: 'file',
    mime: 'text/csv',
    bytes: 256,
    sha256: 'a'.repeat(64)
  });
  assert.equal(await localIndex.removeByFileKey('not-a-valid-key'), false);
  assert.equal(await localIndex.removeByFileKey(`ca2_${'0'.repeat(64)}`), false);
  assert.equal(await localIndex.removeByFileKey(descA.fileKey), true);
  assert.equal(await localIndex.removeByFileKey(descA.fileKey), false);
  assert.equal(await localIndex.lookupByFileKey(descA.fileKey), null);
  assert.equal((await localIndex.lookupByFileKey(descB.fileKey))?.localArtifactId, 'art_b_1');

  const reloaded = createLocalArtifactIndex({ stateDir });
  assert.equal(await reloaded.lookupByFileKey(descA.fileKey), null);
  assert.equal((await reloaded.lookupByFileKey(descB.fileKey))?.localArtifactId, 'art_b_1');
});
