import crypto from 'node:crypto';
import path from 'node:path';

import {
  LIBRARY_LOCAL_ID_PATTERN,
  assertIdentityMatchesLocation,
  canonicalIdentityKey,
  formatConversationIdentity,
  parseConversationIdentity,
  sameConversationIdentity
} from './conversation-identity.mjs';
import { parseStrictOwnedLocation, sameConversationDocumentUrl } from './provider-location.mjs';
import { parseSnapshotRef } from './library-blob-store.mjs';
import { privateFileSystem } from './private-filesystem.mjs';
import { TRANSCRIPT_CAPTURE_REASONS, deriveWindowComplete } from './transcript-contract.mjs';
import {
  parseTranscriptSourceKey,
  parseTranscriptSourceLabel,
  parseTranscriptSourceTags
} from './transcript-source-contract.mjs';

export const TRANSCRIPT_STORE_SCHEMA_VERSION = 1;
const GENERATIONS_SCHEMA_VERSION = 1;
const MUTATION_STATES = Object.freeze(['idle', 'pending_send', 'submission_uncertain']);
const MAX_STATE_BYTES = 16 * 1024 * 1024;
// Public source summaries expose only the latest attempt. Retaining 64 terminal
// attempts per source leaves a useful local diagnostic window while preventing
// repeated manual/post-query syncs from growing the single state file forever.
// A persisted base snapshot carries the complete-history invariant across the
// compacted prefix; open attempts are never removed.
const MAX_RETAINED_TERMINAL_ATTEMPTS = 64;
const MAX_SNAPSHOT_REF = Object.freeze({
  kind: 'snapshot',
  algorithm: 'sha256',
  hash: 'f'.repeat(64),
  contentHash: 'f'.repeat(64),
  byteLength: Number.MAX_SAFE_INTEGER
});
export const TRANSCRIPT_SYNC_FAILURE_REASONS = Object.freeze([
  'login',
  'challenge',
  'tab_closed',
  'navigation_failed',
  'provider_transport',
  'compatibility_drift',
  'capture_failed',
  'snapshot_write_failed'
]);

const STATE_KEYS = Object.freeze(['schemaVersion', 'revision', 'sources', 'attempts', 'deletedSources']);
const LEGACY_SOURCE_KEYS = Object.freeze([
  'schemaVersion', 'id', 'identity', 'label', 'tags', 'key', 'target', 'enabled',
  'latestLiveSnapshot', 'lastAttemptId', 'createdAt', 'updatedAt'
]);
const SOURCE_KEYS = Object.freeze([...LEGACY_SOURCE_KEYS, 'historyBaseSnapshot']);
const ATTEMPT_KEYS = Object.freeze([
  'schemaVersion', 'id', 'sourceId', 'trigger', 'startedAt', 'finishedAt', 'outcome'
]);
const TOMBSTONE_KEYS = Object.freeze([
  'schemaVersion', 'id', 'source', 'attempts', 'forgottenAt', 'recoveryLocation'
]);

function storeError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function clone(value) {
  return globalThis.structuredClone ? structuredClone(value) : JSON.parse(JSON.stringify(value));
}

function isRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(value, keys) {
  if (!isRecord(value)) return false;
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function requireExact(value, keys) {
  if (!exactKeys(value, keys)) throw storeError('transcript_store_corrupt_state');
}

function parseSafeId(value) {
  if (typeof value !== 'string' || !LIBRARY_LOCAL_ID_PATTERN.test(value)) {
    throw storeError('transcript_store_corrupt_state');
  }
  return value;
}

function parseIsoDateTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) {
    throw storeError('transcript_store_corrupt_state');
  }
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== value) {
    throw storeError('transcript_store_corrupt_state');
  }
  return value;
}

function parseOwnedLocation(value) {
  const canonical = parseStrictOwnedLocation(value);
  if (!canonical) throw storeError('transcript_source_invalid');
  return canonical;
}

function parseTarget(value) {
  if (!exactKeys(value, ['kind', 'location']) || value.kind !== 'owned-conversation') {
    throw storeError('transcript_source_invalid');
  }
  return { kind: 'owned-conversation', location: parseOwnedLocation(value.location) };
}

function parseOutcome(value) {
  if (!isRecord(value) || !['complete', 'partial', 'failed', 'interrupted'].includes(value.kind)) {
    throw storeError('transcript_store_corrupt_state');
  }
  if (value.kind === 'complete') {
    requireExact(value, ['kind', 'snapshot', 'changed']);
    if (typeof value.changed !== 'boolean') throw storeError('transcript_store_corrupt_state');
    return { kind: 'complete', snapshot: parseSnapshotRef(value.snapshot), changed: value.changed };
  }
  if (value.kind === 'partial') {
    requireExact(value, ['kind', 'reason']);
    if (!TRANSCRIPT_CAPTURE_REASONS.includes(value.reason)) throw storeError('transcript_store_corrupt_state');
    return { kind: 'partial', reason: value.reason };
  }
  if (value.kind === 'failed') {
    requireExact(value, ['kind', 'reason']);
    if (!TRANSCRIPT_SYNC_FAILURE_REASONS.includes(value.reason)) throw storeError('transcript_store_corrupt_state');
    return { kind: 'failed', reason: value.reason };
  }
  requireExact(value, ['kind']);
  return { kind: 'interrupted' };
}

function parseAttempt(value) {
  requireExact(value, ATTEMPT_KEYS);
  if (value.schemaVersion !== TRANSCRIPT_STORE_SCHEMA_VERSION) throw storeError('transcript_store_schema_unsupported');
  const outcome = value.outcome === null ? null : parseOutcome(value.outcome);
  const finishedAt = value.finishedAt === null ? null : parseIsoDateTime(value.finishedAt);
  if ((outcome === null) !== (finishedAt === null)) throw storeError('transcript_store_corrupt_state');
  if (!['manual', 'post-query'].includes(value.trigger)) throw storeError('transcript_store_corrupt_state');
  return {
    schemaVersion: TRANSCRIPT_STORE_SCHEMA_VERSION,
    id: parseSafeId(value.id),
    sourceId: parseSafeId(value.sourceId),
    trigger: value.trigger,
    startedAt: parseIsoDateTime(value.startedAt),
    finishedAt,
    outcome
  };
}

