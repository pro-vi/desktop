import {
  assertIdentityMatchesLocation,
  formatConversationIdentity,
  identityFromOwnedLocation,
  parseConversationIdentity,
  sameConversationIdentity
} from './conversation-identity.mjs';
import {
  conversationUrlForLocation,
  locationFromConversationUrl,
  sameConversationDocumentUrl
} from './provider-location.mjs';
import {
  makeTranscriptSnapshotV2,
  parseSnapshotRef,
  projectSnapshotToQueryModel
} from './library-blob-store.mjs';
import { assertNoForbiddenSecrets } from './privacy-projection.mjs';
import {
  deriveWindowComplete,
  normalizeLiveCaptureV2
} from './transcript-contract.mjs';
import {
  matchesTurnRef,
  parseTranscriptQuery,
  queryTranscript,
  selectTranscriptQueryFileKeys
} from './transcript-query.mjs';
import { createTailCaptureCache } from './tail-capture-cache.mjs';

const DEFAULT_PROFILE_SCOPE_ID = 'profile-main';
const DEFAULT_PENDING_WAIT_MS = 5_000;

function serviceError(code, data = undefined) {
  const err = new Error(code);
  err.code = code;
  if (data !== undefined) err.data = data;
  return err;
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function queryRequiresCompleteHistory(query) {
  return (
    query.requiresCompleteHistory === true ||
    query.refresh === 'full' ||
    query.cursor?.kind === 'snapshot'
  );
}

async function buildLocalArtifactLookup(localArtifactIndex, keys) {
  if (!localArtifactIndex || typeof localArtifactIndex.lookupMany !== 'function') {
    return null;
  }
  if (!Array.isArray(keys) || keys.length === 0) return null;
  const entries = await localArtifactIndex.lookupMany(keys);
  return (fileKey) => entries.get(fileKey) || null;
}

function resolveRequestedIdentity(request) {
  if (isRecord(request.identity)) {
    const identity = parseConversationIdentity(request.identity);
    let location = null;
    if (typeof request.chatUrl === 'string' && request.chatUrl.trim()) {
      location = locationFromConversationUrl(request.chatUrl.trim());
      assertIdentityMatchesLocation(identity, location);
    }
    return { identity, location };
  }
  if (typeof request.chatUrl === 'string' && request.chatUrl.trim()) {
    const location = locationFromConversationUrl(request.chatUrl.trim());
    const profileScopeId = typeof request.profileScopeId === 'string' && request.profileScopeId.trim()
      ? request.profileScopeId.trim()
      : DEFAULT_PROFILE_SCOPE_ID;
    const identity = identityFromOwnedLocation(profileScopeId, location);
    return { identity, location };
  }
  throw serviceError('transcript_request_invalid', { reason: 'identity_or_chat_url_required' });
}

function captureHasTurns(capture) {
  if (capture?.normalized && Array.isArray(capture.normalized.turns) && capture.normalized.turns.length > 0) {
    return true;
  }
  if (Array.isArray(capture?.turns) && capture.turns.length > 0) return true;
  if (Array.isArray(capture?.rawTurns) && capture.rawTurns.length > 0) return true;
  return false;
}

function extractNormalizedFromCapture(capture, identity) {
  if (capture?.normalized && Array.isArray(capture.normalized.turns)) {
    return capture.normalized;
  }
  const rawTurns = Array.isArray(capture?.turns)
    ? capture.turns
    : Array.isArray(capture?.rawTurns)
      ? capture.rawTurns
      : [];
  return normalizeLiveCaptureV2({ identity, rawTurns });
}

function deriveCaptureComplete(capture) {
  if (capture?.completeness && typeof capture.completeness === 'object') {
    return deriveWindowComplete(capture.completeness);
  }
  if (capture?.status === 'complete') return true;
  return capture?.complete === true;
}

export function createTranscriptQueryService({
  store,
  blobs,
  imported = null,
  tailCache = createTailCaptureCache(),
  localArtifactIndex = null,
  capturePort = null,
  resolveSource = null,
  pendingWaitMs = DEFAULT_PENDING_WAIT_MS,
  now = () => new Date().toISOString()
} = {}) {
  if (!store || typeof store.findSource !== 'function' || typeof store.getGenerationState !== 'function') {
    throw serviceError('transcript_store_required');
  }
  if (!blobs || typeof blobs.getSnapshot !== 'function' || typeof blobs.putSnapshot !== 'function') {
    throw serviceError('transcript_blobs_required');
  }

  // Coverage-compatible read coalescing:
  // - Full requests coalesce ONLY with in-flight full captures.
  // - Tail requests coalesce with in-flight tail OR full captures.
  const inFlightTail = new Map();
  const inFlightFull = new Map();

  // Interactive priority tracking so detached post-query background sync yields
  // tab exclusivity to interactive user queries and tail reads.
  let activeInteractiveCount = 0;
  const interactiveWaiters = new Set();
  const pendingMutationWaiters = new Map();
  const mutationResolveEpoch = new Map();

  function notifyMutationWaiters(identityKey) {
    if (!identityKey) return;
    mutationResolveEpoch.set(identityKey, (mutationResolveEpoch.get(identityKey) || 0) + 1);
    const waiters = pendingMutationWaiters.get(identityKey);
    if (!waiters || waiters.size === 0) return;
    pendingMutationWaiters.delete(identityKey);
    for (const wake of waiters) wake();
  }

  function beginInteractiveWork() {
    activeInteractiveCount += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeInteractiveCount = Math.max(0, activeInteractiveCount - 1);
      if (activeInteractiveCount === 0) {
        for (const wake of interactiveWaiters) wake();
        interactiveWaiters.clear();
      }
    };
  }

  function hasActiveInteractiveWork() {
    return activeInteractiveCount > 0;
  }

  async function waitForInteractiveYield({ maxWaitMs = 2_000 } = {}) {
    if (activeInteractiveCount === 0) return true;
    const bounded = Math.max(1, Number(maxWaitMs) || 2_000);
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        interactiveWaiters.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, bounded);
      timer.unref?.();
      interactiveWaiters.add(finish);
    });
    return activeInteractiveCount === 0;
  }

  async function waitForPendingMutation(identityKey, waitMs = pendingWaitMs) {
    const maxWaitMs = Math.max(0, Number(waitMs) || 0);
    const deadline = Date.now() + maxWaitMs;
    while (true) {
      const epochBefore = mutationResolveEpoch.get(identityKey) || 0;
      const genState = await store.getGenerationState(identityKey);
      if (genState.mutationState !== 'pending_send') return genState;
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) return genState;
      if ((mutationResolveEpoch.get(identityKey) || 0) !== epochBefore) {
        continue;
      }
      await new Promise((resolve) => {
        let settled = false;
        let bucket = pendingMutationWaiters.get(identityKey);
        if (!bucket) {
          bucket = new Set();
          pendingMutationWaiters.set(identityKey, bucket);
        }
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          bucket.delete(finish);
          if (bucket.size === 0 && pendingMutationWaiters.get(identityKey) === bucket) {
            pendingMutationWaiters.delete(identityKey);
          }
          resolve();
        };
        const timer = setTimeout(finish, remainingMs);
        timer.unref?.();
        bucket.add(finish);
      });
    }
  }

  async function loadLatestOfflineSnapshot(identity, source, { preferLiveOnly = false } = {}) {
    const candidates = [];
    const seenHashes = new Set();
    const addCandidate = (ref) => {
      if (!ref || seenHashes.has(ref.hash)) return;
      seenHashes.add(ref.hash);
      candidates.push(ref);
    };
    if (source?.latestLiveSnapshot) addCandidate(source.latestLiveSnapshot);
    if ((!preferLiveOnly || candidates.length === 0) && imported && typeof imported.latestImportedSnapshot === 'function') {
      const importedRef = await imported.latestImportedSnapshot(identity).catch(() => null);
      if (importedRef) addCandidate(importedRef);
    }
    if (candidates.length === 0) return null;
    const loaded = [];
    for (const ref of candidates) {
      const snapshot = await blobs.getSnapshot(ref);
      if (!sameConversationIdentity(snapshot.identity, identity)) {
        throw serviceError('transcript_snapshot_identity_mismatch');
      }
      loaded.push({ ref, snapshot });
    }
    loaded.sort((left, right) =>
      right.snapshot.capturedAt.localeCompare(left.snapshot.capturedAt) ||
      left.snapshot.snapshotHash.localeCompare(right.snapshot.snapshotHash)
    );
    return loaded[0];
  }

  async function queryFromLoadedSnapshot({ identity, ref, snapshot, query, source }) {
    const projected = projectSnapshotToQueryModel(snapshot);
    const queryInput = {
      sourceKind: 'snapshot',
      identity,
      snapshotHash: projected.snapshotHash,
      coverage: 'complete',
      hasEarlierInSource: false,
      hasLaterInSource: false,
      turns: projected.turns,
      filesStateByTurn: projected.filesStateByTurn,
      query
    };
    const selectedFileKeys = selectTranscriptQueryFileKeys(queryInput);
    const localArtifactLookup = await buildLocalArtifactLookup(localArtifactIndex, selectedFileKeys);
    const result = queryTranscript({ ...queryInput, localArtifactLookup });
    const out = {
      ...result,
      identity,
      snapshot: ref || null,
      capturedAt: projected.capturedAt,
      liveSourceId: source?.id || null,
      sourceKey: source?.key || null
    };
    assertNoForbiddenSecrets(out, { field: 'transcriptQuery.snapshotResponse' });
    return out;
  }

  async function queryFromTailEntry({ identity, entry, query, source }) {
    const queryInput = {
      sourceKind: 'live-window',
      identity,
      captureGeneration: entry.captureGeneration,
      windowId: entry.windowId,
      coverage: 'tail-only',
      hasEarlierInSource: entry.hasEarlier,
      hasLaterInSource: entry.hasLater,
      turns: entry.turns,
      filesStateByTurn: entry.filesStateByTurn,
      query
    };
    const selectedFileKeys = selectTranscriptQueryFileKeys(queryInput);
    const localArtifactLookup = await buildLocalArtifactLookup(localArtifactIndex, selectedFileKeys);
    const result = queryTranscript({ ...queryInput, localArtifactLookup });
    const out = {
      ...result,
      identity,
      snapshot: null,
      capturedAt: entry.capturedAt,
      liveSourceId: source?.id || null,
      sourceKey: source?.key || null
    };
    assertNoForbiddenSecrets(out, { field: 'transcriptQuery.tailResponse' });
    return out;
  }

  async function executeGuardedCapture({
    mode,
    identity,
    identityKey,
    location,
    source,
    key = null,
    tabId = null,
    startGenState,
    bypassCoalescing = false
  }) {
    const coalesceKey = `${identityKey}:${startGenState.mutationGeneration}:${startGenState.sourceLifetimeId}`;
    if (!bypassCoalescing) {
      if (mode === 'full' && inFlightFull.has(coalesceKey)) {
        return await inFlightFull.get(coalesceKey);
      }
      if (mode === 'tail') {
        // Coverage-compatible coalescing: tail MAY join in-flight full or tail;
        // full NEVER joins in-flight tail!
        if (inFlightFull.has(coalesceKey)) return await inFlightFull.get(coalesceKey);
        if (inFlightTail.has(coalesceKey)) return await inFlightTail.get(coalesceKey);
      }
    }

    const work = (async () => {
      if (!capturePort) throw serviceError('transcript_capture_port_required');
      const captureFn = mode === 'tail'
        ? (typeof capturePort.captureTail === 'function' ? capturePort.captureTail : capturePort.captureFull)
        : capturePort.captureFull;
      if (typeof captureFn !== 'function') {
        throw serviceError('transcript_capture_port_required');
      }

      const expectedDocumentUrl = conversationUrlForLocation(location || source?.target?.location) || null;
      const captured = await captureFn({
        mode,
        identity,
        identityKey,
        location: location || source?.target?.location || null,
        source,
        key: key || source?.key || null,
        tabId
      });
      if (!captured || typeof captured !== 'object') {
        throw serviceError('transcript_capture_failed');
      }
      assertNoForbiddenSecrets(captured, { field: 'transcriptQuery.liveCapture' });

      const actualDocumentUrl = typeof captured.conversationUrl === 'string' && captured.conversationUrl.trim()
        ? captured.conversationUrl.trim()
        : expectedDocumentUrl;

      // Re-verify lifetime, generation, and navigation guards after capture finishes.
      const postGenState = await store.getGenerationState(identityKey);
      if (postGenState.sourceLifetimeId !== startGenState.sourceLifetimeId) {
        throw serviceError('transcript_source_forgotten');
      }
      if (postGenState.mutationState === 'pending_send') {
        throw serviceError('transcript_mutation_pending');
      }
      if (postGenState.mutationGeneration !== startGenState.mutationGeneration) {
        throw serviceError('transcript_stale_capture');
      }
      if (expectedDocumentUrl && actualDocumentUrl && !sameConversationDocumentUrl(expectedDocumentUrl, actualDocumentUrl)) {
        throw serviceError('conversation_navigation_changed');
      }

      const rawCandidateTurns = captureHasTurns(captured);
      if (!rawCandidateTurns) {
        throw serviceError('transcript_capture_incomplete');
      }
      const normalized = extractNormalizedFromCapture(captured, identity);
      const isComplete = deriveCaptureComplete(captured);
      const capturedAt = typeof captured.capturedAt === 'string' && captured.capturedAt.trim()
        ? captured.capturedAt.trim()
        : now();
      const filesStateByTurn = captured.filesStateByTurn || Object.fromEntries(
        normalized.turns.map((turn) => [
          turn.turnId,
          (turn.attachments.length > 0 || turn.artifacts.length > 0) ? 'observed' : 'verified_empty'
        ])
      );

      if (isComplete) {
        let activeSource = source;
        if (!activeSource && typeof resolveSource === 'function' && (key || tabId) && location) {
          const resolved = await resolveSource({
            key: key || `tab:${tabId}`,
            location,
            profileScopeId: identity.profileScopeId,
            identity
          }).catch(() => null);
          if (resolved?.status === 'resolved' && resolved.source) {
            activeSource = resolved.source;
          }
        }
        const completeness = captured.completeness || {
          topBoundaryVerified: true,
          bottomBoundaryVerified: true,
          branchVerified: true,
          continuityVerified: true,
          byteBudgetExceeded: false,
          paginationMetadataValid: true
        };
        const providerIdCount = normalized.turns.filter((t) => t?.identity?.kind === 'provider').length;
        const captureEvidence = captured.evidence || {
          topBoundary: Boolean(completeness.topBoundaryVerified),
          bottomBoundary: Boolean(completeness.bottomBoundaryVerified),
          orderedWindowStitching: Boolean(completeness.continuityVerified),
          scrollPasses: 0,
          windowCount: 1,
          messageCount: normalized.turns.length,
          providerIdCount,
          byteCount: Math.max(0, Number(normalized.characterCount) || 0)
        };
        const snapshot = makeTranscriptSnapshotV2({
          identity,
          normalizedTranscript: normalized,
          origin: {
            kind: 'live-capture',
            conversationUrl: actualDocumentUrl || expectedDocumentUrl,
            captureEvidence
          },
          observation: {
            captureSource: captured.captureSource || 'dom',
            completeness,
            filesStateByTurn,
            sources: captured.sources || { state: 'none', reason: null },
            toolUse: captured.toolUse || { state: 'none', reason: null }
          },
          capturedAt
        });

        let committedRef = null;
        if (activeSource?.id) {
          const guard = {
            startGeneration: startGenState.mutationGeneration,
            sourceLifetimeId: startGenState.sourceLifetimeId,
            expectedDocumentUrl,
            actualDocumentUrl,
            completeness,
            preserveExistingSnapshotOnSameContent: true
          };
          const attempt = await store.beginAttempt(activeSource.id, 'manual');
          try {
            const sameContent = activeSource.latestLiveSnapshot?.contentHash === snapshot.contentHash;
            if (sameContent && typeof store.commitUnchangedFreshness === 'function') {
              const unchanged = await store.commitUnchangedFreshness(attempt.id, {
                contentHash: snapshot.contentHash,
                guard
              });
              committedRef = unchanged.source?.latestLiveSnapshot || activeSource.latestLiveSnapshot;
              const existingSnap = await blobs.getSnapshot(committedRef);
              tailCache.evict(identityKey);
              return { kind: 'snapshot', ref: committedRef, snapshot: existingSnap, source: unchanged.source || activeSource };
            }
            const putRef = await blobs.putSnapshot(snapshot);
            const committed = await store.commitComplete(attempt.id, putRef, snapshot.contentHash, guard);
            committedRef = committed.source?.latestLiveSnapshot || putRef;
            tailCache.evict(identityKey);
            return { kind: 'snapshot', ref: committedRef, snapshot, source: committed.source || activeSource };
          } catch (commitError) {
            if (typeof store.finishIncomplete === 'function') {
              await store.finishIncomplete(attempt.id, { kind: 'interrupted' }).catch(() => {});
            }
            throw commitError;
          }
        }

        // Complete capture for an ad-hoc untracked conversation (no source registered).
        tailCache.evict(identityKey);
        return { kind: 'snapshot', ref: null, snapshot, source: null };
      }

      // Partial tail window: NEVER commit to immutable blob store; conditionally
      // cache in TailCaptureCache only when generation, lifetime, and idle state match.
      const latestGen = await store.getGenerationState(identityKey);
      const cached = tailCache.set({
        identity: identityKey,
        sourceLifetimeId: startGenState.sourceLifetimeId,
        startGeneration: startGenState.mutationGeneration,
        currentGeneration: latestGen.mutationGeneration,
        mutationState: latestGen.mutationState === 'submission_uncertain' ? 'idle' : latestGen.mutationState,
        expectedDocumentUrl,
        actualDocumentUrl,
        turns: normalized.turns,
        hasEarlier: captured.hasEarlier !== undefined ? Boolean(captured.hasEarlier) : true,
        hasLater: Boolean(captured.hasLater),
        filesStateByTurn,
        captureSource: captured.captureSource || 'dom',
        capturedAt
      });
      if (!cached.stored) {
        throw serviceError(
          cached.reason === 'source_forgotten' ? 'transcript_source_forgotten'
            : cached.reason === 'navigation_changed' ? 'conversation_navigation_changed'
              : cached.reason === 'mutation_pending' ? 'transcript_mutation_pending'
                : 'transcript_stale_capture'
        );
      }
      return { kind: 'tail', entry: cached.entry, source };
    })();

    const bucket = mode === 'full' ? inFlightFull : inFlightTail;
    if (!bypassCoalescing) bucket.set(coalesceKey, work);
    try {
      return await work;
    } finally {
      if (!bypassCoalescing && bucket.get(coalesceKey) === work) {
        bucket.delete(coalesceKey);
      }
    }
  }

  async function query(rawRequest = {}) {
    if (!isRecord(rawRequest)) throw serviceError('transcript_request_invalid');
    const releaseInteractive = beginInteractiveWork();
    try {
      const { identity, location } = resolveRequestedIdentity(rawRequest);
      const identityKey = formatConversationIdentity(identity);
      const parsedQuery = parseTranscriptQuery(rawRequest);
      const needsComplete = queryRequiresCompleteHistory(parsedQuery);
      const source = await store.findSource(identity);

      // Pinned immutable snapshot ref: always offline, immune to live mutations.
      const pinnedSnapshot = rawRequest.snapshot ?? null;
      if (pinnedSnapshot !== null) {
        const ref = parseSnapshotRef(pinnedSnapshot);
        let snapshot;
        try {
          snapshot = await blobs.getSnapshot(ref);
        } catch (err) {
          if (err?.code === 'library_blob_not_found') throw serviceError('transcript_snapshot_not_found');
          throw err;
        }
        if (!sameConversationIdentity(snapshot.identity, identity)) {
          throw serviceError('transcript_snapshot_identity_mismatch');
        }
        return await queryFromLoadedSnapshot({ identity, ref, snapshot, query: parsedQuery, source });
      }

      // Offline-only read (`refresh: 'never'`).
      if (parsedQuery.refresh === 'never') {
        const latest = await loadLatestOfflineSnapshot(identity, source);
        if (!latest) throw serviceError('transcript_no_complete_snapshot');
        return await queryFromLoadedSnapshot({ identity, ref: latest.ref, snapshot: latest.snapshot, query: parsedQuery, source });
      }

      // Wait for any in-flight mutation before checking whether offline state is fresh.
      const genState = await waitForPendingMutation(identityKey, rawRequest.pendingWaitMs ?? pendingWaitMs);
      if (genState.mutationState === 'pending_send') {
        if (!needsComplete && !parsedQuery.cursor && parsedQuery.refresh === 'auto') {
          const pendingOut = {
            identity,
            identityKey,
            coverage: 'pending_mutation',
            turns: [],
            hasEarlier: false,
            hasLater: false,
            truncatedByBytes: false,
            nextCursor: null,
            prevCursor: null,
            snapshot: null,
            liveSourceId: source?.id || null,
            sourceKey: source?.key || null
          };
          assertNoForbiddenSecrets(pendingOut, { field: 'transcriptQuery.pendingMutation' });
          return pendingOut;
        }
        throw serviceError('transcript_mutation_pending');
      }

      const freshnessVerified = genState.mutationState === 'idle';
      const snapshotIsFresh =
        freshnessVerified &&
        Boolean(source?.latestLiveSnapshot) &&
        genState.freshnessGeneration === genState.mutationGeneration;

      // Live-window cursor continuation: validate directly against cached tail window.
      // Cursors issued under submission_uncertain stay usable while the
      // generation and source lifetime remain unchanged, while pending_send
      // is already refused above.
      if (parsedQuery.cursor?.kind === 'live-window') {
        const cached = tailCache.get(identityKey, {
          currentGeneration: genState.mutationGeneration,
          sourceLifetimeId: genState.sourceLifetimeId,
          mutationState: genState.mutationState === 'pending_send' ? 'pending_send' : 'idle'
        });
        if (!cached) throw serviceError('transcript_cursor_mismatch');
        return await queryFromTailEntry({ identity, entry: cached, query: parsedQuery, source });
      }

      // Explicit `refresh: 'tail'`: bypasses store and cache, runs bounded tail capture,
      // and NEVER triggers implicit full traversal.
      if (parsedQuery.refresh === 'tail') {
        if (needsComplete && parsedQuery.mode !== 'turn') {
          throw serviceError('transcript_full_capture_required');
        }
        const captured = await executeGuardedCapture({
          mode: 'tail',
          identity,
          identityKey,
          location,
          source,
          key: rawRequest.key || null,
          tabId: rawRequest.tabId || null,
          startGenState: genState,
          bypassCoalescing: true
        });
        if (captured.kind === 'snapshot') {
          return await queryFromLoadedSnapshot({
            identity,
            ref: captured.ref,
            snapshot: captured.snapshot,
            query: parsedQuery,
            source: captured.source
          });
        }
        return await queryFromTailEntry({
          identity,
          entry: captured.entry,
          query: parsedQuery,
          source: captured.source
        });
      }

      // Explicit `refresh: 'full'`: forces fresh full capture & conditional commit.
      if (parsedQuery.refresh === 'full') {
        const captured = await executeGuardedCapture({
          mode: 'full',
          identity,
          identityKey,
          location,
          source,
          key: rawRequest.key || null,
          tabId: rawRequest.tabId || null,
          startGenState: genState,
          bypassCoalescing: false
        });
        if (captured.kind !== 'snapshot') {
          throw serviceError('transcript_capture_incomplete');
        }
        return await queryFromLoadedSnapshot({
          identity,
          ref: captured.ref,
          snapshot: captured.snapshot,
          query: parsedQuery,
          source: captured.source
        });
      }

      // Fresh committed complete snapshot serves both tail and full queries with zero browser work.
      if (snapshotIsFresh) {
        const latest = await loadLatestOfflineSnapshot(identity, source, { preferLiveOnly: true });
        if (latest) {
          return await queryFromLoadedSnapshot({
            identity,
            ref: latest.ref,
            snapshot: latest.snapshot,
            query: parsedQuery,
            source
          });
        }
      }

      // Fresh partial tail cache serves tail-eligible queries with zero browser work.
      if (!needsComplete && freshnessVerified) {
        const cached = tailCache.get(identityKey, {
          currentGeneration: genState.mutationGeneration,
          sourceLifetimeId: genState.sourceLifetimeId,
          mutationState: 'idle'
        });
        if (cached) {
          if (parsedQuery.mode === 'turn') {
            const hasTurn = cached.turns.some((t) => matchesTurnRef(t, parsedQuery.turnId));
            if (hasTurn) {
              return await queryFromTailEntry({ identity, entry: cached, query: parsedQuery, source });
            }
            // Requested string turnId wasn't in the cached tail; escalate to full capture below.
          } else {
            return await queryFromTailEntry({ identity, entry: cached, query: parsedQuery, source });
          }
        }
      }

      // Run live bounded tail or full capture depending on query requirements.
      const captureMode = needsComplete ? 'full' : 'tail';
      let captured = await executeGuardedCapture({
        mode: captureMode,
        identity,
        identityKey,
        location,
        source,
        key: rawRequest.key || null,
        tabId: rawRequest.tabId || null,
        startGenState: genState
      });

      // If a string turnId lookup ran a tail capture first and the turn sits earlier, escalate to full.
      if (
        captured.kind === 'tail' &&
        parsedQuery.mode === 'turn' &&
        typeof parsedQuery.turnId === 'string' &&
        !captured.entry.turns.some((t) => matchesTurnRef(t, parsedQuery.turnId))
      ) {
        const freshGen = await store.getGenerationState(identityKey);
        captured = await executeGuardedCapture({
          mode: 'full',
          identity,
          identityKey,
          location,
          source,
          key: rawRequest.key || null,
          tabId: rawRequest.tabId || null,
          startGenState: freshGen
        });
      }

      if (captured.kind === 'snapshot') {
        return await queryFromLoadedSnapshot({
          identity,
          ref: captured.ref,
          snapshot: captured.snapshot,
          query: parsedQuery,
          source: captured.source
        });
      }
      if (needsComplete) {
        throw serviceError('transcript_capture_incomplete');
      }
      return await queryFromTailEntry({
        identity,
        entry: captured.entry,
        query: parsedQuery,
        source: captured.source
      });
    } finally {
      releaseInteractive();
    }
  }

  return Object.freeze({
    query,
    tailCache,
    beginInteractiveWork,
    hasActiveInteractiveWork,
    waitForInteractiveYield,
    onMutationStart: async (identityOrSourceId, opts = {}) => {
      const state = await store.recordMutationStart(identityOrSourceId, opts);
      tailCache.evict(state.identityKey);
      return state;
    },
    onMutationResolved: async (identityOrSourceId, nextState = 'idle') => {
      const state = await store.resolveMutationState(identityOrSourceId, nextState);
      notifyMutationWaiters(state.identityKey);
      return state;
    },
    onSourceForgotten: (revokedLifetimeId, identityKey = null) => {
      if (revokedLifetimeId) tailCache.invalidateLifetime(revokedLifetimeId);
      if (identityKey) {
        tailCache.evict(identityKey);
        notifyMutationWaiters(identityKey);
      }
    }
  });
}
