import { locationFromConversationUrl, projectUrlForLocation } from '../provider-location.mjs';
import { providerTabOperationEvidence } from '../provider-tab-operation-leases.mjs';
import { isTerminalRunStatus } from '../run-lifecycle.mjs';
import { runFailureFor, runFailureLabel, savedRunSubmission } from '../run-failure.mjs';
import { normalizeVendorToken } from './request-fields.mjs';
import { getTabMeta } from './tab-targets.mjs';
import { cloneResearchMeta } from './run-records.mjs';
import { blockedLabelForKind } from './run-outcomes.mjs';

// Tracks the runs in flight on each tab: their progress, provider slot, last
// outcome, cancellation and final record. Also closes tabs left idle.

const queryAbortedError = (runId, reason = 'user_stop') => {
  const err = new Error('query_aborted');
  err.data = { reason, runId: String(runId || '').trim() || null };
  return err;
};

const providerSlotPatch = (lease, status) => lease ? {
  providerSlot: {
    status,
    leaseId: lease.leaseId || null,
    runId: lease.runId || null,
    tabId: lease.tabId || null,
    key: lease.key || null,
    vendorId: lease.vendorId || null,
    kind: lease.kind || null,
    source: lease.source || null,
    acquiredAt: lease.acquiredAt || null,
    heartbeatAt: lease.heartbeatAt || null
  }
} : {};