function parseSource(value, { persisted = true } = {}) {
  const expectedKeys = value?.historyBaseSnapshot === undefined ? LEGACY_SOURCE_KEYS : SOURCE_KEYS;
  if (!isRecord(value) || !exactKeys(value, expectedKeys)) {
    throw storeError(persisted ? 'transcript_store_corrupt_state' : 'transcript_source_invalid');
  }
  if (value.schemaVersion !== TRANSCRIPT_STORE_SCHEMA_VERSION) throw storeError('transcript_store_schema_unsupported');
  let identity;
  let target;
  let tags;
  let historyBaseSnapshot;
  try {
    identity = parseConversationIdentity(value.identity);
    target = parseTarget(value.target);
    tags = parseTranscriptSourceTags(value.tags);
    historyBaseSnapshot = value.historyBaseSnapshot === undefined || value.historyBaseSnapshot === null
      ? null
      : parseSnapshotRef(value.historyBaseSnapshot);
  } catch (error) {
    if (persisted && error?.code !== 'transcript_store_schema_unsupported') {
      throw storeError('transcript_store_corrupt_state');
    }
    throw error;
  }
  try {
    assertIdentityMatchesLocation(identity, target.location);
  } catch {
    throw storeError(persisted ? 'transcript_store_corrupt_state' : 'transcript_source_identity_mismatch');
  }
  if (typeof value.enabled !== 'boolean') throw storeError(persisted ? 'transcript_store_corrupt_state' : 'transcript_source_invalid');
  return {
    schemaVersion: TRANSCRIPT_STORE_SCHEMA_VERSION,
    id: parseSafeId(value.id),
    identity,
    label: parseTranscriptSourceLabel(value.label),
    tags,
    key: parseTranscriptSourceKey(value.key),
    target,
    enabled: value.enabled,
    historyBaseSnapshot,
    latestLiveSnapshot: value.latestLiveSnapshot === null ? null : parseSnapshotRef(value.latestLiveSnapshot),
    lastAttemptId: value.lastAttemptId === null ? null : parseSafeId(value.lastAttemptId),
    createdAt: parseIsoDateTime(value.createdAt),
    updatedAt: parseIsoDateTime(value.updatedAt)
  };
}

function parseTombstone(value) {
  requireExact(value, TOMBSTONE_KEYS);
  if (value.schemaVersion !== TRANSCRIPT_STORE_SCHEMA_VERSION) throw storeError('transcript_store_schema_unsupported');
  if (!Array.isArray(value.attempts)) throw storeError('transcript_store_corrupt_state');
  const source = parseSource(value.source);
  const attempts = Array.from(value.attempts, (attempt) => parseAttempt(attempt));
  if (
    new Set(attempts.map(({ id }) => id)).size !== attempts.length ||
    attempts.some(({ sourceId, outcome }) => sourceId !== source.id || outcome === null)
  ) {
    throw storeError('transcript_store_corrupt_state');
  }
  validateSourceHistory(source, attempts);
  const id = parseSafeId(value.id);
  if (value.recoveryLocation !== `local-trash/${id}`) throw storeError('transcript_store_corrupt_state');
  return {
    schemaVersion: TRANSCRIPT_STORE_SCHEMA_VERSION,
    id,
    source,
    attempts,
    forgottenAt: parseIsoDateTime(value.forgottenAt),
    recoveryLocation: value.recoveryLocation
  };
}

function sameSnapshotRef(left, right) {
  if (left === null || right === null) return left === right;
  return left.kind === right.kind &&
    left.algorithm === right.algorithm &&
    left.hash === right.hash &&
    left.contentHash === right.contentHash &&
    left.byteLength === right.byteLength;
}

function validateSourceHistory(source, attempts) {
  const expectedLastAttemptId = attempts.at(-1)?.id || null;
  if (source.lastAttemptId !== expectedLastAttemptId) {
    throw storeError('transcript_store_corrupt_state');
  }
  if (attempts.some((attempt, index) => attempt.outcome === null && index !== attempts.length - 1)) {
    throw storeError('transcript_store_corrupt_state');
  }
  let latest = source.historyBaseSnapshot;
  for (const attempt of attempts) {
    if (attempt.outcome?.kind !== 'complete') continue;
    const expectedChanged = latest === null || latest.contentHash !== attempt.outcome.snapshot.contentHash;
    if (attempt.outcome.changed !== expectedChanged) throw storeError('transcript_store_corrupt_state');
    latest = attempt.outcome.snapshot;
  }
  if (!sameSnapshotRef(source.latestLiveSnapshot, latest)) {
    throw storeError('transcript_store_corrupt_state');
  }
}

function compactSourceAttemptHistory(source, attempts, maxTerminalAttempts) {
  const terminalCount = attempts.reduce((count, attempt) => count + (attempt.outcome === null ? 0 : 1), 0);
  let terminalsToDrop = Math.max(0, terminalCount - maxTerminalAttempts);
  if (terminalsToDrop === 0) return { source, attempts };
  let historyBaseSnapshot = source.historyBaseSnapshot;
  const retained = [];
  for (const attempt of attempts) {
    if (attempt.outcome !== null && terminalsToDrop > 0) {
      terminalsToDrop -= 1;
      if (attempt.outcome.kind === 'complete') historyBaseSnapshot = attempt.outcome.snapshot;
      continue;
    }
    retained.push(attempt);
  }
  return {
    source: { ...source, historyBaseSnapshot },
    attempts: retained
  };
}

function compactTerminalAttemptHistories(state, maxTerminalAttempts) {
  const attemptsBySourceId = new Map(state.sources.map(({ id }) => [id, []]));
  for (const attempt of state.attempts) attemptsBySourceId.get(attempt.sourceId).push(attempt);
  const retainedAttemptIds = new Set();
  const sources = state.sources.map((source) => {
    const compacted = compactSourceAttemptHistory(
      source,
      attemptsBySourceId.get(source.id),
      maxTerminalAttempts
    );
    for (const attempt of compacted.attempts) retainedAttemptIds.add(attempt.id);
    return compacted.source;
  });
  const attempts = state.attempts.filter(({ id }) => retainedAttemptIds.has(id));
  const deletedSources = state.deletedSources.map((tombstone) => {
    const compacted = compactSourceAttemptHistory(
      tombstone.source,
      tombstone.attempts,
      maxTerminalAttempts
    );
    return { ...tombstone, source: compacted.source, attempts: compacted.attempts };
  });
  return { ...state, sources, attempts, deletedSources };
}

