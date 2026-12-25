import crypto from 'node:crypto';
import path from 'node:path';
import { parseDotOperationRequest, parseDotRunFields } from '../chatgpt-recipient.mjs';
import { normalizeChatGptModeIntent } from '../chatgpt-mode-intent.mjs';
import { hasExplicitPickerRequest, parsePickerRequest } from '../picker-contract.mjs';
import { ensureRunArtifactsDir } from '../artifact-store.mjs';
import { getBundle } from '../bundle-store.mjs';
import { CONTEXT_LIMIT_CAPS, assertNoContextFolders, prepareQueryContext } from '../context-packer.mjs';
import { identityFromOwnedLocation } from '../conversation-identity.mjs';
import { destinationFromUrl, locationFromConversationUrl, projectUrlForLocation } from '../provider-location.mjs';
import { assertQueryableSite, getProviderDescriptor } from '../providers/descriptors.mjs';
import { trimPreview } from '../run-lifecycle.mjs';
import {
  legacySubmissionFromStage,
  savedRunSubmission,
  strongerSubmission
} from '../run-failure.mjs';
import {
  normalizeAbsolutePathList,
  normalizeVendorToken,
  positiveIntOr,
  resolveOptionalProfileScope,
  retryModeIntentOverride,
  trimOrNull
} from './request-fields.mjs';
import { extractConversationUrl, isCanonicalConversationUrl, scopedConversationKeyFromUrl } from './conversation-locations.mjs';
import {
  assertQueryableTab,
  finalizeCompatibilityTerminal,
  getTabMeta,
  retryDestination,
  runExclusive
} from './tab-targets.mjs';
import {
  assertLiveContinuationServedRoute,
  assertLiveContinuationTab,
  liveContinuationError
} from './live-continuation.mjs';
import { cloneResearchMeta, defaultResearchMeta } from './run-records.mjs';
import { noteProviderReturned, successOutcomeForResult } from './run-outcomes.mjs';
import { assertConfirmedModelIntent, modeFieldsFromUsage } from './answer-mode.mjs';
import { completionReceiptForManifest } from './run-outputs.mjs';

// Prepares the input of query, send and research runs, carries a research run
// to its report, and retries a saved run.

export function contextBudgetForVendor(vendorId) {
  const key = String(vendorId || 'chatgpt').trim().toLowerCase() || 'chatgpt';
  const presets = {
    chatgpt: {
      maxContextChars: 110_000,
      maxFiles: 80,
      maxFileChars: 18_000,
      maxChunkChars: 6_000,
      maxChunksPerFile: 3,
      maxInlineFiles: 18,
      maxAttachmentFiles: 10
    },
    gemini: {
      maxContextChars: 90_000,
      maxFiles: 70,
      maxFileChars: 16_000,
      maxChunkChars: 5_500,
      maxChunksPerFile: 3,
      maxInlineFiles: 16,
      maxAttachmentFiles: 10
    }
  };
  return presets[key] || presets.chatgpt;
}

// Request field -> prepareQueryContext() budget field.
const CONTEXT_BUDGET_FIELDS = {
  maxContextChars: 'maxContextChars',
  maxContextFiles: 'maxFiles',
  maxContextFileChars: 'maxFileChars',
  maxContextChunkChars: 'maxChunkChars',
  maxContextChunksPerFile: 'maxChunksPerFile',
  maxContextInlineFiles: 'maxInlineFiles',
  maxContextAttachments: 'maxAttachmentFiles'
};

export function effectiveContextBudget(body, vendorBudget) {
  const budget = {};
  const clampedLimits = {};
  for (const [param, field] of Object.entries(CONTEXT_BUDGET_FIELDS)) {
    const cap = CONTEXT_LIMIT_CAPS[param];
    budget[field] = positiveIntOr(body?.[param], vendorBudget[field], cap);
    const requested = Number(body?.[param]);
    if (Number.isFinite(requested) && Math.floor(requested) > cap) {
      clampedLimits[param] = { requested: Math.floor(requested), applied: cap };
    }
  }
  // Raising the file or chunk size without naming a chunk count asks for the
  // file size to be the limit, so give each file enough chunks to reach it.
  const sizeRequested = positiveIntOr(body?.maxContextFileChars, 0) || positiveIntOr(body?.maxContextChunkChars, 0);
  if (sizeRequested && !positiveIntOr(body?.maxContextChunksPerFile, 0)) {
    budget.maxChunksPerFile = Math.min(
      CONTEXT_LIMIT_CAPS.maxContextChunksPerFile,
      Math.max(budget.maxChunksPerFile, Math.ceil(budget.maxFileChars / budget.maxChunkChars))
    );
  }
  return { budget, clampedLimits };
}

export function mergeQueryInputs({ bundle, promptPrefix, attachments, contextPaths }) {
  const mergedAttachments = normalizeAbsolutePathList([...(bundle?.attachments || []), ...(attachments || [])], {
    field: 'attachments'
  });
  const mergedContextPaths = normalizeAbsolutePathList([...(bundle?.contextPaths || []), ...(contextPaths || [])], {
    field: 'contextPaths'
  });
  const mergedPrefix = [String(bundle?.promptPrefix || '').trim(), String(promptPrefix || '').trim()].filter(Boolean).join('\n\n');
  return { promptPrefix: mergedPrefix, attachments: mergedAttachments, contextPaths: mergedContextPaths };
}

