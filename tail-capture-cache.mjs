import crypto from 'node:crypto';
import { formatConversationIdentity } from './conversation-identity.mjs';
import { DEFAULT_SNAPSHOT_CACHE_MAX_BYTES } from './library-blob-store.mjs';
import { sameConversationDocumentUrl } from './provider-location.mjs';
import { assertNoForbiddenSecrets } from './privacy-projection.mjs';

// A partial tail has only window-relative ordinals. An untracked complete
// capture keeps its exact snapshot in memory so a cursor can resume without
// recapturing the page or adding the conversation to the library.
export function createTailCaptureCache({
  maxEntries = 64,
  maxSnapshotBytes = DEFAULT_SNAPSHOT_CACHE_MAX_BYTES,
  ttlMs = 10 * 60_000,
  clock = () => Date.now()
} = {}) {
  const entries = new Map();
  const revokedLifetimes = new Set();
  let expiryTimer = null;

  function keyFor(identity) {
    return typeof identity === 'string' ? identity : formatConversationIdentity(identity);
  }

  function pruneExpired() {
    const now = clock();
    for (const [key, entry] of entries.entries()) {
      if (entry.expiresAt <= now) entries.delete(key);
    }
  }

  function scheduleExpiry() {
    if (expiryTimer || !entries.size) return;
    const delay = entries.values().next().value.expiresAt - clock();
    expiryTimer = setTimeout(() => {
      expiryTimer = null;
      pruneExpired();
      scheduleExpiry();
    }, Math.max(1, delay));
    expiryTimer.unref?.();
  }

  function evictOldestIfFull() {
    let bytes = 0;
    for (const entry of entries.values()) bytes += entry.snapshotBytes;
    for (const [key, entry] of entries) {
      if (entries.size <= maxEntries && bytes <= maxSnapshotBytes) break;
      if (entries.size > maxEntries || entry.snapshot) {
        entries.delete(key);
        bytes -= entry.snapshotBytes;
      }
    }
  }

  function invalidateLifetime(sourceLifetimeId) {
    if (typeof sourceLifetimeId !== 'string' || !sourceLifetimeId) return;
    revokedLifetimes.add(sourceLifetimeId);
    for (const [key, entry] of entries.entries()) {
      if (entry.sourceLifetimeId === sourceLifetimeId) entries.delete(key);
    }
  }

  function evict(identity) {
    const key = keyFor(identity);
    return entries.delete(key);
  }

  function set({
    identity,
    sourceLifetimeId = null,
    startGeneration = 0,
    currentGeneration = 0,
    mutationState = 'idle',
    expectedDocumentUrl = null,
    actualDocumentUrl = null,
    snapshot = null,
    windowId = null,
    turns = [],
    hasEarlier = true,
    hasLater = false,
    filesStateByTurn = {},
    captureSource = 'dom',
    capturedAt = new Date(clock()).toISOString()
  } = {}) {
    pruneExpired();
    const identityKey = keyFor(identity);
    if (sourceLifetimeId && revokedLifetimes.has(sourceLifetimeId)) {
      return { stored: false, reason: 'source_forgotten' };
    }
    if (mutationState !== 'idle') {
      return { stored: false, reason: 'mutation_pending' };
    }
    if (
      !Number.isSafeInteger(startGeneration) ||
      !Number.isSafeInteger(currentGeneration) ||
      startGeneration < currentGeneration
    ) {
      return { stored: false, reason: 'stale_generation' };
    }
    if (expectedDocumentUrl && actualDocumentUrl && !sameConversationDocumentUrl(expectedDocumentUrl, actualDocumentUrl)) {
      return { stored: false, reason: 'navigation_changed' };
    }
    if (snapshot && keyFor(snapshot.identity) !== identityKey) {
      return { stored: false, reason: 'identity_mismatch' };
    }
    if (!snapshot && (!Array.isArray(turns) || turns.length === 0)) {
      return { stored: false, reason: 'empty_window' };
    }
    assertNoForbiddenSecrets(snapshot || turns, { field: 'capture' });
    const snapshotBytes = snapshot ? Buffer.byteLength(JSON.stringify(snapshot)) : 0;
    if (snapshotBytes > maxSnapshotBytes) return { stored: false, reason: 'snapshot_too_large' };
    const content = snapshot ? { snapshot } : {
      windowId: windowId || `win_${crypto.randomBytes(8).toString('hex')}`,
      turns: Object.freeze(turns.map((turn, idx) => Object.freeze({ ...turn, ordinal: null, windowOrdinal: idx }))),
      hasEarlier: Boolean(hasEarlier),
      hasLater: Boolean(hasLater),
      filesStateByTurn: Object.freeze({ ...(filesStateByTurn || {}) }),
      captureSource,
      capturedAt
    };
    const entry = Object.freeze({
      ...content,
      snapshotBytes,
      identityKey,
      sourceLifetimeId,
      captureGeneration: startGeneration,
      documentUrl: actualDocumentUrl || expectedDocumentUrl || null,
      expiresAt: clock() + ttlMs
    });
    // Re-insert to keep Map ordered by recency.
    entries.delete(identityKey);
    entries.set(identityKey, entry);
    evictOldestIfFull();
    scheduleExpiry();
    return { stored: true, entry };
  }

  function get(identity, {
    currentGeneration = null,
    sourceLifetimeId = null,
    mutationState = 'idle'
  } = {}) {
    pruneExpired();
    if (mutationState !== 'idle') return null;
    const identityKey = keyFor(identity);
    const entry = entries.get(identityKey);
    if (!entry) return null;
    if (entry.sourceLifetimeId && revokedLifetimes.has(entry.sourceLifetimeId)) {
      entries.delete(identityKey);
      return null;
    }
    if (sourceLifetimeId !== null && entry.sourceLifetimeId !== sourceLifetimeId) {
      return null;
    }
    if (currentGeneration !== null && entry.captureGeneration < currentGeneration) {
      entries.delete(identityKey);
      return null;
    }
    return entry;
  }

  return Object.freeze({
    set,
    get,
    evict,
    invalidateLifetime,
    size: () => { pruneExpired(); return entries.size; },
    clear: () => {
      entries.clear();
      clearTimeout(expiryTimer);
      expiryTimer = null;
    }
  });
}