function parseState(value) {
  requireExact(value, STATE_KEYS);
  if (value.schemaVersion !== TRANSCRIPT_STORE_SCHEMA_VERSION) throw storeError('transcript_store_schema_unsupported');
  if (!Number.isSafeInteger(value.revision) || value.revision < 0) throw storeError('transcript_store_corrupt_state');
  if (!Array.isArray(value.sources) || !Array.isArray(value.attempts) || !Array.isArray(value.deletedSources)) {
    throw storeError('transcript_store_corrupt_state');
  }
  const sources = Array.from(value.sources, (source) => parseSource(source));
  const attempts = Array.from(value.attempts, (attempt) => parseAttempt(attempt));
  const deletedSources = Array.from(value.deletedSources, (tombstone) => parseTombstone(tombstone));
  const deletedSourceIds = deletedSources.map(({ source }) => source.id);
  const deletedAttemptIds = deletedSources.flatMap(({ attempts: tombstoneAttempts }) =>
    tombstoneAttempts.map(({ id }) => id));
  if (
    new Set(sources.map(({ id }) => id)).size !== sources.length ||
    new Set(sources.map(({ identity }) => formatConversationIdentity(identity))).size !== sources.length ||
    new Set(sources.map(({ key }) => key)).size !== sources.length ||
    new Set(attempts.map(({ id }) => id)).size !== attempts.length ||
    new Set(deletedSources.map(({ id }) => id)).size !== deletedSources.length ||
    new Set([...sources.map(({ id }) => id), ...deletedSourceIds]).size !== sources.length + deletedSourceIds.length ||
    new Set([...attempts.map(({ id }) => id), ...deletedAttemptIds]).size !== attempts.length + deletedAttemptIds.length
  ) {
    throw storeError('transcript_store_corrupt_state');
  }
  const sourceById = new Map(sources.map((source) => [source.id, source]));
  const attemptsBySourceId = new Map(sources.map(({ id }) => [id, []]));
  const openBySource = new Set();
  for (const attempt of attempts) {
    if (!sourceById.has(attempt.sourceId)) throw storeError('transcript_store_corrupt_state');
    attemptsBySourceId.get(attempt.sourceId).push(attempt);
    if (attempt.outcome === null) {
      if (openBySource.has(attempt.sourceId)) throw storeError('transcript_store_corrupt_state');
      openBySource.add(attempt.sourceId);
    }
  }
  for (const source of sources) {
    validateSourceHistory(source, attemptsBySourceId.get(source.id));
  }
  return {
    schemaVersion: TRANSCRIPT_STORE_SCHEMA_VERSION,
    revision: value.revision,
    sources,
    attempts,
    deletedSources
  };
}

function emptyState() {
  return {
    schemaVersion: TRANSCRIPT_STORE_SCHEMA_VERSION,
    revision: 0,
    sources: [],
    attempts: [],
    deletedSources: []
  };
}

function terminalAttemptProjection(state) {
  const sourceById = new Map(state.sources.map((source) => [source.id, source]));
  const terminalBySourceId = new Map();
  let openCount = 0;
  const attempts = state.attempts.map((attempt) => {
    if (attempt.outcome !== null) return attempt;
    openCount += 1;
    const source = sourceById.get(attempt.sourceId);
    const snapshot = {
      ...MAX_SNAPSHOT_REF,
      contentHash: source.latestLiveSnapshot?.contentHash || MAX_SNAPSHOT_REF.contentHash
    };
    terminalBySourceId.set(source.id, { attempt, snapshot });
    return {
      ...attempt,
      finishedAt: attempt.startedAt,
      outcome: {
        kind: 'complete',
        snapshot,
        changed: source.latestLiveSnapshot === null
      }
    };
  });
  if (state.revision > Number.MAX_SAFE_INTEGER - openCount) {
    throw storeError('transcript_store_size_limit');
  }
  const sources = state.sources.map((source) => {
    const terminal = terminalBySourceId.get(source.id);
    return terminal
      ? {
          ...source,
          latestLiveSnapshot: terminal.snapshot,
          updatedAt: terminal.attempt.startedAt
        }
      : source;
  });
  return { ...state, revision: state.revision + openCount, sources, attempts };
}

function encodeState(state) {
  return Buffer.from(`${JSON.stringify(state, null, 2)}\n`);
}

function parseRegisterInput(value, randomId, now) {
  if (!exactKeys(value, ['identity', 'label', 'tags', 'key', 'target'])) throw storeError('transcript_source_invalid');
  const identity = parseConversationIdentity(value.identity);
  const target = parseTarget(value.target);
  try {
    assertIdentityMatchesLocation(identity, target.location);
  } catch {
    throw storeError('transcript_source_identity_mismatch');
  }
  return parseSource({
    schemaVersion: TRANSCRIPT_STORE_SCHEMA_VERSION,
    id: `source-${randomId()}`,
    identity,
    label: parseTranscriptSourceLabel(value.label),
    tags: parseTranscriptSourceTags(value.tags),
    key: parseTranscriptSourceKey(value.key),
    target,
    enabled: true,
    historyBaseSnapshot: null,
    latestLiveSnapshot: null,
    lastAttemptId: null,
    createdAt: now,
    updatedAt: now
  }, { persisted: false });
}

function publicAttempt(attempt) {
  return attempt ? clone(attempt) : null;
}

function sourceState(source, lastAttempt) {
  if (!source.enabled) return 'disabled';
  if (lastAttempt?.outcome === null) return 'syncing';
  if (!lastAttempt) return 'tracked';
  return lastAttempt.outcome.kind;
}

function publicSource(source, attempts) {
  const lastAttempt = source.lastAttemptId ? attempts.get(source.lastAttemptId) || null : null;
  return {
    schemaVersion: source.schemaVersion,
    id: source.id,
    identity: clone(source.identity),
    label: source.label,
    tags: [...source.tags],
    key: source.key,
    target: clone(source.target),
    enabled: source.enabled,
    state: sourceState(source, lastAttempt),
    latestLiveSnapshot: source.latestLiveSnapshot ? clone(source.latestLiveSnapshot) : null,
    lastAttempt: publicAttempt(lastAttempt),
    createdAt: source.createdAt,
    updatedAt: source.updatedAt
  };
}

function resultFor(source, attempt, attempts) {
  return {
    source: publicSource(source, attempts),
    attempt: publicAttempt(attempt),
    status: attempt.outcome.kind,
    outcome: clone(attempt.outcome)
  };
}