export const logicalQueryRequest = ({
  body,
  prompt,
  promptPrefix,
  attachments,
  contextPaths,
  bundleName,
  timeoutMs,
  source,
  fireAndForget,
  chatUrl,
  projectUrl,
  imageGeneration,
  modeIntent,
  modelIntent,
  pickerIntent = null,
  isChatGpt = true
}) => {
  const normalizedMode = !isChatGpt ? trimOrNull(modeIntent) : normalizeChatGptModeIntent(modeIntent, { fallback: null });
  const normalizedModel = trimOrNull(modelIntent ?? pickerIntent?.model);
  const normalizedPicker = pickerIntent
    ? {
        model: normalizedModel,
        effort: pickerIntent.effort ?? null,
        surface: pickerIntent.surface ?? null,
        fast: pickerIntent.fast ?? null,
        optOut: pickerIntent.optOut === true,
        legacyModeIntent: normalizedMode
      }
    : parsePickerRequest({
        ...(body && typeof body === 'object' ? {
          effort: body.effort,
          surface: body.surface,
          fast: body.fast,
          pickerIntent: body.pickerIntent
        } : {}),
        modelIntent: normalizedModel,
        modeIntent: normalizedMode
      });
  return {
    prompt: String(prompt || ''),
    promptPrefix: String(promptPrefix || ''),
    attachments: Array.isArray(attachments) ? attachments.map(String) : [],
    contextPaths: Array.isArray(contextPaths) ? contextPaths.map(String) : [],
    ...(body?.contextSelections ? { contextSelections: body.contextSelections } : {}),
    bundleName: String(bundleName || '').trim() || null,
    timeoutMs: Number(timeoutMs) || null,
    source: String(source || 'http'),
    fireAndForget: !!fireAndForget,
    ...(body?.replyToRunId ? { replyToRunId: body.replyToRunId } : {}),
    ...(Object.prototype.hasOwnProperty.call(body || {}, 'liveSourceId')
      ? { liveSourceId: String(body.liveSourceId || '').trim() }
      : {}),
    key: body?.key ? String(body.key).trim() : null,
    tabId: body?.tabId ? String(body.tabId).trim() : null,
    vendorId: body?.vendorId ? String(body.vendorId).trim() : (body?.model ? String(body.model).trim() : null),
    model: body?.model ? String(body.model).trim() : null,
    chatUrl: String(chatUrl || '').trim() || null,
    projectUrl: String(projectUrl || '').trim() || null,
    imageGeneration: !!imageGeneration,
    ...(!isChatGpt && imageGeneration && body?.maxImages !== undefined ? { maxImages: positiveIntOr(body.maxImages, 6, 50) } : {}),
    ...(normalizedPicker.effort !== null ? { effort: normalizedPicker.effort } : {}),
    ...(normalizedPicker.surface !== null ? { surface: normalizedPicker.surface } : {}),
    ...(normalizedPicker.fast !== null ? { fast: normalizedPicker.fast } : {}),
    pickerIntent: normalizedPicker,
    ...(trimOrNull(body?.profileScopeId) ? { profileScopeId: trimOrNull(body.profileScopeId) } : {}),
    // Non-ChatGPT providers use their own picker vocabulary; ChatGPT normalization would drop it.
    modeIntent: normalizedMode,
    modelIntent: normalizedModel
  };
};

export const logicalResearchRequest = ({
  body,
  prompt,
  attachments,
  contextPaths,
  bundleName,
  timeoutMs,
  source,
  projectUrl,
  modeIntent,
  modelIntent
}) => ({
  prompt: String(prompt || ''),
  attachments: Array.isArray(attachments) ? attachments.map(String) : [],
  contextPaths: Array.isArray(contextPaths) ? contextPaths.map(String) : [],
  ...(body?.contextSelections ? { contextSelections: body.contextSelections } : {}),
  bundleName: String(bundleName || '').trim() || null,
  timeoutMs: Number(timeoutMs) || null,
  source: String(source || 'http'),
  fireAndForget: true,
  key: body?.key ? String(body.key).trim() : null,
  tabId: body?.tabId ? String(body.tabId).trim() : null,
  vendorId: 'chatgpt',
  projectUrl: String(projectUrl || '').trim() || null,
  ...(trimOrNull(body?.profileScopeId) ? { profileScopeId: trimOrNull(body.profileScopeId) } : {}),
  modeIntent: normalizeChatGptModeIntent(modeIntent, { fallback: null }),
  modelIntent: trimOrNull(modelIntent)
});

export const materializedReplay = ({ packed, timeoutMs, kind = 'query' }) => ({
  kind: String(kind || 'query'),
  prompt: String(packed?.prompt || ''),
  attachments: Array.isArray(packed?.attachments) ? packed.attachments.map(String) : [],
  ...(packed?.attachmentHashes ? { attachmentHashes: packed.attachmentHashes } : {}),
  timeoutMs: Number(timeoutMs) || null
});

export const researchTimeoutMs = (value, fallback = 45 * 60_000) => positiveIntOr(value, fallback, 90 * 60_000);

// Packing waits for a tab, so a route asks this first: a folder named by the
// request or its bundle is refused with nothing opened or recorded. The bundle
// is read here, so a bundle that cannot be read fails this early too. A
// missing bundle or a relative path is left for packing to report.
export async function refuseContextFolders({ stateDir, contextPaths = [], bundleName = null }) {
  const bundle = bundleName ? await getBundle(stateDir, bundleName) : null;
  await assertNoContextFolders(bundle?.contextPaths || []).catch((error) => {
    // The caller typed the bundle's name, not this path.
    if (error.data) error.data.detail += ` Saved bundle "${bundle.name}" names this folder: save it again with files.`;
    throw error;
  });
  // Trimmed as packing trims them, so padding cannot slip a folder past.
  await assertNoContextFolders(contextPaths.map((item) => item.trim()).filter((item) => path.isAbsolute(item)));
}

export async function prepareRunContext({
  stateDir,
  body,
  prompt,
  promptPrefix = '',
  attachments = [],
  contextPaths = [],
  bundleName = null,
  vendorId = 'chatgpt'
}) {
  const bundle = bundleName ? await getBundle(stateDir, bundleName) : null;
  if (bundleName && !bundle) {
    const err = new Error('bundle_not_found');
    err.data = { name: bundleName };
    throw err;
  }
  const vendorBudget = contextBudgetForVendor(vendorId || 'chatgpt');
  const merged = mergeQueryInputs({ bundle, promptPrefix, attachments, contextPaths });
  const { budget: effectiveBudget, clampedLimits } = effectiveContextBudget(body, vendorBudget);
  const packed = await prepareQueryContext({
    prompt, ...merged, ...effectiveBudget,
    contextSelections: body.contextSelections,
    pinAttachments: !!body.replyToRunId
  });
  if ((body.contextSelections || body.replyToRunId) && packed.prompt.length > 200_000) throw new Error('prompt_too_large');
  packed.context.summary.clampedLimits = clampedLimits;
  return { packed, effectiveBudget, bundle };
}

export async function packRunContext(options) {
  const { prepared, timeoutMs, kind = 'query', opId, tabId, patchActiveQuery, patchRunRecord } = options;
  patchActiveQuery(tabId, { phase: 'preparing_context', blocked: false, blockedKind: null });
  const { packed, effectiveBudget, bundle } = prepared ?? await prepareRunContext(options);
  await patchRunRecord(opId, {
    materializedReplay: materializedReplay({ packed, timeoutMs, kind }),
    packedContextSummary: packed.context?.summary || null,
    packedContextBudget: effectiveBudget
  });
  return { packed, effectiveBudget, bundle };
}

