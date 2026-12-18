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
import { assertWithin } from '../../orchestrator/security.mjs';
import { atomicWriteFile } from '../../fs-utils.mjs';
import { getTabIdFromUrl, positiveIntOr, requestSourceForBody } from '../request-fields.mjs';
import { assertServedLocation, conversationIdFromUrl } from '../conversation-locations.mjs';
import { getTabMeta, resolveTab, runExclusive } from '../tab-targets.mjs';
import { parseBody, sendJson } from '../router.mjs';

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

async function registerConversationArtifactOutcome({
  stateDir,
  tabs,
  tabId,
  outDir,
  controllerOutcome,
  localArtifactIndex = null,
  pendingIndexRecords = null
}) {
  const artifactKey = String(controllerOutcome?.artifactKey || '');
  if (controllerOutcome?.status !== 'downloaded') {
    return parseConversationArtifactDownloadOutcome(controllerOutcome);
  }
  const rawPath = String(controllerOutcome.filePath || '').trim();
  try {
    const provenance = parseConversationArtifactProvenance(controllerOutcome.provenance);
    if (provenance.artifactKey !== artifactKey) throw new Error('artifact_key_mismatch');
    const ready = await assertArtifactFileReady(rawPath);
    const realOutDir = await fs.realpath(outDir);
    assertWithin({
      filePath: ready.realFilePath || ready.filePath,
      allowedRoots: [realOutDir]
    });
    const tabMeta = getTabMeta(tabs, tabId);
    const artifactKind = provenance.kind === 'image' ? 'image' : 'file';
    const record = await registerArtifact({
      stateDir,
      tabId,
      tabKey: tabMeta?.key || null,
      vendorId: tabMeta?.vendorId || null,
      kind: artifactKind,
      filePath: ready.realFilePath || ready.filePath,
      originalName: provenance.name,
      mime: controllerOutcome.mime || null,
      source: null,
      meta: { conversationArtifact: provenance }
    });
    if (localArtifactIndex && provenance.schemaVersion === 2) {
      const indexEntry = {
        fileKey: artifactKey,
        identity: {
          provider: provenance.provider,
          profileScopeId: provenance.profileScopeId,
          providerConversationId: provenance.providerConversationId
        },
        localArtifactId: record.id,
        path: record.path,
        name: record.name,
        kind: artifactKind,
        mime: record.mime,
        bytes: Number.isSafeInteger(controllerOutcome.bytes)
          ? controllerOutcome.bytes
          : Number.isSafeInteger(ready?.stat?.size) ? ready.stat.size : null,
        sha256: typeof controllerOutcome.sha256 === 'string' ? controllerOutcome.sha256 : null,
        savedAt: record.savedAt
      };
      if (Array.isArray(pendingIndexRecords) && typeof localArtifactIndex.recordDownloads === 'function') {
        pendingIndexRecords.push({ entry: indexEntry, rawPath, artifactKey });
      } else if (typeof localArtifactIndex.recordDownload === 'function') {
        await localArtifactIndex.recordDownload(indexEntry);
      }
    }
    return parseConversationArtifactDownloadOutcome({
      status: 'saved',
      artifactKey,
      artifact: {
        id: record.id,
        path: record.path,
        name: record.name,
        mime: record.mime,
        kind: artifactKind,
        savedAt: record.savedAt
      },
      provenance
    });
  } catch {
    await removeDownloadedFileWithin(rawPath, outDir);
    return parseConversationArtifactDownloadOutcome({
      status: 'download_failed',
      artifactKey,
      reason: 'artifact_invalid'
    });
  }
}

