import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { parseEntryTarget } from '../../provider-location.mjs';
import {
  parseConversationArtifactDownloadBatch,
  parseConversationArtifactDownloadOutcome,
  parseConversationArtifactDownloadRequest,
  parseConversationArtifactProvenance
} from '../../conversation-artifact-contract.mjs';
import { assertArtifactFileReady, ensureArtifactsDir, registerArtifact } from '../../artifact-store.mjs';
import { assertWithin } from '../../path-containment.mjs';
import { atomicWriteFile } from '../../fs-utils.mjs';
import {
  getTabIdFromUrl,
  parseWindowAddress,
  positiveIntOr,
  requestSourceForBody,
  requestKey,
  resolveOptionalProfileScope,
  trimOrNull
} from '../request-fields.mjs';
import { assertServedLocation, scopedConversationKeyFromUrl } from '../conversation-locations.mjs';
import {
  assertTabHasKey,
  getTabMeta,
  resolveBodyWithChatUrlVendor,
  resolveTab,
  resolveVendor,
  runExclusive
} from '../tab-targets.mjs';
import { conversationListError } from '../../provider-errors.mjs';
import { PROVIDER_DESCRIPTORS } from '../../providers/descriptors.mjs';
import { parseBody, sendJson } from '../router.mjs';

const MAX_TITLE_CHARS = 200;

function cutTitle(title) {
  const letters = Array.from(title || '');
  return letters.length > MAX_TITLE_CHARS ? `${letters.slice(0, MAX_TITLE_CHARS - 1).join('').trimEnd()}…` : title;
}

const searchable = (text) => String(text || '').normalize('NFC').replace(/\s+/gu, ' ').toLowerCase();

async function removeDownloadedFileWithin(rawPath, outDir) {
  if (!rawPath) return;
  try {
    assertWithin({
      filePath: path.resolve(rawPath),
      allowedRoots: [path.resolve(outDir)]
    });
    await fs.rm(rawPath, { force: true }).catch(() => {});
  } catch {}
}

async function prepareConversationArtifactOutcome({
  tabs,
  tabId,
  outDir,
  controllerOutcome
}) {
  const artifactKey = String(controllerOutcome?.artifactKey || '');
  if (controllerOutcome?.status !== 'downloaded') {
    return {
      ready: false,
      outcome: parseConversationArtifactDownloadOutcome(controllerOutcome)
    };
  }
  const rawPath = String(controllerOutcome.filePath || '').trim();
  try {
    const provenance = parseConversationArtifactProvenance(controllerOutcome.provenance);
    if (provenance.artifactKey !== artifactKey) throw new Error('artifact_key_mismatch');
    const ready = await assertArtifactFileReady(rawPath);
    const realOutDir = await fs.realpath(outDir);
    const resolvedFilePath = ready.realFilePath || ready.filePath;
    assertWithin({
      filePath: resolvedFilePath,
      allowedRoots: [realOutDir]
    });
    const tabMeta = getTabMeta(tabs, tabId);
    const artifactKind = provenance.kind === 'image' ? 'image' : 'file';
    const localArtifactId = crypto.randomUUID();
    const savedAt = new Date().toISOString();
    const mime = controllerOutcome.mime ? String(controllerOutcome.mime) : null;
    const name = String(provenance.name || path.basename(resolvedFilePath)).trim() || path.basename(resolvedFilePath);
    const indexEntry = provenance.schemaVersion === 2
      ? {
          fileKey: artifactKey,
          identity: {
            provider: provenance.provider,
            profileScopeId: provenance.profileScopeId,
            providerConversationId: provenance.providerConversationId
          },
          localArtifactId,
          path: resolvedFilePath,
          name,
          kind: artifactKind,
          mime,
          bytes: Number.isSafeInteger(controllerOutcome.bytes)
            ? controllerOutcome.bytes
            : Number.isSafeInteger(ready?.stat?.size) ? ready.stat.size : null,
          sha256: typeof controllerOutcome.sha256 === 'string' ? controllerOutcome.sha256 : null,
          savedAt
        }
      : null;
    return {
      ready: true,
      artifactKey,
      rawPath,
      resolvedFilePath,
      tabMeta,
      artifactKind,
      localArtifactId,
      savedAt,
      mime,
      provenance,
      indexEntry
    };
  } catch {
    await removeDownloadedFileWithin(rawPath, outDir);
    return {
      ready: false,
      outcome: parseConversationArtifactDownloadOutcome({
        status: 'download_failed',
        artifactKey,
        reason: 'artifact_invalid'
      })
    };
  }
}

