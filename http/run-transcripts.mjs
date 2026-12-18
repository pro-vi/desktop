import { locationFromConversationUrl } from '../provider-location.mjs';

// Publishes a finished run's conversation transcript and tracks its state on
// the run record.

export function createRunTranscripts({ transcriptSync, transcriptQuery = null, operationScopes, runStore }) {
  function attachTranscriptState(runId, transcript) {
    return Promise.resolve()
      .then(() => runStore.attachTranscript(runId, transcript))
      .catch(() => {});
  }

  // Post-query transcript publication, fully detached from the caller's
  // response: resolve the conversation's transcript source (explicit
  // continuation sources win; otherwise the conversation is auto-tracked
  // idempotently), sync it, and attach the snapshot to the run record — but
  // `ready` only when the committed snapshot verifiably contains the run's
  // answer turn. The run's finalize already wrote a `pending` transcript
  // state; every terminal state below is explicit, and publication failure
  // never touches run success.
  function publishRunTranscript({
    runId,
    liveSourceId = null,
    key,
    conversationUrl,
    profileScopeId = null,
    providerMessageId = null,
    operationId = null
  } = {}) {
    if (
      !runId ||
      typeof key !== 'string' ||
      !key ||
      typeof conversationUrl !== 'string' ||
      !conversationUrl ||
      !transcriptSync ||
      typeof transcriptSync.sync !== 'function' ||
      typeof transcriptSync.inspectSnapshot !== 'function' ||
      (!liveSourceId && typeof transcriptSync.resolveSource !== 'function')
    ) {
      return;
    }
    const work = async () => {
      let sourceId = liveSourceId || null;
      if (!sourceId) {
        let location = null;
        try {
          location = locationFromConversationUrl(conversationUrl);
        } catch {}
        if (!location) {
          await attachTranscriptState(runId, { state: 'not_applicable', reason: 'conversation_not_canonical' });
          return;
        }
        const resolved = await transcriptSync.resolveSource({
          key,
          location,
          ...(profileScopeId ? { profileScopeId } : {})
        });
        if (resolved?.status !== 'resolved' || !resolved?.source?.id) {
          await attachTranscriptState(runId, { state: 'not_applicable', reason: resolved?.reason || 'source_unresolved' });
          return;
        }
        sourceId = resolved.source.id;
      }
      try {
        // Yield tab exclusivity priority when an interactive query or tail read is running.
        if (typeof transcriptQuery?.waitForInteractiveYield === 'function') {
          await transcriptQuery.waitForInteractiveYield({ maxWaitMs: 2_000 }).catch(() => {});
        }
        const result = await transcriptSync.sync(sourceId, 'post-query');
        const outcome = result?.outcome;
        if (outcome?.kind !== 'complete' || !outcome.snapshot) {
          await attachTranscriptState(runId, {
            state: 'failed',
            reason: outcome?.kind === 'partial'
              ? `partial_${outcome.reason || 'incomplete'}`
              : (outcome?.reason || 'incomplete')
          });
          return;
        }
        const snapshot = await transcriptSync.inspectSnapshot(outcome.snapshot);
        if (providerMessageId && !snapshot.turnIds.includes(providerMessageId)) {
          await attachTranscriptState(runId, { state: 'failed', reason: 'answer_turn_absent' });
          return;
        }
        await attachTranscriptState(runId, {
          state: 'ready',
          snapshotPath: snapshot.snapshotPath,
          snapshotHash: snapshot.snapshotHash,
          contentHash: snapshot.contentHash,
          turnCount: snapshot.turnCount,
          characterCount: snapshot.characterCount,
          liveSourceId: sourceId,
          sourceKey: result?.source?.key || null
        });
      } catch {
        await attachTranscriptState(runId, { state: 'failed', reason: 'transcript_sync_error' });
      }
    };
    const guarded = async () => { try { await work(); } catch {} };
    if (operationId && typeof operationScopes.runWithOwner === 'function') {
      Promise.resolve(operationScopes.runWithOwner(operationId, guarded)).catch(() => {});
    } else {
      guarded().catch(() => {});
    }
  }

  // Startup reconciliation: runs whose finalize wrote `pending` but whose
  // publication never landed (crash between finalize and the detached sync)
  // get one bounded re-publication pass.
  async function reconcilePendingTranscripts() {
    if (!transcriptSync || typeof transcriptSync.sync !== 'function') return;
    try {
      const listed = await runStore.list({ limit: 200 });
      const summaries = Array.isArray(listed) ? listed : (Array.isArray(listed?.runs) ? listed.runs : []);
      for (const summary of summaries) {
        const transcript = summary?.outputManifest?.transcript;
        if (transcript?.state !== 'pending') continue;
        const fullRun = (typeof runStore.get === 'function' && summary?.id)
          ? (await Promise.resolve(runStore.get(summary.id)).catch(() => null)) || summary
          : summary;
        publishRunTranscript({
          runId: fullRun.id,
          liveSourceId: fullRun.logicalRequest?.liveSourceId || null,
          key: fullRun.key,
          conversationUrl: fullRun.conversationUrl,
          profileScopeId: fullRun.logicalRequest?.profileScopeId || null,
          providerMessageId: fullRun.responseDebug?.providerMessageId || null
        });
      }
    } catch {}
  }

  // Bounded transcript-readiness grace for blocking result paths: waits (on
  // run-store notifications, never an unconditional sleep) for a `pending`
  // transcript publication to reach a terminal state, then re-reads the
  // record. Timeout returns whatever the record holds — an explicit pending,
  // never a speculative path.
  async function awaitRunTranscriptTerminal(runId, waitMs = 2_000) {
    const id = String(runId || '').trim();
    if (!id) return null;
    const deadline = Date.now() + waitMs;
    const current = () => Promise.resolve(runStore.get(id)).catch(() => null);
    const isPending = (run) => run?.status === 'success' && run?.outputManifest?.transcript?.state === 'pending';
    let first = await current();
    if (!isPending(first)) return first;
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        unsubscribe();
        resolve();
      };
      const timer = setTimeout(finish, Math.max(1, deadline - Date.now()));
      timer.unref?.();
      const unsubscribe = runStore.subscribe(async () => {
        const run = await current();
        if (!isPending(run)) finish();
      });
    }).catch(() => {});
    return await current();
  }

  return { publishRunTranscript, reconcilePendingTranscripts, awaitRunTranscriptTerminal };
}