export function createTranscriptStore({
  stateDir,
  blobs,
  fileSystem = privateFileSystem,
  clock = () => new Date().toISOString(),
  randomId = crypto.randomUUID,
  maxStateBytes = MAX_STATE_BYTES,
  maxTerminalAttemptsPerSource = MAX_RETAINED_TERMINAL_ATTEMPTS
} = {}) {
  if (typeof stateDir !== 'string' || !path.isAbsolute(stateDir)) throw storeError('transcript_store_state_dir_required');
  if (!blobs || typeof blobs.getSnapshot !== 'function') throw storeError('transcript_store_blobs_required');
  if (!Number.isSafeInteger(maxStateBytes) || maxStateBytes < 1 || maxStateBytes > MAX_STATE_BYTES) {
    throw storeError('transcript_store_size_limit_invalid');
  }
  if (
    !Number.isSafeInteger(maxTerminalAttemptsPerSource) || maxTerminalAttemptsPerSource < 1 ||
    maxTerminalAttemptsPerSource > MAX_RETAINED_TERMINAL_ATTEMPTS
  ) {
    throw storeError('transcript_store_attempt_retention_invalid');
  }
  const root = path.join(stateDir, 'transcript-library', 'live');
  const filePath = path.join(root, 'state.json');
  const generationsPath = path.join(root, 'generations.json');
  let durableState = emptyState();
  let generationState = { schemaVersion: GENERATIONS_SCHEMA_VERSION, byIdentity: {}, revokedLifetimes: [] };
  let loadPromise = null;
  let reloadPromise = null;
  let queue = Promise.resolve();
  let writeUncertain = false;

  function emptyGenerations() {
    return { schemaVersion: GENERATIONS_SCHEMA_VERSION, byIdentity: {}, revokedLifetimes: [] };
  }

  function newLifetimeId() {
    return `life-${randomId()}`;
  }

  function resolveIdentityKey(identityOrKey) {
    if (typeof identityOrKey === 'string') {
      const source = durableState.sources.find((s) => s.id === identityOrKey);
      if (source) return canonicalIdentityKey(source.identity);
      if (identityOrKey.includes('/')) return identityOrKey;
      throw storeError('transcript_source_not_found');
    }
    return canonicalIdentityKey(parseConversationIdentity(identityOrKey));
  }

  function ensureGenEntry(identityKey, { sourceId = null, latestLiveSnapshot = null, updatedAt = null } = {}) {
    let entry = generationState.byIdentity[identityKey];
    if (!entry) {
      entry = {
        sourceId,
        sourceLifetimeId: newLifetimeId(),
        mutationGeneration: 0,
        freshnessGeneration: latestLiveSnapshot ? 0 : null,
        lastFreshAt: latestLiveSnapshot ? updatedAt : null,
        mutationState: 'idle',
        expectedDocumentUrl: null
      };
      generationState.byIdentity[identityKey] = entry;
      return entry;
    }
    if (sourceId !== null && entry.sourceId !== sourceId) {
      const hadPreviousSource = entry.sourceId !== null;
      // Only a re-tracked source replacing a prior tracked source receives a
      // fresh lifetime id; an untracked ad-hoc entry being registered for the
      // first time preserves its lifetime so an in-flight capture can commit.
      if (hadPreviousSource && entry.sourceLifetimeId && !generationState.revokedLifetimes.includes(entry.sourceLifetimeId)) {
        generationState.revokedLifetimes.push(entry.sourceLifetimeId);
      }
      entry.sourceId = sourceId;
      if (hadPreviousSource) {
        entry.sourceLifetimeId = newLifetimeId();
      }
      if (latestLiveSnapshot && entry.freshnessGeneration === null) {
        entry.freshnessGeneration = entry.mutationGeneration;
        entry.lastFreshAt = updatedAt;
      }
    }
    return entry;
  }

  function parseGenerationsPayload(raw) {
    if (!isRecord(raw) || raw.schemaVersion !== GENERATIONS_SCHEMA_VERSION || !isRecord(raw.byIdentity)) {
      return emptyGenerations();
    }
    const byIdentity = {};
    for (const [identityKey, item] of Object.entries(raw.byIdentity)) {
      if (!isRecord(item)) continue;
      const mutationGeneration = Number.isSafeInteger(item.mutationGeneration) && item.mutationGeneration >= 0
        ? item.mutationGeneration
        : 0;
      const rawMutationState = MUTATION_STATES.includes(item.mutationState) ? item.mutationState : 'idle';
      // Any send still marked pending across a process restart becomes
      // submission_uncertain so pre-restart snapshots are never served as fresh.
      const mutationState = rawMutationState === 'pending_send' ? 'submission_uncertain' : rawMutationState;
      byIdentity[identityKey] = {
        sourceId: typeof item.sourceId === 'string' ? item.sourceId : null,
        sourceLifetimeId: typeof item.sourceLifetimeId === 'string' && item.sourceLifetimeId.trim()
          ? item.sourceLifetimeId
          : newLifetimeId(),
        mutationGeneration,
        freshnessGeneration: Number.isSafeInteger(item.freshnessGeneration) && item.freshnessGeneration >= 0
          ? item.freshnessGeneration
          : null,
        lastFreshAt: typeof item.lastFreshAt === 'string' ? item.lastFreshAt : null,
        mutationState,
        expectedDocumentUrl: typeof item.expectedDocumentUrl === 'string' ? item.expectedDocumentUrl : null
      };
    }
    const revokedLifetimes = Array.isArray(raw.revokedLifetimes)
      ? [...new Set(raw.revokedLifetimes.filter((v) => typeof v === 'string' && v.trim()))].slice(-1024)
      : [];
    return { schemaVersion: GENERATIONS_SCHEMA_VERSION, byIdentity, revokedLifetimes };
  }

  function reconcileGenerationsWithState(loadedGen, state) {
    const activeSourceIds = new Map(state.sources.map((s) => [canonicalIdentityKey(s.identity), s]));
    for (const [identityKey, entry] of Object.entries(loadedGen.byIdentity)) {
      const liveSource = activeSourceIds.get(identityKey);
      if (!liveSource) {
        if (entry.sourceId !== null) {
          if (entry.sourceLifetimeId && !loadedGen.revokedLifetimes.includes(entry.sourceLifetimeId)) {
            loadedGen.revokedLifetimes.push(entry.sourceLifetimeId);
          }
          entry.sourceId = null;
          entry.sourceLifetimeId = newLifetimeId();
        }
      } else if (entry.sourceId !== liveSource.id) {
        if (entry.sourceId !== null && entry.sourceLifetimeId && !loadedGen.revokedLifetimes.includes(entry.sourceLifetimeId)) {
          loadedGen.revokedLifetimes.push(entry.sourceLifetimeId);
        }
        entry.sourceId = liveSource.id;
        entry.sourceLifetimeId = newLifetimeId();
      }
    }
    for (const source of state.sources) {
      const key = canonicalIdentityKey(source.identity);
      if (!loadedGen.byIdentity[key]) {
        loadedGen.byIdentity[key] = {
          sourceId: source.id,
          sourceLifetimeId: newLifetimeId(),
          mutationGeneration: 0,
          freshnessGeneration: source.latestLiveSnapshot ? 0 : null,
          lastFreshAt: source.latestLiveSnapshot ? source.updatedAt : null,
          mutationState: 'idle',
          expectedDocumentUrl: null
        };
      }
    }
    if (loadedGen.revokedLifetimes.length > 1024) {
      loadedGen.revokedLifetimes = loadedGen.revokedLifetimes.slice(-1024);
    }
    return loadedGen;
  }

  async function loadGenerations(state) {
    let kind = 'missing';
    try {
      kind = await fileSystem.pathKind(generationsPath, { boundaryPath: stateDir });
    } catch {
      kind = 'missing';
    }
    if (kind !== 'file') {
      generationState = reconcileGenerationsWithState(emptyGenerations(), state);
      return;
    }
    try {
      const bytes = await fileSystem.readPrivateFile(generationsPath, {
        maxBytes: maxStateBytes,
        boundaryPath: stateDir
      });
      const raw = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
      generationState = reconcileGenerationsWithState(parseGenerationsPayload(raw), state);
    } catch {
      generationState = reconcileGenerationsWithState(emptyGenerations(), state);
    }
  }

  async function persistGenerations() {
    const bytes = Buffer.from(`${JSON.stringify(generationState, null, 2)}\n`);
    await fileSystem.replaceFile(generationsPath, bytes, { boundaryPath: stateDir });
  }

  function publicGenerationState(identityKey, entry) {
    return Object.freeze({
      identityKey,
      sourceId: entry.sourceId,
      sourceLifetimeId: entry.sourceLifetimeId,
      mutationGeneration: entry.mutationGeneration,
      freshnessGeneration: entry.freshnessGeneration,
      lastFreshAt: entry.lastFreshAt,
      mutationState: entry.mutationState,
      expectedDocumentUrl: entry.expectedDocumentUrl
    });
  }

  function validateCommitGuard(guard, entry) {
    if (!guard) return;
    if (guard.completeness !== undefined && !deriveWindowComplete(guard.completeness)) {
      throw storeError('transcript_commit_incomplete_capture');
    }
    if (guard.expectedDocumentUrl && guard.actualDocumentUrl && !sameConversationDocumentUrl(guard.expectedDocumentUrl, guard.actualDocumentUrl)) {
      throw storeError('conversation_navigation_changed');
    }
    if (guard.sourceLifetimeId !== undefined && guard.sourceLifetimeId !== null) {
      if (
        generationState.revokedLifetimes.includes(guard.sourceLifetimeId) ||
        entry.sourceLifetimeId !== guard.sourceLifetimeId
      ) {
        throw storeError('transcript_source_forgotten');
      }
    }
    if (entry.mutationState === 'pending_send') {
      throw storeError('transcript_mutation_pending');
    }
    if (guard.startGeneration !== undefined && guard.startGeneration !== null) {
      if (!Number.isSafeInteger(guard.startGeneration) || guard.startGeneration < entry.mutationGeneration) {
        throw storeError('transcript_commit_stale_generation');
      }
    }
  }

  function nowIso() {
    try {
      return parseIsoDateTime(clock());
    } catch {
      throw storeError('transcript_store_clock_invalid');
    }
  }

  async function loadOnce() {
    try {
      await fileSystem.ensurePrivateDirectory(root, { boundaryPath: stateDir });
    } catch (error) {
      if (typeof error?.code === 'string' && error.code.startsWith('private_')) {
        throw storeError('transcript_store_corrupt_state');
      }
      throw storeError('transcript_store_io');
    }
    let kind;
    try {
      kind = await fileSystem.pathKind(filePath, { boundaryPath: stateDir });
    } catch (error) {
      throw storeError('transcript_store_io');
    }
    if (kind === 'missing') {
      durableState = emptyState();
      await loadGenerations(durableState);
      return clone(durableState);
    }
    if (kind !== 'file') throw storeError('transcript_store_corrupt_state');
    let bytes;
    try {
      bytes = await fileSystem.readPrivateFile(filePath, {
        maxBytes: maxStateBytes,
        boundaryPath: stateDir
      });
    } catch (error) {
      if (typeof error?.code === 'string' && error.code.startsWith('private_')) {
        throw storeError('transcript_store_corrupt_state');
      }
      throw storeError('transcript_store_io');
    }
    let raw;
    try {
      raw = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
    } catch {
      throw storeError('transcript_store_corrupt_state');
    }
    try {
      durableState = parseState(raw);
    } catch (error) {
      if (error?.code === 'transcript_store_schema_unsupported') throw error;
      throw storeError('transcript_store_corrupt_state');
    }
    await loadGenerations(durableState);
    return clone(durableState);
  }

  async function reloadAfterUncertainWrite() {
    if (reloadPromise === null) {
      loadPromise = null;
      const reloading = (async () => {
        try {
          await fileSystem.settleReplacement(filePath, { boundaryPath: stateDir });
          const reloaded = await loadOnce();
          writeUncertain = false;
          loadPromise = Promise.resolve(reloaded);
          return reloaded;
        } catch {
          loadPromise = null;
          throw storeError('transcript_store_reload_required');
        }
      })();
      const shared = reloading.finally(() => {
        if (reloadPromise === shared) reloadPromise = null;
      });
      reloadPromise = shared;
    }
    return await reloadPromise;
  }

  async function load() {
    if (writeUncertain || reloadPromise !== null) {
      await reloadAfterUncertainWrite();
    }
    if (!loadPromise) {
      let guarded;
      guarded = loadOnce().catch((error) => {
        if (error?.code === 'transcript_store_io' && loadPromise === guarded) loadPromise = null;
        throw error;
      });
      loadPromise = guarded;
    }
    const loaded = await loadPromise;
    return clone(loaded);
  }

  function enqueue(operation) {
    const next = queue.catch(() => {}).then(async () => {
      await load();
      if (writeUncertain) throw storeError('transcript_store_reload_required');
      return await operation();
    });
    queue = next.then(() => undefined, () => undefined);
    return next;
  }

  async function persist(candidate) {
    const validated = parseState({ ...candidate, revision: durableState.revision + 1 });
    const parsed = parseState(compactTerminalAttemptHistories(validated, maxTerminalAttemptsPerSource));
    const bytes = encodeState(parsed);
    if (bytes.length > maxStateBytes) throw storeError('transcript_store_size_limit');
    const terminalBytes = encodeState(compactTerminalAttemptHistories(
      terminalAttemptProjection(parsed),
      maxTerminalAttemptsPerSource
    ));
    if (terminalBytes.length > maxStateBytes) throw storeError('transcript_store_size_limit');
    try {
      await fileSystem.replaceFile(filePath, bytes, { boundaryPath: stateDir });
    } catch (error) {
      if (error?.code !== 'private_replace_not_applied') writeUncertain = true;
      throw storeError('transcript_store_io');
    }
    durableState = parsed;
    return parsed;
  }

  function maps(state = durableState) {
    return {
      sources: new Map(state.sources.map((source) => [source.id, source])),
      attempts: new Map(state.attempts.map((attempt) => [attempt.id, attempt]))
    };
  }

  async function register(input) {
    return await enqueue(async () => {
      const now = nowIso();
      const source = parseRegisterInput(input, randomId, now);
      if (durableState.sources.some(({ identity }) => sameConversationIdentity(identity, source.identity))) {
        throw storeError('transcript_source_exists');
      }
      if (durableState.sources.some(({ key }) => key === source.key)) throw storeError('transcript_source_key_exists');
      const persisted = await persist({ ...clone(durableState), sources: [...durableState.sources, source] });
      ensureGenEntry(canonicalIdentityKey(source.identity), {
        sourceId: source.id,
        latestLiveSnapshot: null,
        updatedAt: now
      });
      await persistGenerations();
      return publicSource(source, maps(persisted).attempts);
    });
  }

  async function list() {
    await load();
    const { attempts } = maps();
    return durableState.sources
      .slice()
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id))
      .map((source) => publicSource(source, attempts));
  }

  async function getSource(sourceId) {
    await load();
    const { sources, attempts } = maps();
    const source = sources.get(parseSafeId(sourceId));
    if (!source) throw storeError('transcript_source_not_found');
    return publicSource(source, attempts);
  }

  async function findSource(identity) {
    await load();
    const parsedIdentity = parseConversationIdentity(identity);
    const { attempts } = maps();
    const source = durableState.sources.find((candidate) => sameConversationIdentity(candidate.identity, parsedIdentity));
    return source ? publicSource(source, attempts) : null;
  }

  async function beginAttempt(sourceId, trigger = 'manual') {
    return await enqueue(async () => {
      const id = parseSafeId(sourceId);
      if (!['manual', 'post-query'].includes(trigger)) throw storeError('transcript_attempt_trigger_invalid');
      const sourceIndex = durableState.sources.findIndex((source) => source.id === id);
      if (sourceIndex < 0) throw storeError('transcript_source_not_found');
      const source = durableState.sources[sourceIndex];
      if (!source.enabled) throw storeError('transcript_source_disabled');
      if (durableState.attempts.some((attempt) => attempt.sourceId === id && attempt.outcome === null)) {
        throw storeError('transcript_sync_active');
      }
      const now = nowIso();
      const attempt = parseAttempt({
        schemaVersion: TRANSCRIPT_STORE_SCHEMA_VERSION,
        id: `attempt-${randomId()}`,
        sourceId: id,
        trigger,
        startedAt: now,
        finishedAt: null,
        outcome: null
      });
      const nextSource = { ...source, lastAttemptId: attempt.id, updatedAt: now };
      const sources = durableState.sources.slice();
      sources[sourceIndex] = nextSource;
      await persist({ ...clone(durableState), sources, attempts: [...durableState.attempts, attempt] });
      return publicAttempt(attempt);
    });
  }

  async function commitComplete(attemptId, snapshotValue, contentHash, guard = null) {
    if (guard?.completeness !== undefined && !deriveWindowComplete(guard.completeness)) {
      throw storeError('transcript_commit_incomplete_capture');
    }
    if (guard?.expectedDocumentUrl && guard?.actualDocumentUrl && !sameConversationDocumentUrl(guard.expectedDocumentUrl, guard.actualDocumentUrl)) {
      throw storeError('conversation_navigation_changed');
    }
    const snapshotRef = parseSnapshotRef(snapshotValue);
    if (snapshotRef.contentHash !== contentHash) throw storeError('transcript_snapshot_content_hash_mismatch');
    const snapshot = await blobs.getSnapshot(snapshotRef);
    if (snapshot.contentHash !== contentHash || snapshot.snapshotHash !== snapshotRef.hash) {
      throw storeError('transcript_snapshot_content_hash_mismatch');
    }
    return await enqueue(async () => {
      const id = parseSafeId(attemptId);
      const attemptIndex = durableState.attempts.findIndex((attempt) => attempt.id === id);
      if (attemptIndex < 0) {
        if (guard?.sourceLifetimeId && generationState.revokedLifetimes.includes(guard.sourceLifetimeId)) {
          throw storeError('transcript_source_forgotten');
        }
        throw storeError('transcript_attempt_not_found');
      }
      const attempt = durableState.attempts[attemptIndex];
      const sourceIndex = durableState.sources.findIndex((source) => source.id === attempt.sourceId);
      if (sourceIndex < 0) throw storeError('transcript_source_not_found');
      const source = durableState.sources[sourceIndex];
      const identityKey = canonicalIdentityKey(source.identity);
      const genEntry = ensureGenEntry(identityKey, {
        sourceId: source.id,
        latestLiveSnapshot: source.latestLiveSnapshot,
        updatedAt: source.updatedAt
      });
      validateCommitGuard(guard, genEntry);
      if (!sameConversationIdentity(source.identity, snapshot.identity)) throw storeError('transcript_snapshot_identity_mismatch');
      if (snapshot.origin.kind !== 'live-capture') throw storeError('transcript_snapshot_origin_mismatch');
      if (attempt.outcome !== null) {
        if (
          attempt.outcome.kind === 'complete' &&
          attempt.outcome.snapshot.contentHash === snapshotRef.contentHash &&
          (attempt.outcome.snapshot.hash === snapshotRef.hash ||
            (guard && guard.preserveExistingSnapshotOnSameContent !== false))
        ) {
          return resultFor(source, attempt, maps().attempts);
        }
        throw storeError('transcript_attempt_already_finished');
      }
      if (!source.enabled) throw storeError('transcript_source_disabled');
      const now = nowIso();
      const changed = source.latestLiveSnapshot?.contentHash !== contentHash;
      const preserveExisting =
        Boolean(guard) &&
        guard.preserveExistingSnapshotOnSameContent !== false &&
        !changed &&
        source.latestLiveSnapshot !== null;
      const effectiveRef = preserveExisting ? source.latestLiveSnapshot : snapshotRef;
      const completeAttempt = {
        ...attempt,
        finishedAt: now,
        outcome: { kind: 'complete', snapshot: effectiveRef, changed }
      };
      const nextSource = {
        ...source,
        latestLiveSnapshot: effectiveRef,
        lastAttemptId: attempt.id,
        updatedAt: now
      };
      const sources = durableState.sources.slice();
      const attempts = durableState.attempts.slice();
      sources[sourceIndex] = nextSource;
      attempts[attemptIndex] = completeAttempt;
      const persisted = await persist({ ...clone(durableState), sources, attempts });
      if (guard) {
        genEntry.freshnessGeneration = genEntry.mutationGeneration;
        genEntry.lastFreshAt = now;
        if (genEntry.mutationState === 'submission_uncertain') {
          genEntry.mutationState = 'idle';
        }
        await persistGenerations();
      }
      const persistedMaps = maps(persisted);
      return resultFor(persistedMaps.sources.get(source.id), persistedMaps.attempts.get(attempt.id), persistedMaps.attempts);
    });
  }

  async function commitUnchangedFreshness(attemptId, { contentHash, guard = {} } = {}) {
    if (guard?.completeness !== undefined && !deriveWindowComplete(guard.completeness)) {
      throw storeError('transcript_commit_incomplete_capture');
    }
    if (guard?.expectedDocumentUrl && guard?.actualDocumentUrl && !sameConversationDocumentUrl(guard.expectedDocumentUrl, guard.actualDocumentUrl)) {
      throw storeError('conversation_navigation_changed');
    }
    return await enqueue(async () => {
      const id = parseSafeId(attemptId);
      const attemptIndex = durableState.attempts.findIndex((attempt) => attempt.id === id);
      if (attemptIndex < 0) {
        if (guard?.sourceLifetimeId && generationState.revokedLifetimes.includes(guard.sourceLifetimeId)) {
          throw storeError('transcript_source_forgotten');
        }
        throw storeError('transcript_attempt_not_found');
      }
      const attempt = durableState.attempts[attemptIndex];
      const sourceIndex = durableState.sources.findIndex((source) => source.id === attempt.sourceId);
      if (sourceIndex < 0) throw storeError('transcript_source_not_found');
      const source = durableState.sources[sourceIndex];
      const identityKey = canonicalIdentityKey(source.identity);
      const genEntry = ensureGenEntry(identityKey, {
        sourceId: source.id,
        latestLiveSnapshot: source.latestLiveSnapshot,
        updatedAt: source.updatedAt
      });
      validateCommitGuard(guard, genEntry);
      if (!source.latestLiveSnapshot || source.latestLiveSnapshot.contentHash !== contentHash) {
        throw storeError('transcript_snapshot_content_hash_mismatch');
      }
      if (attempt.outcome !== null) {
        if (
          attempt.outcome.kind === 'complete' &&
          attempt.outcome.snapshot.contentHash === contentHash &&
          attempt.outcome.changed === false
        ) {
          return resultFor(source, attempt, maps().attempts);
        }
        throw storeError('transcript_attempt_already_finished');
      }
      if (!source.enabled) throw storeError('transcript_source_disabled');
      const now = nowIso();
      const effectiveRef = source.latestLiveSnapshot;
      const completeAttempt = {
        ...attempt,
        finishedAt: now,
        outcome: { kind: 'complete', snapshot: effectiveRef, changed: false }
      };
      const nextSource = {
        ...source,
        latestLiveSnapshot: effectiveRef,
        lastAttemptId: attempt.id,
        updatedAt: now
      };
      const sources = durableState.sources.slice();
      const attempts = durableState.attempts.slice();
      sources[sourceIndex] = nextSource;
      attempts[attemptIndex] = completeAttempt;
      const persisted = await persist({ ...clone(durableState), sources, attempts });
      genEntry.freshnessGeneration = genEntry.mutationGeneration;
      genEntry.lastFreshAt = now;
      if (genEntry.mutationState === 'submission_uncertain') {
        genEntry.mutationState = 'idle';
      }
      await persistGenerations();
      const persistedMaps = maps(persisted);
      return resultFor(persistedMaps.sources.get(source.id), persistedMaps.attempts.get(attempt.id), persistedMaps.attempts);
    });
  }

  async function getGenerationState(identityOrSourceId) {
    await load();
    const identityKey = resolveIdentityKey(identityOrSourceId);
    const source = durableState.sources.find((s) => canonicalIdentityKey(s.identity) === identityKey) || null;
    const entry = ensureGenEntry(identityKey, {
      sourceId: source?.id || null,
      latestLiveSnapshot: source?.latestLiveSnapshot || null,
      updatedAt: source?.updatedAt || null
    });
    return publicGenerationState(identityKey, entry);
  }

  async function recordMutationStart(identityOrSourceId, { expectedDocumentUrl = null } = {}) {
    return await enqueue(async () => {
      const identityKey = resolveIdentityKey(identityOrSourceId);
      const source = durableState.sources.find((s) => canonicalIdentityKey(s.identity) === identityKey) || null;
      const entry = ensureGenEntry(identityKey, {
        sourceId: source?.id || null,
        latestLiveSnapshot: source?.latestLiveSnapshot || null,
        updatedAt: source?.updatedAt || null
      });
      entry.mutationGeneration += 1;
      entry.mutationState = 'pending_send';
      entry.expectedDocumentUrl = typeof expectedDocumentUrl === 'string' && expectedDocumentUrl.trim()
        ? expectedDocumentUrl.trim()
        : null;
      await persistGenerations();
      return publicGenerationState(identityKey, entry);
    });
  }

  async function resolveMutationState(identityOrSourceId, nextState = 'idle') {
    if (!MUTATION_STATES.includes(nextState) || nextState === 'pending_send') {
      throw storeError('transcript_mutation_state_invalid');
    }
    return await enqueue(async () => {
      const identityKey = resolveIdentityKey(identityOrSourceId);
      const source = durableState.sources.find((s) => canonicalIdentityKey(s.identity) === identityKey) || null;
      const entry = ensureGenEntry(identityKey, {
        sourceId: source?.id || null,
        latestLiveSnapshot: source?.latestLiveSnapshot || null,
        updatedAt: source?.updatedAt || null
      });
      entry.mutationState = nextState;
      await persistGenerations();
      return publicGenerationState(identityKey, entry);
    });
  }

  async function finishIncomplete(attemptId, outcomeValue) {
    let outcome;
    try {
      outcome = parseOutcome(outcomeValue);
    } catch {
      throw storeError('transcript_attempt_outcome_invalid');
    }
    if (outcome.kind === 'complete') throw storeError('transcript_attempt_outcome_invalid');
    return await enqueue(async () => {
      const id = parseSafeId(attemptId);
      const attemptIndex = durableState.attempts.findIndex((attempt) => attempt.id === id);
      if (attemptIndex < 0) throw storeError('transcript_attempt_not_found');
      const attempt = durableState.attempts[attemptIndex];
      const sourceIndex = durableState.sources.findIndex((source) => source.id === attempt.sourceId);
      if (sourceIndex < 0) throw storeError('transcript_source_not_found');
      const source = durableState.sources[sourceIndex];
      if (attempt.outcome !== null) {
        if (JSON.stringify(attempt.outcome) === JSON.stringify(outcome)) return resultFor(source, attempt, maps().attempts);
        throw storeError('transcript_attempt_already_finished');
      }
      const now = nowIso();
      const completeAttempt = { ...attempt, finishedAt: now, outcome };
      const nextSource = { ...source, lastAttemptId: attempt.id, updatedAt: now };
      const sources = durableState.sources.slice();
      const attempts = durableState.attempts.slice();
      sources[sourceIndex] = nextSource;
      attempts[attemptIndex] = completeAttempt;
      const persisted = await persist({ ...clone(durableState), sources, attempts });
      const persistedMaps = maps(persisted);
      return resultFor(persistedMaps.sources.get(source.id), persistedMaps.attempts.get(attempt.id), persistedMaps.attempts);
    });
  }

  async function recoverInterrupted() {
    return await enqueue(async () => {
      const open = durableState.attempts.filter((attempt) => attempt.outcome === null);
      if (!open.length) return 0;
      const now = nowIso();
      const openIds = new Set(open.map(({ id }) => id));
      const attempts = durableState.attempts.map((attempt) => openIds.has(attempt.id)
        ? { ...attempt, finishedAt: now, outcome: { kind: 'interrupted' } }
        : attempt);
      const sources = durableState.sources.map((source) => {
        const interrupted = open.find((attempt) => attempt.sourceId === source.id);
        return interrupted ? { ...source, lastAttemptId: interrupted.id, updatedAt: now } : source;
      });
      await persist({ ...clone(durableState), sources, attempts });
      return open.length;
    });
  }

  async function setEnabled(sourceId, enabled) {
    if (typeof enabled !== 'boolean') throw storeError('transcript_source_invalid');
    return await enqueue(async () => {
      const id = parseSafeId(sourceId);
      const sourceIndex = durableState.sources.findIndex((source) => source.id === id);
      if (sourceIndex < 0) throw storeError('transcript_source_not_found');
      if (durableState.attempts.some((attempt) => attempt.sourceId === id && attempt.outcome === null)) {
        throw storeError('transcript_sync_active');
      }
      const source = durableState.sources[sourceIndex];
      if (source.enabled === enabled) return publicSource(source, maps().attempts);
      const sources = durableState.sources.slice();
      sources[sourceIndex] = { ...source, enabled, updatedAt: nowIso() };
      const persisted = await persist({ ...clone(durableState), sources });
      return publicSource(maps(persisted).sources.get(id), maps(persisted).attempts);
    });
  }

  async function forget(sourceId, { force = false } = {}) {
    return await enqueue(async () => {
      const id = parseSafeId(sourceId);
      const sourceIndex = durableState.sources.findIndex((source) => source.id === id);
      if (sourceIndex < 0) throw storeError('transcript_source_not_found');
      const hasOpen = durableState.attempts.some((attempt) => attempt.sourceId === id && attempt.outcome === null);
      if (hasOpen && !force) {
        throw storeError('transcript_sync_active');
      }
      const source = durableState.sources[sourceIndex];
      const forgottenAt = nowIso();
      const attemptsForSource = durableState.attempts
        .filter((attempt) => attempt.sourceId === id)
        .map((attempt) => attempt.outcome === null
          ? { ...attempt, finishedAt: forgottenAt, outcome: { kind: 'interrupted' } }
          : attempt);
      const tombstoneId = `deleted-${randomId()}`;
      const recoveryLocation = `local-trash/${tombstoneId}`;
      const tombstone = parseTombstone({
        schemaVersion: TRANSCRIPT_STORE_SCHEMA_VERSION,
        id: tombstoneId,
        source,
        attempts: attemptsForSource,
        forgottenAt,
        recoveryLocation
      });
      await persist({
        ...clone(durableState),
        sources: durableState.sources.filter((candidate) => candidate.id !== id),
        attempts: durableState.attempts.filter((attempt) => attempt.sourceId !== id),
        deletedSources: [...durableState.deletedSources, tombstone]
      });
      const identityKey = canonicalIdentityKey(source.identity);
      const existingGen = generationState.byIdentity[identityKey];
      const revokedLifetimeId = existingGen?.sourceLifetimeId || null;
      if (revokedLifetimeId && !generationState.revokedLifetimes.includes(revokedLifetimeId)) {
        generationState.revokedLifetimes.push(revokedLifetimeId);
      }
      if (existingGen) {
        existingGen.sourceId = null;
        existingGen.sourceLifetimeId = newLifetimeId();
      }
      await persistGenerations();
      return { sourceId: id, recoverable: true, recoveryLocation, forgottenAt, revokedLifetimeId };
    });
  }

  async function listDeleted() {
    await load();
    return clone(durableState.deletedSources);
  }

  return Object.freeze({
    load,
    register,
    list,
    getSource,
    findSource,
    beginAttempt,
    commitComplete,
    commitUnchangedFreshness,
    finishIncomplete,
    recoverInterrupted,
    setEnabled,
    forget,
    listDeleted,
    getGenerationState,
    recordMutationStart,
    resolveMutationState,
    root,
    statePath: filePath,
    generationsPath
  });
}
