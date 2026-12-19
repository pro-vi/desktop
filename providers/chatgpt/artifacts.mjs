import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteFile } from '../../fs-utils.mjs';
import { dispatchCapturedDownload } from '../../browser-backend.mjs';
import { locationFromConversationUrl, parseChatGptEntryTarget } from './location.mjs';
import { chatgptMessageId, chatgptMessageRole } from './message-identity.mjs';
import {
  captureChatGptConversationV2,
  captureConversationBundle,
  chatgptFileCardName,
  chatgptMessageArea,
  chatgptOlderHistoryLoading,
  chatgptStepMessageArea
} from './capture.mjs';

import {
  parseArtifactKey,
  revalidationMatchesFileDescriptor
} from '../../conversation-artifact-contract.mjs';
import {
  formatConversationIdentity,
  identityFromOwnedLocation,
  providerConversationIdFromOwnedLocation,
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

async function removeOwnedDownloadFile(outDir, filePath) {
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

async function locateConversationArtifactTarget(page, descriptor, { timeoutMs = 20_000 } = {}) {
  const messageSelector = page.transcriptDependencySelector(
    'transcript-message',
    '[data-message-author-role]'
  );
  const ownerSelector = page.transcriptDependencySelector(
    'transcript-message-id',
    '[data-message-id]'
  );
  const turnOrdinalSelector = page.transcriptDependencySelector(
    'transcript-turn-ordinal',
    '[data-testid^="conversation-turn-"]'
  );
  const artifactDownloadSelector = page.transcriptDependencySelector(
    'conversation-artifact-download-button',
    'button[aria-label="Download file"]'
  );
  const artifactNamedButtonSelector = page.transcriptDependencySelector(
    'conversation-artifact-named-button',
    'button[aria-label]'
  );
  if (
    !messageSelector ||
    !ownerSelector ||
    !turnOrdinalSelector ||
    !artifactDownloadSelector ||
    !artifactNamedButtonSelector
  ) return { status: 'capture_unavailable' };
  const cap = Math.max(1_000, Math.min(60_000, Math.floor(Number(timeoutMs) || 20_000)));
  return await page.eval(`(async () => {
    const operation = 'locate-conversation-artifact';
    const target = ${JSON.stringify(descriptor)};
    const messageSelector = ${JSON.stringify(messageSelector)};
    const ownerSelector = ${JSON.stringify(ownerSelector)};
    const turnOrdinalSelector = ${JSON.stringify(turnOrdinalSelector)};
    const artifactDownloadSelector = ${JSON.stringify(artifactDownloadSelector)};
    const artifactNamedButtonSelector = ${JSON.stringify(artifactNamedButtonSelector)};
    const deadline = performance.now() + ${cap};
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const messageRole = ${chatgptMessageRole.toString()};
    const providerMessageId = ${chatgptMessageId.toString()};
    const cardName = ${chatgptFileCardName.toString()};
    const messageAreaFor = ${chatgptMessageArea.toString()};
    const stepArea = ${chatgptStepMessageArea.toString()};
    const olderHistoryLoadingIn = ${chatgptOlderHistoryLoading.toString()};
    // The search-unit markup has no turn ordinals: a card is found by its
    // message id, and the column-reverse message area is stepped, not
    // scrolled from a top at scrollTop 0.
    const searchUnitMarkup = document.querySelector?.('[data-chatgpt-search-unit-key]') != null &&
      document.querySelector?.(turnOrdinalSelector) == null;
    const served = (node) => {
      if (!node || node.isConnected === false || node.hidden === true) return false;
      if (node.getAttribute?.('aria-hidden') === 'true' || node.hasAttribute?.('inert')) return false;
      if (node.closest?.('[aria-hidden="true"], [inert]')) return false;
      try {
        const style = window.getComputedStyle?.(node);
        return style?.display !== 'none' && style?.visibility !== 'hidden' &&
          style?.visibility !== 'collapse' && style?.contentVisibility !== 'hidden';
      } catch {
        return false;
      }
    };
    const turnOrdinal = (owner) => {
      const matched = /^conversation-turn-(\d+)$/.exec(owner?.getAttribute?.('data-testid') || '');
      return matched ? Number(matched[1]) : null;
    };
    const messageId = (node) => providerMessageId(node, ownerSelector) || null;
    const isAssistant = (node) => String(messageRole(node) || '').trim().toLowerCase() === 'assistant';
    const messagesIn = (owner) => {
      const nodes = Array.from(owner?.querySelectorAll?.(messageSelector) || []);
      if (owner?.matches?.(messageSelector)) nodes.unshift(owner);
      return [...new Set(nodes)];
    };
    const artifactName = (scopeNode, downloadButton) => {
      let container = downloadButton?.parentElement || null;
      let depth = 0;
      while (container && container !== scopeNode && depth < 8) {
        const candidates = Array.from(container.querySelectorAll?.(artifactNamedButtonSelector) || [])
          .filter((candidate) => candidate !== downloadButton && served(candidate))
          .filter((candidate) => String(candidate.getAttribute?.('aria-label') || '').trim() !== 'Download file');
        if (candidates.length === 1) return cardName(candidates[0].getAttribute?.('aria-label'), container);
        if (candidates.length > 1) return null;
        container = container.parentElement;
        depth += 1;
      }
      return null;
    };
    const scrollParentFor = (node) => {
      let current = node?.parentElement || null;
      while (current) {
        try {
          const style = window.getComputedStyle?.(current);
          if (/(auto|scroll)/.test(String(style?.overflowY || '')) && current.scrollHeight > current.clientHeight) {
            return current;
          }
        } catch {}
        current = current.parentElement;
      }
      return document.scrollingElement || document.documentElement;
    };
    let quietPasses = 0;
    let searchDirection = 'up';
    while (performance.now() < deadline) {
      const owners = Array.from(document.querySelectorAll(turnOrdinalSelector)).filter(served);
      const exactMessages = Array.from(document.querySelectorAll(messageSelector))
        .filter(served)
        .filter(isAssistant)
        .filter((node) => messageId(node) === target.providerMessageId);
      if (exactMessages.length > 1) return { status: 'capture_unavailable' };
      const exactOwner = (searchUnitMarkup ? exactMessages[0] : null) ||
        exactMessages[0]?.closest?.(turnOrdinalSelector) ||
        owners.find((owner) => turnOrdinal(owner) === target.providerTurnIndex) || null;
      if (exactOwner) {
        const matchingMessages = (exactMessages.length ? exactMessages : messagesIn(exactOwner))
          .filter(served)
          .filter(isAssistant)
          .filter((node) => messageId(node) === target.providerMessageId);
        if (matchingMessages.length !== 1) return { status: 'capture_unavailable' };
        const downloads = Array.from(exactOwner.querySelectorAll?.(artifactDownloadSelector) || []).filter(served);
        const button = downloads[target.occurrenceWithinMessage] || null;
        if (!button) return { status: 'capture_unavailable' };
        const name = artifactName(exactOwner, button);
        if (name !== target.name) return { status: 'name_mismatch' };
        button.scrollIntoView?.({ block: 'center', inline: 'center' });
        await wait(80);
        const rectangle = button.getBoundingClientRect?.();
        if (
          Number(rectangle?.width || 0) > 0 &&
          Number(rectangle?.height || 0) > 0
        ) {
          return {
            status: 'found',
            x: rectangle.left + rectangle.width / 2,
            y: rectangle.top + rectangle.height / 2
          };
        }
      }
      if (searchUnitMarkup) {
        // Search every served window: up to the top, then down to the bottom.
        const nodes = Array.from(document.querySelectorAll(messageSelector));
        const area = messageAreaFor(nodes);
        const edge = searchDirection === 'up' ? nodes[0] : nodes[nodes.length - 1];
        const moved = stepArea(area, edge, searchDirection);
        await wait(200);
        if (moved) {
          quietPasses = 0;
          continue;
        }
        if (searchDirection === 'up' && olderHistoryLoadingIn(area, nodes[0])) {
          quietPasses = 0;
          await wait(300);
          continue;
        }
        quietPasses += 1;
        if (quietPasses >= 3) {
          if (searchDirection === 'down') return { status: 'not_found' };
          searchDirection = 'down';
          quietPasses = 0;
        }
        continue;
      }
      const ordinals = owners.map(turnOrdinal).filter(Number.isSafeInteger).sort((left, right) => left - right);
      const scroller = scrollParentFor(exactOwner || owners[0] || document.body);
      if (!scroller) return { status: 'capture_unavailable' };
      const before = Number(scroller.scrollTop || 0);
      const maximum = Math.max(0, Number(scroller.scrollHeight || 0) - Number(scroller.clientHeight || 0));
      const step = Math.max(240, Math.floor(Number(scroller.clientHeight || 0) * 0.8));
      const shouldMoveUp = ordinals.length === 0 || target.providerTurnIndex < ordinals[0];
      const next = shouldMoveUp
        ? Math.max(0, before - step)
        : Math.min(maximum, before + step);
      scroller.scrollTop = next;
      await wait(140);
      const after = Number(scroller.scrollTop || 0);
      quietPasses = Math.abs(after - before) < 0.5 ? quietPasses + 1 : 0;
      if (quietPasses >= 4) return { status: 'not_found' };
    }
    return { status: 'capture_unavailable' };
  })()`);
}

export async function downloadConversationArtifacts({ core, page }, {
  artifactKeys = [],
  maxFiles = 6,
  maxBytesPerFile = 100 * 1024 * 1024,
  timeoutMs = 20_000,
  profileScopeId = null,
  localArtifactIndex = null,
  outDir = path.join(core.stateDir, 'downloads')
} = {}) {
  const keys = Array.from(artifactKeys, String).slice(0, Math.max(0, Number(maxFiles) || 0));
  if (!keys.length) return [];
  let target;
  try {
    target = parseChatGptEntryTarget(await core.getUrl());
    if (target?.kind !== 'canonical-conversation') throw new Error('not_canonical');
  } catch {
    return keys.map((artifactKey) => ({ status: 'conversation_changed', artifactKey }));
  }
  const ownedLocation = locationFromConversationUrl(target.chatUrl);
  const providerConversationId = providerConversationIdFromOwnedLocation(ownedLocation);

  const v2Keys = keys.filter((k) => k.startsWith('ca2_'));
  const v1Keys = keys.filter((k) => !k.startsWith('ca2_'));
  const outcomeByKey = new Map();

  if (v2Keys.length > 0) {
    const effectiveProfileScopeId = typeof profileScopeId === 'string' && profileScopeId.trim()
      ? profileScopeId.trim()
      : core.profileNamespace || 'profile-main';
    const identity = identityFromOwnedLocation(effectiveProfileScopeId, ownedLocation);
    const v2Outcome = await downloadChatGptConversationFiles({
      identity,
      conversationUrl: target.chatUrl,
      providerConversationId,
      artifactKeys: v2Keys,
      localArtifactIndex,
      outDir,
      captureLiveState: async () => {
        const liveCapture = await captureChatGptConversationV2(core.chatPage, {
          mode: 'full',
          identity,
          preferBackend: true,
          maxCaptureBytes: 16 * 1024 * 1024,
          timeoutMs
        }).catch(() => null);
        const liveTurns = Array.isArray(liveCapture?.turns) ? liveCapture.turns : [];
        return liveTurns.length > 0
          ? { identity, turns: liveTurns }
          : { identity, turns: [], captureUnavailable: true };
      },
      triggerBrowserDownload: async ({ descriptor, outDir: dir }) => {
        const saved = await downloadChatGptFileViaPage(page, {
          assetId: descriptor.providerAssetId,
          conversationId: providerConversationId,
          fileName: descriptor.name,
          mime: descriptor.mime,
          outDir: dir,
          maxBytesPerFile,
          timeoutMs
        });
        return saved?.ok
          ? { path: saved.path, mime: saved.mime, bytes: saved.bytes, sha256: saved.sha256 }
          : {
              reason: saved?.reason || 'download_unavailable',
              ...(saved?.maxBytes ? { maxBytes: saved.maxBytes } : {})
            };
      },
      verifyAfterDownload: async () => {
        try {
          const postTarget = parseChatGptEntryTarget(await core.getUrl());
          if (postTarget?.kind !== 'canonical-conversation') return false;
          return providerConversationIdFromOwnedLocation(locationFromConversationUrl(postTarget.chatUrl)) === providerConversationId;
        } catch {
          return false;
        }
      }
    });
    for (const item of v2Outcome.results) {
      if (item.status === 'saved') {
        outcomeByKey.set(item.fileKey, {
          status: 'downloaded',
          artifactKey: item.fileKey,
          filePath: item.path,
          originalName: item.name,
          mime: item.mime || null,
          bytes: item.bytes,
          sha256: item.sha256,
          provenance: item.provenance
        });
      } else if (item.reason === 'conversation_changed' || item.reason === 'conversation_scope_mismatch') {
        outcomeByKey.set(item.fileKey, { status: 'conversation_changed', artifactKey: item.fileKey });
      } else if (item.reason === 'not_found') {
        outcomeByKey.set(item.fileKey, { status: 'not_found', artifactKey: item.fileKey });
      } else if (item.reason === 'size_limit_exceeded') {
        outcomeByKey.set(item.fileKey, {
          status: 'size_limit_exceeded',
          artifactKey: item.fileKey,
          maxBytes: item.maxBytes || maxBytesPerFile
        });
      } else {
        const reason = item.reason === 'unavailable_on_provider'
          ? 'download_unavailable'
          : (item.reason || 'download_unavailable');
        outcomeByKey.set(item.fileKey, { status: 'download_failed', artifactKey: item.fileKey, reason });
      }
    }
    if (v1Keys.length === 0) {
      return keys.map((k) => outcomeByKey.get(k) || { status: 'not_found', artifactKey: k });
    }
  }

  const bundle = await captureConversationBundle(core.chatPage, {
    maxCaptureBytes: 16 * 1024 * 1024,
    providerConversationId
  });
  if (bundle.artifactInventory.status !== 'complete') {
    return keys.map((artifactKey) => outcomeByKey.get(artifactKey) || ({
      status: 'download_failed',
      artifactKey,
      reason: 'capture_unavailable'
    }));
  }
  const descriptorByKey = new Map(
    bundle.artifactInventory.items.map((descriptor) => [descriptor.artifactKey, descriptor])
  );
  const outcomes = [];
  for (const artifactKey of v1Keys) {
    const descriptor = descriptorByKey.get(artifactKey);
    if (!descriptor) {
      outcomes.push({ status: 'not_found', artifactKey });
      continue;
    }
    const firstTarget = await locateConversationArtifactTarget(core.chatPage, descriptor, { timeoutMs });
    if (firstTarget?.status !== 'found') {
      outcomes.push({
        status: firstTarget?.status === 'name_mismatch' || firstTarget?.status === 'capture_unavailable'
          ? 'download_failed'
          : 'not_found',
        artifactKey,
        ...(firstTarget?.status === 'name_mismatch'
          ? { reason: 'name_mismatch' }
          : firstTarget?.status === 'capture_unavailable'
            ? { reason: 'capture_unavailable' }
            : {})
      });
      continue;
    }
    if (typeof page?.beginDownloadCapture !== 'function') {
      outcomes.push({ status: 'download_failed', artifactKey, reason: 'download_unavailable' });
      continue;
    }
    const capture = page.beginDownloadCapture({
      timeoutMs,
      outDir,
      maxBytes: maxBytesPerFile
    });
    const captureReady = await capture.ready;
    if (!captureReady) {
      await capture.outcome;
      outcomes.push({ status: 'download_failed', artifactKey, reason: 'download_unavailable' });
      continue;
    }
    const stableTarget = await locateConversationArtifactTarget(core.chatPage, descriptor, {
      timeoutMs: Math.min(timeoutMs, 5_000)
    });
    let currentConversationId = null;
    try {
      const currentTarget = parseChatGptEntryTarget(await core.getUrl());
      if (currentTarget?.kind === 'canonical-conversation') {
        currentConversationId = providerConversationIdFromOwnedLocation(
          locationFromConversationUrl(currentTarget.chatUrl)
        );
      }
    } catch {}
    if (currentConversationId !== providerConversationId) {
      capture.cancel?.();
      await capture.outcome;
      outcomes.push({ status: 'conversation_changed', artifactKey });
      continue;
    }
    if (stableTarget?.status !== 'found') {
      capture.cancel?.();
      await capture.outcome;
      outcomes.push({
        status: stableTarget?.status === 'name_mismatch' || stableTarget?.status === 'capture_unavailable'
          ? 'download_failed'
          : 'not_found',
        artifactKey,
        ...(stableTarget?.status === 'name_mismatch'
          ? { reason: 'name_mismatch' }
          : stableTarget?.status === 'capture_unavailable'
            ? { reason: 'capture_unavailable' }
            : {})
      });
      continue;
    }
    const downloaded = await dispatchCapturedDownload(capture, (beforeInput) =>
      core.chatPage.clickAt(stableTarget.x, stableTarget.y, beforeInput)
    );
    if (downloaded?.status === 'size_limit_exceeded') {
      outcomes.push({
        status: 'size_limit_exceeded',
        artifactKey,
        maxBytes: downloaded.maxBytes
      });
      continue;
    }
    if (downloaded?.status !== 'completed') {
      outcomes.push({
        status: 'download_failed',
        artifactKey,
        reason: downloaded?.status === 'timeout'
          ? 'timeout'
          : downloaded?.status === 'unavailable'
            ? 'download_unavailable'
            : 'interrupted'
      });
      continue;
    }
    const suggestedName = String(downloaded.suggestedName || downloaded.name || '').trim();
    if (suggestedName !== descriptor.name) {
      await removeOwnedDownloadFile(outDir, downloaded.path);
      outcomes.push({ status: 'download_failed', artifactKey, reason: 'name_mismatch' });
      continue;
    }
    outcomes.push({
      status: 'downloaded',
      artifactKey,
      filePath: downloaded.path,
      originalName: descriptor.name,
      mime: downloaded.mime || null,
      provenance: {
        schemaVersion: descriptor.schemaVersion,
        artifactKey,
        conversationUrl: target.chatUrl,
        providerConversationId: descriptor.providerConversationId,
        providerMessageId: descriptor.providerMessageId,
        providerTurnIndex: descriptor.providerTurnIndex,
        occurrenceWithinMessage: descriptor.occurrenceWithinMessage,
        name: descriptor.name,
        kind: descriptor.kind
      }
    });
  }
  for (const outcome of outcomes) {
    if (outcome?.artifactKey) outcomeByKey.set(outcome.artifactKey, outcome);
  }
  return keys.map((k) => outcomeByKey.get(k) || { status: 'not_found', artifactKey: k });
}
