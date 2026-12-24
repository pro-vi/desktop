import { transcriptAnswerId } from '../run-lifecycle.mjs';
import { locationFromConversationUrl } from '../provider-location.mjs';

// Publishes a finished run's conversation transcript and tracks its state on
// the run record.

export function createRunTranscripts({ transcriptSync, transcriptQuery = null, operationScopes, runStore }) {
  // Post-query transcript publication, fully detached from the caller's
  // response: resolve the conversation's transcript source (explicit
  // continuation sources win; otherwise the conversation is auto-tracked
  // idempotently), sync it, and attach the snapshot to the run record — but
  // `ready` only when the committed snapshot verifiably contains the run's
  // answer turn. The run's finalize already wrote `pending` or
  // `not_applicable`; only the former is published, every terminal state
  // below is explicit, and publication failure never touches run success.
  async function publishRunTranscript({
    runId,
    liveSourceId = null,
    key,
    conversationUrl,
    profileScopeId = null,
    providerMessageId = null,
    providerMessageIdFromPoll = false,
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
    // The finished record decides: `not_applicable` owes no publication, so
    // the conversation is neither opened nor read.
    if (runStore.get(runId)?.outputManifest?.transcript?.state === 'not_applicable') return;
    // Publication can fail without changing which answer the provider sent.
    // Keep the ID (including an explicit null) for a later mode recheck.
    const attach = async (transcript) => {
      await runStore.attachTranscript(runId, {
        ...transcript, providerMessageId,
        ...(providerMessageIdFromPoll && providerMessageId ? { providerMessageIdFromPoll: true } : {})
      }).catch(() => {});
    };
    const work = async () => {
      let sourceId = liveSourceId || null;
      if (!sourceId) {
        let location = null;
        try {
          location = locationFromConversationUrl(conversationUrl);
        } catch {}
        if (!location) {
          await attach({ state: 'not_applicable', reason: 'conversation_not_canonical' });
          return;
        }
        const resolved = await transcriptSync.resolveSource({
          key,
          location,
          ...(profileScopeId ? { profileScopeId } : {})
        });
        if (resolved?.status !== 'resolved' || !resolved?.source?.id) {
          await attach({ state: 'not_applicable', reason: resolved?.reason || 'source_unresolved' });
          return;
        }
        sourceId = resolved.source.id;
      }
      // Yield tab exclusivity priority when an interactive query or tail read is running.
      if (typeof transcriptQuery?.waitForInteractiveYield === 'function') {
        await transcriptQuery.waitForInteractiveYield({ maxWaitMs: 2_000 }).catch(() => {});
      }
      const result = await transcriptSync.sync(sourceId, 'post-query');
      const outcome = result?.outcome;
      if (outcome?.kind !== 'complete' || !outcome.snapshot) {
        await attach({
          state: 'failed',
          reason: outcome?.kind === 'partial'
            ? `partial_${outcome.reason || 'incomplete'}`
            : (outcome?.reason || 'incomplete')
        });
        return;
      }
      if (!providerMessageId) {
        await attach({ state: 'failed', reason: 'answer_turn_unverified' });
        return;
      }
      const snapshot = await transcriptSync.inspectSnapshot(outcome.snapshot);
      if (!snapshot.turnIds.includes(providerMessageId)) {
        await attach({ state: 'failed', reason: 'answer_turn_absent' });
        return;
      }
      await attach({
        state: 'ready',
        snapshotPath: snapshot.snapshotPath,
        snapshotHash: snapshot.snapshotHash,
        contentHash: snapshot.contentHash,
        turnCount: snapshot.turnCount,
        characterCount: snapshot.characterCount,
        liveSourceId: sourceId,
        sourceKey: result?.source?.key || null
      });
    };
    try {
      if (operationId && typeof operationScopes?.runWithOwner === 'function') {
        await operationScopes.runWithOwner(operationId, work);
      } else {
        await work();
      }
    } catch {
      await attach({ state: 'failed', reason: 'transcript_sync_error' });
    }
  }

  // This pass runs in the background at startup. Reuse the original answer
  // and scope, one publication at a time, without competing for the same tab.
  async function reconcilePendingTranscripts() {
    if (typeof transcriptSync?.sync !== 'function') return;
    for (const run of runStore.pendingTranscriptRuns()) {
      await publishRunTranscript({
        runId: run.id,
        liveSourceId: run.logicalRequest?.liveSourceId || null,
        key: run.key,
        conversationUrl: run.conversationUrl,
        profileScopeId: run.logicalRequest?.profileScopeId || null,
        providerMessageId: transcriptAnswerId(run),
        providerMessageIdFromPoll: !Object.hasOwn(run.outputManifest.transcript, 'providerMessageId')
      });
    }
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
