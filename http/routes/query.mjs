import crypto from 'node:crypto';
import { parseChatGptRecipient } from '../../chatgpt-recipient.mjs';
import {
  normalizeChatGptModelIntent,
  resolveChatGptChatProfile,
  resolveChatGptQueryProfile
} from '../../chatgpt-mode-intent.mjs';
import { derivedChatKey } from '../../chatgpt-location.mjs';
import { ensureRunArtifactsDir } from '../../artifact-store.mjs';
import { getBundle } from '../../bundle-store.mjs';
import { prepareQueryContext } from '../../context-packer.mjs';
import {
  normalizeQueryModelIntent,
  normalizeVendorToken,
  parseQueryPickerFields,
  parseRequestedRunId,
  positiveIntOr,
  requestSourceForBody,
  trimOrNull,
  trimPreview
} from '../request-fields.mjs';
import { assertNoForbiddenSecrets } from '../../privacy-projection.mjs';
import { identityFromOwnedLocation } from '../../conversation-identity.mjs';
import { locationFromConversationUrl, parseEntryTarget } from '../../provider-location.mjs';
import { extractConversationUrl, isCanonicalConversationUrl } from '../conversation-locations.mjs';
import {
  chatGptPersistedMetaPatch,
  chatGptTabMetaPatch,
  defaultVendor,
  finalizeCompatibilityTerminal,
  getTabMeta,
  resolveTab,
  resolveVendor,
  runExclusive
} from '../tab-targets.mjs';
import {
  assertLiveContinuationSelectors,
  assertLiveContinuationServedRoute,
  assertLiveContinuationTab
} from '../live-continuation.mjs';
import { cloneResearchMeta, defaultResearchMeta } from '../run-records.mjs';
import { noteProviderReturned, successOutcomeForResult } from '../run-outcomes.mjs';
import { assertConfirmedModelIntent, modeFieldsFromUsage } from '../answer-mode.mjs';
import { completionReceiptForManifest } from '../run-outputs.mjs';
import {
  contextBudgetForVendor,
  effectiveContextBudget,
  logicalQueryRequest,
  logicalResearchRequest,
  materializedReplay,
  mergeQueryInputs,
  researchTimeoutMs
} from '../query-run.mjs';
import { parseBody, sendJson } from '../router.mjs';

