import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  computeAssetFingerprint,
  createConversationFileKeyV2,
  createTurnFileDescriptor,
  parseArtifactKey,
  parseTurnFileDescriptor,
  revalidationMatchesFileDescriptor
} from '../conversation-artifact-contract.mjs';
import { identityFromOwnedLocation, canonicalIdentityKey } from '../conversation-identity.mjs';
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
    assert.equal(model.identityKey, canonicalIdentityKey(fixture.identity));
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
