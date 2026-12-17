import fs from 'node:fs/promises';
import path from 'node:path';
import { assertSameDotBinding, parseDotRunFields } from '../chatgpt-recipient.mjs';
import { artifactsRoot, assertArtifactFileReady } from '../artifact-store.mjs';
import { assertWithin } from '../orchestrator/security.mjs';
import { runRecordPath } from '../run-store.mjs';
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

export function createSavedRuns({
  stateDir, onShow, runStore, emitRunsChanged, runsReady, getRunRecordOrThrow, getRunSummaryOrThrow,
  withDotTarget, withRunLocation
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

  const getRunPayload = async (body = {}) => {
    const fullRun = getRunRecordOrThrow(body.runId);
    const run = compactRunViewRequested(body)
      ? getRunSummaryOrThrow(body.runId)
      : fullRun;
    const payload = { ok: true, run };
    if (body.includeOutputText === true) {
      Object.assign(payload, await readRunOutputText(fullRun, { maxOutputChars: body.maxOutputChars }));
    }
    return payload;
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
    const providerMessageId = run.responseDebug?.providerMessageId;
    // The saved id is the wait loop's last snapshot; when it still equals the
    // turn before the prompt, it does not name this run's answer.
    if (!conversationUrl || !providerMessageId || providerMessageId === run.responseDebug?.preSendProviderMessageId) {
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

  return { getRunPayload, openRunAction, recheckRunModeAction };
}