export function createActiveQueries({
  tabs, defaultTabId, onRuntimeChanged, idleTabCloseMs, runStore, persistKeyLocation, unconfirmedRunTerminals,
  terminalFailureWaiters, emitRunsChanged, patchRunRecord, finalizeRunRecord, providerSlots, getGovernor,
  checkAndConsumePacingBudget, scopesForListedTab, reserveOperationScopes, releaseOperationScopes, operationScopes,
  runRecordForId, getRunRecordOrThrow, runsReady, currentRevisionNotice
}) {
  const activeQueries = new Map(); // tabId -> runtime status
  const lastOutcomes = new Map(); // tabId -> last finished outcome
  const preProviderStops = new Map(); // runId -> local stop marker before provider send

  // A run whose last terminal write was rejected cannot publish a durable
  // transition. Wake its waiters with an explicit error instead of leaving them
  // watching a record that still looks active after ownership ended. Only the
  // run's owner knows when its last attempt failed, so each owner calls this.
  const markRunStatusUnconfirmed = (op, tabId) => {
    if (runStore.get(op.id)?.finishedAt) return;
    unconfirmedRunTerminals.add(op.id);
    for (const listener of terminalFailureWaiters.get(op.id) || []) listener();
    setLastOutcome(tabId, {
      status: 'error', kind: op.kind, source: op.source, runId: op.id,
      label: 'Run status unconfirmed',
      detail: 'The final run status could not be saved. The recorded status is stale.',
      finishedAt: Date.now()
    });
    emitRunsChanged();
  };

  const durableRunPatchFromActive = async (item) => {
    if (!item?.id) return;
    try {
      await patchRunRecord(item.id, {
        status: item.status || (item.blocked ? 'blocked' : 'running'),
        phase: item.phase || null,
        tabId: item.tabId || null,
        key: item.key || null,
        vendorId: item.vendorId || null,
        vendorName: item.vendorName || null,
        location: item.location || null,
        sourceChatUrl: item.sourceChatUrl || null,
        projectUrl: item.projectUrl || null,
        modeIntent: item.modeIntent || null,
        modelIntent: item.modelIntent || null,
        promptPreview: item.promptPreview || null,
        blocked: !!item.blocked,
        blockedKind: item.blockedKind || null,
        blockedTitle: item.blockedTitle || null,
        stopRequested: !!item.stopRequested,
        stopRequestedAt: item.stopRequestedAt || null,
        ...(item.modeIntentProvenance
          ? { modeIntentProvenance: JSON.parse(JSON.stringify(item.modeIntentProvenance)) }
          : {}),
        ...(item.modelIntentProvenance
          ? { modelIntentProvenance: JSON.parse(JSON.stringify(item.modelIntentProvenance)) }
          : {}),
        ...(item.providerSlot
          ? { providerSlot: JSON.parse(JSON.stringify(item.providerSlot)) }
          : {}),
        ...(item.responseDebug
          ? { responseDebug: JSON.parse(JSON.stringify(item.responseDebug)) }
          : {}),
        ...(item.conversationUrl
          ? { conversationUrl: item.conversationUrl }
          : {}),
        ...(item.researchMeta
          ? { researchMeta: cloneResearchMeta(item.researchMeta, { tabId: item.tabId || null }) }
          : {})
      });
    } catch {}
  };

  const providerSlotForRun = (runId, { terminalStatus = null } = {}) => {
    const id = String(runId || '').trim();
    if (!id) return null;
    let providerSlot = null;
    for (const item of activeQueries.values()) {
      if (item?.id === id && item.providerSlot) {
        providerSlot = item.providerSlot;
        break;
      }
    }
    if (!providerSlot) {
      try {
        providerSlot = runStore.get(id)?.providerSlot || null;
      } catch {}
    }
    if (!providerSlot || typeof providerSlot !== 'object' || Array.isArray(providerSlot)) return null;
    const next = JSON.parse(JSON.stringify(providerSlot));
    if (terminalStatus) {
      next.status = terminalStatus;
      next.releasedAt = Date.now();
    }
    return next;
  };

  // A blocking run that failed finishes its record, then throws a fresh error
  // that carries its run id and failure record, so the caller learns whether
  // the prompt reached the provider. The error is new per request because a
  // provider error (a dropped browser connection) can be shared by several.
  const throwRunFailure = async (error, runId, outcome, extra = {}) => {
    const runFailure = { runId, ...extra, failure: outcome.failure, ...currentRevisionNotice() };
    let thrown = error;
    try { await durableRunFinalizeFromOutcome(runId, outcome); }
    catch (finalizeError) { thrown = finalizeError; }
    const tagged = new Error(String(thrown?.message || thrown || 'internal_error'), { cause: thrown });
    if (thrown && typeof thrown === 'object') {
      tagged.data = thrown.data;
      tagged.code = thrown.code;
    }
    tagged.runFailure = runFailure;
    throw tagged;
  };

  const durableRunFinalizeFromOutcome = async (runId, outcome) => {
    if (!runId || !outcome) return null;
    const currentProviderSlot = providerSlotForRun(runId);
    const terminalProviderSlot = currentProviderSlot
      ? providerSlotForRun(runId, {
        terminalStatus:
          outcome.status === 'stopped' && currentProviderSlot.status === 'queued'
            ? 'cancelled'
            : 'released'
      })
      : null;
    return await finalizeRunRecord(runId, {
      // 'blocked' is a tab state; the run ended, so it finishes as an error
      // and blockedKind keeps why.
      status: isTerminalRunStatus(outcome.status) ? outcome.status : 'error',
      label: outcome.label || null,
      detail: outcome.detail || null,
      blocked: !!outcome.blocked,
      blockedKind: outcome.blockedKind || null,
      blockedTitle: outcome.blockedKind ? blockedLabelForKind(outcome.blockedKind) : null,
      conversationUrl: outcome.conversationUrl || null,
      modeUsed: outcome.modeUsed || null,
      modelUsed: outcome.modelUsed || null,
      degradedFrom: outcome.degradedFrom || null,
      outputManifest: outcome.outputManifest || null,
      completionReceipt: outcome.completionReceipt || null,
      ...(outcome.promptDelivery ? { promptDelivery: outcome.promptDelivery } : {}),
      ...(outcome.promptStaging ? { promptStaging: outcome.promptStaging } : {}),
      ...(outcome.sendDebug ? { sendDebug: outcome.sendDebug } : {}),
      ...(outcome.attachmentDebug ? { attachmentDebug: outcome.attachmentDebug } : {}),
      ...(outcome.imageDebug ? { imageDebug: outcome.imageDebug } : {}),
      ...(outcome.failureStage ? { failureStage: outcome.failureStage } : {}),
      ...(outcome.failure ? { failure: outcome.failure } : {}),
      ...(outcome.modeIntentProvenance ? { modeIntentProvenance: outcome.modeIntentProvenance } : {}),
      ...(outcome.modelIntentProvenance ? { modelIntentProvenance: outcome.modelIntentProvenance } : {}),
      ...(outcome.responseDebug ? { responseDebug: outcome.responseDebug } : {}),
      ...(outcome.recovery ? { recovery: outcome.recovery } : {}),
      ...(terminalProviderSlot ? { providerSlot: terminalProviderSlot } : {})
    });
  };

  const runtimeSnapshot = () => {
    const providerSlotsSnapshot = providerSlots.snapshot();
    return {
      inflightQueries: providerSlotsSnapshot.activeCount,
      providerSlots: providerSlotsSnapshot,
      activeQueries: Array.from(activeQueries.values())
        .map((item) => ({ ...item }))
        .sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0)),
      lastOutcomes: Array.from(lastOutcomes.entries())
        .map(([tabId, item]) => ({ tabId, ...item }))
        .sort((a, b) => (b.finishedAt || 0) - (a.finishedAt || 0))
    };
  };

  const emitRuntimeChanged = () => {
    try {
      onRuntimeChanged?.(runtimeSnapshot());
    } catch {}
  };

  const setActiveQuery = (tabId, item) => {
    if (!tabId || !item) return;
    const next = { ...item, updatedAt: Date.now() };
    activeQueries.set(tabId, next);
    if (next.key && next.persistKeyLocation !== false && next.conversationUrl) {
      persistKeyLocation(next.key, {
        conversationUrl: next.conversationUrl,
        projectUrl: next.projectUrl,
        sourceUrl: next.sourceChatUrl || null
      });
    }
    durableRunPatchFromActive(next);
    emitRuntimeChanged();
  };

  const assertTabNotBusy = (tabId) => {
    const current = activeQueries.get(tabId);
    if (!current) return;
    const err = new Error('tab_busy');
    err.data = {
      tabId,
      activeQuery: providerTabOperationEvidence(current)
    };
    throw err;
  };

  // A provider window that was never shown keeps rendering at the display's
  // refresh rate whether or not background throttling is on (Electron 45.8.2),
  // so an unused tab costs GPU time until it is closed. The key's conversation
  // URL is persisted, and the next query for that key opens a new tab on the
  // same conversation.
  const closeIdleTabs = async () => {
    for (const tabId of tabs.idleTabIds?.({ idleMs: idleTabCloseMs }) || []) {
      if (tabId === defaultTabId || activeQueries.has(tabId)) continue;
      await closeUnusedTab(tabId, { idleMs: idleTabCloseMs });
    }
  };

  // A tab that a request has taken stays open, and so does one whose window a person
  // has open or is asked to look at.
  const closeUnusedTab = async (tabId, { idleMs }) => {
    const operation = { id: `idle-tab-close:${tabId}`, kind: 'idle_tab_close', tabId, startedAt: Date.now() };
    const heldScopes = new Set();
    try {
      if (!tabs.idleTabIds({ idleMs }).includes(tabId)) return;
      reserveOperationScopes({ heldScopes, scopes: scopesForListedTab(tabId), operation, tabId });
      await tabs.closeTab(tabId);
    } catch {
      // Busy or already closed; the next sweep looks again.
    } finally {
      releaseOperationScopes(heldScopes, operation.id);
    }
  };

  const patchActiveQuery = (tabId, patch) => {
    const current = activeQueries.get(tabId);
    if (!current) return null;
    const next = { ...current, ...(patch || {}), updatedAt: Date.now() };
    if (patch?.conversationUrl) {
      try {
        next.location = locationFromConversationUrl(patch.conversationUrl, { sourceUrl: next.sourceChatUrl || null });
        next.projectUrl = projectUrlForLocation(next.location);
      } catch {}
    }
    if (current?.researchMeta || patch?.researchMeta) {
      next.researchMeta = cloneResearchMeta({
        ...(current?.researchMeta || {}),
        ...(patch?.researchMeta || {}),
        activation: {
          ...(current?.researchMeta?.activation || {}),
          ...(patch?.researchMeta?.activation || {})
        },
        outputManifest: {
          ...(current?.researchMeta?.outputManifest || {}),
          ...(patch?.researchMeta?.outputManifest || {})
        }
      }, {
        tabId: next.tabId || null,
        outputDir:
          patch?.researchMeta?.outputManifest?.dir ||
          current?.researchMeta?.outputManifest?.dir ||
          null
      });
    }
    activeQueries.set(tabId, next);
    if (next.key && next.persistKeyLocation !== false && patch?.conversationUrl) {
      persistKeyLocation(next.key, {
        conversationUrl: next.conversationUrl,
        projectUrl: next.projectUrl,
        sourceUrl: next.sourceChatUrl || null
      });
    }
    durableRunPatchFromActive(next);
    emitRuntimeChanged();
    return next;
  };

  const setLastOutcome = (tabId, item) => {
    if (!tabId || !item) return;
    // A run can finish after its tab closed, and server.forgetTab has already run
    // for that tab, so its outcome would stay until the app quits.
    if (!getTabMeta(tabs, tabId)) return;
    lastOutcomes.set(tabId, { ...item, updatedAt: Date.now() });
    emitRuntimeChanged();
  };

  const clearActiveQuery = (tabId, expectedId = null) => {
    const current = activeQueries.get(tabId);
    if (!current) return;
    if (expectedId && current.id !== expectedId) return;
    activeQueries.delete(tabId);
    emitRuntimeChanged();
  };

  const activeQueryByRunId = (runId) => {
    const id = String(runId || '').trim();
    if (!id) return null;
    for (const item of activeQueries.values()) {
      if (item?.id === id) return { ...item };
    }
    return null;
  };

  const assertProviderSendAllowed = (runId) => {
    const id = String(runId || '').trim();
    if (!id) throw new Error('missing_run_id');
    const marker = preProviderStops.get(id);
    if (marker) throw queryAbortedError(id, marker.reason || 'user_stop');
    const active = activeQueryByRunId(id);
    if (active?.stopRequested) throw queryAbortedError(id, 'user_stop');
    const run = runRecordForId(id);
    if (run?.finishedAt && String(run.status || '') === 'stopped') {
      throw queryAbortedError(id, 'user_stop');
    }
  };

  const providerSlotRateLimitError = (error) => {
    const err = new Error('rate_limited');
    err.data = {
      reason: 'provider_slot',
      retryAfterMs: Number(error?.data?.retryAfterMs || 250) || 250,
      providerSlots: providerSlots.snapshot()
    };
    return err;
  };

  const patchProviderSlotWait = async ({ op, tabId, queuePosition = null }) => {
    const patch = {
      status: 'queued',
      phase: 'waiting_for_provider_slot',
      blocked: false,
      blockedKind: null,
      providerSlot: {
        status: 'queued',
        runId: op.id,
        tabId: tabId || null,
        key: op.key || null,
        vendorId: op.vendorId || null,
        kind: op.kind || null,
        source: op.source || null,
        queuedAt: Date.now(),
        queuePosition
      }
    };
    if (tabId) patchActiveQuery(tabId, patch);
    try {
      await patchRunRecord(op.id, patch);
    } catch {}
  };

  const patchProviderSlotLease = async ({ op, tabId, lease }) => {
    const patch = {
      status: 'running',
      phase: 'provider_slot_acquired',
      ...providerSlotPatch(lease, 'leased')
    };
    if (tabId) patchActiveQuery(tabId, patch);
    try {
      await patchRunRecord(op.id, patch);
    } catch {}
  };

  const withProviderSlot = async ({
    op,
    tabId,
    tabMeta = null,
    key = null,
    vendorId = null,
    mode = 'fail-fast'
  }, fn) => {
    if (!op?.id) throw new Error('missing_run_id');
    const requestedKey = key || op.key || tabMeta?.key || null;
    const requestedVendorId = normalizeVendorToken(vendorId || op.vendorId || tabMeta?.vendorId || 'chatgpt') || null;
    await getGovernor();
    assertProviderSendAllowed(op.id);
    if (mode === 'queue') {
      const currentQueue = providerSlots.snapshot().queued.find((item) => item.runId === op.id);
      await patchProviderSlotWait({ op: { ...op, key: requestedKey, vendorId: requestedVendorId }, tabId, queuePosition: currentQueue?.position || null });
      assertProviderSendAllowed(op.id);
    }
    let lease = null;
    try {
      lease = await providerSlots.acquire({
        runId: op.id,
        tabId,
        key: requestedKey,
        vendorId: requestedVendorId,
        kind: op.kind,
        source: op.source,
        mode
      });
    } catch (error) {
      if (String(error?.message || '') === 'provider_slot_unavailable') throw providerSlotRateLimitError(error);
      throw error;
    }
    try {
      assertProviderSendAllowed(op.id);
      await patchProviderSlotLease({ op: { ...op, key: requestedKey, vendorId: requestedVendorId }, tabId, lease });
      checkAndConsumePacingBudget({ tabId, governor: await getGovernor() });
      assertProviderSendAllowed(op.id);
      return await fn(lease);
    } finally {
      providerSlots.release(op.id);
    }
  };

  const finalizePreProviderStop = async ({ id, tabId = null, active = null, durable = null, failure, detail, stoppedAt }) => {
    let stoppedActive = active;
    const outcome = {
      status: 'stopped',
      label: runFailureLabel(failure),
      detail,
      failure,
      source: active?.source || durable?.source || 'http',
      kind: active?.kind || durable?.kind || 'query',
      finishedAt: stoppedAt,
      durationMs: Math.max(0, stoppedAt - Number(active?.startedAt || durable?.startedAt || stoppedAt))
    };
    if (tabId) {
      stoppedActive = patchActiveQuery(tabId, { stopRequested: true, stopRequestedAt: stoppedAt }) || active;
      setLastOutcome(tabId, outcome);
      clearActiveQuery(tabId, id);
    }
    await durableRunFinalizeFromOutcome(id, outcome);
    return stoppedActive;
  };

  const stopQueuedProviderRun = async ({ runId, reason = 'user_stop' } = {}) => {
    const id = String(runId || '').trim();
    if (!id) return null;
    const cancelled = providerSlots.cancelQueued(id, { reason });
    if (!cancelled.cancelled) return null;
    const active = activeQueryByRunId(id);
    const stoppedAt = Date.now();
    const failure = runFailureFor({ code: 'provider_slot_cancelled', submission: 'not-submitted' });
    const stoppedActive = await finalizePreProviderStop({
      id,
      tabId: active?.tabId || null,
      active,
      failure,
      detail: 'Queued run stopped before a provider slot opened.',
      stoppedAt
    });
    return { cancelled, active: stoppedActive };
  };

  const stopPendingProviderRun = async ({ runId, reason = 'user_stop' } = {}) => {
    const id = String(runId || '').trim();
    if (!id) return null;
    const active = activeQueryByRunId(id);
    const durable = runRecordForId(id);
    const slotStatus = active?.providerSlot?.status || durable?.providerSlot?.status || null;
    if (slotStatus === 'leased') return null;
    // A research run has its record and its scopes before its tab is open. A run with
    // an unfinished record and no scopes has ended without its final status saved,
    // and another run can be on the tab its record names.
    const holdsScopes = operationScopes.snapshot().some(({ operation }) => operation.id === id);
    if (!active && (!durable || durable.finishedAt || !holdsScopes)) return null;

    const stoppedAt = Date.now();
    preProviderStops.set(id, { reason, stoppedAt });
    const tabId = active?.tabId || durable?.tabId || null;
    // No provider slot was leased, so no send step has begun; the record's
    // saved evidence (a Dot run's checkpoint) says how far a send got.
    const failure = runFailureFor({ code: 'query_aborted', submission: savedRunSubmission(durable) });
    const stoppedActive = await finalizePreProviderStop({
      id,
      tabId,
      active,
      durable,
      failure,
      detail: 'Run stopped before a provider request was sent.',
      stoppedAt
    });
    return { active: stoppedActive, run: durable, stoppedAt };
  };

  // Stopping a run that has just ended is no mistake, so this reply is no error.
  const nothingToStop = (runId) => {
    const run = getRunRecordOrThrow(runId);
    // Neither at work nor finished: its final status could not be saved.
    if (!run.finishedAt) throw new Error('run_status_unconfirmed');
    return {
      ok: true,
      tabId: run.tabId || null,
      runId: run.id,
      requested: false,
      clicked: false,
      runStatus: run.status,
      activeQuery: null,
      runtime: runtimeSnapshot()
    };
  };

  // A stop that names a run acts on that run or on nothing: a tab named beside
  // it, or the default tab, can be working on another run by now. An empty ID is
  // a run the caller failed to name, and getRunRecordOrThrow refuses it.
  const stopActiveQuery = async ({ tabId = null, runId: requestedRunId = null, resolveTabId = null } = {}) => {
    const runId = requestedRunId === null ? null : String(requestedRunId).trim();
    if (runId !== null) {
      await runsReady;
      // A finished run can still hold its tab while its request waits for the
      // transcript.
      if (runRecordForId(runId)?.finishedAt) return nothingToStop(runId);
      const queuedStop = await stopQueuedProviderRun({ runId, reason: 'user_stop' });
      if (queuedStop) {
        return {
          ok: true,
          tabId: queuedStop.active?.tabId || null,
          runId,
          requested: true,
          clicked: false,
          activeQuery: queuedStop.active || null,
          runtime: runtimeSnapshot()
        };
      }
      const pendingStop = await stopPendingProviderRun({ runId, reason: 'user_stop' });
      if (pendingStop) {
        return {
          ok: true,
          tabId: pendingStop.active?.tabId || pendingStop.run?.tabId || null,
          runId,
          requested: true,
          clicked: false,
          activeQuery: pendingStop.active || null,
          runtime: runtimeSnapshot()
        };
      }
    }
    const named = activeQueryByRunId(runId);
    if (runId !== null && !named) return nothingToStop(runId);
    const effectiveTabId = named
      ? named.tabId
      : tabId || (typeof resolveTabId === 'function' ? await resolveTabId() : null);
    const active = patchActiveQuery(effectiveTabId, { stopRequested: true, stopRequestedAt: Date.now() }) || null;
    if (active?.providerSlot?.status === 'queued') {
      const queuedStop = await stopQueuedProviderRun({ runId: active.id, reason: 'user_stop' });
      if (!queuedStop) {
        const pendingStop = await stopPendingProviderRun({ runId: active.id, reason: 'user_stop' });
        return {
          ok: true,
          tabId: effectiveTabId,
          runId: active.id,
          requested: !!pendingStop,
          clicked: false,
          activeQuery: pendingStop?.active || active || null,
          runtime: runtimeSnapshot()
        };
      }
      return {
        ok: true,
        tabId: effectiveTabId,
        runId: active.id,
        requested: true,
        clicked: false,
        activeQuery: queuedStop.active || activeQueries.get(effectiveTabId) || active || null,
        runtime: runtimeSnapshot()
      };
    }
    if (active && active.providerSlot?.status !== 'leased') {
      const pendingStop = await stopPendingProviderRun({ runId: active.id, reason: 'user_stop' });
      return {
        ok: true,
        tabId: effectiveTabId,
        runId: active.id,
        requested: !!pendingStop,
        clicked: false,
        activeQuery: pendingStop?.active || active || null,
        runtime: runtimeSnapshot()
      };
    }
    const controller = tabs.getControllerById(effectiveTabId);
    const stopped = typeof controller?.requestStop === 'function'
      ? await controller.requestStop({ reason: 'user_stop' })
      : { ok: true, requested: false, clicked: false };
    return {
      ok: true,
      tabId: effectiveTabId,
      runId: active?.id || null,
      requested: !!stopped?.requested || !!active,
      clicked: !!stopped?.clicked,
      activeQuery: activeQueryByRunId(active?.id) || active || null,
      runtime: runtimeSnapshot()
    };
  };

  return {
    activeQueries, lastOutcomes, markRunStatusUnconfirmed, throwRunFailure, durableRunFinalizeFromOutcome,
    runtimeSnapshot, emitRuntimeChanged, setActiveQuery, assertTabNotBusy, closeIdleTabs, closeUnusedTab, patchActiveQuery,
    setLastOutcome, clearActiveQuery, assertProviderSendAllowed, withProviderSlot,
    stopActiveQuery
  };
}