export function createConversationRoutes({
  stateDir, tabs, defaultTabId, vendors, projectsReady, getPersistedKeyMeta, assertChatTarget,
  persistKeyLocation, scopesForListedTab, requestOperationScopes, reserveOperationScopes,
  releaseOperationScopes, assertTabNotBusy, localArtifactIndex = null
}) {
  return {
    'POST /navigate': async ({ req, res, url, governor }) => {
      const body = await parseBody(req);
      await assertChatTarget(body, url);
      const to = String(body.url || '').trim();
      if (!to) return sendJson(res, 400, { error: 'missing_url' });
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
        // An explicit tabId and an explicit key are two claims about one
        // target. Read-page resolves them jointly: when the listed tab's key
        // differs from the supplied key, the request is contradictory and is
        // rejected before any controller lookup, navigation, or read — the
        // key must not silently re-route the resolved tab to another
        // conversation. The tabId is read with resolveTab's precedence
        // (body first, then the URL query parameter) so the URL route
        // cannot bypass the check. Query and send intentionally keep
        // logical-key aliasing, so this check lives here, not in resolveTab.
        const explicitTabId = (body?.tabId ? String(body.tabId).trim() : '') || getTabIdFromUrl(url) || '';
        const explicitKey = body?.key ? String(body.key).trim() : '';
        if (explicitTabId && explicitKey) {
          const listedTab = getTabMeta(tabs, explicitTabId);
          if (listedTab && String(listedTab?.key || '') !== explicitKey) {
            const err = new Error('selector_conflict');
            err.data = {
              tabId: explicitTabId,
              key: explicitKey,
              tabKey: listedTab?.key || null
            };
            throw err;
          }
        }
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

    'POST /read-conversation': async ({ req, res, url, governor }) => {
      await projectsReady;
      const body = await parseBody(req);
      await assertChatTarget(body, url);
      const maxChars = positiveIntOr(body.maxChars, 200_000, 1_000_000);
      // Entry by URL stays read-only: prepareChatEntry validates the target and
      // navigates, and never touches the composer or submit path, so capturing a
      // supplied conversation cannot append a turn to it. Parse before resolving
      // a tab so an unusable URL fails without creating one.
      const entryTarget = body.chatUrl ? parseEntryTarget(body.chatUrl) : null;
      const { scope, scopes: initialScopes } = requestOperationScopes(body, { requestUrl: url });
      const op = {
        id: crypto.randomUUID(),
        kind: 'read-conversation',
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
            idOf: conversationIdFromUrl,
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
      const { scope, scopes: initialScopes } = requestOperationScopes(body, { requestUrl: url });
      const op = {
        id: crypto.randomUUID(),
        kind: 'conversation-artifact-download',
        tabId: null,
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
          body,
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
          const outcomes = [];
          const pendingIndexRecords = [];
          for (const artifactKey of downloadRequest.artifactKeys) {
            const controllerOutcome = duplicateKeys.has(artifactKey)
              ? null
              : outcomesByKey.get(artifactKey);
            const outcomeIndex = outcomes.length;
            const itemPending = [];
            try {
              outcomes.push(await registerConversationArtifactOutcome({
                stateDir,
                tabs,
                tabId,
                outDir,
                localArtifactIndex,
                pendingIndexRecords: itemPending,
                controllerOutcome: controllerOutcome || {
                  status: 'download_failed',
                  artifactKey,
                  reason: 'artifact_invalid'
                }
              }));
              for (const pending of itemPending) {
                pendingIndexRecords.push({ ...pending, outcomeIndex });
              }
            } catch {
              outcomes.push(parseConversationArtifactDownloadOutcome({
                status: 'download_failed',
                artifactKey,
                reason: 'artifact_invalid'
              }));
            }
          }
          if (pendingIndexRecords.length > 0 && localArtifactIndex && typeof localArtifactIndex.recordDownloads === 'function') {
            try {
              await localArtifactIndex.recordDownloads(pendingIndexRecords.map((item) => item.entry));
            } catch {
              for (const pending of pendingIndexRecords) {
                try {
                  await localArtifactIndex.recordDownload(pending.entry);
                } catch {
                  await removeDownloadedFileWithin(pending.rawPath, outDir);
                  outcomes[pending.outcomeIndex] = parseConversationArtifactDownloadOutcome({
                    status: 'download_failed',
                    artifactKey: pending.artifactKey,
                    reason: 'artifact_invalid'
                  });
                }
              }
            }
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
