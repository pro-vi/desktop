import { isFailedRunStatus, isTerminalRunStatus } from '../run-lifecycle.mjs';
import { positiveIntOr } from './request-fields.mjs';

// Writes, reads and waits on run records. At startup it ends the runs a restart
// left running.

export function defaultResearchMeta({ tabId = null, outputDir = null } = {}) {
  return {
    activation: {
      requested: true,
      activated: false,
      error: null,
      tabId: tabId || null,
      conversationUrl: null,
      debug: null
    },
    outputManifest: {
      dir: outputDir || null,
      responsePath: null,
      exportedMarkdownPath: null,
      files: []
    }
  };
}

export function cloneResearchMeta(researchMeta, { tabId = null, outputDir = null } = {}) {
  const base = defaultResearchMeta({ tabId, outputDir });
  if (!researchMeta || typeof researchMeta !== 'object' || Array.isArray(researchMeta)) return base;
  const activationInput = researchMeta.activation && typeof researchMeta.activation === 'object' ? researchMeta.activation : {};
  const outputInput = researchMeta.outputManifest && typeof researchMeta.outputManifest === 'object' ? researchMeta.outputManifest : {};
  return {
    activation: {
      requested: activationInput.requested !== false,
      activated: !!activationInput.activated,
      error: activationInput.error ? String(activationInput.error) : null,
      tabId: String(activationInput.tabId || tabId || '').trim() || null,
      conversationUrl: String(activationInput.conversationUrl || '').trim() || null,
      debug: activationInput.debug && typeof activationInput.debug === 'object'
        ? JSON.parse(JSON.stringify(activationInput.debug))
        : null
    },
    outputManifest: {
      dir: String(outputInput.dir || outputDir || '').trim() || null,
      responsePath: String(outputInput.responsePath || '').trim() || null,
      exportedMarkdownPath: String(outputInput.exportedMarkdownPath || '').trim() || null,
      files: Array.isArray(outputInput.files)
        ? outputInput.files
          .filter((item) => item && typeof item === 'object')
          .map((item) => ({ ...item }))
        : []
    }
  };
}