function resolveErrorSubmission(error, runRecord = null) {
  const fromStage = typeof error?.submissionStage === 'string'
    ? legacySubmissionFromStage(error.submissionStage)
    : null;
  const candidates = [
    error?.failureSubmission,
    fromStage,
    error?.runFailure?.failure?.submission,
    error?.runFailure?.submission,
    error?.submission,
    savedRunSubmission(runRecord)
  ].filter((value) => value === 'not-submitted' || value === 'unknown' || value === 'submitted');
  if (!candidates.length) return 'unknown';
  return strongerSubmission(...candidates);
}

export async function withSubmissionMutationTracking({
  controller = null,
  runId = null,
  identity = null,
  profileScopeId = null,
  documentUrl = null,
  baseRecordSubmission = null,
  transcriptQuery = null,
  runRecordForId = null,
  extractResultConversationUrl = null,
  isAcknowledged = null
}, fn) {
  const controllerOwnsMutation =
    typeof controller?.onMutationStart === 'function' &&
    typeof controller?.onMutationResolved === 'function';
  if (controllerOwnsMutation || !transcriptQuery || typeof transcriptQuery.onMutationStart !== 'function') {
    return await fn(baseRecordSubmission);
  }
  const effectiveProfileScope =
    trimOrNull(profileScopeId) ||
    (typeof controller?.profileNamespace === 'string' && controller.profileNamespace.trim()
      ? controller.profileNamespace.trim()
      : 'profile-main');
  let activeIdentity = identity || null;
  let mutationStarted = false;
  const resolveIdentity = (urlCandidate = null) => {
    if (activeIdentity) return activeIdentity;
    const candidateUrl = trimOrNull(urlCandidate) || trimOrNull(documentUrl);
    if (!candidateUrl) return null;
    try {
      activeIdentity = identityFromOwnedLocation(effectiveProfileScope, locationFromConversationUrl(candidateUrl));
    } catch {}
    return activeIdentity;
  };
  const ensureMutationStarted = async (urlCandidate = null) => {
    if (mutationStarted) return;
    const targetIdentity = resolveIdentity(urlCandidate);
    if (!targetIdentity) return;
    mutationStarted = true;
    await transcriptQuery.onMutationStart(targetIdentity, {
      expectedDocumentUrl: trimOrNull(urlCandidate) || trimOrNull(documentUrl) || null
    }).catch(() => {});
  };
  const wrappedRecordSubmission = async (state, inputScope) => {
    if (typeof baseRecordSubmission === 'function') {
      await baseRecordSubmission(state, inputScope);
    }
    if (state && state !== 'not-submitted') {
      await ensureMutationStarted();
    }
  };
  try {
    const result = await fn(wrappedRecordSubmission);
    const resultUrl = typeof extractResultConversationUrl === 'function'
      ? extractResultConversationUrl(result)
      : (result?.conversationUrl || result?.meta?.conversationUrl || null);
    if (!mutationStarted) {
      await ensureMutationStarted(resultUrl);
    }
    if (mutationStarted && activeIdentity && typeof transcriptQuery.onMutationResolved === 'function') {
      const acknowledged = typeof isAcknowledged === 'function'
        ? isAcknowledged(result)
        : (result?.sendReceipt?.acknowledged !== false);
      await transcriptQuery.onMutationResolved(
        activeIdentity,
        acknowledged ? 'idle' : 'submission_uncertain'
      ).catch(() => {});
    }
    return result;
  } catch (error) {
    const runRecord = runId && typeof runRecordForId === 'function' ? runRecordForId(runId) : null;
    const submission = resolveErrorSubmission(error, runRecord);
    if (!mutationStarted && submission !== 'not-submitted') {
      await ensureMutationStarted(error?.data?.conversationUrl || null);
    }
    if (mutationStarted && activeIdentity && typeof transcriptQuery.onMutationResolved === 'function') {
      await transcriptQuery.onMutationResolved(
        activeIdentity,
        submission === 'not-submitted' ? 'idle' : 'submission_uncertain'
      ).catch(() => {});
    }
    throw error;
  }
}