async function finalizePreparedArtifactOutcome({
  stateDir,
  tabId,
  outDir,
  prepared,
  localArtifactIndex = null,
  indexedInLocalStore = false,
  priorIndexEntry = null
}) {
  try {
    const record = await registerArtifact({
      stateDir,
      tabId,
      tabKey: prepared.tabMeta?.key || null,
      vendorId: prepared.tabMeta?.vendorId || null,
      kind: prepared.artifactKind,
      filePath: prepared.resolvedFilePath,
      originalName: prepared.provenance.name,
      mime: prepared.mime,
      source: null,
      meta: { conversationArtifact: prepared.provenance },
      id: prepared.localArtifactId,
      savedAt: prepared.savedAt
    });
    return parseConversationArtifactDownloadOutcome({
      status: 'saved',
      artifactKey: prepared.artifactKey,
      artifact: {
        id: record.id,
        path: record.path,
        name: record.name,
        mime: record.mime,
        kind: prepared.artifactKind,
        savedAt: record.savedAt
      },
      provenance: prepared.provenance
    });
  } catch {
    if (indexedInLocalStore && localArtifactIndex) {
      if (priorIndexEntry && typeof localArtifactIndex.recordDownload === 'function') {
        await localArtifactIndex.recordDownload(priorIndexEntry).catch(() => {});
      } else if (priorIndexEntry && typeof localArtifactIndex.recordDownloads === 'function') {
        await localArtifactIndex.recordDownloads([priorIndexEntry]).catch(() => {});
      } else if (typeof localArtifactIndex.removeByFileKey === 'function') {
        await localArtifactIndex.removeByFileKey(prepared.artifactKey).catch(() => {});
      }
    }
    const samePriorFile = Boolean(
      priorIndexEntry?.path &&
      (path.resolve(prepared.rawPath) === path.resolve(priorIndexEntry.path) ||
        path.resolve(prepared.resolvedFilePath) === path.resolve(priorIndexEntry.path))
    );
    if (!samePriorFile) {
      await removeDownloadedFileWithin(prepared.rawPath, outDir);
    }
    return parseConversationArtifactDownloadOutcome({
      status: 'download_failed',
      artifactKey: prepared.artifactKey,
      reason: 'artifact_invalid'
    });
  }
}

