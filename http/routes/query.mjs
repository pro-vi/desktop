import crypto from 'node:crypto';
import { parseChatGptRecipient } from '../../chatgpt-recipient.mjs';
import {
  resolveChatGptChatProfile,
  resolveChatGptQueryProfile
} from '../../chatgpt-mode-intent.mjs';
import { parsePickerRequest } from '../../picker-contract.mjs';
import { ensureRunArtifactsDir } from '../../artifact-store.mjs';
import { selectionError } from '../../context-selections.mjs';
import { trimPreview } from '../../run-lifecycle.mjs';
import {
  hasScopedTabSelector,
  normalizeQueryModelIntent,
  normalizeVendorToken,
  parseRequestedRunId,
  parseWindowAddress,
  positiveIntOr,
  requestSourceForBody,
  resolveOptionalProfileScope,
  trimOrNull
} from '../request-fields.mjs';
import { assertNoForbiddenSecrets } from '../../privacy-projection.mjs';
import { derivedChatKey, parseEntryTarget } from '../../provider-location.mjs';
import { extractConversationUrl } from '../conversation-locations.mjs';
import {
  assertQueryableRequest,
  chatGptTabMetaPatch,
  defaultVendor,
  getTabMeta,
  resolveBodyWithChatUrlVendor,
  resolveTab,
  resolveVendor,
  runExclusive
} from '../tab-targets.mjs';
import {
  assertLiveContinuationSelectors,
  assertLiveContinuationTab
} from '../live-continuation.mjs';
import { cloneResearchMeta, defaultResearchMeta } from '../run-records.mjs';
import { noteProviderReturned } from '../run-outcomes.mjs';
import {
  logicalQueryRequest,
  logicalResearchRequest,
  packRunContext,
  prepareRunContext,
  refuseContextFolders,
  researchTimeoutMs,
  withSubmissionMutationTracking
} from '../query-run.mjs';
import { parseBody, sendJson } from '../router.mjs';

function requestPrompt(body) {
  const prompt = body?.prompt;
  if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('missing_prompt');
  if (prompt.length > 200_000) throw new Error('prompt_too_large');
  return prompt;
}

