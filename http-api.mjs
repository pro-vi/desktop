import { createRunStore } from './run-store.mjs';
import { createKeyLocations } from './http/conversation-locations.mjs';
import { createTabTargets } from './http/tab-targets.mjs';
import { createToolUsage } from './http/tool-usage.mjs';
import { createLiveContinuation } from './http/live-continuation.mjs';
import { createRunTranscripts } from './http/run-transcripts.mjs';
import { createRunRecords } from './http/run-records.mjs';
import { createRunOutcomes } from './http/run-outcomes.mjs';
import { createRunOutputs } from './http/run-outputs.mjs';
import { createOperationScopes } from './http/operation-scopes.mjs';
import { createActiveQueries } from './http/active-queries.mjs';
import { createDotMessages } from './http/dot-messages.mjs';
import { createSavedRuns } from './http/saved-runs.mjs';
import { createQueryRun } from './http/query-run.mjs';
import { createModeCheck } from './http/mode-check.mjs';
import { createGovernor, createHttpRouter } from './http/router.mjs';
import { createAdminRoutes } from './http/routes/admin.mjs';
import { createTabRoutes } from './http/routes/tabs.mjs';
import { createTranscriptRoutes } from './http/routes/transcripts.mjs';
import { createConversationRoutes } from './http/routes/conversations.mjs';
import { createQueryRoutes } from './http/routes/query.mjs';
import { createRunRoutes } from './http/routes/runs.mjs';
import { createMediaRoutes } from './http/routes/media.mjs';

export function startHttpApi({
  host = '127.0.0.1',
  port,
  token,
  tabs,
  defaultTabId,
  vendors = [],
  serverId,
  // The commit the app loaded, and a sentence while HEAD is at a commit with
  // other code that a restart would load. The caller keeps both current
  // (app-revision.mjs).
  appRevision = { commit: null, notice: null },
  stateDir,
  onShow,
  onHide,
  onShutdown,
  onOpenArtifactsFolder,
  onWatchFoldersList,
  onAddWatchFolder,
  onRemoveWatchFolder,
  onOpenWatchFolder,
  onScanWatchFolder,
  getStatus,
  getCompatibilityStatus = () => null,
  getSettings,
  onRuntimeChanged,
  onRunsChanged,
  transcriptSync,
  transcriptRead,
  transcriptQuery = null,
  localArtifactIndex = null,
  catalogSync,
  requestExportGrant,
  providerTabOperations,
  idleTabCloseMs = 15 * 60_000,
  idleTabSweepMs = 60_000,
  chatListOpenMs = 45_000,
  modeCheckTimings
}) {
  if (
    typeof providerTabOperations?.assertAvailable !== 'function' ||
    typeof providerTabOperations?.reserve !== 'function' ||
    typeof providerTabOperations?.release !== 'function' ||
    typeof providerTabOperations?.runWithOwner !== 'function'
  ) {
    const error = new Error('http_tab_operations_required');
    error.code = 'http_tab_operations_required';
    throw error;
  }
  const tokenRef = typeof token === 'string' ? { current: token } : token;

  // Each factory takes what it needs from `services` and adds what it
  // provides, so this order is their dependency order.
  const services = {
    appRevision, stateDir, tabs, defaultTabId, vendors, tokenRef, onShow, onHide, onShutdown, onOpenArtifactsFolder,
    onWatchFoldersList, onAddWatchFolder, onRemoveWatchFolder, onOpenWatchFolder, onScanWatchFolder,
    getStatus, getCompatibilityStatus, getSettings, onRuntimeChanged, onRunsChanged, transcriptSync,
    transcriptRead, transcriptQuery, localArtifactIndex, catalogSync, requestExportGrant, idleTabCloseMs,
    modeCheckTimings, chatListOpenMs,
    operationScopes: providerTabOperations,
    runStore: createRunStore(stateDir),
    // Read when a slot changes, because a later factory provides it.
    onProviderSlotsChanged: () => services.emitRuntimeChanged()
  };
  for (const create of [
    createKeyLocations, createToolUsage, createLiveContinuation, createRunTranscripts, createRunRecords,
    createRunOutcomes, createGovernor, createOperationScopes, createActiveQueries, createRunOutputs,
    createTabTargets, createDotMessages, createSavedRuns, createQueryRun, createModeCheck
  ]) Object.assign(services, create(services));
  const {
    runtimeSnapshot, lastOutcomes, lastQueryAt, emitRuntimeChanged, listRunsAction, runsReady,
    getRunRecordOrThrow, archiveRunRecord, openRunAction, retryRunAction, stopActiveQuery, closeIdleTabs,
    flushToolUsage, getGovernor, providerSlots, recordToolUsage
  } = services;

  const server = createHttpRouter({
    host,
    serverId,
    tokenRef,
    getGovernor,
    providerSlots,
    recordToolUsage,
    routes: Object.assign({}, ...[
      createQueryRoutes, createConversationRoutes, createTranscriptRoutes, createRunRoutes, createTabRoutes,
      createMediaRoutes, createAdminRoutes
    ].map((create) => create(services)))
  });

  server.getRuntimeState = () => runtimeSnapshot();
  // The tab manager calls this once for each tab that closes. Tab ids are
  // never reused, so what is kept here for a closed tab is never read again,
  // and its outcome would make /status larger for as long as the app runs.
  // Returns whether anything was kept for the tab.
  server.forgetTab = (tabId) => {
    const hadOutcome = lastOutcomes.delete(tabId);
    const hadQueryTime = lastQueryAt.delete(tabId);
    if (hadOutcome) emitRuntimeChanged();
    return hadOutcome || hadQueryTime;
  };
  server.listRuns = async ({ includeArchived = false, limit = 100 } = {}) => {
    return await listRunsAction({ includeArchived, limit });
  };
  server.getRun = async ({ runId }) => {
    await runsReady;
    return getRunRecordOrThrow(runId);
  };
  server.archiveRun = async ({ runId }) => {
    await runsReady;
    return await archiveRunRecord(String(runId || '').trim());
  };
  server.openRun = async ({ runId, timeoutMs = 30_000, show = true } = {}) => {
    return await openRunAction({ runId, timeoutMs, show });
  };
  server.retryRun = async ({ runId, timeoutMs = null, fireAndForget = false, show = false, source = 'ui' } = {}) => {
    return await retryRunAction({ runId, timeoutMs, fireAndForget, show, source });
  };
  server.stopActiveQuery = stopActiveQuery;

  let idleSweepRunning = false;
  const idleTabSweep = idleTabSweepMs > 0
    ? setInterval(() => {
        if (idleSweepRunning) return;
        idleSweepRunning = true;
        closeIdleTabs().catch(() => {}).finally(() => { idleSweepRunning = false; });
      }, idleTabSweepMs)
    : null;
  idleTabSweep?.unref?.();
  server.flushToolUsage = flushToolUsage;
  server.once('close', () => {
    clearInterval(idleTabSweep);
    void flushToolUsage();
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}
