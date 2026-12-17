import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import {
  parseArtifactKey,
  revalidationMatchesFileDescriptor
} from '../../conversation-artifact-contract.mjs';
import {
  canonicalIdentityKey,
  parseConversationIdentity,
  sameConversationIdentity
} from '../../conversation-identity.mjs';
import { assertNoForbiddenSecrets } from '../../privacy-projection.mjs';

function artifactError(code, data = {}) {
  const err = new Error(code);
  err.code = code;
  err.data = data;
  return err;
}

function collectTurnDescriptors(turns = []) {
  const byFileKey = new Map();
  const byTurnSlot = new Map();
  for (const turn of Array.isArray(turns) ? turns : []) {
    const allFiles = [
      ...(Array.isArray(turn.attachments) ? turn.attachments : []),
      ...(Array.isArray(turn.artifacts) ? turn.artifacts : [])
    ];
    for (const desc of allFiles) {
      if (!desc?.fileKey) continue;
      const entry = { turnId: turn.turnId, role: turn.role, descriptor: desc };
      byFileKey.set(desc.fileKey, entry);
      const slotKey = `${turn.turnId}::${desc.ownership}::${desc.kind}::${desc.occurrenceWithinMessage}`;
      byTurnSlot.set(slotKey, entry);
    }
  }
  return { byFileKey, byTurnSlot };
}

// Revalidates a requested `ca2_` (or legacy `ca1_`) descriptor against current
// live conversation turns BEFORE triggering any browser download. If an asset
// at the same turn/slot changed its `assetFingerprint` (same-position file
// replacement), fails closed with `conversation_changed`.
export function revalidateChatGptFileDescriptor({
  requestedKey,
  expectedDescriptor = null,
  expectedIdentity,
  liveIdentity = null,
  liveTurns = []
} = {}) {
  const key = parseArtifactKey(requestedKey, 'artifactKey', { allowV2: true });
  const parsedExpectedIdentity = parseConversationIdentity(expectedIdentity);
  if (liveIdentity && !sameConversationIdentity(parsedExpectedIdentity, parseConversationIdentity(liveIdentity))) {
    throw artifactError('conversation_scope_mismatch', {
      expectedIdentity: canonicalIdentityKey(parsedExpectedIdentity),
      actualIdentity: canonicalIdentityKey(liveIdentity)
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
  artifactKeys = [],
  expectedDescriptorsByKey = {},
  captureLiveState,
  triggerBrowserDownload,
  localArtifactIndex = null,
  outDir
} = {}) {
  const parsedIdentity = parseConversationIdentity(identity);
  if (typeof captureLiveState !== 'function') throw artifactError('download_capture_required');
  if (typeof triggerBrowserDownload !== 'function') throw artifactError('download_trigger_required');
  if (typeof outDir !== 'string' || !path.isAbsolute(outDir)) throw artifactError('invalid_out_dir');

  const live = await captureLiveState();
  const liveTurns = Array.isArray(live?.turns) ? live.turns : [];
  const liveIdentity = live?.identity || parsedIdentity;
  const results = [];

  for (const rawKey of artifactKeys) {
    const key = parseArtifactKey(rawKey, 'artifactKey', { allowV2: true });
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
      if (!downloaded?.path) {
        results.push({
          fileKey: key,
          status: 'failed',
          reason: downloaded?.reason || 'download_failed'
        });
        continue;
      }
      const bytesBuf = await fs.readFile(downloaded.path);
      const sha256 = crypto.createHash('sha256').update(bytesBuf).digest('hex');
      const localArtifactId = downloaded.localArtifactId || `art_${crypto.randomBytes(8).toString('hex')}`;
      if (localArtifactIndex && typeof localArtifactIndex.recordDownload === 'function') {
        await localArtifactIndex.recordDownload({
          fileKey: key,
          identity: parsedIdentity,
          localArtifactId,
          path: downloaded.path,
          name: matched.descriptor.name,
          kind: matched.descriptor.kind,
          mime: matched.descriptor.mime,
          bytes: bytesBuf.length,
          sha256
        });
      }
      results.push({
        fileKey: key,
        turnId: matched.turnId,
        ownership: matched.descriptor.ownership,
        kind: matched.descriptor.kind,
        name: matched.descriptor.name,
        status: 'saved',
        localArtifactId,
        path: downloaded.path,
        bytes: bytesBuf.length,
        sha256
      });
    } catch (error) {
      results.push({
        fileKey: key,
        status: 'failed',
        reason: error?.code || error?.message || 'download_failed'
      });
    }
  }

  const outcome = {
    identityKey: canonicalIdentityKey(parsedIdentity),
    results
  };
  assertNoForbiddenSecrets(outcome, { field: 'downloadChatGptConversationFiles' });
  return outcome;
}