export function createQueryRoutes({
  stateDir, tabs, defaultTabId, vendors, getSettings, transcriptSync, transcriptQuery = null, runStore, projectsReady, persistKeyMeta,
  getPersistedKeyMeta, assertChatTarget, assertLiveContinuationTabInventory, requireLiveContinuationBinding,
  publishRunTranscript, awaitRunTranscriptTerminal, persistKeyLocation, markRunStatusUnconfirmed, runsReady,
  createRunRecord, patchRunRecord, runSubmissionRecorder, activeQueries, outcomeFromError, throwRunFailure,
  durableRunFinalizeFromOutcome, ensureRunLocation, assertResearchTab, oneShotImageArgs, finalizeQueryOutputs,
  executeResearchFlow, runtimeSnapshot, setActiveQuery, scopesForListedTab, requestOperationScopes,
  reserveOperationScopes, releaseOperationScopes, assertTabNotBusy, patchActiveQuery, setLastOutcome,
  clearActiveQuery, activeQueryByRunId, assertProviderSendAllowed, withProviderSlot, stopQueuedProviderRun,
  stopPendingProviderRun, hasPersistedKeyMeta
}) {
  return {
    'POST /provider-options': async ({ req, res, url, governor }) => {
      const body = await parseBody(req);
      const timeoutMs = positiveIntOr(body?.timeoutMs, 30_000, 120_000);
      const { scope, scopes: initialScopes } = requestOperationScopes(body, { requestUrl: url });
      const op = {
        id: crypto.randomUUID(),
        kind: 'provider-options',
        tabId: body?.tabId ? String(body.tabId).trim() : null,
        startedAt: Date.now(),
        source: requestSourceForBody(body),
        phase: 'resolving_tab',
        scope
      };
      const heldScopes = new Set();
      reserveOperationScopes({ heldScopes, scopes: initialScopes, operation: op });
      try {
        const tabId = await resolveTab({
          tabs,
          defaultTabId,
          body: { ...body, show: body?.show === true },
          url,
          showTabsByDefault: governor.showTabsByDefault,
          createIfMissing: body?.createIfMissing !== false,
          vendors
        });
        assertTabNotBusy(tabId);
        reserveOperationScopes({ heldScopes, scopes: scopesForListedTab(tabId), operation: op, tabId });
        const controller = tabs.getControllerById(tabId);
        const tabMeta = getTabMeta(tabs, tabId);
        if (!controller || typeof controller.listProviderOptions !== 'function') {
          const err = new Error('provider_options_unsupported');
          err.data = { tabId, vendorId: tabMeta?.vendorId || null };
          throw err;
        }
        const options = await controller.listProviderOptions({ timeoutMs });
        const response = {
          ok: true,
          tabId,
          vendorId: tabMeta?.vendorId || options?.vendorId || null,
          ...options
        };
        assertNoForbiddenSecrets(response, { field: 'http.providerOptions' });
        return sendJson(res, 200, response);
      } finally {
        releaseOperationScopes(heldScopes, op.id);
      }
    },

    'POST /research': async ({ req, res, url, governor }) => {
      await projectsReady;
      await runsReady;
      const body = await parseBody(req, { maxBytes: 5_000_000 });
      await assertChatTarget(body, url);
      if (parseChatGptRecipient(body?.recipient).kind !== 'chat') throw new Error('recipient_conflict');
      const timeoutMs = researchTimeoutMs(body.timeoutMs, 45 * 60_000);
      const prompt = String(body.prompt || '');
      if (!prompt.trim()) throw new Error('missing_prompt');
      if (prompt.length > 200_000) throw new Error('prompt_too_large');
      const source = requestSourceForBody(body);
      const attachments = Array.isArray(body.attachments) ? body.attachments.map(String) : [];
      const contextPaths = Array.isArray(body.contextPaths) ? body.contextPaths.map(String) : [];
      const bundleName = String(body.bundleName || '').trim() || null;
      const tabKey = (body.key ? String(body.key).trim() : '') || null;
      const researchBody = { ...body, vendorId: 'chatgpt' };
      const settings = await getSettings?.() || {};
      const savedMeta = getPersistedKeyMeta(tabKey);
      const chatProfile = resolveChatGptChatProfile({
        key: tabKey,
        tabId: body?.tabId ? String(body.tabId).trim() : null,
        projectUrl: trimOrNull(body.projectUrl),
        modeIntent: trimOrNull(body.modeIntent),
        settings,
        savedMeta
      });
      const projectUrl = chatProfile.projectUrl;
      const savedConversationUrl = chatProfile.conversationUrl;
      const modeIntent = chatProfile.modeIntent;
      const { scope, scopes: initialScopes } = requestOperationScopes(researchBody, {
        overrideKey: chatProfile.requestedKey,
        requestUrl: url
      });
      const op = {
        id: crypto.randomUUID(),
        kind: 'research',
        tabId: body?.tabId ? String(body.tabId).trim() : null,
        startedAt: Date.now(),
        promptPreview: trimPreview(prompt),
        source,
        phase: 'queued',
        stopRequested: false,
        stopRequestedAt: null,
        blocked: false,
        blockedKind: null,
        scope
      };
      const heldScopes = new Set();
      reserveOperationScopes({ heldScopes, scopes: initialScopes, operation: op });
      let detachedResearchStarted = false;
      try {
        const researchPersistPatch = chatGptPersistedMetaPatch({
          projectUrl: trimOrNull(body.projectUrl),
          modeIntent: trimOrNull(body.modeIntent) ? modeIntent : null
        });
        if (tabKey && Object.keys(researchPersistPatch).length) await persistKeyMeta(tabKey, researchPersistPatch);
        await createRunRecord({
          id: op.id,
          kind: 'research',
          source,
          status: 'queued',
          phase: op.phase,
          tabId: op.tabId || null,
          key: tabKey || null,
          vendorId: 'chatgpt',
          vendorName: 'ChatGPT',
          projectUrl: projectUrl || null,
          modeIntent: modeIntent || null,
          conversationUrl: savedConversationUrl || null,
          promptPreview: op.promptPreview,
          startedAt: op.startedAt,
          logicalRequest: logicalResearchRequest({
            body,
            prompt,
            attachments,
            contextPaths,
            bundleName,
            timeoutMs,
            source,
            projectUrl,
            modeIntent
          }),
          researchMeta: defaultResearchMeta({ tabId: op.tabId || null })
        });

        detachedResearchStarted = true;
        void (async () => {
        let tabId = null;
        try {
          tabId = await resolveTab({
            tabs,
            defaultTabId,
            body: researchBody,
            url,
            showTabsByDefault: governor.showTabsByDefault,
            createIfMissing: true,
            vendors
          });
          assertTabNotBusy(tabId);
          reserveOperationScopes({ heldScopes, scopes: scopesForListedTab(tabId), operation: op, tabId });
          let tabMeta = assertResearchTab(tabId);
          const researchTabPatch = chatGptTabMetaPatch({ projectUrl, modeIntent });
          if (Object.keys(researchTabPatch).length) tabs.updateTabMeta?.(tabId, researchTabPatch);
          op.tabId = tabId;
          const effectiveKey = tabKey || tabMeta?.key || null;
          const outputDir = await ensureRunArtifactsDir({
            stateDir,
            runId: op.id,
            kind: 'research',
            tabKey: effectiveKey,
            vendorId: tabMeta?.vendorId || null
          });
          const activeOp = {
            ...op,
            phase: 'resolving_tab',
            key: effectiveKey,
            vendorId: tabMeta?.vendorId || 'chatgpt',
            vendorName: tabMeta?.vendorName || 'ChatGPT',
            projectUrl: projectUrl || null,
            modeIntent: modeIntent || null,
            researchMeta: defaultResearchMeta({ tabId, outputDir })
          };
          assertProviderSendAllowed(op.id);
          await patchRunRecord(op.id, {
            status: 'running',
            phase: activeOp.phase,
            tabId,
            key: effectiveKey,
            vendorId: activeOp.vendorId,
            vendorName: activeOp.vendorName,
            projectUrl: projectUrl || null,
            modeIntent: modeIntent || null,
            researchMeta: activeOp.researchMeta
          });
          assertProviderSendAllowed(op.id);
          setActiveQuery(tabId, activeOp);

          const bundle = bundleName ? await getBundle(stateDir, bundleName) : null;
          if (bundleName && !bundle) {
            const err = new Error('bundle_not_found');
            err.data = { name: bundleName };
            throw err;
          }
          patchActiveQuery(tabId, { phase: 'preparing_context', blocked: false, blockedKind: null });
          const vendorBudget = contextBudgetForVendor('chatgpt');
          const merged = mergeQueryInputs({ bundle, promptPrefix: '', attachments, contextPaths });
          const { budget: effectiveBudget, clampedLimits } = effectiveContextBudget(body, vendorBudget);
          const packed = await prepareQueryContext({
            prompt,
            promptPrefix: merged.promptPrefix,
            attachments: merged.attachments,
            contextPaths: merged.contextPaths,
            maxContextChars: effectiveBudget.maxContextChars,
            maxFiles: effectiveBudget.maxFiles,
            maxFileChars: effectiveBudget.maxFileChars,
            maxChunkChars: effectiveBudget.maxChunkChars,
            maxChunksPerFile: effectiveBudget.maxChunksPerFile,
            maxInlineFiles: effectiveBudget.maxInlineFiles,
            maxAttachmentFiles: effectiveBudget.maxAttachmentFiles
          });
          packed.context.summary.clampedLimits = clampedLimits;
          await patchRunRecord(op.id, {
            materializedReplay: materializedReplay({ packed, timeoutMs, kind: 'research' }),
            packedContextSummary: packed.context?.summary || null,
            packedContextBudget: effectiveBudget
          });
          const controller = tabs.getControllerById(tabId);
          await withProviderSlot({
            op: {
              ...op,
              key: effectiveKey,
              vendorId: tabMeta?.vendorId || 'chatgpt'
            },
            tabId,
            tabMeta,
            key: effectiveKey,
            vendorId: tabMeta?.vendorId || 'chatgpt',
            mode: 'queue'
          }, async () => {
            await executeResearchFlow({
              op,
              tabId,
              tabMeta,
              controller,
              prompt: packed.prompt,
              attachments: packed.attachments,
              timeoutMs,
              outDir: outputDir,
              existingConversationUrl: savedConversationUrl || null,
              projectUrl: projectUrl || tabMeta?.projectUrl || null,
              effectiveKey
            });
          });
        } catch (error) {
          const outcome = outcomeFromError(error, op);
          if (tabId) setLastOutcome(tabId, outcome);
          if (String(error?.message || '') === 'research_mode_activation_failed') {
            const current = tabId ? activeQueries.get(tabId) : null;
            const researchMeta = cloneResearchMeta(current?.researchMeta || null, {
              tabId,
              outputDir: current?.researchMeta?.outputManifest?.dir || null
            });
            researchMeta.activation.error = error?.data?.reason ? String(error.data.reason) : String(error?.message || 'research_mode_activation_failed');
            await patchRunRecord(op.id, { researchMeta }).catch(() => markRunStatusUnconfirmed(op, tabId));
          }
          await durableRunFinalizeFromOutcome(op.id, outcome).catch(() => markRunStatusUnconfirmed(op, tabId));
        } finally {
          if (tabId) clearActiveQuery(tabId, op.id);
          releaseOperationScopes(heldScopes, op.id);
        }
        })();

        return sendJson(res, 202, {
          ok: true,
          async: true,
          runId: op.id,
          queryId: op.id,
          key: tabKey || null,
          tabId: op.tabId || null
        });
      } finally {
        if (!detachedResearchStarted) releaseOperationScopes(heldScopes, op.id);
      }
    },

    'POST /query': async ({ req, res, url, governor }) => {
      await projectsReady;
      await runsReady;
      let body = await parseBody(req, { maxBytes: 5_000_000 });
      const recipient = parseChatGptRecipient(body?.recipient);
      if (recipient.kind !== 'chat') throw new Error('recipient_conflict');
      const timeoutMs = positiveIntOr(body.timeoutMs, 10 * 60_000, 30 * 60_000);
      const prompt = String(body.prompt || '');
      if (!prompt.trim()) throw new Error('missing_prompt');
      if (prompt.length > 200_000) throw new Error('prompt_too_large');
      const source = requestSourceForBody(body);
      const attachments = Array.isArray(body.attachments) ? body.attachments.map(String) : [];
      const contextPaths = Array.isArray(body.contextPaths) ? body.contextPaths.map(String) : [];
      const promptPrefix = String(body.promptPrefix || '');
      const bundleName = String(body.bundleName || '').trim() || null;
      const imageGeneration = !!body.imageGeneration;
      const fireAndForget = !!body.fireAndForget;
      const suppliedChatUrl = trimOrNull(body.chatUrl);
      const hasLiveSourceId = Object.prototype.hasOwnProperty.call(body, 'liveSourceId');
      const liveSourceId = hasLiveSourceId ? trimOrNull(body.liveSourceId) : null;
      let liveContinuationSource = null;
      if (hasLiveSourceId) {
        assertLiveContinuationSelectors(body, url);
        liveContinuationSource = await requireLiveContinuationBinding({
          liveSourceId,
          key: body.key,
          conversationUrl: suppliedChatUrl
        });
        assertLiveContinuationTabInventory(liveContinuationSource);
      }
      if (imageGeneration && suppliedChatUrl) throw new Error('chat_url_unsupported_for_image');
      const tabKey = liveContinuationSource?.key || (body.key ? String(body.key).trim() : '') ||
        (!body?.tabId && suppliedChatUrl ? derivedChatKey(suppliedChatUrl) : null);
      const settings = await getSettings?.() || {};
      const vendor = resolveVendor({ body, vendors }) || defaultVendor(vendors);
      const advisoryTabMeta = body?.tabId
        ? getTabMeta(tabs, String(body.tabId).trim() || null)
        : tabKey
          ? ((tabs.listTabs?.() || []).find((item) => item?.key === tabKey) || null)
          : null;
      const effectiveVendorId = normalizeVendorToken(advisoryTabMeta?.vendorId || vendor?.id || '');
      if (advisoryTabMeta && (advisoryTabMeta.recipient?.kind || 'chat') !== recipient.kind) throw new Error('recipient_conflict');
      const isChatGpt = effectiveVendorId === 'chatgpt';
      const suppliedProjectUrl = trimOrNull(body.projectUrl);
      if (!isChatGpt && suppliedProjectUrl) {
        const error = new Error('project_unavailable');
        error.code = 'project_unavailable';
        error.data = { vendorId: effectiveVendorId, field: 'projectUrl' };
        throw error;
      }
      let nonChatGptEntryTarget = null;
      if (!isChatGpt && suppliedChatUrl) {
        nonChatGptEntryTarget = parseEntryTarget(suppliedChatUrl);
        if (nonChatGptEntryTarget.provider !== effectiveVendorId) {
          const error = new Error('invalid_provider_url');
          error.code = 'invalid_provider_url';
          error.data = { vendorId: effectiveVendorId, urlProvider: nonChatGptEntryTarget.provider };
          throw error;
        }
      }
      const requestedModelIntent = normalizeQueryModelIntent({ ...body, imageGeneration }, { isChatGpt });
      const pickerFields = parseQueryPickerFields(body);
      const hasExplicitPickerAxis = Boolean(
        pickerFields.effort != null ||
        pickerFields.surface != null ||
        pickerFields.fast != null ||
        (requestedModelIntent && !normalizeChatGptModelIntent(requestedModelIntent, { fallback: null }))
      );
      const effectiveModeIntentInput = trimOrNull(body.modeIntent) || (hasExplicitPickerAxis ? 'none' : null);
      const initialSavedMeta = getPersistedKeyMeta(tabKey);
      if (tabKey && hasPersistedKeyMeta(tabKey) && (initialSavedMeta?.recipient?.kind || 'chat') !== recipient.kind) {
        throw new Error('recipient_conflict');
      }
      const chatProfile = isChatGpt
        ? resolveChatGptQueryProfile({
          imageGeneration,
          key: tabKey,
          tabId: body?.tabId ? String(body.tabId).trim() : null,
          chatUrl: suppliedChatUrl,
          projectUrl: suppliedProjectUrl,
          modeIntent: effectiveModeIntentInput,
          modelIntent: requestedModelIntent,
          settings,
          savedMeta: initialSavedMeta
        })
        : null;
      const requestedKey = chatProfile?.requestedKey || tabKey;
      const { scope, scopes: initialScopes } = requestOperationScopes(body, {
        overrideKey: requestedKey,
        requestUrl: url
      });
      const savedMeta = getPersistedKeyMeta(requestedKey);
      const projectUrl = chatProfile ? chatProfile.projectUrl : null;
      const savedConversationUrl = chatProfile
        ? chatProfile.conversationUrl
        : (imageGeneration || suppliedChatUrl ? null : savedMeta?.conversationUrl || null);
      const modeIntent = chatProfile?.modeIntent || (!isChatGpt ? trimOrNull(body.modeIntent)?.toLowerCase() || null : null);
      const modelIntent = chatProfile?.modelIntent || requestedModelIntent || null;
      const persistKeyLocationForRun = chatProfile ? chatProfile.persistKeyLocation : !imageGeneration;
      const entryTarget = chatProfile?.entryTarget || nonChatGptEntryTarget || null;
      const requestedRunId = parseRequestedRunId(body.runId);
      if (requestedRunId && runStore.get(requestedRunId)) throw new Error('run_id_conflict');
      const op = {
        id: requestedRunId || crypto.randomUUID(),
        kind: 'query',
        tabId: null,
        startedAt: Date.now(),
        promptPreview: trimPreview(prompt),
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
      let detachedQueryStarted = false;
      try {
        const resolutionBody = requestedKey ? { ...body, key: requestedKey } : body;
        tabId = await resolveTab({ tabs, defaultTabId, body: resolutionBody, url, showTabsByDefault: governor.showTabsByDefault, createIfMissing: true, vendors });
        assertTabNotBusy(tabId);
        reserveOperationScopes({ heldScopes, scopes: scopesForListedTab(tabId), operation: op, tabId });
        const tabMeta = getTabMeta(tabs, tabId);
        if ((tabMeta?.recipient?.kind || 'chat') !== recipient.kind) throw new Error('recipient_conflict');
        if (hasLiveSourceId) assertLiveContinuationTab(liveContinuationSource, tabMeta);
        const tabPatch = !isChatGpt ? {} : chatGptTabMetaPatch({ projectUrl, modeIntent });
        if (chatProfile?.locationSource === 'explicit-chat') tabPatch.projectUrl = projectUrl || null;
        if (Object.keys(tabPatch).length) tabs.updateTabMeta?.(tabId, tabPatch);
        const queryPersistPatch = requestedKey && persistKeyLocationForRun
          ? chatGptPersistedMetaPatch({
            projectUrl: trimOrNull(body.projectUrl),
            modeIntent: trimOrNull(body.modeIntent) ? modeIntent : null
          })
          : {};
        if (requestedKey && Object.keys(queryPersistPatch).length) await persistKeyMeta(requestedKey, queryPersistPatch);
        op.tabId = tabId;
        const effectiveKey = requestedKey || tabMeta?.key || null;
        const activeOp = {
          ...op,
          key: effectiveKey,
          vendorId: tabMeta?.vendorId || null,
          vendorName: tabMeta?.vendorName || null,
          projectUrl: projectUrl || null,
          sourceChatUrl: entryTarget?.chatUrl || null,
          modeIntent: modeIntent || null,
          modelIntent: modelIntent || null,
          conversationUrl: savedConversationUrl || null,
          persistKeyLocation: persistKeyLocationForRun
        };
        // Set active query before the durable disk write so /status reflects
        // in-flight queries without waiting for run-record persistence.
        setActiveQuery(tabId, activeOp);
        await createRunRecord({
          id: op.id,
          kind: 'query',
          source,
          status: 'running',
          phase: op.phase,
          tabId,
          key: effectiveKey,
          vendorId: tabMeta?.vendorId || null,
          vendorName: tabMeta?.vendorName || null,
          projectUrl: projectUrl || null,
          location: chatProfile?.location || null,
          sourceChatUrl: entryTarget?.chatUrl || null,
          modeIntent: modeIntent || null,
          modelIntent: modelIntent || null,
          conversationUrl: savedConversationUrl || null,
          promptPreview: op.promptPreview,
          startedAt: op.startedAt,
          logicalRequest: logicalQueryRequest({
            body,
            prompt,
            promptPrefix,
            attachments,
            contextPaths,
            bundleName,
            timeoutMs,
            source,
            fireAndForget,
            chatUrl: entryTarget?.chatUrl || null,
            projectUrl,
            imageGeneration,
            modeIntent,
            modelIntent,
            oneShot: !isChatGpt,
            isChatGpt
          })
        });
        runCreated = true;
        const vendorBudget = contextBudgetForVendor(tabMeta?.vendorId || 'chatgpt');
        try {
          patchActiveQuery(tabId, { phase: 'preparing_context', blocked: false, blockedKind: null });
          const bundle = bundleName ? await getBundle(stateDir, bundleName) : null;
          if (bundleName && !bundle) {
            const err = new Error('bundle_not_found');
            err.data = { name: bundleName };
            throw err;
          }
          const merged = mergeQueryInputs({ bundle, promptPrefix, attachments, contextPaths });
          const { budget: effectiveBudget, clampedLimits } = effectiveContextBudget(body, vendorBudget);
          const packed = await prepareQueryContext({
            prompt,
            promptPrefix: merged.promptPrefix,
            attachments: merged.attachments,
            contextPaths: merged.contextPaths,
            maxContextChars: effectiveBudget.maxContextChars,
            maxFiles: effectiveBudget.maxFiles,
            maxFileChars: effectiveBudget.maxFileChars,
            maxChunkChars: effectiveBudget.maxChunkChars,
            maxChunksPerFile: effectiveBudget.maxChunksPerFile,
            maxInlineFiles: effectiveBudget.maxInlineFiles,
            maxAttachmentFiles: effectiveBudget.maxAttachmentFiles
          });
          packed.context.summary.clampedLimits = clampedLimits;
          const controller = tabs.getControllerById(tabId);
          const effectiveProjectUrl = !isChatGpt ? null : projectUrl || getTabMeta(tabs, tabId)?.projectUrl || null;
          await patchRunRecord(op.id, {
            materializedReplay: materializedReplay({ packed, timeoutMs }),
            packedContextSummary: packed.context?.summary || null,
            packedContextBudget: effectiveBudget
          });
          const runQuery = async () => {
            const execution = await runExclusive(controller, async () => {
              const nonChatTargetChatUrl = !isChatGpt ? (entryTarget?.chatUrl || savedConversationUrl || null) : null;
              if (isChatGpt) {
                if (entryTarget) {
                  patchActiveQuery(tabId, {
                    phase: entryTarget.kind === 'shared-snapshot' ? 'opening_shared_chat' : 'resuming_conversation'
                  });
                  await controller.prepareChatEntry({ chatUrl: entryTarget.chatUrl, timeoutMs });
                } else if (savedConversationUrl || effectiveProjectUrl) {
                  await ensureRunLocation({
                    controller,
                    tabId,
                    timeoutMs,
                    conversationUrl: savedConversationUrl,
                    projectUrl: effectiveProjectUrl
                  });
                }
              } else if (hasLiveSourceId && entryTarget && typeof controller.prepareChatEntry === 'function') {
                patchActiveQuery(tabId, { phase: 'resuming_conversation' });
                await controller.prepareChatEntry({ chatUrl: entryTarget.chatUrl, timeoutMs });
              }
              if (hasLiveSourceId) {
                const preSendSource = await requireLiveContinuationBinding({
                  liveSourceId,
                  key: effectiveKey,
                  conversationUrl: suppliedChatUrl
                });
                const servedUrl = typeof controller.getUrl === 'function'
                  ? await controller.getUrl().catch(() => null)
                  : null;
                assertLiveContinuationServedRoute(preSendSource, suppliedChatUrl, servedUrl);
              }
              // A stop sent while the page loaded reached no controller run; honor it here.
              assertProviderSendAllowed(op.id);
              const mutationIdentity = (() => {
                if (liveContinuationSource?.identity) return liveContinuationSource.identity;
                const targetUrl = suppliedChatUrl || savedConversationUrl || null;
                if (!targetUrl) return null;
                try {
                  return identityFromOwnedLocation('profile-main', locationFromConversationUrl(targetUrl));
                } catch {
                  return null;
                }
              })();
              let mutationTracked = false;
              if (mutationIdentity && typeof transcriptQuery?.onMutationStart === 'function') {
                await transcriptQuery.onMutationStart(mutationIdentity, {
                  expectedDocumentUrl: suppliedChatUrl || savedConversationUrl || null
                }).catch(() => {});
                mutationTracked = true;
              }
              let queryResult;
              try {
                queryResult = await controller.query({
                  prompt: packed.prompt,
                  attachments: packed.attachments,
                  timeoutMs,
                  onProgress: (patch) => patchActiveQuery(tabId, patch),
                  recordSubmission: runSubmissionRecorder(op.id),
                  imageGeneration,
                  ...(await oneShotImageArgs({ runId: op.id, tabMeta, imageGeneration, maxImages: body.maxImages })),
                  ...(!isChatGpt && nonChatTargetChatUrl ? { chatUrl: nonChatTargetChatUrl } : {}),
                  modeIntent,
                  modelIntent,
                  ...pickerFields,
                  durableObservation: true
                });
                if (mutationTracked && typeof transcriptQuery?.onMutationResolved === 'function') {
                  await transcriptQuery.onMutationResolved(mutationIdentity, 'idle').catch(() => {});
                }
              } catch (queryErr) {
                if (mutationTracked && typeof transcriptQuery?.onMutationResolved === 'function') {
                  const sub = queryErr?.runFailure?.submission || queryErr?.submission || 'unknown';
                  await transcriptQuery.onMutationResolved(
                    mutationIdentity,
                    sub === 'not-submitted' ? 'idle' : 'submission_uncertain'
                  ).catch(() => {});
                }
                throw queryErr;
              }
              noteProviderReturned(op);
              const servedUrl = extractConversationUrl(queryResult?.meta?.conversationUrl) || (typeof controller.getUrl === 'function'
                ? await controller.getUrl().catch(() => null)
                : null);
              return { result: queryResult, conversationUrl: servedUrl };
            });
            const result = execution.result;
            const activeQuery = activeQueries.get(tabId);
            if (isChatGpt) assertConfirmedModelIntent({ modelIntent, activeQuery });
            // Keep the conversation URL associated with the captured answer.
            const conversationUrl = execution.conversationUrl;
            if (entryTarget?.kind === 'shared-snapshot' && !extractConversationUrl(conversationUrl)) {
              const error = new Error('shared_chat_materialization_failed');
              error.data = { sourceUrl: entryTarget.chatUrl, conversationUrl };
              throw error;
            }
            if (hasLiveSourceId) {
              assertLiveContinuationServedRoute(
                liveContinuationSource,
                suppliedChatUrl,
                conversationUrl
              );
            }
            if (persistKeyLocationForRun && effectiveKey && conversationUrl) {
              await persistKeyLocation(effectiveKey, {
                conversationUrl,
                projectUrl: effectiveProjectUrl,
                sourceUrl: entryTarget?.chatUrl || null
              });
            }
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
            setLastOutcome(tabId, outcome);
            await durableRunFinalizeFromOutcome(op.id, outcome);
            return { result: resultWithMeta, conversationUrl };
          };
          const runQueryWithLease = async () => await withProviderSlot({
            op: activeOp,
            tabId,
            tabMeta,
            key: effectiveKey,
            vendorId: tabMeta?.vendorId || null,
            mode: fireAndForget ? 'queue' : 'fail-fast'
          }, runQuery);

          if (fireAndForget) {
            const tabMeta = getTabMeta(tabs, tabId);
            detachedQueryStarted = true;
            runQueryWithLease().then(async (completed) => {
              publishRunTranscript({
                runId: op.id,
                liveSourceId,
                key: effectiveKey,
                conversationUrl: completed?.conversationUrl || null,
                providerMessageId: completed?.result?.meta?.providerMessageId || null,
                operationId: op.id
                });
              return completed;
            }).catch((error) => {
              const outcome = outcomeFromError(error, op);
              setLastOutcome(tabId, outcome);
              return durableRunFinalizeFromOutcome(op.id, outcome);
            }).catch(() => markRunStatusUnconfirmed(op, tabId)).finally(() => {
              clearActiveQuery(tabId, op.id);
              releaseOperationScopes(heldScopes, op.id);
            });
            return sendJson(res, 202, {
              ok: true,
              async: true,
              tabId,
              key: tabMeta?.key || tabKey || null,
              queryId: op.id,
              runId: op.id,
              packedContextSummary: packed.context?.summary || null,
            });
          }

          const completed = await runQueryWithLease();
          publishRunTranscript({
            runId: op.id,
            liveSourceId,
            key: effectiveKey,
            conversationUrl: completed?.conversationUrl || null,
            providerMessageId: completed?.result?.meta?.providerMessageId || null,
            operationId: op.id
            });
          // Blocking callers get a bounded transcript-readiness grace: the
          // detached publication usually lands within it, so the common
          // response carries a ready pointer instead of a pending state.
          const withTranscript = await awaitRunTranscriptTerminal(op.id);
          const transcript = withTranscript?.outputManifest?.transcript || null;
          return sendJson(res, 200, {
            ok: true,
            tabId,
            runId: op.id,
            result: completed.result,
            providerMessageId: completed?.result?.meta?.providerMessageId || null,
            ...(transcript ? { transcript: { state: transcript.state, ...(transcript.state === 'ready' ? { snapshotPath: transcript.snapshotPath } : {}) } } : {}),
            packedContext: packed.context,
            packedContextSummary: packed.context?.summary || null,
            packedContextBudget: effectiveBudget,
            bundle
          });
        } catch (error) {
          const outcome = outcomeFromError(error, op);
          setLastOutcome(tabId, outcome);
          if (runCreated) await throwRunFailure(error, op.id, outcome);
          throw error;
        }
      } finally {
        if (!detachedQueryStarted) {
          if (tabId) clearActiveQuery(tabId, op.id);
          releaseOperationScopes(heldScopes, op.id);
        }
      }
    },

    'POST /send': async ({ req, res, url, governor }) => {
      await projectsReady;
      await runsReady;
      const body = await parseBody(req, { maxBytes: 5_000_000 });
      await assertChatTarget(body, url);
      if (parseChatGptRecipient(body?.recipient).kind !== 'chat') throw new Error('recipient_conflict');
      const timeoutMs = positiveIntOr(body.timeoutMs, 3 * 60_000, 30 * 60_000);
      const text = String(body.text || '');
      if (!text.trim()) throw new Error('missing_prompt');
      if (text.length > 200_000) throw new Error('prompt_too_large');
      const source = requestSourceForBody(body);
      const suppliedChatUrl = trimOrNull(body.chatUrl);
      if (suppliedChatUrl && trimOrNull(body.projectUrl)) {
        const error = new Error('chatgpt_location_conflict');
        error.data = { fields: ['chatUrl', 'projectUrl'] };
        throw error;
      }
      const tabKey = (body.key ? String(body.key).trim() : '') ||
        (!body?.tabId && suppliedChatUrl ? derivedChatKey(suppliedChatUrl) : null);
      const sendBody = tabKey && !body.key ? { ...body, key: tabKey } : body;
      const { scope, scopes: initialScopes } = requestOperationScopes(sendBody, {
        overrideKey: tabKey,
        requestUrl: url
      });
      const stopAfterSend = !!body.stopAfterSend;
      const op = {
        id: crypto.randomUUID(),
        kind: 'send',
        tabId: null,
        startedAt: Date.now(),
        promptPreview: trimPreview(text),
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
      try {
        tabId = await resolveTab({ tabs, defaultTabId, body: sendBody, url, showTabsByDefault: governor.showTabsByDefault, createIfMissing: true, vendors });
        assertTabNotBusy(tabId);
        reserveOperationScopes({ heldScopes, scopes: scopesForListedTab(tabId), operation: op, tabId });
        op.tabId = tabId;
        const tabMeta = getTabMeta(tabs, tabId);
        const effectiveKey = tabKey || tabMeta?.key || null;
        const settings = await getSettings?.() || {};
        const effectiveVendorId = normalizeVendorToken(tabMeta?.vendorId || '');
        const isChatGpt = effectiveVendorId === 'chatgpt';
        let nonChatEntryTarget = null;
        if (!isChatGpt && trimOrNull(body.projectUrl)) {
          const error = new Error('project_unavailable');
          error.code = 'project_unavailable';
          error.data = { vendorId: effectiveVendorId, field: 'projectUrl' };
          throw error;
        }
        if (suppliedChatUrl && !isChatGpt) {
          nonChatEntryTarget = parseEntryTarget(suppliedChatUrl);
          if (nonChatEntryTarget.provider !== effectiveVendorId) throw new Error('invalid_vendor');
        }
        const chatProfile = isChatGpt
          ? resolveChatGptChatProfile({
            key: effectiveKey,
            tabId,
            chatUrl: suppliedChatUrl,
            projectUrl: trimOrNull(body.projectUrl),
            settings,
            savedMeta: getPersistedKeyMeta(effectiveKey)
          })
          : null;
        const entryTarget = chatProfile?.entryTarget || nonChatEntryTarget || null;
        const activeOp = {
          ...op,
          key: effectiveKey,
          vendorId: tabMeta?.vendorId || null,
          vendorName: tabMeta?.vendorName || null,
          location: chatProfile?.location || null,
          sourceChatUrl: entryTarget?.chatUrl || null,
          projectUrl: chatProfile?.projectUrl || null,
          conversationUrl: chatProfile?.conversationUrl || null,
          persistKeyLocation: !!chatProfile
        };
        setActiveQuery(tabId, activeOp);
        await createRunRecord({
          id: op.id,
          kind: 'send',
          source,
          status: 'running',
          phase: op.phase,
          tabId,
          key: effectiveKey,
          vendorId: tabMeta?.vendorId || null,
          vendorName: tabMeta?.vendorName || null,
          location: chatProfile?.location || null,
          sourceChatUrl: entryTarget?.chatUrl || null,
          projectUrl: chatProfile?.projectUrl || null,
          conversationUrl: chatProfile?.conversationUrl || null,
          promptPreview: op.promptPreview,
          startedAt: op.startedAt,
          logicalRequest: {
            kind: 'send',
            text,
            timeoutMs,
            stopAfterSend,
            source,
            tabId,
            key: effectiveKey,
            vendorId: tabMeta?.vendorId || null
          }
        });
        runCreated = true;
        const controller = tabs.getControllerById(tabId);
        const execution = await withProviderSlot({
          op: activeOp,
          tabId,
          tabMeta,
          key: effectiveKey,
          vendorId: tabMeta?.vendorId || null,
          mode: 'fail-fast'
        }, async () => await runExclusive(controller, async () => {
          if (isChatGpt && entryTarget) {
            patchActiveQuery(tabId, {
              phase: entryTarget.kind === 'shared-snapshot' ? 'opening_shared_chat' : 'resuming_conversation'
            });
            await controller.prepareChatEntry({ chatUrl: entryTarget.chatUrl, timeoutMs });
          } else if (isChatGpt && (chatProfile?.conversationUrl || chatProfile?.projectUrl)) {
            await ensureRunLocation({
              controller,
              tabId,
              timeoutMs,
              conversationUrl: chatProfile.conversationUrl,
              projectUrl: chatProfile.projectUrl
            });
          }
          assertProviderSendAllowed(activeOp.id);
          const sendResult = await controller.send({
            text,
            timeoutMs,
            stopAfterSend,
            ...(!isChatGpt && entryTarget?.chatUrl ? { chatUrl: entryTarget.chatUrl } : {}),
            onProgress: (patch) => patchActiveQuery(tabId, patch),
            recordSubmission: runSubmissionRecorder(op.id)
          });
          noteProviderReturned(op);
          const servedUrl = sendResult?.conversationUrl ||
            (typeof controller.getUrl === 'function' ? await controller.getUrl().catch(() => null) : null);
          return { result: sendResult, conversationUrl: servedUrl };
        }));
        const result = execution.result;
        const conversationUrl = execution.conversationUrl;
        if (entryTarget?.kind === 'shared-snapshot' && !extractConversationUrl(conversationUrl)) {
          const error = new Error('shared_chat_materialization_failed');
          error.data = { sourceUrl: entryTarget.chatUrl, conversationUrl };
          throw error;
        }
        if (effectiveKey && extractConversationUrl(conversationUrl)) {
          await persistKeyLocation(effectiveKey, {
            conversationUrl,
            projectUrl: chatProfile?.projectUrl || null,
            sourceUrl: entryTarget?.chatUrl || null
          });
        }
        const outcome = {
          status: 'success',
          label: 'Sent',
          detail: 'Prompt sent successfully.',
          source,
          kind: 'send',
          finishedAt: Date.now(),
          durationMs: Math.max(0, Date.now() - op.startedAt)
        };
        setLastOutcome(tabId, outcome);
        await durableRunFinalizeFromOutcome(op.id, outcome);
        return sendJson(res, 200, { ok: true, tabId, runId: op.id, result });
      } catch (error) {
        const outcome = outcomeFromError(error, op);
        if (tabId) setLastOutcome(tabId, outcome);
        if (runCreated) await throwRunFailure(error, op.id, outcome);
        throw error;
      } finally {
        if (tabId) clearActiveQuery(tabId, op.id);
        releaseOperationScopes(heldScopes, op.id);
      }
    },

    'POST /query/stop': async ({ req, res, url, governor }) => {
      const body = await parseBody(req);
      const requestedRunId = body?.runId ? String(body.runId).trim() : '';
      if (requestedRunId) {
        const queuedStop = await stopQueuedProviderRun({ runId: requestedRunId, reason: 'user_stop' });
        if (queuedStop) {
          return sendJson(res, 200, {
            ok: true,
            runId: requestedRunId,
            tabId: queuedStop.active?.tabId || null,
            requested: true,
            clicked: false,
            activeQuery: queuedStop.active || null,
            runtime: runtimeSnapshot()
          });
        }
        const pendingStop = await stopPendingProviderRun({ runId: requestedRunId, reason: 'user_stop' });
        if (pendingStop) {
          return sendJson(res, 200, {
            ok: true,
            runId: requestedRunId,
            tabId: pendingStop.active?.tabId || pendingStop.run?.tabId || null,
            requested: true,
            clicked: false,
            activeQuery: pendingStop.active || null,
            runtime: runtimeSnapshot()
          });
        }
        const activeByRun = activeQueryByRunId(requestedRunId);
        if (activeByRun?.tabId) body.tabId = activeByRun.tabId;
      }
      const hasScopedTab = !!(
        (body?.tabId ? String(body.tabId).trim() : '') ||
        (body?.key ? String(body.key).trim() : '') ||
        (body?.vendorId ? String(body.vendorId).trim() : '') ||
        (body?.model ? String(body.model).trim() : '')
      );
      const tabId = hasScopedTab
        ? await resolveTab({ tabs, defaultTabId, body, url, showTabsByDefault: governor.showTabsByDefault, createIfMissing: false, vendors })
        : defaultTabId;
      const active = patchActiveQuery(tabId, { stopRequested: true, stopRequestedAt: Date.now() }) || null;
      if (active?.providerSlot?.status === 'queued') {
        const queuedStop = await stopQueuedProviderRun({ runId: active.id, reason: 'user_stop' });
        if (!queuedStop) {
          const pendingStop = await stopPendingProviderRun({ runId: active.id, reason: 'user_stop' });
          return sendJson(res, 200, {
            ok: true,
            tabId,
            runId: active.id,
            requested: !!pendingStop,
            clicked: false,
            activeQuery: pendingStop?.active || active || null,
            runtime: runtimeSnapshot()
          });
        }
        return sendJson(res, 200, {
          ok: true,
          tabId,
          runId: active.id,
          requested: true,
          clicked: false,
          activeQuery: queuedStop?.active || activeQueries.get(tabId) || active || null,
          runtime: runtimeSnapshot()
        });
      }
      if (active && active.providerSlot?.status !== 'leased') {
        const pendingStop = await stopPendingProviderRun({ runId: active.id, reason: 'user_stop' });
        return sendJson(res, 200, {
          ok: true,
          tabId,
          runId: active.id,
          requested: !!pendingStop,
          clicked: false,
          activeQuery: pendingStop?.active || active || null,
          runtime: runtimeSnapshot()
        });
      }
      const controller = tabs.getControllerById(tabId);
      const stopped = typeof controller?.requestStop === 'function'
        ? await controller.requestStop({ reason: 'user_stop' })
        : { ok: true, requested: false, clicked: false };
      return sendJson(res, 200, {
        ok: true,
        tabId,
        requested: !!stopped?.requested || !!active,
        clicked: !!stopped?.clicked,
        activeQuery: activeQueries.get(tabId) || active || null,
        runtime: runtimeSnapshot()
      });
    }
  };
}