export function createConversationRoutes({
  stateDir, tabs, defaultTabId, vendors, projectsReady, getPersistedKeyMeta, assertChatTarget,
  persistKeyLocation, scopesForListedTab, requestOperationScopes, reserveOperationScopes,
  releaseOperationScopes, assertTabNotBusy, localArtifactIndex = null, chatListOpenMs
}) {
  // The list of chats is read in a tab of its own, so that it takes no tab from a run.
  // One key keeps repeated calls in one window, and the app closes it when it has been
  // idle. The adapter loads its page again when it is old.
  const LIST_KEY = 'conversation-list:gemini';
  const listTabOnce = async ({ url, show }) => {
    const open = tabs.listTabs().find((tab) => tab.key === LIST_KEY);
    if (open && tabs.getControllerById(open.id).isQuarantined?.()) {
      // Its last load never ended, and until it does every read of it is refused.
      assertTabNotBusy(open.id);
      await tabs.closeTab(open.id);
    }
    return await resolveTab({ tabs, defaultTabId, body: { key: LIST_KEY, name: 'Gemini chat list', vendorId: 'gemini' }, url, showTabsByDefault: show, createIfMissing: true, vendors });
  };
  // A load that never ends must not hold this key for good. If it does end, the next
  // call finds the tab open.
  const openListTab = async (options) => {
    let timer = null;
    const limit = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(conversationListError('conversations_not_loaded', { vendorId: 'gemini', reason: 'page_did_not_open' })), chatListOpenMs);
    });
    try {
      return await Promise.race([listTabOnce(options), limit]);
    } catch (error) {
      // The browser's own words for a load that failed, such as ERR_INTERNET_DISCONNECTED (-106).
      if (!/^ERR_[A-Z_]+ \(-\d+\)/.test(error?.message || '')) throw error;
      throw conversationListError('conversations_not_loaded', { vendorId: 'gemini', reason: 'page_did_not_open' });
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    'POST /navigate': async ({ req, res, url, governor }) => {
      const body = await parseBody(req);
      await assertChatTarget(body, url);
      const requestedUrl = String(body.url || '').trim();
      if (!requestedUrl) return sendJson(res, 400, { error: 'missing_url' });
      const to = parseWindowAddress(requestedUrl);
      const { scope, scopes: initialScopes } = requestOperationScopes(body, { requestUrl: url });
      const op = {
        id: crypto.randomUUID(),
        kind: 'navigate',
        tabId: null,
        startedAt: Date.now(),
        source: requestSourceForBody(body),
        phase: 'resolving_tab',
        scope
      };
      const heldScopes = new Set();
      reserveOperationScopes({ heldScopes, scopes: initialScopes, operation: op });
      try {
        const tabId = await resolveTab({ tabs, defaultTabId, body, url, showTabsByDefault: governor.showTabsByDefault, createIfMissing: true, vendors });
        assertTabNotBusy(tabId);
        reserveOperationScopes({ heldScopes, scopes: scopesForListedTab(tabId), operation: op, tabId });
        const controller = tabs.getControllerById(tabId);
        await runExclusive(controller, async () => controller.navigate(to));
        const currentUrl = await controller.getUrl();
        const tabMeta = getTabMeta(tabs, tabId);
        const tabKey = (body.key ? String(body.key).trim() : '') || tabMeta?.key || null;
        const persistedLocation = tabKey
          ? await persistKeyLocation(tabKey, { url: currentUrl, projectUrl: tabMeta?.projectUrl || null })
          : null;
        if (persistedLocation?.projectUrl) tabs.updateTabMeta?.(tabId, { projectUrl: persistedLocation.projectUrl });
        return sendJson(res, 200, { ok: true, tabId, url: currentUrl });
      } finally {
        releaseOperationScopes(heldScopes, op.id);
      }
    },

    'POST /ensure-ready': async ({ req, res, url, governor }) => {
      const body = await parseBody(req);
      await assertChatTarget(body, url);
      const timeoutMs = positiveIntOr(body.timeoutMs, 10 * 60_000, 30 * 60_000);
      const tabId = await resolveTab({ tabs, defaultTabId, body, url, showTabsByDefault: governor.showTabsByDefault, createIfMissing: true, vendors });
      const controller = tabs.getControllerById(tabId);
      const st = await runExclusive(controller, async () => controller.ensureReady({ timeoutMs }));
      return sendJson(res, 200, { ok: true, tabId, state: st });
    },

    'POST /read-page': async ({ req, res, url, governor }) => {
      await projectsReady;
      const body = await parseBody(req);
      await assertChatTarget(body, url);
      const maxChars = positiveIntOr(body.maxChars, 200_000, 1_000_000);
      const { scope, scopes: initialScopes } = requestOperationScopes(body, { requestUrl: url });
      const op = {
        id: crypto.randomUUID(),
        kind: 'read-page',
        tabId: null,
        startedAt: Date.now(),
        source: requestSourceForBody(body),
        phase: 'resolving_tab',
        scope
      };
      const heldScopes = new Set();
      reserveOperationScopes({ heldScopes, scopes: initialScopes, operation: op });
      try {
        // Read-page can navigate to the key's saved chat, so a key that is not the
        // tab's own must not re-route it.
        assertTabHasKey({ tabs, body, url });
        const tabId = await resolveTab({ tabs, defaultTabId, body, url, showTabsByDefault: governor.showTabsByDefault, createIfMissing: true, vendors });
        assertTabNotBusy(tabId);
        reserveOperationScopes({ heldScopes, scopes: scopesForListedTab(tabId), operation: op, tabId });
        const controller = tabs.getControllerById(tabId);
        const tabKey = (body.key ? String(body.key).trim() : '') || getTabMeta(tabs, tabId)?.key || null;
        let servedUrl = null;
        const page = await runExclusive(controller, async () => {
          // If tab is on base URL after restart, navigate to saved conversation
          if (tabKey && typeof controller.getUrl === 'function') {
            const currentUrl = await controller.getUrl().catch(() => '');
            const meta = getPersistedKeyMeta(tabKey);
            if (meta?.conversationUrl && meta.conversationUrl !== currentUrl &&
                (currentUrl === 'https://chatgpt.com/' || currentUrl === 'about:blank' || !currentUrl)) {
              await controller.navigate(meta.conversationUrl);
              await controller.ensureReady({ timeoutMs: 30_000 });
            }
          }
          const pageResult = await controller.readPageText({ maxChars });
          // Served-page provenance comes from the controller under the same
          // exclusive lease, after any restoration — never from cached tab
          // metadata, which can lag a navigation or a restart.
          servedUrl = typeof controller.getUrl === 'function'
            ? await controller.getUrl().catch(() => null)
            : null;
          return pageResult;
        });
        return sendJson(res, 200, {
          ok: true,
          tabId,
          key: getTabMeta(tabs, tabId)?.key || null,
          servedUrl,
          text: String(page?.text || ''),
          truncated: page?.truncated ?? null,
          totalChars: Number.isFinite(Number(page?.totalChars)) ? Number(page.totalChars) : null
        });
      } finally {
        releaseOperationScopes(heldScopes, op.id);
      }
    },

    'POST /conversations/list': async ({ req, res, url, governor }) => {
      await projectsReady;
      const body = await parseBody(req);
      const limit = positiveIntOr(body.limit, 20, 100);
      const search = trimOrNull(body.search);
      const askedVendor = resolveVendor({ body, vendors });
      assertTabHasKey({ tabs, body, url });
      const askedTabId = trimOrNull(body.tabId) || getTabIdFromUrl(url);
      const askedKey = requestKey(body);
      const isNamed = !!(askedTabId || askedKey);
      const namedTab = askedTabId ? getTabMeta(tabs, askedTabId) : tabs.listTabs().find((tab) => tab.key === askedKey);
      // A tab that a caller names is read as it is. It is never opened or moved here.
      if (isNamed && !namedTab) throw new Error('tab_not_found');
      if (namedTab && askedVendor && namedTab.vendorId !== askedVendor.id) throw new Error('key_vendor_mismatch');
      const vendorId = isNamed ? namedTab.vendorId : askedVendor?.id || 'gemini';
      if (!PROVIDER_DESCRIPTORS[vendorId]?.listsConversations) {
        throw conversationListError('conversations_unsupported', { vendorId, vendor: (isNamed ? namedTab.vendorName : askedVendor?.name) || vendorId });
      }
      const target = isNamed ? { tabId: namedTab.id } : { key: LIST_KEY, vendorId };
      const { scope, scopes: initialScopes } = requestOperationScopes(target, { requestUrl: url });
      const op = {
        id: crypto.randomUUID(),
        kind: 'list-conversations',
        tabId: null,
        startedAt: Date.now(),
        source: requestSourceForBody(body),
        phase: 'resolving_tab',
        scope
      };
      const heldScopes = new Set();
      reserveOperationScopes({ heldScopes, scopes: initialScopes, operation: op });
      try {
        const tabId = namedTab?.id || await openListTab({ url, show: governor.showTabsByDefault });
        assertTabNotBusy(tabId);
        reserveOperationScopes({ heldScopes, scopes: scopesForListedTab(tabId), operation: op, tabId });
        const list = await tabs.getControllerById(tabId).listConversations({ ownTab: !isNamed, report: body.report === true });
        const { conversations: loaded, ...facts } = list;
        const wanted = search && searchable(search);
        const matching = wanted ? loaded.filter((chat) => searchable(chat.title).includes(wanted)) : loaded;
        return sendJson(res, 200, {
          ok: true,
          // The tool's own tab is not given out: a caller that went on in it would take it
          // off the list for all others.
          ...(isNamed ? { tabId } : {}),
          vendorId,
          ...facts,
          loadedCount: loaded.length,
          ...(search ? { matchCount: matching.length } : {}),
          hasMore: matching.length > limit,
          conversations: matching.slice(0, limit).map((chat) => ({ ...chat, title: cutTitle(chat.title) }))
        });
      } finally {
        releaseOperationScopes(heldScopes, op.id);
      }
    },

    'POST /read-conversation': async ({ req, res, url, governor }) => {
      await projectsReady;
      const body = await parseBody(req);
      const maxChars = positiveIntOr(body.maxChars, 200_000, 1_000_000);
      // Entry by URL stays read-only: prepareChatEntry validates the target and
      // navigates, and never touches the composer or submit path, so capturing a
      // supplied conversation cannot append a turn to it. Parse and resolve the
      // vendor before resolving a tab so an unusable or mismatched URL fails
      // without creating or navigating a tab.
      const entryTarget = body.chatUrl ? parseEntryTarget(body.chatUrl) : null;
      const effectiveBody = resolveBodyWithChatUrlVendor({
        body,
        url,
        tabs,
        defaultTabId,
        vendors,
        entryTarget
      });
      await assertChatTarget(effectiveBody, url);
      const { scope, scopes: initialScopes } = requestOperationScopes(effectiveBody, { requestUrl: url });
      const op = {
        id: crypto.randomUUID(),
        kind: 'read-conversation',
        tabId: null,
        startedAt: Date.now(),
        source: requestSourceForBody(effectiveBody),
        phase: 'resolving_tab',
        scope
      };
      const heldScopes = new Set();
      reserveOperationScopes({ heldScopes, scopes: initialScopes, operation: op });
      try {
        const tabId = await resolveTab({ tabs, defaultTabId, body: effectiveBody, url, showTabsByDefault: governor.showTabsByDefault, createIfMissing: true, vendors });
        assertTabNotBusy(tabId);
        reserveOperationScopes({ heldScopes, scopes: scopesForListedTab(tabId), operation: op, tabId });
        const controller = tabs.getControllerById(tabId);
        if (typeof controller?.readConversationText !== 'function') {
          return sendJson(res, 501, { error: 'conversation_read_unsupported' });
        }
        let servedUrl = null;
        const capture = await runExclusive(controller, async () => {
          if (entryTarget) await controller.prepareChatEntry({ chatUrl: entryTarget.chatUrl });
          const captured = await controller.readConversationText({ maxChars, includeTranscriptText: true });
          // Read under the same lease as the capture, so it names the page the
          // text came from rather than cached tab metadata.
          servedUrl = typeof controller.getUrl === 'function'
            ? await controller.getUrl().catch(() => null)
            : null;
          return captured;
        });
        // Navigation and readiness do not prove the tab ended on the requested
        // conversation, and an unreadable URL proves nothing, so the capture is
        // dropped unless the URL the tab served after it names that
        // conversation. This compares URLs, not page content.
        if (entryTarget?.kind === 'canonical-conversation') {
          assertServedLocation({
            idOf: scopedConversationKeyFromUrl,
            target: entryTarget.chatUrl,
            servedUrl,
            code: 'read_location_mismatch'
          });
        }
        const { transcriptText: rawTranscriptText, ...projection } = capture || {};
        const transcriptText = String(rawTranscriptText || '');
        if (!transcriptText) {
          return sendJson(res, 200, {
            ok: true,
            tabId,
            servedUrl,
            ...projection,
            preview: String(projection?.text || '')
          });
        }
        const tabMeta = getTabMeta(tabs, tabId);
        const outDir = await ensureArtifactsDir({
          stateDir,
          tabId,
          tabKey: tabMeta?.key || null,
          vendorId: tabMeta?.vendorId || null
        });
        const transcriptPath = path.join(outDir, `conversation-transcript-${crypto.randomUUID()}.md`);
        try {
          await atomicWriteFile(transcriptPath, transcriptText, { mode: 0o600 });
          const ready = await assertArtifactFileReady(transcriptPath);
          const realOutDir = await fs.realpath(outDir);
          assertWithin({ filePath: ready.realFilePath || ready.filePath, allowedRoots: [realOutDir] });
          const savedText = await fs.readFile(ready.realFilePath || ready.filePath, 'utf8');
          if (savedText !== transcriptText) throw new Error('conversation_transcript_verify_failed');
          const sha256 = crypto.createHash('sha256').update(savedText).digest('hex');
          const artifact = await registerArtifact({
            stateDir,
            tabId,
            tabKey: tabMeta?.key || null,
            vendorId: tabMeta?.vendorId || null,
            kind: 'transcript',
            filePath: ready.realFilePath || ready.filePath,
            originalName: path.basename(transcriptPath),
            mime: 'text/markdown',
            source: 'agentify_read_conversation',
            meta: { role: 'conversation_transcript', sha256, servedUrl }
          });
          return sendJson(res, 200, {
            ok: true,
            tabId,
            servedUrl,
            ...projection,
            preview: String(projection?.text || ''),
            transcriptPath: artifact.path,
            transcriptArtifactId: artifact.id,
            totalChars: transcriptText.length,
            totalBytes: Buffer.byteLength(transcriptText),
            sha256
          });
        } catch (error) {
          await fs.rm(transcriptPath, { force: true }).catch(() => {});
          throw error;
        }
      } finally {
        releaseOperationScopes(heldScopes, op.id);
      }
    },

    'POST /conversation-artifacts/download': async ({ req, res, url, governor }) => {
      await projectsReady;
      const body = await parseBody(req);
      const downloadRequest = parseConversationArtifactDownloadRequest({
        artifactKeys: Array.isArray(body.artifactKeys) ? body.artifactKeys : [],
        maxFiles: positiveIntOr(body.maxFiles, 6, 50),
        maxBytesPerFile: positiveIntOr(body.maxBytesPerFile, 100 * 1024 * 1024, 1024 * 1024 * 1024),
        timeoutMs: positiveIntOr(body.timeoutMs, 20_000, 120_000)
      });
      const entryTarget = body.chatUrl ? parseEntryTarget(body.chatUrl) : null;
      const effectiveBody = resolveBodyWithChatUrlVendor({
        body,
        url,
        tabs,
        defaultTabId,
        vendors,
        entryTarget
      });
      await assertChatTarget(effectiveBody, url);
      const requestedProfileScopeId = resolveOptionalProfileScope(body.profileScopeId);
      const { scope, scopes: initialScopes } = requestOperationScopes(effectiveBody, { requestUrl: url });
      const op = {
        id: crypto.randomUUID(),
        kind: 'conversation-artifact-download',
        tabId: null,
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
          body: effectiveBody,
          url,
          showTabsByDefault: governor.showTabsByDefault,
          createIfMissing: true,
          vendors
        });
        assertTabNotBusy(tabId);
        reserveOperationScopes({ heldScopes, scopes: scopesForListedTab(tabId), operation: op, tabId });
        const controller = tabs.getControllerById(tabId);
        if (typeof controller?.downloadConversationArtifacts !== 'function') {
          return sendJson(res, 501, { error: 'conversation_artifact_download_unsupported' });
        }
        const result = await runExclusive(controller, async () => {
          if (entryTarget) await controller.prepareChatEntry({ chatUrl: entryTarget.chatUrl });
          const tabMeta = getTabMeta(tabs, tabId);
          const outDir = await ensureArtifactsDir({
            stateDir,
            tabId,
            tabKey: tabMeta?.key || null,
            vendorId: tabMeta?.vendorId || null
          });
          const controllerOutcomes = await controller.downloadConversationArtifacts({
            ...downloadRequest,
            ...(requestedProfileScopeId ? { profileScopeId: requestedProfileScopeId } : {}),
            outDir
          });
          const requestedKeys = new Set(downloadRequest.artifactKeys);
          const outcomesByKey = new Map();
          const duplicateKeys = new Set();
          for (const controllerOutcome of Array.isArray(controllerOutcomes) ? controllerOutcomes : []) {
            const artifactKey = String(controllerOutcome?.artifactKey || '');
            if (!requestedKeys.has(artifactKey)) continue;
            if (outcomesByKey.has(artifactKey)) duplicateKeys.add(artifactKey);
            else outcomesByKey.set(artifactKey, controllerOutcome);
          }
          const outcomes = new Array(downloadRequest.artifactKeys.length);
          const stagedItems = [];
          for (let outcomeIndex = 0; outcomeIndex < downloadRequest.artifactKeys.length; outcomeIndex += 1) {
            const artifactKey = downloadRequest.artifactKeys[outcomeIndex];
            const controllerOutcome = duplicateKeys.has(artifactKey)
              ? null
              : outcomesByKey.get(artifactKey);
            try {
              const prepared = await prepareConversationArtifactOutcome({
                tabs,
                tabId,
                outDir,
                controllerOutcome: controllerOutcome || {
                  status: 'download_failed',
                  artifactKey,
                  reason: 'artifact_invalid'
                }
              });
              if (!prepared.ready) {
                outcomes[outcomeIndex] = prepared.outcome;
              } else {
                stagedItems.push({ outcomeIndex, prepared });
              }
            } catch {
              outcomes[outcomeIndex] = parseConversationArtifactDownloadOutcome({
                status: 'download_failed',
                artifactKey,
                reason: 'artifact_invalid'
              });
            }
          }
          // Snapshot prior localArtifactIndex entries before batch write so
          // rolling back a failed registerArtifact on re-download restores the
          // prior valid entry instead of deleting it. Commit localArtifactIndex
          // BEFORE registerArtifact so an index failure never leaves an
          // orphaned artifact-store record on disk.
          const indexedOutcomeIndices = new Set();
          const failedIndexOutcomeIndices = new Set();
          const indexableItems = localArtifactIndex
            ? stagedItems.filter((item) => item.prepared.indexEntry !== null)
            : [];
          const priorIndexEntries = indexableItems.length > 0 && typeof localArtifactIndex?.lookupMany === 'function'
            ? await localArtifactIndex.lookupMany(indexableItems.map((item) => item.prepared.artifactKey)).catch(() => new Map())
            : new Map();
          if (indexableItems.length > 0) {
            let batchRecorded = false;
            if (typeof localArtifactIndex.recordDownloads === 'function') {
              try {
                await localArtifactIndex.recordDownloads(indexableItems.map((item) => item.prepared.indexEntry));
                for (const item of indexableItems) indexedOutcomeIndices.add(item.outcomeIndex);
                batchRecorded = true;
              } catch {}
            }
            if (!batchRecorded) {
              for (const item of indexableItems) {
                let recorded = false;
                if (typeof localArtifactIndex.recordDownload === 'function') {
                  try {
                    await localArtifactIndex.recordDownload(item.prepared.indexEntry);
                    indexedOutcomeIndices.add(item.outcomeIndex);
                    recorded = true;
                  } catch {}
                }
                if (!recorded) {
                  failedIndexOutcomeIndices.add(item.outcomeIndex);
                  const prior = priorIndexEntries.get(item.prepared.artifactKey) || null;
                  const samePriorFile = Boolean(
                    prior?.path &&
                    (path.resolve(item.prepared.rawPath) === path.resolve(prior.path) ||
                      path.resolve(item.prepared.resolvedFilePath) === path.resolve(prior.path))
                  );
                  if (!samePriorFile) {
                    await removeDownloadedFileWithin(item.prepared.rawPath, outDir);
                  }
                  outcomes[item.outcomeIndex] = parseConversationArtifactDownloadOutcome({
                    status: 'download_failed',
                    artifactKey: item.prepared.artifactKey,
                    reason: 'artifact_invalid'
                  });
                }
              }
            }
          }
          for (const item of stagedItems) {
            if (failedIndexOutcomeIndices.has(item.outcomeIndex)) continue;
            outcomes[item.outcomeIndex] = await finalizePreparedArtifactOutcome({
              stateDir,
              tabId,
              outDir,
              prepared: item.prepared,
              localArtifactIndex,
              indexedInLocalStore: indexedOutcomeIndices.has(item.outcomeIndex),
              priorIndexEntry: priorIndexEntries.get(item.prepared.artifactKey) || null
            });
          }
          const batch = parseConversationArtifactDownloadBatch({
            outcomes,
            requestedCount: downloadRequest.artifactKeys.length,
            savedCount: outcomes.filter((outcome) => outcome.status === 'saved').length
          });
          return { dir: outDir, batch };
        });
        return sendJson(res, 200, {
          ok: true,
          tabId,
          dir: result.dir,
          ...result.batch
        });
      } finally {
        releaseOperationScopes(heldScopes, op.id);
      }
    }
  };
}