export function createQueryRun({
  stateDir, tabs, transcriptSync, transcriptQuery = null, getPersistedKeyMeta, assertLiveContinuationTabInventory,
  requireLiveContinuationBinding, replyTarget, publishRunTranscript, awaitRunTranscriptTerminal, persistKeyLocation,
  markRunStatusUnconfirmed, runsReady, createRunRecord, patchRunRecord, runSubmissionRecorder, runRecordForId,
  activeQueries, outcomeFromError, throwRunFailure, durableRunFinalizeFromOutcome, projectsReady, resolveRunTab,
  ensureRunLocation, openNewChat, assertResearchTab, finalizeResearchOutputs, providerImageArgs, finalizeQueryOutputs, setActiveQuery,
  scopesForListedTab, distinctScopes, reserveOperationScopes, releaseOperationScopes, assertTabNotBusy,
  patchActiveQuery, setLastOutcome, clearActiveQuery, closeUnusedTab, assertProviderSendAllowed, withProviderSlot,
  getRunRecordOrThrow, talkDotAction
}) {
  const checkReplyTarget = async (id, { key, chatUrl, profileScopeId, liveSourceId }) => {
    const target = await replyTarget(id);
    if (target.key !== key || target.chatUrl !== chatUrl || target.profileScopeId !== profileScopeId ||
      (liveSourceId && target.liveSourceId !== liveSourceId)) throw new Error('run_location_mismatch');
    // A parent's pending transcript can finish between admission and
    // dispatch. Any newly published source must pass the same live checks.
    return target.liveSourceId || null;
  };

  const executeAndFinalizeQueryRun = async ({
    op,
    tabId,
    tabMeta,
    controller,
    isChatGpt,
    prompt,
    attachments = [],
    attachmentHashes,
    timeoutMs,
    imageGeneration = false,
    maxImages = undefined,
    modeIntent = null,
    modelIntent = null,
    pickerIntent = null,
    entryTarget = null,
    savedConversationUrl = null,
    newChatUrl = null,
    effectiveProjectUrl = null,
    effectiveKey = null,
    persistKeyLocationForRun = true,
    isRetry = false,
    replyToRunId = null,
    selectedContext = false,
    hasLiveContinuation = false,
    liveSourceId = null,
    liveContinuationKey = null,
    liveContinuationUrl = null,
    liveContinuationSource = null,
    profileScopeId = null,
    mapLocationMismatchToLiveError = false
  }) => {
    const targetDocumentUrl = entryTarget?.chatUrl || liveContinuationUrl || savedConversationUrl || null;
    const inConversation = isCanonicalConversationUrl(targetDocumentUrl);
    const opensFirst = !!replyToRunId || (selectedContext && inConversation);
    const guardConversation = opensFirst || (isRetry && inConversation);
    const effectiveScopeId = liveContinuationSource?.identity?.profileScopeId || profileScopeId || null;
    const execution = await runExclusive(controller, async () => {
      const nonChatTargetChatUrl = !isChatGpt ? (entryTarget?.chatUrl || savedConversationUrl || null) : null;
      if (replyToRunId) {
        liveSourceId = await checkReplyTarget(replyToRunId, { key: effectiveKey, chatUrl: targetDocumentUrl, profileScopeId, liveSourceId });
        hasLiveContinuation = !!liveSourceId;
        const current = getTabMeta(tabs, tabId);
        if (current?.key !== effectiveKey || current.vendorId !== tabMeta.vendorId || current.recipient?.kind === 'dot') {
          throw new Error('run_location_mismatch');
        }
      }
      // For any other run the Gemini and Kimi controllers open the chat themselves, and
      // wait there for a person when the site asks for one.
      const prepareLocation = isChatGpt || hasLiveContinuation || opensFirst;
      if (newChatUrl) {
        await openNewChat({ controller, tabId, timeoutMs, url: newChatUrl });
      } else if (prepareLocation && entryTarget && (isChatGpt || typeof controller.prepareChatEntry === 'function')) {
        patchActiveQuery(tabId, {
          phase: entryTarget.kind === 'shared-snapshot' ? 'opening_shared_chat' : 'resuming_conversation'
        });
        await controller.prepareChatEntry({ chatUrl: entryTarget.chatUrl, timeoutMs });
      } else if (prepareLocation && (savedConversationUrl || (isChatGpt && effectiveProjectUrl))) {
        await ensureRunLocation({
          controller,
          tabId,
          timeoutMs,
          conversationUrl: savedConversationUrl,
          projectUrl: isChatGpt ? effectiveProjectUrl : null
        }).catch((error) => {
          if (mapLocationMismatchToLiveError && hasLiveContinuation && error?.message === 'run_location_mismatch') {
            throw liveContinuationError();
          }
          throw error;
        });
      }
      if (hasLiveContinuation) {
        const preSendSource = await requireLiveContinuationBinding({
          liveSourceId,
          key: liveContinuationKey || effectiveKey,
          conversationUrl: liveContinuationUrl
        });
        if (guardConversation && preSendSource.identity.profileScopeId !== effectiveScopeId) throw liveContinuationError();
        if (!liveContinuationSource) {
          assertLiveContinuationTabInventory(preSendSource);
          assertLiveContinuationTab(preSendSource, getTabMeta(tabs, tabId));
          liveContinuationSource = preSendSource;
        }
        const servedUrl = typeof controller.getUrl === 'function'
          ? await controller.getUrl().catch(() => null)
          : null;
        assertLiveContinuationServedRoute(preSendSource, liveContinuationUrl, servedUrl);
      } else if (guardConversation && prepareLocation) {
        const servedUrl = await controller.getUrl?.().catch(() => null);
        if (!servedUrl || scopedConversationKeyFromUrl(servedUrl) !== scopedConversationKeyFromUrl(targetDocumentUrl)) {
          throw new Error('run_location_mismatch');
        }
      }
      // A stop sent while the page loaded reached no controller run; honor it here.
      assertProviderSendAllowed(op.id);
      const liveDocumentUrl =
        targetDocumentUrl ||
        (transcriptQuery && typeof controller?.getUrl === 'function'
          ? extractConversationUrl(await controller.getUrl().catch(() => null))
          : null);
      const queryResult = await withSubmissionMutationTracking({
        controller,
        runId: op.id,
        identity: liveContinuationSource?.identity || null,
        profileScopeId: effectiveScopeId,
        documentUrl: liveDocumentUrl,
        baseRecordSubmission: runSubmissionRecorder(op.id),
        transcriptQuery,
        runRecordForId,
        extractResultConversationUrl: (res) => extractConversationUrl(res?.meta?.conversationUrl) || liveDocumentUrl
      }, async (recordSubmission) => await controller.query({
        prompt,
        attachments,
        ...(attachmentHashes ? { expectedAttachmentHashes: attachmentHashes } : {}),
        timeoutMs,
        onProgress: (patch) => {
          if (guardConversation && patch?.conversationUrl) {
            const { conversationUrl, ...progress } = patch;
            return patchActiveQuery(tabId, progress);
          }
          return patchActiveQuery(tabId, patch);
        },
        recordSubmission,
        imageGeneration,
        ...(await providerImageArgs({ runId: op.id, tabMeta, imageGeneration, maxImages })),
        ...(!isChatGpt && nonChatTargetChatUrl ? { chatUrl: nonChatTargetChatUrl } : {}),
        ...(effectiveScopeId ? { expectedProfileScopeId: effectiveScopeId } : {}),
        ...(guardConversation ? { expectedConversationUrl: targetDocumentUrl, conversationOpened: opensFirst } : {}),
        modeIntent,
        modelIntent,
        ...(pickerIntent ? {
          pickerIntent,
          ...(pickerIntent.effort !== null ? { effort: pickerIntent.effort } : {}),
          ...(pickerIntent.surface !== null ? { surface: pickerIntent.surface } : {}),
          ...(pickerIntent.fast !== null ? { fast: pickerIntent.fast } : {})
        } : {}),
        durableObservation: true
      }));
      noteProviderReturned(op);
      const answerUrl = queryResult?.meta?.conversationUrl;
      if (guardConversation) {
        const actual = await controller.getUrl?.().catch(() => null);
        const expected = scopedConversationKeyFromUrl(targetDocumentUrl);
        if (scopedConversationKeyFromUrl(actual) !== expected ||
          (answerUrl != null && scopedConversationKeyFromUrl(answerUrl) !== expected)) {
          throw new Error('conversation_scope_mismatch');
        }
        return { result: queryResult, conversationUrl: targetDocumentUrl };
      }
      const servedUrl = !isChatGpt && imageGeneration && answerUrl === null ? null
        : extractConversationUrl(answerUrl) || (typeof controller.getUrl === 'function'
          ? await controller.getUrl().catch(() => savedConversationUrl || null)
          : savedConversationUrl || null);
      return { result: queryResult, conversationUrl: servedUrl };
    });
    const result = execution.result;
    const activeQuery = activeQueries.get(tabId);
    if (isChatGpt) assertConfirmedModelIntent({ modelIntent, activeQuery });
    const conversationUrl = execution.conversationUrl;
    if (entryTarget?.kind === 'shared-snapshot' && !extractConversationUrl(conversationUrl)) {
      const error = new Error('shared_chat_materialization_failed');
      error.data = { sourceUrl: entryTarget.chatUrl, conversationUrl };
      throw error;
    }
    if (hasLiveContinuation) {
      assertLiveContinuationServedRoute(
        liveContinuationSource,
        liveContinuationUrl,
        conversationUrl
      );
    }
    const moveKey = async () => {
      if (!persistKeyLocationForRun || !effectiveKey || !conversationUrl) return;
      await persistKeyLocation(effectiveKey, {
        conversationUrl,
        projectUrl: effectiveProjectUrl,
        ...(entryTarget?.chatUrl ? { sourceUrl: entryTarget.chatUrl } : {})
      });
    };
    if (!isRetry) await moveKey();
    let outputManifest;
    let completionReceipt;
    try {
      outputManifest = await finalizeQueryOutputs({
        runId: op.id,
        tabId,
        tabMeta,
        result,
        conversationUrl,
        modeIntent,
        modelIntent,
        activeQuery,
        transcriptState: imageGeneration || !effectiveKey || !conversationUrl || !transcriptSync || !isCanonicalConversationUrl(conversationUrl) ? 'not_applicable' : 'pending'
      });
      completionReceipt = await completionReceiptForManifest({ kind: 'assistant-response', outputManifest, conversationUrl });
    } catch (error) {
      await finalizeCompatibilityTerminal(controller, 'response', { mode: 'receipt-backed', status: 'failed' });
      throw error;
    }
    await finalizeCompatibilityTerminal(controller, 'response', { mode: 'receipt-backed', status: 'satisfied' });
    const outcome = successOutcomeForResult({ result, op, conversationUrl, outputManifest, completionReceipt });
    const resultWithMeta = {
      ...result,
      meta: {
        ...(result?.meta && typeof result.meta === 'object' ? result.meta : {}),
        ...modeFieldsFromUsage(outputManifest),
        // Only the saved, parsed list reaches the caller.
        modeReadFailures: outputManifest.modeReadFailures,
        modelUsed: outputManifest.modelUsed || null,
        actualModeIntent: outputManifest.modeUsed || null,
        actualModeLabel: outputManifest.modeUsed ? result?.meta?.actualModeLabel || null : null,
        actualModeSource: outputManifest.responseModeEvidence ? 'response_metadata' : null,
        outputManifest,
        durationMs: outcome.durationMs
      }
    };
    if (isRetry) await moveKey();
    setLastOutcome(tabId, outcome);
    await durableRunFinalizeFromOutcome(op.id, outcome);
    return { result: resultWithMeta, conversationUrl };
  };

  const executeResearchFlow = async ({
    op,
    tabId,
    tabMeta,
    controller,
    prompt,
    attachments = [],
    attachmentHashes,
    timeoutMs,
    outDir,
    existingConversationUrl = null,
    newChatUrl = null,
    projectUrl = null,
    effectiveKey = null,
    isRetry = false,
    profileScopeId = null
  } = {}) => {
    let result;
    let conversationUrl;
    try {
      await runExclusive(controller, async () => {
        if (newChatUrl) await openNewChat({ controller, tabId, timeoutMs, url: newChatUrl });
        else await ensureRunLocation({
          controller,
          tabId,
          timeoutMs,
          conversationUrl: existingConversationUrl,
          projectUrl
        });
      });
      // ChatGPTController.research enters its own runExclusive section, and
      // the provider-tab operation lease remains held across navigation and
      // research so no other public operation can touch the tab in between.
      assertProviderSendAllowed(op.id);
      const liveResearchUrl =
        existingConversationUrl ||
        (transcriptQuery && typeof controller?.getUrl === 'function'
          ? extractConversationUrl(await controller.getUrl().catch(() => null))
          : null);
      result = await withSubmissionMutationTracking({
        controller,
        runId: op.id,
        profileScopeId,
        documentUrl: liveResearchUrl,
        baseRecordSubmission: runSubmissionRecorder(op.id),
        transcriptQuery,
        runRecordForId,
        extractResultConversationUrl: (res) =>
          extractConversationUrl(res?.researchMeta?.activation?.conversationUrl) || liveResearchUrl
      }, async (recordSubmission) => await controller.research({
        ...(profileScopeId ? { expectedProfileScopeId: profileScopeId } : {}),
        prompt,
        attachments,
        ...(attachmentHashes ? { expectedAttachmentHashes: attachmentHashes } : {}),
        timeoutMs,
        outDir,
        onProgress: (patch) => patchActiveQuery(tabId, patch),
        recordSubmission
      }));
      noteProviderReturned(op);
      conversationUrl = typeof controller.getUrl === 'function'
        ? await controller.getUrl().catch(() => existingConversationUrl || null)
        : existingConversationUrl || null;
    } catch (error) {
      await finalizeCompatibilityTerminal(controller, 'research', { mode: 'receipt-backed', status: 'failed' });
      throw error;
    }
    const moveKey = async () => {
      if (effectiveKey && conversationUrl) await persistKeyLocation(effectiveKey, { conversationUrl, projectUrl });
    };
    if (!isRetry) await moveKey();
    let outputManifest;
    try {
      outputManifest = await finalizeResearchOutputs({
        runId: op.id,
        tabId,
        tabMeta,
        outDir,
        result,
        researchOutput: result?.research || null
      });
    } catch (error) {
      await finalizeCompatibilityTerminal(controller, 'research', { mode: 'receipt-backed', status: 'failed' });
      if (String(error?.message || '') === 'research_output_incomplete') {
        error.data = {
          ...(error?.data && typeof error.data === 'object' ? error.data : {}),
          conversationUrl
        };
      }
      throw error;
    }
    const researchMeta = cloneResearchMeta(result?.researchMeta || null, {
      tabId,
      outputDir: outDir
    });
    researchMeta.activation.activated = true;
    researchMeta.activation.error = null;
    researchMeta.activation.tabId = tabId;
    researchMeta.activation.conversationUrl = conversationUrl || researchMeta.activation.conversationUrl || null;
    researchMeta.outputManifest = outputManifest;
    await patchRunRecord(op.id, { researchMeta });
    let completionReceipt;
    try {
      completionReceipt = await completionReceiptForManifest({ kind: 'research-report', outputManifest, conversationUrl });
    } catch (error) {
      await finalizeCompatibilityTerminal(controller, 'research', { mode: 'receipt-backed', status: 'failed' });
      throw error;
    }
    await finalizeCompatibilityTerminal(controller, 'research', { mode: 'receipt-backed', status: 'satisfied' });
    if (isRetry) await moveKey();
    const outcome = successOutcomeForResult({ result, op, conversationUrl, outputManifest, completionReceipt });
    setLastOutcome(tabId, outcome);
    await durableRunFinalizeFromOutcome(op.id, outcome);
    return { result, researchMeta, outputManifest, conversationUrl };
  };

  const retryRunAction = async ({ runId, timeoutMs = null, fireAndForget = false, show = false, modeIntent, confirmResend = false, source = 'ui' } = {}) => {
    await runsReady;
    await projectsReady;
    const original = getRunRecordOrThrow(runId);
    assertQueryableSite(original);
    const modeIntentOverride = retryModeIntentOverride(modeIntent, { vendorId: original.vendorId });
    if (original.recipient?.kind === 'dot') {
      const fields = parseDotRunFields(original);
      if (fields.dotSubmission.state === 'submitted') return { ok: true, runId: original.id, ...fields };
      if (fields.dotSubmission.state !== 'not-submitted') throw new Error('dot_delivery_unconfirmed');
      if (!original.materializedReplay?.text) throw new Error('run_not_retryable');
      return await talkDotAction(parseDotOperationRequest({ key: original.key, ...(fields.dotBinding ? { dotUrl: fields.dotBinding.dotUrl } : {}), text: original.materializedReplay.text, ...(timeoutMs ? { timeoutMs } : {}), source }, 'talk', { allowSource: true }), fields.dotBinding);
    }
    if (original.status !== 'success') {
      const recordedFailureSubmission = original.failure?.submission || null;
      const recordedRunSubmission = savedRunSubmission(original);
      const hasSubmissionEvidence = Boolean(recordedFailureSubmission || recordedRunSubmission);
      const priorSubmission = original.status === 'running'
        ? 'unknown'
        : hasSubmissionEvidence
          ? strongerSubmission(recordedFailureSubmission, recordedRunSubmission)
          : 'unknown';
      if (priorSubmission === 'unknown' && !confirmResend) {
        const error = new Error('retry_submission_uncertain');
        error.code = 'retry_submission_uncertain';
        error.data = {
          runId: original.id,
          submission: priorSubmission,
          status: original.status || null
        };
        throw error;
      }
    }
    const savedMeta = getPersistedKeyMeta(original.key);
    if (savedMeta?.recipient?.kind === 'dot') throw new Error('recipient_conflict');
    const imageGeneration = !!original?.logicalRequest?.imageGeneration;
    let hasLiveContinuation = Object.prototype.hasOwnProperty.call(
      original?.logicalRequest || {},
      'liveSourceId'
    );
    let liveSourceId = trimOrNull(original?.logicalRequest?.liveSourceId);
    const liveContinuationKey = trimOrNull(original?.logicalRequest?.key);
    const liveContinuationUrl = trimOrNull(original?.logicalRequest?.chatUrl);
    const replyToRunId = original.logicalRequest?.replyToRunId;
    let retryProfileScopeId = resolveOptionalProfileScope(original.logicalRequest?.profileScopeId);
    if (replyToRunId !== undefined) {
      if (original.kind !== 'query' || imageGeneration || liveContinuationKey !== original.key) throw new Error('run_not_retryable');
      liveSourceId = await checkReplyTarget(replyToRunId, {
        key: original.key, chatUrl: liveContinuationUrl, profileScopeId: retryProfileScopeId, liveSourceId
      }).catch((error) => {
        if (error.message === 'run_location_mismatch') {
          error.detail = 'the chat of the run this one replies to is no longer confirmed for this key, so nothing was sent. To send the prompt in that chat, pass its chatUrl to agentify_query.';
        }
        throw error;
      });
      hasLiveContinuation = !!liveSourceId;
    }
    const storedPickerIntent = original.logicalRequest?.pickerIntent
      ? parsePickerRequest({ pickerIntent: original.logicalRequest.pickerIntent })
      : parsePickerRequest({
          modelIntent: original.modelIntent || original.logicalRequest?.modelIntent || null,
          effort: original.logicalRequest?.effort,
          surface: original.logicalRequest?.surface,
          fast: original.logicalRequest?.fast,
          modeIntent: original.modeIntent || original.logicalRequest?.modeIntent || null
        });
    const hasStoredExplicitPicker = storedPickerIntent.optOut || hasExplicitPickerRequest(storedPickerIntent);
    const hasModeOverride = modeIntentOverride !== undefined;
    const retryModeIntent = hasModeOverride
      ? modeIntentOverride
      : hasStoredExplicitPicker
        ? (original.modeIntent || original.logicalRequest?.modeIntent || storedPickerIntent.legacyModeIntent || null)
        : (original.modeIntent || original.logicalRequest?.modeIntent || savedMeta?.modeIntent || null);
    const retryOptedOut = modeIntentOverride === null;
    const originalModelIntent = hasModeOverride
      ? null
      : (original.modelIntent || original.logicalRequest?.modelIntent || storedPickerIntent.model || null);
    const retryPickerIntent = retryOptedOut
      ? parsePickerRequest({ modeIntent: 'none' })
      : hasModeOverride
        ? parsePickerRequest({ modeIntent: retryModeIntent })
        : parsePickerRequest({
            modelIntent: originalModelIntent,
            effort: storedPickerIntent.effort,
            surface: storedPickerIntent.surface,
            fast: storedPickerIntent.fast,
            modeIntent: storedPickerIntent.optOut ? 'none' : retryModeIntent
          });
    const replay = original.materializedReplay || null;
    if (!replay?.prompt) throw new Error('run_not_retryable');
    if ((replyToRunId || original.logicalRequest?.contextSelections) && replay.attachments?.length &&
        (!Array.isArray(replay.attachmentHashes) || replay.attachmentHashes.length !== replay.attachments.length)) {
      throw new Error('run_not_retryable');
    }
    const nextKind = String(original.kind || replay.kind || 'query').trim() || 'query';
    const effectiveTimeoutMs = nextKind === 'research'
      ? researchTimeoutMs(timeoutMs, replay.timeoutMs || 45 * 60_000)
      : positiveIntOr(timeoutMs, replay.timeoutMs || 10 * 60_000, 30 * 60_000);
    let liveContinuationSource = null;
    if (hasLiveContinuation) {
      if (nextKind !== 'query' || liveContinuationKey !== trimOrNull(original.key)) {
        throw liveContinuationError();
      }
      liveContinuationSource = await requireLiveContinuationBinding({
        liveSourceId,
        key: liveContinuationKey,
        conversationUrl: liveContinuationUrl
      });
      assertLiveContinuationTabInventory(liveContinuationSource);
    }
    const scope = original.key
      ? `key:${original.key}`
      : original.vendorId
        ? `vendor:${original.vendorId}`
        : original.tabId
          ? `tab:${original.tabId}`
          : `run:${original.id}`;
    const advisoryTabId = original.key
      ? ((tabs.listTabs?.() || []).find((item) => item?.key === original.key)?.id || null)
      : original.tabId
        ? ((tabs.listTabs?.() || []).find((item) => String(item?.id || '') === String(original.tabId))?.id || null)
        : null;
    assertQueryableTab(tabs, advisoryTabId);
    let destination = retryDestination(original);
    const initialScopes = distinctScopes(scope, scopesForListedTab(advisoryTabId));
    const op = {
      id: crypto.randomUUID(),
      kind: nextKind,
      tabId: null,
      startedAt: Date.now(),
      promptPreview: trimPreview(original.logicalRequest?.prompt) || null,
      source,
      phase: 'resolving_tab',
      stopRequested: false,
      stopRequestedAt: null,
      blocked: false,
      blockedKind: null,
      scope
    };
    const heldScopes = new Set();
    reserveOperationScopes({ heldScopes, scopes: initialScopes, operation: op });
    let tabId = null;
    let runCreated = false;
    let outputDir = null;
    let detachedRetryStarted = false;
    let openedTab = false;
    let hasBegun = false;
    const finish = () => {
      if (tabId) clearActiveQuery(tabId, op.id);
      releaseOperationScopes(heldScopes, op.id);
      // A retry that ends before it begins, for want of a slot or stopped in the queue,
      // has opened its tab for nothing, and the next one opens another. The close can wait
      // behind a tab that is still loading, so nothing waits for it.
      if (openedTab && !hasBegun) closeUnusedTab(tabId, { idleMs: 0 });
    };
    try {
      if (original.vendorId === 'gemini' && destination.kind === 'new-chat') {
        const { location } = getProviderDescriptor('gemini');
        let { url } = destination;
        // A Gemini address with /u/<n>/ names the account. A plain /app leaves it to the
        // browser, so the retry uses the account the run was seen in, if the record has one.
        if (url === location.freshChatUrl()) {
          url = retryProfileScopeId
            ? location.freshChatUrl(null, retryProfileScopeId)
            : destinationFromUrl(original.conversationUrl)?.url;
        }
        // An account name without a number is refused at Send. It gets none here.
        if (url && (!retryProfileScopeId || location.isValidProfileScopeId(retryProfileScopeId))) {
          retryProfileScopeId = location.profileScopeForPage(url, retryProfileScopeId?.replace(/:acct-\d+$/, '') || 'profile-main');
          destination = destinationFromUrl(location.freshChatUrl(url));
        }
      }
      const retryConversationUrl = destination.kind === 'conversation' ? destination.url : null;
      const sharedChatUrl = destination.kind === 'shared-snapshot' ? destination.url : null;
      const newChatUrl = retryConversationUrl ? null : destination.url;
      // Only a project the run was asked in, not one its tab showed by chance.
      const retryProjectUrl = !original.logicalRequest?.projectUrl ? null : destination.kind === 'project'
        ? destination.url
        : retryConversationUrl && projectUrlForLocation(locationFromConversationUrl(retryConversationUrl));
      const tabsBefore = new Set((tabs.listTabs?.() || []).map((tab) => tab.id));
      tabId = await resolveRunTab({
        initialTabUrl: newChatUrl,
        // A tab's project is a default for its later requests, so a retry sets none.
        run: { ...original, projectUrl: null, modeIntent: retryModeIntent, modelIntent: originalModelIntent },
        show
      });
      // A key's tab stays for the next retry, and another call may have opened it.
      openedTab = !original.key && !tabsBefore.has(tabId);
      assertTabNotBusy(tabId);
      reserveOperationScopes({ heldScopes, scopes: scopesForListedTab(tabId), operation: op, tabId });
      let tabMeta = getTabMeta(tabs, tabId);
      if (hasLiveContinuation) assertLiveContinuationTab(liveContinuationSource, tabMeta);
      if (retryModeIntent) tabs.updateTabMeta?.(tabId, { modeIntent: retryModeIntent });
      op.tabId = tabId;
      if (nextKind === 'research') {
        tabMeta = assertResearchTab(tabId);
        outputDir = await ensureRunArtifactsDir({
          stateDir,
          runId: op.id,
          kind: 'research',
          tabKey: original.key || null,
          vendorId: tabMeta?.vendorId || null
        });
      }
      const effectiveKey = original.key || null;
      await createRunRecord({
        id: op.id,
        kind: nextKind,
        source,
        status: 'running',
        phase: op.phase,
        tabId,
        key: effectiveKey,
        vendorId: tabMeta?.vendorId || original.vendorId || null,
        vendorName: tabMeta?.vendorName || original.vendorName || null,
        destination,
        sourceChatUrl: sharedChatUrl,
        projectUrl: retryProjectUrl,
        modeIntent: retryModeIntent,
        modelIntent: originalModelIntent,
        conversationUrl: retryConversationUrl,
        promptPreview: op.promptPreview,
        startedAt: op.startedAt,
        retryOf: original.id,
        logicalRequest: {
          ...(original.logicalRequest || {}),
          ...(liveSourceId ? { liveSourceId } : {}),
          ...(retryProfileScopeId ? { profileScopeId: retryProfileScopeId } : {}),
          source,
          fireAndForget: !!fireAndForget,
          timeoutMs: effectiveTimeoutMs,
          key: effectiveKey,
          tabId,
          vendorId: tabMeta?.vendorId || original.vendorId || null,
          projectUrl: retryProjectUrl,
          modeIntent: retryModeIntent,
          modelIntent: originalModelIntent,
          pickerIntent: retryPickerIntent,
          ...(retryPickerIntent.effort !== null ? { effort: retryPickerIntent.effort } : (hasModeOverride ? { effort: null } : {})),
          ...(retryPickerIntent.surface !== null ? { surface: retryPickerIntent.surface } : (hasModeOverride ? { surface: null } : {})),
          ...(retryPickerIntent.fast !== null ? { fast: retryPickerIntent.fast } : (hasModeOverride ? { fast: null } : {}))
        },
        materializedReplay: materializedReplay({ kind: nextKind, packed: replay, timeoutMs: effectiveTimeoutMs }),
        packedContextSummary: original.packedContextSummary || null,
        packedContextBudget: original.packedContextBudget || null,
        ...(nextKind === 'research'
          ? { researchMeta: defaultResearchMeta({ tabId, outputDir }) }
          : {})
      });
      runCreated = true;
      setActiveQuery(tabId, {
        ...op,
        key: effectiveKey,
        vendorId: tabMeta?.vendorId || original.vendorId || null,
        vendorName: tabMeta?.vendorName || original.vendorName || null,
        sourceChatUrl: sharedChatUrl,
        projectUrl: retryProjectUrl,
        modeIntent: retryModeIntent,
        modelIntent: originalModelIntent,
        conversationUrl: retryConversationUrl,
        // The key can have gone on to another chat since, so a retry saves nothing for
        // it until its answer is saved (isRetry).
        persistKeyLocation: false,
        ...(nextKind === 'research'
          ? { researchMeta: defaultResearchMeta({ tabId, outputDir }) }
          : {})
      });
      const controller = tabs.getControllerById(tabId);
      const effectiveVendorId = normalizeVendorToken(tabMeta?.vendorId || original.vendorId || 'chatgpt');
      const isChatGpt = effectiveVendorId === 'chatgpt';
      const executeRetry = async () => {
        hasBegun = true;
        if (nextKind === 'research') {
          return await executeResearchFlow({
            op,
            tabId,
            tabMeta,
            controller,
            prompt: String(replay.prompt || ''),
            attachments: Array.isArray(replay.attachments) ? replay.attachments.map(String) : [],
            attachmentHashes: replay.attachmentHashes,
            timeoutMs: effectiveTimeoutMs,
            outDir: outputDir,
            existingConversationUrl: retryConversationUrl,
            newChatUrl,
            projectUrl: retryProjectUrl,
            effectiveKey,
            isRetry: true,
            profileScopeId: retryProfileScopeId
          });
        }
        return await executeAndFinalizeQueryRun({
          op,
          tabId,
          tabMeta,
          controller,
          isChatGpt,
          prompt: String(replay.prompt || ''),
          attachments: Array.isArray(replay.attachments) ? replay.attachments.map(String) : [],
          attachmentHashes: replay.attachmentHashes,
          timeoutMs: effectiveTimeoutMs,
          imageGeneration,
          maxImages: original.logicalRequest?.maxImages,
          modeIntent: retryModeIntent,
          modelIntent: originalModelIntent,
          pickerIntent: retryPickerIntent,
          entryTarget: sharedChatUrl && { kind: 'shared-snapshot', chatUrl: sharedChatUrl },
          savedConversationUrl: retryConversationUrl,
          newChatUrl,
          effectiveProjectUrl: retryProjectUrl,
          effectiveKey,
          persistKeyLocationForRun: !imageGeneration,
          isRetry: true,
          replyToRunId,
          selectedContext: !!original.logicalRequest?.contextSelections,
          hasLiveContinuation,
          liveSourceId,
          liveContinuationKey,
          liveContinuationUrl,
          liveContinuationSource,
          profileScopeId: retryProfileScopeId,
          mapLocationMismatchToLiveError: true
        });
      };
      const runRetryWithLease = async () => await withProviderSlot({
        op: {
          ...op,
          key: effectiveKey,
          vendorId: tabMeta?.vendorId || original.vendorId || null
        },
        tabId,
        tabMeta,
        key: effectiveKey,
        vendorId: tabMeta?.vendorId || original.vendorId || null,
        mode: fireAndForget ? 'queue' : 'fail-fast'
      }, executeRetry);

      if (fireAndForget) {
        detachedRetryStarted = true;
        runRetryWithLease().then(async (completed) => {
          if (nextKind === 'query') {
            publishRunTranscript({
              runId: op.id,
              liveSourceId,
              key: effectiveKey,
              conversationUrl: completed?.conversationUrl || null,
              profileScopeId: retryProfileScopeId,
              providerMessageId: completed?.result?.meta?.providerMessageId || null,
              operationId: op.id
            });
          }
          return completed;
        }).catch((error) => {
          const outcome = outcomeFromError(error, op);
          setLastOutcome(tabId, outcome);
          return durableRunFinalizeFromOutcome(op.id, outcome);
        }).catch(() => markRunStatusUnconfirmed(op, tabId)).finally(finish);
        return { ok: true, async: true, tabId, runId: op.id, retryOf: original.id };
      }

      const completed = await runRetryWithLease();
      if (nextKind === 'query') {
        publishRunTranscript({
          runId: op.id,
          liveSourceId,
          key: effectiveKey,
          conversationUrl: completed?.conversationUrl || null,
          profileScopeId: retryProfileScopeId,
          providerMessageId: completed?.result?.meta?.providerMessageId || null,
          operationId: op.id
        });
        await awaitRunTranscriptTerminal(op.id);
      }
      return { ok: true, tabId, runId: op.id, retryOf: original.id, result: completed?.result || null };
    } catch (error) {
      if (tabId) {
        const outcome = outcomeFromError(error, op);
        setLastOutcome(tabId, outcome);
        // The caller may have to choose another place, so it gets the sentence that says so.
        const placeRefused = outcome.failure.submission === 'not-submitted' &&
          ['run_location_mismatch', 'project_unavailable', 'conversation_scope_mismatch'].includes(outcome.failure.code);
        if (runCreated) {
          await throwRunFailure(error, op.id, outcome, {
            retryOf: original.id, ...(placeRefused ? { detail: outcome.detail } : {})
          });
        }
      }
      throw error;
    } finally {
      if (!detachedRetryStarted) finish();
    }
  };

  return { executeAndFinalizeQueryRun, executeResearchFlow, retryRunAction };
}