export function createRunRecords({
  appRevision, onRunsChanged, runStore, WAIT_QUIET_MS, waitAskedKind, recordWaitRequest, noteWaitersOnOneRun,
  reconcilePendingTranscripts
}) {
  // Runs whose final status could not be saved. The code that ends a run adds it
  // here. terminalFailureWaiters holds the requests to wake when that happens; a
  // send has none, because it cannot be waited on.
  const unconfirmedRunTerminals = new Set();
  const terminalFailureWaiters = new Map();

  // What a reply about a failed run adds while HEAD is at a commit with other
  // code that a restart would load: the first for a run failing now, the second
  // for a saved one. A run from before this start says nothing about the code
  // running now.
  const startedAt = Date.now();
  const currentRevisionNotice = () => (appRevision.notice ? { appRevisionNotice: appRevision.notice } : {});
  const revisionNoticeFor = (run) => (
    isFailedRunStatus(run.status) && run.startedAt >= startedAt ? currentRevisionNotice() : {}
  );

  const withTerminalWarning = (run) => (
    unconfirmedRunTerminals.has(run.id)
      ? { ...run, terminalStatusUnconfirmed: true, label: 'Run status unconfirmed' }
      : run
  );
  const runsSnapshot = (options) => runStore.list(options).map(withTerminalWarning);
  const emitRunsChanged = () => {
    try {
      onRunsChanged?.(runsSnapshot());
    } catch {}
  };
  const runsReady = runStore.load().then(async () => {
    await runStore.finalizeStaleRunning?.({
      status: 'interrupted',
      detail: 'Interrupted by Agentify Desktop restart.'
    });
    emitRunsChanged();
    // Runs left `pending` by a crash between finalize and transcript
    // publication get one bounded re-publication pass at startup.
    reconcilePendingTranscripts().catch(() => {});
  });

  const createRunRecord = async (record) => {
    const created = await runStore.create(record);
    emitRunsChanged();
    return created;
  };

  const patchRunRecord = async (runId, patchData) => {
    const patched = await runStore.patch(runId, patchData);
    emitRunsChanged();
    return patched;
  };

  // A producer's send evidence goes straight to the store: run summaries leave
  // `submission` out, so a runs-changed event would show nothing new. A
  // finished run takes no write, and its producer must not send.
  const runSubmissionRecorder = (runId) => async (state, inputScope) => {
    // Persist the sending slot with the first gesture, even if no chat URL
    // materializes or the page moves while the answer is being saved.
    const request = inputScope && state === 'unknown' ? runStore.get(runId)?.logicalRequest : null;
    const saved = await runStore.patch(runId, {
      submission: state,
      ...(request ? { logicalRequest: { ...request, profileScopeId: inputScope } } : {})
    });
    if (saved?.finishedAt) throw new Error('run_finished');
  };

  const finalizeRunRecord = async (runId, patchData) => {
    const finalized = await runStore.finalize(runId, patchData);
    emitRunsChanged();
    return finalized;
  };

  const archiveRunRecord = async (runId) => {
    const archived = await runStore.archive(runId);
    emitRunsChanged();
    return archived;
  };

  const runRecordForId = (runId) => {
    const id = String(runId || '').trim();
    if (!id) return null;
    try {
      return runStore.get(id);
    } catch {
      return null;
    }
  };

  const getRunRecordOrThrow = (runId) => {
    const id = String(runId || '').trim();
    if (!id) throw new Error('missing_run_id');
    if (unconfirmedRunTerminals.has(id)) throw new Error('run_status_unconfirmed');
    const run = runStore.get(id);
    if (!run) throw Object.assign(new Error('run_not_found'), { data: { runId: id } });
    return run;
  };

  const getRunSummaryOrThrow = (runId) => {
    const id = String(runId || '').trim();
    if (!id) throw new Error('missing_run_id');
    const run = runStore.getSummary(id, { includeResearchMeta: true });
    if (!run) throw Object.assign(new Error('run_not_found'), { data: { runId: id } });
    return run;
  };

  const waitForRunTransition = async ({ runId, afterRevision, waitTimeoutMs = 25_000, signal } = {}) => {
    await runsReady;
    const initial = getRunRecordOrThrow(runId);
    if (initial.kind === 'send') throw new Error('run_wait_unsupported');
    const after = Math.max(0, Number(afterRevision) || 0);
    const asked = waitAskedKind(afterRevision, after, initial.revision);
    if (isTerminalRunStatus(initial.status)) {
      recordWaitRequest(asked, 'terminal', 'ended');
      return initial;
    }
    const runState = Date.now() - initial.updatedAt >= WAIT_QUIET_MS ? 'quiet' : 'fresh';
    if (initial.revision > after) {
      recordWaitRequest(asked, 'immediate', runState);
      return initial;
    }
    const timeout = positiveIntOr(waitTimeoutMs, 25_000, 30_000);
    return await new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      let unsubscribe = () => {};
      const finish = (ended, run = null, error = null) => {
        if (settled) return;
        settled = true;
        recordWaitRequest(asked, ended, runState);
        if (timer) clearTimeout(timer);
        unsubscribe();
        const waiters = terminalFailureWaiters.get(initial.id);
        waiters?.delete(onTerminalFailure);
        if (waiters?.size === 0) terminalFailureWaiters.delete(initial.id);
        signal?.removeEventListener?.('abort', onAbort);
        if (error) reject(error);
        else resolve(run);
      };
      const onTerminalFailure = () => finish('error', null, new Error('run_status_unconfirmed'));
      const failureWaiters = terminalFailureWaiters.get(initial.id) || new Set();
      failureWaiters.add(onTerminalFailure);
      terminalFailureWaiters.set(initial.id, failureWaiters);
      const onAbort = () => finish('closed');
      unsubscribe = runStore.subscribe((run) => {
        if (run.id === initial.id && (isTerminalRunStatus(run.status) || run.revision > after)) finish('change', run);
      });
      signal?.addEventListener?.('abort', onAbort, { once: true });
      const current = runStore.get(initial.id);
      if (isTerminalRunStatus(current?.status) || Number(current?.revision) > after) return finish('immediate', current);
      // One entry per request blocked on this run, so its size is the number
      // of waiters on the run right now.
      noteWaitersOnOneRun(failureWaiters.size);
      timer = setTimeout(() => finish('timeout', runStore.get(initial.id)), timeout);
      timer.unref?.();
    });
  };

  const listRunsAction = async ({ includeArchived = false, limit = 100 } = {}) => {
    await runsReady;
    return runsSnapshot({ includeArchived, limit });
  };

  const listRunPage = async (options, verifiedAnswerText, signal) => {
    await runsReady;
    if (options.answerSearch !== undefined) {
      return runStore.listAnswerPage(options, run => {
        if (unconfirmedRunTerminals.has(run.id)) throw new Error('run_status_unconfirmed');
        return verifiedAnswerText(run);
      }, signal);
    }
    const page = runStore.listPage(options);
    return { ...page, runs: page.runs.map(withTerminalWarning) };
  };

  return {
    unconfirmedRunTerminals, terminalFailureWaiters, currentRevisionNotice, revisionNoticeFor, emitRunsChanged, runsReady,
    createRunRecord,
    patchRunRecord, runSubmissionRecorder, finalizeRunRecord, archiveRunRecord, runRecordForId,
    getRunRecordOrThrow, getRunSummaryOrThrow, waitForRunTransition, listRunsAction, listRunPage
  };
}
