import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteFile } from '../../fs-utils.mjs';

import {
  parseArtifactKey,
  revalidationMatchesFileDescriptor
} from '../../conversation-artifact-contract.mjs';
import {
  formatConversationIdentity,
  parseConversationIdentity,
  sameConversationIdentity
} from '../../conversation-identity.mjs';
import { assertNoForbiddenSecrets } from '../../privacy-projection.mjs';

const EXT_BY_MIME = Object.freeze({
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'application/pdf': '.pdf',
  'text/markdown': '.md',
  'text/plain': '.txt',
  'text/csv': '.csv',
  'application/json': '.json',
  'application/zip': '.zip'
});

function sanitizeOutputFileName(rawName, mime = null) {
  const base = path.basename(String(rawName || '').replace(/[\r\n\t\0\\/:*?"<>|]+/g, ' ').trim())
    .replace(/^\.+/, '')
    .slice(0, 160);
  const fallbackExt = EXT_BY_MIME[String(mime || '').toLowerCase().split(';')[0].trim()] || '';
  if (!base) return `artifact-${crypto.randomBytes(4).toString('hex')}${fallbackExt}`;
  if (!path.extname(base) && fallbackExt) return `${base}${fallbackExt}`;
  return base;
}

async function allocateOutputPath(outDir, rawName, mime = null) {
  const safeName = sanitizeOutputFileName(rawName, mime);
  const ext = path.extname(safeName);
  const stem = ext ? safeName.slice(0, -ext.length) : safeName;
  for (let i = 0; i < 100; i += 1) {
    const candidateName = i === 0 ? safeName : `${stem}-${i + 1}${ext}`;
    const candidate = path.join(outDir, candidateName);
    try {
      await fs.access(candidate);
    } catch {
      return candidate;
    }
  }
  return path.join(outDir, `${stem}-${crypto.randomBytes(4).toString('hex')}${ext}`);
}

function artifactError(code, data = {}) {
  const err = new Error(code);
  err.code = code;
  err.data = data;
  return err;
}

export async function removeOwnedDownloadFile(outDir, filePath) {
  const root = path.resolve(String(outDir || ''));
  const candidate = path.resolve(String(filePath || ''));
  const relative = path.relative(root, candidate);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return false;
  await fs.rm(candidate, { force: true }).catch(() => {});
  return true;
}

function collectTurnDescriptors(turns = []) {
  const byFileKey = new Map();
  const byTurnSlot = new Map();
  const list = Array.isArray(turns) ? turns : [];
  for (let turnIndex = 0; turnIndex < list.length; turnIndex += 1) {
    const turn = list[turnIndex];
    const allFiles = [
      ...(Array.isArray(turn.attachments) ? turn.attachments : []),
      ...(Array.isArray(turn.artifacts) ? turn.artifacts : [])
    ];
    for (const desc of allFiles) {
      if (!desc?.fileKey) continue;
      const entry = {
        turnId: turn.turnId,
        turnIndex: Number.isSafeInteger(turn.ordinal) ? turn.ordinal : turnIndex,
        exchangeId: turn.exchangeId ?? null,
        role: turn.role,
        descriptor: desc
      };
      byFileKey.set(desc.fileKey, entry);
      const slotKey = `${turn.turnId}::${desc.ownership}::${desc.kind}::${desc.occurrenceWithinMessage}`;
      byTurnSlot.set(slotKey, entry);
    }
  }
  return { byFileKey, byTurnSlot };
}

// Revalidates a requested `ca2_` descriptor against current live conversation
// turns BEFORE triggering any browser download. If an asset at the same
// turn/slot changed its `assetFingerprint` (same-position file replacement),
// fails closed with `conversation_changed`.
export function revalidateChatGptFileDescriptor({
  requestedKey,
  expectedDescriptor = null,
  expectedIdentity,
  liveIdentity = null,
  liveTurns = []
} = {}) {
  const key = parseArtifactKey(requestedKey, 'artifactKey', { allowV1: false, allowV2: true });
  const parsedExpectedIdentity = parseConversationIdentity(expectedIdentity);
  if (liveIdentity && !sameConversationIdentity(parsedExpectedIdentity, parseConversationIdentity(liveIdentity))) {
    throw artifactError('conversation_scope_mismatch', {
      expectedIdentity: formatConversationIdentity(parsedExpectedIdentity),
      actualIdentity: formatConversationIdentity(liveIdentity)
    });
  }

  const { byFileKey, byTurnSlot } = collectTurnDescriptors(liveTurns);
  const directMatch = byFileKey.get(key) || null;
  if (directMatch) {
    if (expectedDescriptor && !revalidationMatchesFileDescriptor(expectedDescriptor, directMatch.descriptor)) {
      throw artifactError('conversation_changed', {
        fileKey: key,
        turnId: directMatch.turnId,
        reason: 'asset_fingerprint_changed'
      });
    }
    return directMatch;
  }

  if (expectedDescriptor && expectedDescriptor.turnId) {
    const slotKey = `${expectedDescriptor.turnId}::${expectedDescriptor.ownership}::${expectedDescriptor.kind}::${expectedDescriptor.occurrenceWithinMessage}`;
    const slotMatch = byTurnSlot.get(slotKey) || null;
    if (slotMatch && !revalidationMatchesFileDescriptor(expectedDescriptor, slotMatch.descriptor)) {
      throw artifactError('conversation_changed', {
        fileKey: key,
        turnId: expectedDescriptor.turnId,
        reason: 'asset_replaced_at_position'
      });
    }
  }

  throw artifactError('not_found', { fileKey: key });
}

// Downloads verified `ca2_` user attachments or assistant artifacts through the
// browser-owned download callback, hashing saved bytes and recording local
// download metadata strictly in `localArtifactIndex` (never mutating snapshot
// `contentHash` or `snapshotHash`).
export async function downloadChatGptConversationFiles({
  identity,
  conversationUrl = null,
  providerConversationId = null,
  artifactKeys = [],
  expectedDescriptorsByKey = {},
  captureLiveState,
  triggerBrowserDownload,
  verifyAfterDownload = null,
  localArtifactIndex = null,
  outDir
} = {}) {
  const parsedIdentity = parseConversationIdentity(identity);
  if (typeof captureLiveState !== 'function') throw artifactError('download_capture_required');
  if (typeof triggerBrowserDownload !== 'function') throw artifactError('download_trigger_required');
  if (typeof outDir !== 'string' || !path.isAbsolute(outDir)) throw artifactError('invalid_out_dir');

  const live = await captureLiveState();
  const captureUnavailable = !live || live.captureUnavailable === true;
  const liveTurns = Array.isArray(live?.turns) ? live.turns : [];
  const liveIdentity = live?.identity || parsedIdentity;
  const results = [];
  const pendingIndexRecords = [];

  for (const rawKey of artifactKeys) {
    const key = parseArtifactKey(rawKey, 'artifactKey', { allowV1: false, allowV2: true });
    if (captureUnavailable) {
      results.push({
        fileKey: key,
        status: 'failed',
        reason: 'capture_unavailable'
      });
      continue;
    }
    const expectedDesc = expectedDescriptorsByKey?.[key] || null;
    try {
      const matched = revalidateChatGptFileDescriptor({
        requestedKey: key,
        expectedDescriptor: expectedDesc,
        expectedIdentity: parsedIdentity,
        liveIdentity,
        liveTurns
      });
      if (matched.descriptor.downloadStatus === 'unavailable_on_provider') {
        results.push({
          fileKey: key,
          status: 'failed',
          reason: 'unavailable_on_provider'
        });
        continue;
      }
      const downloaded = await triggerBrowserDownload({
        fileKey: key,
        turnId: matched.turnId,
        descriptor: matched.descriptor,
        outDir
      });
      if (typeof verifyAfterDownload === 'function') {
        const stillSameConversation = await verifyAfterDownload({
          fileKey: key,
          turnId: matched.turnId,
          descriptor: matched.descriptor
        }).catch(() => false);
        if (!stillSameConversation) {
          if (downloaded?.path) await removeOwnedDownloadFile(outDir, downloaded.path);
          results.push({
            fileKey: key,
            status: 'failed',
            reason: 'conversation_changed'
          });
          continue;
        }
      }
      if (!downloaded?.path) {
        results.push({
          fileKey: key,
          status: 'failed',
          reason: downloaded?.reason || 'download_failed',
          ...(downloaded?.maxBytes ? { maxBytes: downloaded.maxBytes } : {})
        });
        continue;
      }
      const hasPrecomputedHash =
        Number.isSafeInteger(downloaded.bytes) &&
        downloaded.bytes >= 0 &&
        typeof downloaded.sha256 === 'string' &&
        /^[a-f0-9]{64}$/.test(downloaded.sha256);
      let fileBytes = downloaded.bytes;
      let sha256 = downloaded.sha256;
      if (!hasPrecomputedHash) {
        const bytesBuf = await fs.readFile(downloaded.path);
        fileBytes = bytesBuf.length;
        sha256 = crypto.createHash('sha256').update(bytesBuf).digest('hex');
      }
      const localArtifactId = downloaded.localArtifactId || `art_${crypto.randomBytes(8).toString('hex')}`;
      const resolvedMime = downloaded.mime || matched.descriptor.mime || null;
      const providerMessageId = matched.turnId.startsWith('provider:')
        ? matched.turnId.slice('provider:'.length)
        : null;
      const provenance = {
        schemaVersion: 2,
        artifactKey: key,
        ...(conversationUrl ? { conversationUrl } : {}),
        provider: parsedIdentity.provider,
        profileScopeId: parsedIdentity.profileScopeId,
        providerConversationId: providerConversationId || parsedIdentity.providerConversationId,
        turnId: matched.turnId,
        providerMessageId,
        providerTurnIndex: matched.turnIndex,
        ...(matched.exchangeId ? { exchangeId: matched.exchangeId } : {}),
        ownership: matched.descriptor.ownership,
        occurrenceWithinMessage: matched.descriptor.occurrenceWithinMessage,
        assetFingerprint: matched.descriptor.assetFingerprint,
        name: matched.descriptor.name,
        kind: matched.descriptor.kind
      };
      pendingIndexRecords.push({
        fileKey: key,
        identity: parsedIdentity,
        localArtifactId,
        path: downloaded.path,
        name: matched.descriptor.name,
        kind: matched.descriptor.kind,
        mime: resolvedMime,
        bytes: fileBytes,
        sha256
      });
      results.push({
        fileKey: key,
        turnId: matched.turnId,
        ownership: matched.descriptor.ownership,
        kind: matched.descriptor.kind,
        name: matched.descriptor.name,
        mime: resolvedMime,
        status: 'saved',
        localArtifactId,
        path: downloaded.path,
        bytes: fileBytes,
        sha256,
        provenance
      });
    } catch (error) {
      results.push({
        fileKey: key,
        status: 'failed',
        reason: error?.code || error?.message || 'download_failed'
      });
    }
  }

  if (pendingIndexRecords.length > 0 && localArtifactIndex) {
    const recordedKeys = [];
    try {
      if (typeof localArtifactIndex.recordDownloads === 'function') {
        await localArtifactIndex.recordDownloads(pendingIndexRecords);
      } else if (typeof localArtifactIndex.recordDownload === 'function') {
        for (const record of pendingIndexRecords) {
          await localArtifactIndex.recordDownload(record);
          recordedKeys.push(record.fileKey);
        }
      }
    } catch (error) {
      if (typeof localArtifactIndex.removeByFileKey === 'function') {
        for (const key of recordedKeys) {
          await localArtifactIndex.removeByFileKey(key).catch(() => {});
        }
      }
      for (const record of pendingIndexRecords) {
        await removeOwnedDownloadFile(outDir, record.path);
      }
      throw error;
    }
  }

  const outcome = {
    identityKey: formatConversationIdentity(parsedIdentity),
    results
  };
  assertNoForbiddenSecrets(outcome, { field: 'downloadChatGptConversationFiles' });
  return outcome;
}

// Downloads a ChatGPT file or generated image strictly inside the authenticated
// chatgpt.com renderer without exposing session tokens or signed download URLs
// outside the browser process.
export async function downloadChatGptFileViaPage(page, {
  assetId,
  conversationId,
  fileName,
  mime = null,
  outDir,
  maxBytesPerFile = 100 * 1024 * 1024,
  timeoutMs = 20_000
} = {}) {
  const cleanAssetId = String(assetId || '').replace(/^(?:sediment|file-service):\/\//i, '').trim();
  if (!cleanAssetId) return { ok: false, reason: 'download_unavailable' };
  if (!page || typeof page.evaluate !== 'function') return { ok: false, reason: 'download_unavailable' };

  const cap = Math.max(1, Number(maxBytesPerFile) || 100 * 1024 * 1024);
  const timeout = Math.max(1, Math.floor(Number(timeoutMs) || 20_000));
  const hostTimeoutMs = timeout + Math.min(2_000, Math.max(25, Math.floor(timeout * 0.25)));

  const script = `(async () => {
    const assetId = ${JSON.stringify(cleanAssetId)};
    const convId = ${JSON.stringify(String(conversationId || ''))};
    const maxBytes = ${cap};
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ${timeout});
    try {
      let sess = null;
      try {
        const sessRes = await fetch('/api/auth/session', { credentials: 'include', signal: controller.signal });
        if (sessRes?.ok) sess = await sessRes.json().catch(() => null);
      } catch (error) {
        if (controller.signal.aborted || error?.name === 'AbortError') throw error;
      }
      if (controller.signal.aborted) return { ok: false, reason: 'timeout' };
      const authHeaders = sess?.accessToken ? { Authorization: 'Bearer ' + sess.accessToken } : {};

      const readBinaryResponse = async (res) => {
        if (!res || !res.ok) return null;
        const ct = String(res.headers?.get?.('content-type') || '').trim();
        if (ct.toLowerCase().startsWith('text/html')) return null;
        const lenHeader = Number(res.headers?.get?.('content-length') || '0');
        if (Number.isFinite(lenHeader) && lenHeader > maxBytes) {
          return { ok: false, reason: 'size_limit_exceeded', maxBytes };
        }
        const buf = await res.arrayBuffer();
        if (buf.byteLength === 0) return null;
        if (buf.byteLength > maxBytes) {
          return { ok: false, reason: 'size_limit_exceeded', maxBytes };
        }
        const bytes = new Uint8Array(buf);
        const chunks = [];
        for (let i = 0; i < bytes.length; i += 0x8000) {
          chunks.push(String.fromCharCode(...bytes.subarray(i, i + 0x8000)));
        }
        return {
          ok: true,
          base64: btoa(chunks.join('')),
          mime: ct ? ct.split(';')[0].trim() : null,
          bytes: bytes.length
        };
      };

      // Strategy 1: same-origin estuary endpoint (works for both uploads and generated images).
      try {
        const estUrl = '/backend-api/estuary/content?id=' + encodeURIComponent(assetId) +
          (convId ? '&conversation_id=' + encodeURIComponent(convId) : '');
        const estRes = await fetch(estUrl, { credentials: 'include', headers: authHeaders, signal: controller.signal });
        const out = await readBinaryResponse(estRes);
        if (out) return out;
      } catch (error) {
        if (controller.signal.aborted || error?.name === 'AbortError') throw error;
      }
      if (controller.signal.aborted) return { ok: false, reason: 'timeout' };

      // Strategy 2: resolve temporary download metadata in-page and fetch binary without returning the signed URL.
      try {
        const metaUrl = '/backend-api/files/download/' + encodeURIComponent(assetId) +
          (convId ? '?conversation_id=' + encodeURIComponent(convId) : '');
        const metaRes = await fetch(metaUrl, { credentials: 'include', headers: authHeaders, signal: controller.signal });
        if (metaRes.ok) {
          const meta = await metaRes.json().catch(() => null);
          const dlUrl = typeof meta?.download_url === 'string' && meta.download_url.startsWith('https://')
            ? meta.download_url
            : null;
          if (dlUrl) {
            if (controller.signal.aborted) return { ok: false, reason: 'timeout' };
            const binRes = await fetch(dlUrl, { signal: controller.signal });
            const out = await readBinaryResponse(binRes);
            if (out) return { ...out, suggestedName: typeof meta?.file_name === 'string' ? meta.file_name : null };
          }
        }
      } catch (error) {
        if (controller.signal.aborted || error?.name === 'AbortError') throw error;
      }
      if (controller.signal.aborted) return { ok: false, reason: 'timeout' };

      return { ok: false, reason: 'download_unavailable' };
    } catch (error) {
      return { ok: false, reason: controller.signal.aborted || error?.name === 'AbortError' ? 'timeout' : 'download_unavailable' };
    } finally {
      clearTimeout(timer);
    }
  })()`;

  let hostTimer = null;
  const fetched = await (async () => {
    try {
      const evalPromise = Promise.resolve().then(() => page.evaluate(script)).catch((error) => ({
        ok: false,
        reason: error?.name === 'AbortError' ? 'timeout' : 'download_unavailable'
      }));
      const hostTimeout = new Promise((resolve) => {
        hostTimer = setTimeout(() => resolve({ ok: false, reason: 'timeout' }), hostTimeoutMs);
      });
      return await Promise.race([evalPromise, hostTimeout]);
    } finally {
      clearTimeout(hostTimer);
    }
  })();

  if (!fetched?.ok) {
    return {
      ok: false,
      reason: fetched?.reason || 'download_unavailable',
      ...(fetched?.maxBytes ? { maxBytes: fetched.maxBytes } : {})
    };
  }
  const buffer = Buffer.from(String(fetched.base64 || ''), 'base64');
  if (buffer.length === 0) return { ok: false, reason: 'artifact_invalid' };
  if (buffer.length > cap) return { ok: false, reason: 'size_limit_exceeded', maxBytes: cap };

  await fs.mkdir(outDir, { recursive: true });
  const effectiveMime = fetched.mime || mime || null;
  const targetPath = await allocateOutputPath(outDir, fetched.suggestedName || fileName, effectiveMime);
  await atomicWriteFile(targetPath, buffer, { mode: 0o600 });
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  return {
    ok: true,
    path: targetPath,
    bytes: buffer.length,
    mime: effectiveMime,
    sha256
  };
}
