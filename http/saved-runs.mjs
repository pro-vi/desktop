import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { assertSameDotBinding, parseDotRunFields } from '../chatgpt-recipient.mjs';
import { artifactsRoot, assertArtifactFileReady } from '../artifact-store.mjs';
import { assertWithin } from '../path-containment.mjs';
import { identityFromOwnedLocation } from '../conversation-identity.mjs';
import { conversationUrlForLocation, derivedChatKey, locationFromConversationUrl } from '../provider-location.mjs';
import { assertQueryableSite } from '../providers/descriptors.mjs';
import { scopedConversationKeyFromUrl } from './conversation-locations.mjs';
import { runRecordPath } from '../run-store.mjs';
import { answerWarnings, transcriptAnswerId, withoutAnswerPreview } from '../run-lifecycle.mjs';
import { assertNoForbiddenSecrets } from '../privacy-projection.mjs';
import {
  endOffset, findTextOccurrence, searchFitsPreview, textMatchExcerpt, transcriptSearchPattern, TRANSCRIPT_SEARCH_PREVIEW_CHARS
} from '../transcript-query.mjs';
import { atomicWriteFile } from '../fs-utils.mjs';
import { positiveIntOr } from './request-fields.mjs';
import { successLabel } from './run-outcomes.mjs';
import { modeFieldsFromUsage, queryUsageForResult } from './answer-mode.mjs';

// Reads a saved run and its output, reopens its tab, and rechecks its answer
// mode.

const compactRunViewRequested = (body = {}) => {
  if (body.full === false || body.compact === true) return true;
  const view = String(body.view || '').trim().toLowerCase();
  return view === 'summary' || view === 'compact' || view === 'poll';
};

const outputManifestForRun = (run) => {
  const queryManifest = run?.outputManifest && typeof run.outputManifest === 'object' ? run.outputManifest : null;
  const researchManifest = run?.researchMeta?.outputManifest && typeof run.researchMeta.outputManifest === 'object'
    ? run.researchMeta.outputManifest
    : null;
  const hasOutputPath = (manifest) => !!String(manifest?.responsePath || manifest?.exportedMarkdownPath || '').trim();
  if (hasOutputPath(queryManifest)) return queryManifest;
  if (hasOutputPath(researchManifest)) return researchManifest;
  return queryManifest || researchManifest || null;
};

// Verify the entire original before returning even a prefix. The HTTP
// reader and the offline archive each enforce their own file boundaries.
export async function verifiedAnswer(run, readBytes) {
  const receipt = run.completionReceipt;
  if (run.status !== 'success' || !['query', 'research'].includes(run.kind) || !receipt || run.recipient?.kind === 'dot') {
    throw new Error('run_answer_unavailable');
  }
  const bytes = await readBytes(receipt.responsePath);
  if (createHash('sha256').update(bytes).digest('hex') !== receipt.responseSha256) throw new Error('run_answer_changed');
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error('run_answer_unavailable');
  }
  assertNoForbiddenSecrets(text, { field: 'run.answer' });
  return { bytes, text };
}