export function createQueryRoutes({
  stateDir, tabs, defaultTabId, vendors, getSettings, transcriptQuery = null, runStore, projectsReady, persistKeyMeta,
  getPersistedKeyMeta, assertChatTarget, assertLiveContinuationTabInventory, requireLiveContinuationBinding, replyTarget,
  publishRunTranscript, awaitRunTranscriptTerminal, persistKeyLocation, markRunStatusUnconfirmed, runsReady,
  createRunRecord, patchRunRecord, runSubmissionRecorder, runRecordForId, activeQueries, outcomeFromError, throwRunFailure,
  durableRunFinalizeFromOutcome, requestDestination, ensureRunLocation, assertResearchTab, executeAndFinalizeQueryRun,
  executeResearchFlow, setActiveQuery, scopesForListedTab, requestOperationScopes,
  reserveOperationScopes, releaseOperationScopes, assertTabNotBusy, patchActiveQuery, setLastOutcome,
  clearActiveQuery, assertProviderSendAllowed, withProviderSlot, stopActiveQuery, hasPersistedKeyMeta
}) {
  const routes = {
    'POST /provider-options': async ({ req, res, url, governor }) => {
      const body = await parseBody(req);
      const timeoutMs = positiveIntOr(body?.timeoutMs, 30_000, 120_000);
      assertQueryableRequest({ tabs, defaultTabId, body, url, vendors });
      const effectiveBody = resolveBodyWithChatUrlVendor({ body, url, tabs, defaultTabId, vendors });
      await assertChatTarget(effectiveBody, url);
      const { scope, scopes: initialScopes } = requestOperationScopes(effectiveBody, { requestUrl: url });
      const op = {
        id: crypto.randomUUID(),
        kind: 'provider-options',
        tabId: effectiveBody?.tabId ? String(effectiveBody.tabId).trim() : null,
        startedAt: Date.now(),
        source: requestSourceForBody(effectiveBody),
        phase: 'resolving_tab',
        scope
      };
      const heldScopes = new Set();
      reserveOperationScopes({ heldScopes, scopes: initialScopes, operation: op });
      try {
        const tabId = await resolveTab({
          tabs,
          defaultTabId,
          body: { ...effectiveBody, show: effectiveBody?.show === true },
          url,
          showTabsByDefault: governor.showTabsByDefault,
          createIfMissing: effectiveBody?.createIfMissing !== false,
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
        const options = await runExclusive(controller, async () => await controller.listProviderOptions({ timeoutMs }));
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
      if (body?.replyToRunId !== undefined) throw new Error('selector_conflict');
      if (url.pathname === '/research/compose' && body?.contextSelections === undefined) throw selectionError('missing_selection');
      // Research that names no tab runs on ChatGPT, whatever the default tab holds.
      assertQueryableRequest({ tabs, defaultTabId, body: { ...body, vendorId: body?.vendorId || 'chatgpt' }, url, vendors });
      await assertChatTarget(body, url);
      if (parseChatGptRecipient(body?.recipient).kind !== 'chat') throw new Error('recipient_conflict');
      const timeoutMs = researchTimeoutMs(body.timeoutMs, 45 * 60_000);
      const prompt = requestPrompt(body);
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
      const { scope, scopes: initialScopes, advisoryTabId } = requestOperationScopes(researchBody, {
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
      const requestedProfileScopeId = resolveOptionalProfileScope(body.profileScopeId);
      const heldScopes = new Set();
      reserveOperationScopes({ heldScopes, scopes: initialScopes, operation: op });
      let detachedResearchStarted = false;
      try {
        const inputs = { body, prompt, attachments, contextPaths, bundleName, timeoutMs };
        await refuseContextFolders({ stateDir, ...inputs });
        const prepared = body.contextSelections === undefined ? null : await prepareRunContext({ stateDir, ...inputs });
        const researchPersistPatch = chatGptTabMetaPatch({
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
          destination: await requestDestination({
            vendorId: 'chatgpt', chatUrl: savedConversationUrl, projectUrl, tabId: advisoryTabId
          }),
          projectUrl: projectUrl || null,
          modeIntent: modeIntent || null,
          conversationUrl: savedConversationUrl || null,
          promptPreview: op.promptPreview,
          startedAt: op.startedAt,
          logicalRequest: logicalResearchRequest({
            ...inputs,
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

          const { packed } = await packRunContext({
            prepared,
            stateDir,
            ...inputs,
            vendorId: 'chatgpt',
            kind: 'research',
            opId: op.id,
            tabId,
            patchActiveQuery,
            patchRunRecord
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
              attachmentHashes: packed.attachmentHashes,
              timeoutMs,
              outDir: outputDir,
              existingConversationUrl: savedConversationUrl || null,
              projectUrl: projectUrl || tabMeta?.projectUrl || null,
              effectiveKey,
              profileScopeId: requestedProfileScopeId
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
      if (body?.replyToRunId !== undefined) {
        if (hasScopedTabSelector(body, url) || ['key', 'tabId', 'model', 'vendorId', 'chatUrl', 'projectUrl',
          'liveSourceId', 'profileScopeId', 'imageGeneration'].some(field => Object.hasOwn(body, field))) {
          throw new Error('selector_conflict');
        }
        body = { ...body, ...await replyTarget(body.replyToRunId) };
      } else if (url.pathname === '/query/compose' && body?.contextSelections === undefined) {
        throw selectionError('missing_selection');
      }
      const recipient = parseChatGptRecipient(body?.recipient);
      if (recipient.kind !== 'chat') throw new Error('recipient_conflict');
      const timeoutMs = positiveIntOr(body.timeoutMs, 10 * 60_000, 30 * 60_000);
      const prompt = requestPrompt(body);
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
      assertQueryableRequest({ tabs, defaultTabId, body, url, vendors });
      if (imageGeneration && suppliedChatUrl) throw new Error('chat_url_unsupported_for_image');
      body = resolveBodyWithChatUrlVendor({ body, url, tabs, defaultTabId, vendors });
      const tabKey = liveContinuationSource?.key || (body.key ? String(body.key).trim() : '') ||
        (!body?.tabId && suppliedChatUrl ? derivedChatKey(suppliedChatUrl) : null);
      const settings = await getSettings?.() || {};
      const explicitVendor = resolveVendor({ body, vendors });
      const advisoryTabMeta = body?.tabId
        ? getTabMeta(tabs, String(body.tabId).trim() || null)
        : tabKey
          ? ((tabs.listTabs?.() || []).find((item) => item?.key === tabKey) || null)
          : null;
      const inferredVendorId = liveContinuationSource?.identity?.provider;
      const vendor =
        explicitVendor ||
        (inferredVendorId ? resolveVendor({ body: { vendorId: inferredVendorId }, vendors }) : null) ||
        defaultVendor(vendors);
      const effectiveVendorId = normalizeVendorToken(advisoryTabMeta?.vendorId || vendor?.id || '');
      const requestedProfileScopeId = resolveOptionalProfileScope(body.profileScopeId);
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
      const parsedPickerIntent = parsePickerRequest(body);
      const requestedModelIntent = normalizeQueryModelIntent(
        { ...body, modelIntent: parsedPickerIntent.model, imageGeneration },
        { isChatGpt }
      );
      const hasExplicitNonModePickerAxis = Boolean(
        parsedPickerIntent.model !== null ||
        parsedPickerIntent.effort !== null ||
        parsedPickerIntent.surface !== null ||
        parsedPickerIntent.fast !== null
      );
      const skipDefaultModeIntent = parsedPickerIntent.optOut || hasExplicitNonModePickerAxis;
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
          modeIntent: parsedPickerIntent.legacyModeIntent,
          modelIntent: requestedModelIntent,
          skipDefaultModeIntent,
          settings,
          savedMeta: initialSavedMeta
        })
        : null;
      const requestedKey = chatProfile?.requestedKey || tabKey;
      // An image request that names no key or tab goes to the tab of the default image key.
      if (requestedKey !== tabKey) assertQueryableRequest({ tabs, defaultTabId, body, url, vendors, overrideKey: requestedKey });
      const { scope, scopes: initialScopes, advisoryTabId } = requestOperationScopes(body, {
        overrideKey: requestedKey,
        requestUrl: url
      });
      const savedMeta = getPersistedKeyMeta(requestedKey);
      // The chat profile parses its project address. The image profile passes on the
      // caller's, or the default from settings, as it is.
      const projectUrl = imageGeneration && chatProfile?.projectUrl
        ? parseWindowAddress(chatProfile.projectUrl, { field: suppliedProjectUrl ? 'projectUrl' : 'defaultImageProjectUrl' })
        : chatProfile?.projectUrl ?? null;
      const savedConversationUrl = chatProfile
        ? chatProfile.conversationUrl
        : (imageGeneration || suppliedChatUrl ? null : savedMeta?.conversationUrl || null);
      const modeIntent = chatProfile
        ? chatProfile.modeIntent
        : (!isChatGpt ? parsedPickerIntent.legacyModeIntent : null);
      const modelIntent = chatProfile?.modelIntent || requestedModelIntent || null;
      const effectivePickerIntent = Object.freeze({
        model: modelIntent,
        effort: parsedPickerIntent.effort,
        surface: parsedPickerIntent.surface,
        fast: parsedPickerIntent.fast,
        optOut: parsedPickerIntent.optOut,
        legacyModeIntent: modeIntent
      });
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
      // A second key can submit the same ID before the first tab opens
      // and its record becomes visible to runStore.get.
      const idScope = requestedRunId && 'run:' + requestedRunId;
      try {
        reserveOperationScopes({ heldScopes, scopes: idScope ? [idScope, ...initialScopes] : initialScopes, operation: op });
      } catch (error) {
        if (idScope && error.data?.scope === idScope) throw new Error('run_id_conflict');
        throw error;
      }
      let tabId = null;
      let runCreated = false;
      let detachedQueryStarted = false;
      try {
        // Required selections must be complete before opening a provider tab.
        // Keep those exact bytes through queueing and replay.
        const inputs = { body, prompt, promptPrefix, attachments, contextPaths, bundleName, timeoutMs };
        await refuseContextFolders({ stateDir, ...inputs });
        const prepared = body.contextSelections === undefined && !body.replyToRunId ? null : await prepareRunContext({
          stateDir, ...inputs, vendorId: effectiveVendorId
        });
        const resolutionBody = {
          ...body,
          ...(requestedKey ? { key: requestedKey } : {}),
          ...(inferredVendorId && !body?.vendorId && !body?.model ? { vendorId: inferredVendorId } : {})
        };
        tabId = await resolveTab({ tabs, defaultTabId, body: resolutionBody, url, showTabsByDefault: governor.showTabsByDefault, createIfMissing: true, vendors });
        assertTabNotBusy(tabId);
        reserveOperationScopes({ heldScopes, scopes: scopesForListedTab(tabId), operation: op, tabId });
        const tabMeta = getTabMeta(tabs, tabId);
        if (prepared && normalizeVendorToken(tabMeta?.vendorId) !== effectiveVendorId) throw new Error('conversation_scope_mismatch');
        if (body.replyToRunId && (tabMeta?.key !== requestedKey || tabMeta.vendorId !== effectiveVendorId)) {
          throw new Error('run_location_mismatch');
        }
        if ((tabMeta?.recipient?.kind || 'chat') !== recipient.kind) throw new Error('recipient_conflict');
        if (hasLiveSourceId) assertLiveContinuationTab(liveContinuationSource, tabMeta);
        const tabPatch = !isChatGpt ? {} : chatGptTabMetaPatch({ projectUrl, modeIntent });
        if (chatProfile?.locationSource === 'explicit-chat') tabPatch.projectUrl = projectUrl || null;
        if (Object.keys(tabPatch).length) tabs.updateTabMeta?.(tabId, tabPatch);
        const queryPersistPatch = requestedKey && persistKeyLocationForRun
          ? chatGptTabMetaPatch({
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
          persistKeyLocation: persistKeyLocationForRun && !prepared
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
          destination: await requestDestination({
            vendorId: effectiveVendorId,
            chatUrl: entryTarget?.chatUrl || savedConversationUrl,
            projectUrl,
            tabId: advisoryTabId,
            profileScopeId: requestedProfileScopeId
          }),
          projectUrl: projectUrl || null,
          location: chatProfile?.location || null,
          sourceChatUrl: entryTarget?.chatUrl || null,
          modeIntent: modeIntent || null,
          modelIntent: modelIntent || null,
          conversationUrl: savedConversationUrl || null,
          promptPreview: op.promptPreview,
          startedAt: op.startedAt,
          logicalRequest: logicalQueryRequest({
            ...inputs,
            source,
            fireAndForget,
            chatUrl: entryTarget?.chatUrl || null,
            projectUrl,
            imageGeneration,
            modeIntent,
            modelIntent,
            pickerIntent: effectivePickerIntent,
            isChatGpt
          })
        });
        runCreated = true;
        try {
          const { packed, effectiveBudget, bundle } = await packRunContext({
            prepared,
            stateDir,
            ...inputs,
            vendorId: tabMeta?.vendorId || 'chatgpt',
            kind: 'query',
            opId: op.id,
            tabId,
            patchActiveQuery,
            patchRunRecord
          });
          const controller = tabs.getControllerById(tabId);
          const effectiveProjectUrl = !isChatGpt ? null : projectUrl || getTabMeta(tabs, tabId)?.projectUrl || null;
          const runQuery = async () => await executeAndFinalizeQueryRun({
            op,
            tabId,
            tabMeta,
            controller,
            isChatGpt,
            prompt: packed.prompt,
            attachments: packed.attachments,
            attachmentHashes: packed.attachmentHashes,
            timeoutMs,
            imageGeneration,
            maxImages: body.maxImages,
            modeIntent,
            modelIntent,
            pickerIntent: effectivePickerIntent,
            entryTarget,
            savedConversationUrl,
            effectiveProjectUrl,
            effectiveKey,
            persistKeyLocationForRun,
            replyToRunId: body.replyToRunId,
            selectedContext: !!body.contextSelections,
            hasLiveContinuation: hasLiveSourceId,
            liveSourceId,
            liveContinuationKey: effectiveKey,
            liveContinuationUrl: suppliedChatUrl,
            liveContinuationSource,
            profileScopeId: requestedProfileScopeId
          });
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
                profileScopeId: requestedProfileScopeId,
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
            profileScopeId: requestedProfileScopeId,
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
      assertQueryableRequest({ tabs, defaultTabId, body, url, vendors });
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
      const requestedProfileScopeId = resolveOptionalProfileScope(body.profileScopeId);
      const sendBody = resolveBodyWithChatUrlVendor({
        body: tabKey ? { ...body, key: tabKey } : body,
        url,
        tabs,
        defaultTabId,
        vendors,
        mismatchCode: 'invalid_vendor'
      });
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
          const sendDocumentUrl =
            entryTarget?.chatUrl ||
            chatProfile?.conversationUrl ||
            getPersistedKeyMeta(effectiveKey)?.conversationUrl ||
            (transcriptQuery && typeof controller?.getUrl === 'function'
              ? extractConversationUrl(await controller.getUrl().catch(() => null))
              : null);
          const sendResult = await withSubmissionMutationTracking({
            controller,
            runId: op.id,
            profileScopeId: requestedProfileScopeId,
            documentUrl: sendDocumentUrl,
            baseRecordSubmission: runSubmissionRecorder(op.id),
            transcriptQuery,
            runRecordForId,
            extractResultConversationUrl: (res) => extractConversationUrl(res?.conversationUrl) || sendDocumentUrl,
            isAcknowledged: (res) => res?.sendReceipt?.acknowledged !== false
          }, async (recordSubmission) => await controller.send({
            text,
            timeoutMs,
            stopAfterSend,
            ...(!isChatGpt && entryTarget?.chatUrl ? { chatUrl: entryTarget.chatUrl } : {}),
            ...(requestedProfileScopeId ? { expectedProfileScopeId: requestedProfileScopeId } : {}),
            onProgress: (patch) => patchActiveQuery(tabId, patch),
            recordSubmission
          }));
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
      const resolveStopTabId = async () => (
        hasScopedTabSelector(body, url)
          ? await resolveTab({ tabs, defaultTabId, body, url, showTabsByDefault: governor.showTabsByDefault, createIfMissing: false, vendors })
          : defaultTabId
      );
      const outcome = await stopActiveQuery({
        runId: body?.runId,
        resolveTabId: resolveStopTabId
      });
      return sendJson(res, 200, outcome);
    }
  };
  // A server that predates selections would silently send an incomplete
  // prompt on the ordinary routes. These endpoints instead return 404 there.
  routes['POST /query/compose'] = routes['POST /query'];
  routes['POST /research/compose'] = routes['POST /research'];
  return routes;
}
