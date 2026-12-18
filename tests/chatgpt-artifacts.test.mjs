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

test('downloadChatGptFileViaPage returns timeout on Strategy 1 abort without running Strategy 2, supports Strategy 2 fallback, and bounds hung evaluate calls', async (t) => {
  const outDir = await tempDir(t, 'via-page-timeouts');

  // 1. Strategy 1 AbortError returns timeout immediately without attempting Strategy 2.
  const strategy1Urls = [];
  const abortPage = {
    evaluate: async (script) => vm.runInNewContext(script, {
      AbortController,
      setTimeout,
      clearTimeout,
      Uint8Array,
      btoa: (str) => Buffer.from(str, 'binary').toString('base64'),
      encodeURIComponent,
      fetch: async (url, { signal } = {}) => {
        strategy1Urls.push(String(url));
        if (url === '/api/auth/session') {
          return { ok: true, json: async () => ({ accessToken: 'tok' }) };
        }
        if (String(url).startsWith('/backend-api/estuary/content')) {
          return await new Promise((_, reject) => {
            const fail = () => {
              const err = new Error('The operation was aborted');
              err.name = 'AbortError';
              reject(err);
            };
            if (signal?.aborted) fail();
            else signal?.addEventListener?.('abort', fail, { once: true });
          });
        }
        throw new Error('strategy_2_must_not_run_after_abort');
      }
    })
  };
  const timedOut1 = await downloadChatGptFileViaPage(abortPage, {
    assetId: 'file_slow_1',
    conversationId: CONV_ID,
    fileName: 'slow.bin',
    outDir,
    timeoutMs: 30
  });
  assert.deepEqual(timedOut1, { ok: false, reason: 'timeout' });
  assert.equal(strategy1Urls.some((u) => u.startsWith('/backend-api/files/download/')), false);

  // 2. Strategy 2 succeeds when Strategy 1 returns 404, and never leaks the signed download URL.
  const pdfBytes = Buffer.from('%PDF-1.7 sample');
  const strategy2Page = {
    evaluate: async (script) => vm.runInNewContext(script, {
      AbortController,
      setTimeout,
      clearTimeout,
      Uint8Array,
      btoa: (str) => Buffer.from(str, 'binary').toString('base64'),
      encodeURIComponent,
      fetch: async (url) => {
        if (url === '/api/auth/session') return { ok: true, json: async () => ({ accessToken: 'tok' }) };
        if (String(url).startsWith('/backend-api/estuary/content')) return { ok: false, status: 404, headers: new Map() };
        if (String(url).startsWith('/backend-api/files/download/')) {
          return {
            ok: true,
            json: async () => ({
              download_url: 'https://files.oaiusercontent.com/file?sig=SECRET_SIGNED_TOKEN',
              file_name: 'summary.pdf'
            })
          };
        }
        if (String(url).startsWith('https://files.oaiusercontent.com/')) {
          return {
            ok: true,
            headers: new Map([['content-type', 'application/pdf'], ['content-length', String(pdfBytes.length)]]),
            arrayBuffer: async () => pdfBytes.buffer.slice(pdfBytes.byteOffset, pdfBytes.byteOffset + pdfBytes.byteLength)
          };
        }
        return { ok: false, status: 404, headers: new Map() };
      }
    })
  };
  const fallbackSaved = await downloadChatGptFileViaPage(strategy2Page, {
    assetId: 'file_fallback_2',
    conversationId: CONV_ID,
    fileName: 'fallback.bin',
    outDir,
    timeoutMs: 1_000
  });
  assert.equal(fallbackSaved.ok, true);
  assert.equal(path.basename(fallbackSaved.path), 'summary.pdf');
  assert.equal(fallbackSaved.mime, 'application/pdf');
  assert.deepEqual(await fs.readFile(fallbackSaved.path), pdfBytes);
  assert.equal(JSON.stringify(fallbackSaved).includes('SECRET_SIGNED_TOKEN'), false);

  // 3. Strategy 2 AbortError also propagates as timeout rather than download_unavailable.
  const strategy2TimeoutPage = {
    evaluate: async (script) => vm.runInNewContext(script, {
      AbortController,
      setTimeout,
      clearTimeout,
      Uint8Array,
      btoa: (str) => Buffer.from(str, 'binary').toString('base64'),
      encodeURIComponent,
      fetch: async (url, { signal } = {}) => {
        if (url === '/api/auth/session') return { ok: true, json: async () => ({}) };
        if (String(url).startsWith('/backend-api/estuary/content')) return { ok: false, status: 404, headers: new Map() };
        if (String(url).startsWith('/backend-api/files/download/')) {
          return await new Promise((_, reject) => {
            const fail = () => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            };
            if (signal?.aborted) fail();
            else signal?.addEventListener?.('abort', fail, { once: true });
          });
        }
        return { ok: false, status: 404, headers: new Map() };
      }
    })
  };
  const timedOut2 = await downloadChatGptFileViaPage(strategy2TimeoutPage, {
    assetId: 'file_slow_2',
    conversationId: CONV_ID,
    fileName: 'slow2.bin',
    outDir,
    timeoutMs: 30
  });
  assert.deepEqual(timedOut2, { ok: false, reason: 'timeout' });

  // 4. Host-side timeout guard bounds a hung page.evaluate call.
  const hungPage = {
    evaluate: async () => await new Promise(() => {})
  };
  const startedAt = Date.now();
  const hostTimedOut = await downloadChatGptFileViaPage(hungPage, {
    assetId: 'file_hung',
    conversationId: CONV_ID,
    fileName: 'hung.bin',
    outDir,
    timeoutMs: 30
  });
  assert.deepEqual(hostTimedOut, { ok: false, reason: 'timeout' });
  assert.equal(Date.now() - startedAt < 500, true);
});

