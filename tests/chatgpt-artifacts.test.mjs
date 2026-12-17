import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

import { identityFromOwnedLocation } from '../conversation-identity.mjs';
import { createPrivateLibraryBlobStore, makeTranscriptSnapshotV2 } from '../library-blob-store.mjs';
import { createLocalArtifactIndex } from '../local-artifact-index.mjs';
import { detectForbiddenSecret } from '../privacy-projection.mjs';
import { locationFromConversationUrl } from '../provider-location.mjs';
import {
  downloadChatGptConversationFiles,
  downloadChatGptFileViaPage,
  revalidateChatGptFileDescriptor
} from '../providers/chatgpt/artifacts.mjs';
import { projectChatGptBackendPages } from '../providers/chatgpt/backend-parser.mjs';

async function tempDir(t, name) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `agentify-cgpt-art-${name}-`));
  t.after(async () => await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

const CONV_ID = '6941a0b1-2222-4222-8333-444455556666';
const CONV_URL = `https://chatgpt.com/c/${CONV_ID}`;
const IDENTITY = identityFromOwnedLocation('profile-main', locationFromConversationUrl(CONV_URL));

function makeSampleLiveTurns({ userFileId = 'file_md_1', userFileBytes = 512, outImageId = 'sediment://file_img_1' } = {}) {
  const projected = projectChatGptBackendPages({
    pages: [{
      conversation_id: CONV_ID,
      page_info: { has_previous_page: false, has_next_page: false },
      messages: [
        {
          id: 'u-1',
          parent_id: null,
          author: { role: 'user' },
          content: { content_type: 'text', parts: ['Review spec.md'] },
          metadata: {
            turn_exchange_id: 'ex-1',
            attachments: [{ id: userFileId, name: 'spec.md', mime_type: 'text/markdown', size: userFileBytes }]
          }
        },
        {
          id: 'tool-1',
          parent_id: 'u-1',
          author: { role: 'tool' },
          content: {
            content_type: 'multimodal_text',
            parts: [{ content_type: 'image_asset_pointer', asset_pointer: outImageId, width: 1024, height: 768, metadata: { name: 'diagram.webp', mime_type: 'image/webp' } }]
          },
          metadata: { turn_exchange_id: 'ex-1' }
        },
        {
          id: 'a-1',
          parent_id: 'tool-1',
          author: { role: 'assistant' },
          content: { content_type: 'text', parts: ['Done reviewing.'] },
          metadata: { turn_exchange_id: 'ex-1' }
        }
      ]
    }],
    identity: IDENTITY,
    expectedConversationId: CONV_ID
  });
  return projected;
}

test('ca2 user attachments and assistant artifacts download via browser callback without mutating snapshot hashes', async (t) => {
  const stateDir = await tempDir(t, 'download');
  const outDir = path.join(stateDir, 'downloads');
  await fs.mkdir(outDir, { recursive: true });
  const blobs = createPrivateLibraryBlobStore({ stateDir });
  const localIndex = createLocalArtifactIndex({ stateDir });

  const live = makeSampleLiveTurns();
  const snapshot = makeTranscriptSnapshotV2({
    identity: IDENTITY,
    normalizedTranscript: live.normalized,
    origin: {
      kind: 'live-capture',
      conversationUrl: CONV_URL,
      captureEvidence: {
        topBoundary: true,
        bottomBoundary: true,
        orderedWindowStitching: true,
        scrollPasses: 0,
        windowCount: 1,
        messageCount: live.turns.length,
        providerIdCount: live.turns.length,
        byteCount: 128
      }
    },
    capturedAt: '2026-12-17T10:00:00.000Z'
  });
  const ref = await blobs.putSnapshot(snapshot);
  const userAtt = live.turns[0].attachments[0];
  const asstArt = live.turns[1].artifacts[0];

  const downloaded = await downloadChatGptConversationFiles({
    identity: IDENTITY,
    artifactKeys: [userAtt.fileKey, asstArt.fileKey],
    captureLiveState: async () => ({ identity: IDENTITY, turns: live.turns }),
    triggerBrowserDownload: async ({ descriptor, outDir: dir }) => {
      const target = path.join(dir, descriptor.name);
      await fs.writeFile(target, `content-of-${descriptor.name}`, 'utf8');
      return { path: target };
    },
    localArtifactIndex: localIndex,
    outDir
  });

  assert.equal(downloaded.results.length, 2);
  assert.equal(downloaded.results[0].status, 'saved');
  assert.equal(downloaded.results[0].ownership, 'user-attachment');
  assert.equal(downloaded.results[1].status, 'saved');
  assert.equal(downloaded.results[1].ownership, 'assistant-artifact');
  assert.equal(detectForbiddenSecret(JSON.stringify(downloaded)).forbidden, false);

  // Snapshot hashes are 100% immutable after download; local index holds both records.
  const afterBlob = await blobs.getSnapshot(ref);
  assert.equal(afterBlob.contentHash, snapshot.contentHash);
  assert.equal(afterBlob.snapshotHash, snapshot.snapshotHash);
  assert.ok(await localIndex.lookupByFileKey(userAtt.fileKey));
  assert.ok(await localIndex.lookupByFileKey(asstArt.fileKey));
});

test('replacing an asset at the same position fails closed with conversation_changed before browser download', async (t) => {
  const stateDir = await tempDir(t, 'drift');
  const outDir = path.join(stateDir, 'downloads');
  await fs.mkdir(outDir, { recursive: true });

  const original = makeSampleLiveTurns({ userFileId: 'file_md_v1', userFileBytes: 512 });
  const replaced = makeSampleLiveTurns({ userFileId: 'file_md_v2', userFileBytes: 999 });
  const staleDesc = { ...original.turns[0].attachments[0], turnId: original.turns[0].turnId };

  let browserTriggered = false;
  const outcome = await downloadChatGptConversationFiles({
    identity: IDENTITY,
    artifactKeys: [staleDesc.fileKey],
    expectedDescriptorsByKey: { [staleDesc.fileKey]: staleDesc },
    captureLiveState: async () => ({ identity: IDENTITY, turns: replaced.turns }),
    triggerBrowserDownload: async () => {
      browserTriggered = true;
      throw new Error('must_not_trigger');
    },
    outDir
  });

  assert.equal(browserTriggered, false, 'browser download must NOT trigger after fingerprint drift');
  assert.equal(outcome.results[0].status, 'failed');
  assert.equal(outcome.results[0].reason, 'conversation_changed');

  // Cross-account scope mismatch also fails closed.
  const otherAccount = identityFromOwnedLocation('profile-other', locationFromConversationUrl(CONV_URL));
  assert.throws(
    () => revalidateChatGptFileDescriptor({
      requestedKey: staleDesc.fileKey,
      expectedDescriptor: staleDesc,
      expectedIdentity: IDENTITY,
      liveIdentity: otherAccount,
      liveTurns: original.turns
    }),
    /conversation_scope_mismatch/
  );
});

test('downloadChatGptFileViaPage executes in-page fetch script cleanly and writes verified bytes without exposing signed URLs', async (t) => {
  const outDir = await tempDir(t, 'via-page');
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
  const page = {
    evaluate: async (script) => {
      const ctx = {
        AbortController,
        setTimeout,
        clearTimeout,
        Uint8Array,
        btoa: (str) => Buffer.from(str, 'binary').toString('base64'),
        encodeURIComponent,
        fetch: async (url) => {
          if (url === '/api/auth/session') {
            return { ok: true, json: async () => ({ accessToken: 'eyJ-secret-token' }) };
          }
          if (String(url).startsWith('/backend-api/estuary/content')) {
            return {
              ok: true,
              headers: new Map([['content-type', 'image/png'], ['content-length', String(pngBytes.length)]]),
              arrayBuffer: async () => pngBytes.buffer.slice(pngBytes.byteOffset, pngBytes.byteOffset + pngBytes.byteLength)
            };
          }
          return { ok: false, status: 404, headers: new Map() };
        }
      };
      return await vm.runInNewContext(script, ctx);
    }
  };
  const saved = await downloadChatGptFileViaPage(page, {
    assetId: 'sediment://file_img_test',
    conversationId: CONV_ID,
    fileName: 'generated-image.png',
    mime: 'image/png',
    outDir,
    maxBytesPerFile: 1024 * 1024,
    timeoutMs: 5_000
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.bytes, pngBytes.length);
  assert.equal(saved.mime, 'image/png');
  assert.deepEqual(await fs.readFile(saved.path), pngBytes);
  assert.equal(detectForbiddenSecret(JSON.stringify(saved)).forbidden, false);
});