export function createSavedRuns({
  stateDir, onShow, runStore, emitRunsChanged, runsReady, getRunRecordOrThrow, getRunSummaryOrThrow,
  revisionNoticeFor, withDotTarget, withRunLocation, getPersistedKeyMeta
}) {
  // Resolves a saved artifact file and refuses one outside the artifacts root.
  const artifactFileInsideRoot = async (filePath) => {
    const ready = await assertArtifactFileReady(filePath);
    const realFilePath = ready.realFilePath || ready.filePath;
    const realArtifactsRoot = await fs.realpath(artifactsRoot(stateDir)).catch(() => path.resolve(artifactsRoot(stateDir)));
    assertWithin({ filePath: realFilePath, allowedRoots: [realArtifactsRoot] });
    return realFilePath;
  };

  const readRunOutputText = async (run, { maxOutputChars } = {}) => {
    const max = positiveIntOr(maxOutputChars, 200_000, 1_000_000);
    if (run.status === 'success' && ['query', 'research'].includes(run.kind)) {
      const range = await verifiedRange(run, 0, max);
      return { ...range, outputPath: run.completionReceipt.responsePath, maxOutputChars: max };
    }
    const manifest = outputManifestForRun(run);
    const outputPath = String(manifest?.responsePath || manifest?.exportedMarkdownPath || '').trim();
    const base = {
      outputPath: outputPath || null,
      outputText: null,
      outputTruncated: false,
      outputChars: 0,
      maxOutputChars: max
    };
    if (!outputPath) return base;
    try {
      const realOutputPath = await artifactFileInsideRoot(outputPath);
      const text = await fs.readFile(realOutputPath, 'utf8');
      return {
        ...base,
        outputPath: realOutputPath,
        outputText: text.length > max ? text.slice(0, max) : text,
        outputTruncated: text.length > max,
        outputChars: text.length
      };
    } catch (error) {
      return {
        ...base,
        outputError: String(error?.message || 'output_read_failed')
      };
    }
  };

  const verifiedAnswerText = async run => (await verifiedAnswer(run, async file => {
    try {
      return await fs.readFile(await artifactFileInsideRoot(file));
    } catch {
      throw new Error('run_answer_unavailable');
    }
  })).text;

  const verifiedRange = async (run, textStart, maxOutputChars) => {
    const text = await verifiedAnswerText(run);
    if (textStart > text.length || text.codePointAt(textStart - 1) > 0xffff) throw new Error('invalid_answer_range');
    const end = endOffset(text, textStart + maxOutputChars);
    return { outputText: text.slice(textStart, end), outputChars: text.length, outputTruncated: end < text.length };
  };

  const readVerifiedAnswer = async (run, body) => {
    const { textStart = 0, maxOutputChars = TRANSCRIPT_SEARCH_PREVIEW_CHARS } = body;
    if (!Number.isSafeInteger(textStart) || textStart < 0 ||
      !Number.isSafeInteger(maxOutputChars) || maxOutputChars < 2 || maxOutputChars > 1_000_000) {
      throw new Error('invalid_answer_range');
    }
    const result = {
      ok: true, answerVerified: true, run: { id: run.id, kind: run.kind, status: run.status, ...answerWarnings(run) }
    };
    if (body.view === 'answer') return { ...result, textStart, ...await verifiedRange(run, textStart, maxOutputChars) };

    const { search, flexibleWhitespace = false, occurrence, matchStart } = body;
    if (body.textStart !== undefined || body.full || body.includeOutputText === false ||
      typeof flexibleWhitespace !== 'boolean' || !searchFitsPreview(search, flexibleWhitespace, maxOutputChars) ||
      (occurrence !== undefined && occurrence !== 'last' && (!Number.isSafeInteger(occurrence) || occurrence < 1)) ||
      (matchStart !== undefined && (occurrence !== undefined || !Number.isSafeInteger(matchStart) || matchStart < 0))) {
      throw new Error('invalid_answer_range');
    }
    // Even a miss depends on the entire file still matching the receipt.
    const text = await verifiedAnswerText(run);
    const pattern = transcriptSearchPattern(search, flexibleWhitespace);
    const target = matchStart === undefined ? findTextOccurrence(text, pattern, occurrence ?? 1) : { matchStart };
    const answerMatch = target && textMatchExcerpt(text, pattern, target, maxOutputChars);
    return { ...result, outputChars: text.length, ...(flexibleWhitespace ? { flexibleWhitespace } : {}), answerMatch };
  };

  const getRunPayload = async (body = {}) => {
    if (body.view !== 'answer-match' && ['search', 'occurrence', 'matchStart', 'flexibleWhitespace'].some(k => Object.hasOwn(body, k))) {
      throw new Error('invalid_answer_range');
    }
    const fullRun = getRunRecordOrThrow(body.runId);
    if (body.view === 'answer-match' && fullRun.id !== body.runId) throw new Error('invalid_run_id');
    if (body.view === 'answer' || body.view === 'answer-match') return await readVerifiedAnswer(fullRun, body);
    const run = compactRunViewRequested(body)
      ? withoutAnswerPreview(getRunSummaryOrThrow(body.runId))
      : fullRun;
    const payload = { ok: true, run, ...revisionNoticeFor(fullRun) };
    if (body.includeOutputText === true) {
      Object.assign(payload, await readRunOutputText(fullRun, { maxOutputChars: body.maxOutputChars }));
    }
    return payload;
  };

  // A reused key must still point to the verified conversation. Check
  // again when a queued reply or retry starts.
  const replyTarget = async runId => {
    if (typeof runId !== 'string' || !runId || runId.trim() !== runId) throw new Error('invalid_run_id');
    const parent = getRunRecordOrThrow(runId);
    assertQueryableSite(parent);
    if (parent.archivedAt || !parent.vendorId || !parent.completionReceipt?.conversationUrl) {
      throw new Error('run_reply_unavailable');
    }
    const { logicalRequest: request, completionReceipt: receipt } = parent;
    let chatUrl;
    let identity;
    try {
      const location = locationFromConversationUrl(receipt.conversationUrl, { provider: parent.vendorId });
      identity = identityFromOwnedLocation(request?.profileScopeId || 'profile-main', location);
      chatUrl = conversationUrlForLocation(location);
    } catch {
      throw new Error('run_reply_unavailable');
    }
    const expected = scopedConversationKeyFromUrl(chatUrl);
    if (!expected || scopedConversationKeyFromUrl(parent.conversationUrl) !== expected) {
      throw new Error('run_location_mismatch');
    }
    await verifiedAnswerText(parent);
    if (runStore.getSummary(runId)?.archivedAt) throw new Error('run_reply_unavailable');
    const transcript = parent.outputManifest?.transcript;
    const liveSourceId = request?.liveSourceId ?? transcript?.liveSourceId;
    // Automatic tracking can reuse the same conversation under another
    // key. A live source must pass the ordinary binding check on that key.
    const sourceKey = transcript?.liveSourceId && transcript.sourceKey;
    const key = sourceKey || parent.key || derivedChatKey(chatUrl);
    if ((request && Object.hasOwn(request, 'liveSourceId') &&
        (!request.liveSourceId || request.key !== key || key !== parent.key)) ||
        (transcript?.liveSourceId && transcript.liveSourceId !== liveSourceId)) throw new Error('conversation-not-live-bound');
    const saved = getPersistedKeyMeta(key);
    if (saved?.recipient?.kind === 'dot' || (saved?.vendorId && saved.vendorId !== parent.vendorId) ||
        (saved?.conversationUrl && scopedConversationKeyFromUrl(saved.conversationUrl) !== expected)) {
      throw Object.assign(new Error('run_location_mismatch'), {
        detail: 'the place saved for the key of this run is no longer its chat, so nothing was sent. To send the prompt in the chat of this run, pass its chatUrl to agentify_query with another key.'
      });
    }
    return { key, chatUrl, profileScopeId: identity.profileScopeId, ...(liveSourceId ? { liveSourceId } : {}) };
  };

  const openRunAction = async ({ runId, timeoutMs = 30_000, show = true } = {}) => {
    await runsReady;
    const run = getRunRecordOrThrow(runId);
    if (run.recipient?.kind === 'dot') {
      const fields = parseDotRunFields(run);
      if (!fields.dotBinding) throw new Error('dot_binding_unconfirmed');
      return await withDotTarget({ key: run.key, dotUrl: fields.dotBinding.dotUrl, after: fields.dotCursor || undefined }, 'dot-open', async ({ tabId, binding }) => {
        assertSameDotBinding(fields.dotBinding, binding);
        if (show) await onShow?.({ tabId });
        return { ok: true, tabId, run };
      }, { expectedBinding: fields.dotBinding });
    }
    const { tabId, run: resolvedRun } = await withRunLocation({ run, kind: 'open-run', timeoutMs });
    if (show) await onShow?.({ tabId }).catch(() => {});
    return { ok: true, tabId, run: resolvedRun };
  };

  // A finished query whose answer-mode reads all failed at completion can read
  // it again: the run saved both inputs, its conversation URL and its answer's
  // provider message id. The last completion-time failure reason moves into
  // `modeRecheck`, because a successful recheck clears `modeVerificationReason`;
  // the earlier ones stay in `modeReadFailures`.
  const recheckRunModeAction = async ({ runId, timeoutMs } = {}) => {
    await runsReady;
    const run = getRunRecordOrThrow(runId);
    const manifest = run.outputManifest || {};
    const alreadyObserved = (current) => ({ ok: true, runId: current.id, changed: false, modeVerification: 'observed', modeUsed: current.outputManifest?.modeUsed || null, updatedPaths: [] });
    if (manifest.modeVerification === 'observed') return alreadyObserved(run);
    if (run.kind !== 'query' || run.status !== 'success' || run.recipient?.kind === 'dot' || manifest.modeVerification !== 'unverified') {
      const error = new Error('run_mode_recheck_unsupported');
      error.data = { runId: run.id, kind: run.kind, status: run.status, modeVerification: manifest.modeVerification ?? null };
      throw error;
    }
    const conversationUrl = run.conversationUrl;
    const providerMessageId = transcriptAnswerId(run);
    if (!conversationUrl || !providerMessageId) {
      const error = new Error('run_answer_identity_missing');
      error.data = { runId: run.id, conversationUrl: conversationUrl || null, providerMessageId: providerMessageId || null };
      throw error;
    }
    // Checked before the page reload, so a file that cannot be rewritten does
    // not cost a reload and then discard the mode it read.
    let metadataPath;
    let metadata;
    try {
      metadataPath = await artifactFileInsideRoot(manifest.metadataPath);
      metadata = JSON.parse(await fs.readFile(metadataPath, 'utf8'));
    } catch (cause) {
      const error = new Error('run_metadata_unavailable');
      error.data = { runId: run.id, metadataPath: manifest.metadataPath || null, reason: String(cause?.message || cause) };
      throw error;
    }
    // Both writes happen while the run's operation scopes are held: a second
    // recheck is refused as busy until they finish, then finds `observed`.
    const { value } = await withRunLocation({ run, kind: 'recheck-run-mode', timeoutMs }, async ({ controller }) => {
      const current = getRunRecordOrThrow(run.id);
      if (current.outputManifest?.modeVerification === 'observed') return alreadyObserved(current);
      const { responseModeEvidence, unverifiedReason } = await controller.readAnswerMode({ conversationUrl, providerMessageId });
      const usage = queryUsageForResult({
        result: { meta: { providerMessageId, responseModeEvidence, modeVerification: 'unverified', modeVerificationReason: unverifiedReason } },
        conversationUrl,
        modeIntent: current.modeIntent
      });
      if (usage.modeVerification !== 'observed') return { ok: true, runId: run.id, changed: false, modeVerification: 'unverified', reason: usage.modeVerificationReason, updatedPaths: [] };
      // The failed reads recorded when the run completed stay: the read above
      // keeps only the evidence and the reason from `readAnswerMode`, so this
      // usage carries no `modeReadFailures` and the saved key is not written
      // over.
      const modeFields = {
        ...modeFieldsFromUsage(usage),
        modeRecheck: { checkedAt: new Date().toISOString(), completionReason: current.outputManifest?.modeVerificationReason ?? null }
      };
      // metadata.json first: if the record write then fails, the record still
      // says `unverified`, and a later recheck whose read succeeds rewrites both.
      await atomicWriteFile(metadataPath, `${JSON.stringify({ ...metadata, ...modeFields }, null, 2)}\n`, { mode: 0o600 });
      await runStore.recordModeRecheck(run.id, {
        modeFields,
        label: successLabel({ promptDelivery: current.promptDelivery, modeVerification: 'observed', degradedFrom: modeFields.degradedFrom })
      });
      emitRunsChanged();
      return { ok: true, runId: run.id, changed: true, ...modeFields, updatedPaths: [runRecordPath(stateDir, run.id), metadataPath] };
    });
    return value;
  };

  return { getRunPayload, verifiedAnswerText, replyTarget, openRunAction, recheckRunModeAction };
}