test('downloadChatGptConversationFiles reuses precomputed hash/bytes and unlinks newly downloaded files when recordDownloads fails', async (t) => {
  const stateDir = await tempDir(t, 'prehash-and-cleanup');
  const outDir = path.join(stateDir, 'downloads');
  await fs.mkdir(outDir, { recursive: true });

  const live = makeSampleLiveTurns();
  const userKey = live.turns[0].attachments[0].fileKey;
  const imgKey = live.turns[1].artifacts[0].fileKey;

  // 1. Precomputed bytes + sha256 from triggerBrowserDownload are reused without re-reading the downloaded file.
  const prePath = path.join(outDir, 'prehashed-spec.md');
  await fs.writeFile(prePath, 'prehashed-body', 'utf8');
  const preHash = 'e'.repeat(64);
  const origReadFile = fs.readFile;
  let readDownloadedCount = 0;
  t.mock.method(fs, 'readFile', async (filePath, ...rest) => {
    if (filePath === prePath) readDownloadedCount += 1;
    return await origReadFile(filePath, ...rest);
  });

  const localIndex = createLocalArtifactIndex({ stateDir });
  const reusedOutcome = await downloadChatGptConversationFiles({
    identity: IDENTITY,
    conversationUrl: CONV_URL,
    providerConversationId: CONV_ID,
    artifactKeys: [userKey],
    localArtifactIndex: localIndex,
    outDir,
    captureLiveState: async () => ({ identity: IDENTITY, turns: live.turns }),
    triggerBrowserDownload: async () => ({
      path: prePath,
      mime: 'text/markdown',
      bytes: 14,
      sha256: preHash
    })
  });
  assert.equal(reusedOutcome.results[0].status, 'saved');
  assert.equal(reusedOutcome.results[0].bytes, 14);
  assert.equal(reusedOutcome.results[0].sha256, preHash);
  assert.equal(readDownloadedCount, 0, 'valid precomputed bytes and sha256 must skip fs.readFile');

  // 2. When localArtifactIndex.recordDownloads throws, newly downloaded files in that batch are unlinked from outDir before rethrowing.
  const cleanupPathA = path.join(outDir, 'batch-fail-a.md');
  const cleanupPathB = path.join(outDir, 'batch-fail-b.webp');
  await assert.rejects(
    () => downloadChatGptConversationFiles({
      identity: IDENTITY,
      conversationUrl: CONV_URL,
      providerConversationId: CONV_ID,
      artifactKeys: [userKey, imgKey],
      localArtifactIndex: {
        recordDownloads: async () => {
          throw new Error('simulated_index_write_failure');
        }
      },
      outDir,
      captureLiveState: async () => ({ identity: IDENTITY, turns: live.turns }),
      triggerBrowserDownload: async ({ fileKey }) => {
        const target = fileKey === userKey ? cleanupPathA : cleanupPathB;
        await fs.writeFile(target, 'temp-download', 'utf8');
        return { path: target, mime: 'application/octet-stream', bytes: 13, sha256: 'd'.repeat(64) };
      }
    }),
    /simulated_index_write_failure/
  );
  await assert.rejects(() => fs.access(cleanupPathA), /ENOENT/);
  await assert.rejects(() => fs.access(cleanupPathB), /ENOENT/);
});
