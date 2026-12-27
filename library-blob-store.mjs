import crypto from 'node:crypto';
import path from 'node:path';

import {
  LIBRARY_LOCAL_ID_PATTERN,
  assertIdentityMatchesLocation,
  formatConversationIdentity,
  parseConversationIdentity,
  providerConversationIdFromOwnedLocation
} from './conversation-identity.mjs';
import { locationFromConversationUrl, parseEntryTarget } from './provider-location.mjs';
import { assertNoForbiddenSecrets } from './privacy-projection.mjs';
import { privateFileSystem } from './private-filesystem.mjs';
import {
  TRANSCRIPT_NORMALIZATION_VERSION,
  TRANSCRIPT_NORMALIZATION_VERSION_V2,
  deriveWindowComplete,
  parseNormalizedTranscript,
  parseNormalizedTranscriptV2,
  parseTranscriptProviderMessageId,
  parseTurnFilesState
} from './transcript-contract.mjs';

export const LIBRARY_BLOB_SCHEMA_VERSION = 1;
export const LIBRARY_BLOB_SCHEMA_VERSION_V2 = 2;
export const DEFAULT_LIBRARY_MAX_SNAPSHOT_BYTES = 32 * 1024 * 1024;
const DEFAULT_SNAPSHOT_CACHE_MAX_ENTRIES = 32;
export const DEFAULT_SNAPSHOT_CACHE_MAX_BYTES = 32 * 1024 * 1024;

const SNAPSHOT_KEYS = Object.freeze([
  'schemaVersion',
  'identity',
  'snapshotHash',
  'contentHash',
  'normalizationVersion',
  'origin',
  'capturedAt',
  'turns',
  'characterCount'
]);
const SNAPSHOT_V2_KEYS = Object.freeze([
  'schemaVersion',
  'identity',
  'snapshotHash',
  'contentHash',
  'normalizationVersion',
  'origin',
  'observation',
  'capturedAt',
  'turns',
  'characterCount'
]);
const OBSERVATION_V2_KEYS = Object.freeze([
  'captureSource',
  'completeness',
  'filesStateByTurn',
  'sources',
  'toolUse'
]);
const COMPLETENESS_V2_KEYS = Object.freeze([
  'topBoundaryVerified',
  'bottomBoundaryVerified',
  'branchVerified',
  'continuityVerified',
  'byteBudgetExceeded',
  'paginationMetadataValid'
]);
const OBSERVATION_CAPTURE_SOURCES = Object.freeze(['backend', 'dom', 'hybrid', 'archive']);
const OBSERVATION_DETAIL_STATES = Object.freeze(['complete', 'partial', 'unread', 'none']);
const LIVE_ORIGIN_KEYS = Object.freeze(['kind', 'conversationUrl', 'captureEvidence']);
const ARCHIVE_ORIGIN_KEYS = Object.freeze(['kind', 'importId', 'rawRecord', 'branchEvidence']);
const CAPTURE_EVIDENCE_KEYS = Object.freeze([
  'topBoundary',
  'bottomBoundary',
  'orderedWindowStitching',
  'scrollPasses',
  'windowCount',
  'messageCount',
  'providerIdCount',
  'byteCount'
]);
const BRANCH_EVIDENCE_KEYS = Object.freeze(['kind', 'activeNodeId', 'messageIds']);
const RAW_REF_KEYS = Object.freeze(['kind', 'algorithm', 'hash', 'byteLength']);
const SNAPSHOT_REF_KEYS = Object.freeze(['kind', 'algorithm', 'hash', 'contentHash', 'byteLength']);

function blobError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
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

function assertExactKeys(value, keys, code = 'library_blob_invalid_snapshot') {
  if (!exactKeys(value, keys)) throw blobError(code);
}

function parseSha256(value, code = 'library_blob_invalid_ref') {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw blobError(code);
  return value;
}

function parsePositiveSize(value, code = 'library_blob_invalid_ref') {
  if (!Number.isSafeInteger(value) || value < 1) throw blobError(code);
  return value;
}

function parseIsoDateTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) {
    throw blobError('library_blob_invalid_snapshot');
  }
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== value) {
    throw blobError('library_blob_invalid_snapshot');
  }
  return value;
}

export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  throw blobError('library_blob_non_json_value');
}

function defaultHashBytes(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function checkedHash(hashBytes, bytes) {
  const hash = hashBytes(bytes);
  return parseSha256(hash, 'library_blob_hash_failure');
}

function parseCanonicalConversationUrl(value) {
  let target = null;
  try {
    target = parseEntryTarget(value);
  } catch {}
  if (!target || target.kind !== 'canonical-conversation') throw blobError('library_blob_invalid_snapshot');
  return target.chatUrl;
}

function parseCaptureEvidence(value) {
  assertExactKeys(value, CAPTURE_EVIDENCE_KEYS);
  for (const field of ['topBoundary', 'bottomBoundary', 'orderedWindowStitching']) {
    if (typeof value[field] !== 'boolean') throw blobError('library_blob_invalid_snapshot');
  }
  for (const field of ['scrollPasses', 'windowCount', 'messageCount', 'providerIdCount', 'byteCount']) {
    if (!Number.isSafeInteger(value[field]) || value[field] < 0) throw blobError('library_blob_invalid_snapshot');
  }
  if (value.windowCount < 1 || value.providerIdCount > value.messageCount) {
    throw blobError('library_blob_invalid_snapshot');
  }
  return Object.freeze({ ...value });
}

function parseSafeId(value, code = 'library_blob_invalid_snapshot') {
  if (typeof value !== 'string' || !LIBRARY_LOCAL_ID_PATTERN.test(value)) {
    throw blobError(code);
  }
  return value;
}

function parseBranchEvidence(value) {
  assertExactKeys(value, BRANCH_EVIDENCE_KEYS);
  if (value.kind !== 'active-node-chain') throw blobError('library_blob_invalid_snapshot');
  let activeNodeId;
  try {
    activeNodeId = parseTranscriptProviderMessageId(value.activeNodeId, 'branchEvidence.activeNodeId');
  } catch {
    throw blobError('library_blob_invalid_snapshot');
  }
  if (!Array.isArray(value.messageIds) || value.messageIds.length < 1 || value.messageIds.length > 100_000) {
    throw blobError('library_blob_invalid_snapshot');
  }
  let messageIds;
  try {
    messageIds = Array.from(value.messageIds, (id, index) =>
      parseTranscriptProviderMessageId(id, `branchEvidence.messageIds.${index}`));
  } catch {
    throw blobError('library_blob_invalid_snapshot');
  }
  if (new Set(messageIds).size !== messageIds.length || messageIds.at(-1) !== activeNodeId) {
    throw blobError('library_blob_invalid_snapshot');
  }
  return Object.freeze({ kind: 'active-node-chain', activeNodeId, messageIds: Object.freeze(messageIds) });
}

export function parseRawRecordRef(value) {
  assertExactKeys(value, RAW_REF_KEYS, 'library_blob_invalid_ref');
  if (value.kind !== 'raw' || value.algorithm !== 'sha256') throw blobError('library_blob_invalid_ref');
  return Object.freeze({
    kind: 'raw',
    algorithm: 'sha256',
    hash: parseSha256(value.hash),
    byteLength: parsePositiveSize(value.byteLength)
  });
}

export function parseSnapshotRef(value) {
  assertExactKeys(value, SNAPSHOT_REF_KEYS, 'library_blob_invalid_ref');
  if (value.kind !== 'snapshot' || value.algorithm !== 'sha256') throw blobError('library_blob_invalid_ref');
  return Object.freeze({
    kind: 'snapshot',
    algorithm: 'sha256',
    hash: parseSha256(value.hash),
    contentHash: parseSha256(value.contentHash),
    byteLength: parsePositiveSize(value.byteLength)
  });
}

function parseOrigin(value) {
  if (!isRecord(value)) throw blobError('library_blob_invalid_snapshot');
  if (value.kind === 'live-capture') {
    assertExactKeys(value, LIVE_ORIGIN_KEYS);
    return Object.freeze({
      kind: 'live-capture',
      conversationUrl: parseCanonicalConversationUrl(value.conversationUrl),
      captureEvidence: parseCaptureEvidence(value.captureEvidence)
    });
  }
  if (value.kind === 'chatgpt-export') {
    assertExactKeys(value, ARCHIVE_ORIGIN_KEYS);
    return Object.freeze({
      kind: 'chatgpt-export',
      importId: parseSafeId(value.importId),
      rawRecord: parseRawRecordRef(value.rawRecord),
      branchEvidence: parseBranchEvidence(value.branchEvidence)
    });
  }
  throw blobError('library_blob_invalid_snapshot');
}

function snapshotPayload(value) {
  return {
    schemaVersion: LIBRARY_BLOB_SCHEMA_VERSION,
    identity: value.identity,
    contentHash: value.contentHash,
    normalizationVersion: value.normalizationVersion,
    origin: value.origin,
    capturedAt: value.capturedAt,
    turns: value.turns,
    characterCount: value.characterCount
  };
}

function snapshotPayloadV2(value) {
  return {
    schemaVersion: LIBRARY_BLOB_SCHEMA_VERSION_V2,
    identity: value.identity,
    contentHash: value.contentHash,
    normalizationVersion: value.normalizationVersion,
    origin: value.origin,
    observation: value.observation,
    capturedAt: value.capturedAt,
    turns: value.turns,
    characterCount: value.characterCount
  };
}

function parseObservationDetail(value) {
  assertExactKeys(value, ['state', 'reason']);
  if (!OBSERVATION_DETAIL_STATES.includes(value.state)) throw blobError('library_blob_invalid_snapshot');
  if (value.reason !== null && (typeof value.reason !== 'string' || !value.reason.trim() || value.reason.length > 160)) {
    throw blobError('library_blob_invalid_snapshot');
  }
  return Object.freeze({ state: value.state, reason: value.reason === null ? null : value.reason.trim() });
}

function parseCompletenessV2(value, { requireComplete = false } = {}) {
  assertExactKeys(value, COMPLETENESS_V2_KEYS);
  for (const key of COMPLETENESS_V2_KEYS) {
    if (typeof value[key] !== 'boolean') throw blobError('library_blob_invalid_snapshot');
  }
  if (requireComplete && !deriveWindowComplete(value)) {
    throw blobError('library_blob_invalid_snapshot');
  }
  return Object.freeze({ ...value });
}

function parseObservationV2(value, { turns = [], requireComplete = false } = {}) {
  assertExactKeys(value, OBSERVATION_V2_KEYS);
  if (!OBSERVATION_CAPTURE_SOURCES.includes(value.captureSource)) {
    throw blobError('library_blob_invalid_snapshot');
  }
  const completeness = parseCompletenessV2(value.completeness, { requireComplete });
  if (!isRecord(value.filesStateByTurn)) throw blobError('library_blob_invalid_snapshot');
  const validTurnIds = new Set(turns.map((turn) => turn.turnId));
  const filesStateByTurn = {};
  for (const [turnId, state] of Object.entries(value.filesStateByTurn)) {
    if (!validTurnIds.has(turnId)) throw blobError('library_blob_invalid_snapshot');
    try {
      filesStateByTurn[turnId] = parseTurnFilesState(state, `observation.filesStateByTurn.${turnId}`);
    } catch {
      throw blobError('library_blob_invalid_snapshot');
    }
  }
  const parsed = Object.freeze({
    captureSource: value.captureSource,
    completeness,
    filesStateByTurn: Object.freeze(filesStateByTurn),
    sources: parseObservationDetail(value.sources),
    toolUse: parseObservationDetail(value.toolUse)
  });
  assertNoForbiddenSecrets(parsed, { field: 'snapshot.observation', errorCode: 'privacy_projection_forbidden' });
  return parsed;
}

function verifyOriginAgainstNormalized(origin, identity, normalized) {
  if (origin.kind === 'live-capture') {
    let originLocation;
    try {
      originLocation = locationFromConversationUrl(origin.conversationUrl);
      assertIdentityMatchesLocation(identity, originLocation);
    } catch {
      throw blobError('library_blob_invalid_snapshot');
    }
    const providerConversationId = providerConversationIdFromOwnedLocation(originLocation);
    const providerIdCount = normalized.turns.filter(({ identity: turnIdentity }) => turnIdentity.kind === 'provider').length;
    if (
      providerConversationId !== identity.providerConversationId ||
      !origin.captureEvidence.topBoundary ||
      !origin.captureEvidence.bottomBoundary ||
      !origin.captureEvidence.orderedWindowStitching ||
      origin.captureEvidence.messageCount !== normalized.turns.length ||
      origin.captureEvidence.providerIdCount !== providerIdCount
    ) {
      throw blobError('library_blob_invalid_snapshot');
    }
  } else {
    if (origin.branchEvidence.messageIds.length !== normalized.turns.length) {
      throw blobError('library_blob_invalid_snapshot');
    }
    for (let index = 0; index < normalized.turns.length; index += 1) {
      const turnIdentity = normalized.turns[index].identity;
      if (turnIdentity.kind === 'provider' && turnIdentity.providerMessageId !== origin.branchEvidence.messageIds[index]) {
        throw blobError('library_blob_invalid_snapshot');
      }
    }
  }
}

function parseTranscriptSnapshotV2(value, { hashBytes = defaultHashBytes } = {}) {
  assertExactKeys(value, SNAPSHOT_V2_KEYS);
  if (value.normalizationVersion !== TRANSCRIPT_NORMALIZATION_VERSION_V2) {
    throw blobError('library_blob_schema_unsupported');
  }
  const identity = parseConversationIdentity(value.identity);
  const normalized = parseNormalizedTranscriptV2({
    normalizationVersion: value.normalizationVersion,
    turns: value.turns,
    characterCount: value.characterCount,
    contentHash: value.contentHash
  }, { identity });
  const origin = parseOrigin(value.origin);
  verifyOriginAgainstNormalized(origin, identity, normalized);
  const observation = parseObservationV2(value.observation, {
    turns: normalized.turns,
    requireComplete: origin.kind === 'live-capture'
  });
  const parsed = {
    schemaVersion: LIBRARY_BLOB_SCHEMA_VERSION_V2,
    identity,
    contentHash: normalized.contentHash,
    normalizationVersion: normalized.normalizationVersion,
    origin,
    observation,
    capturedAt: parseIsoDateTime(value.capturedAt),
    turns: normalized.turns,
    characterCount: normalized.characterCount
  };
  assertNoForbiddenSecrets({ identity, origin }, { field: 'snapshot', errorCode: 'privacy_projection_forbidden' });
  const snapshotHash = checkedHash(hashBytes, Buffer.from(canonicalJson(snapshotPayloadV2(parsed))));
  if (value.snapshotHash !== snapshotHash) throw blobError('library_blob_snapshot_hash_mismatch');
  return Object.freeze({ ...parsed, snapshotHash });
}

export function parseTranscriptSnapshot(value, { hashBytes = defaultHashBytes } = {}) {
  if (!isRecord(value)) throw blobError('library_blob_invalid_snapshot');
  if (value.schemaVersion === LIBRARY_BLOB_SCHEMA_VERSION_V2) {
    return parseTranscriptSnapshotV2(value, { hashBytes });
  }
  if (value.schemaVersion !== LIBRARY_BLOB_SCHEMA_VERSION) throw blobError('library_blob_schema_unsupported');
  assertExactKeys(value, SNAPSHOT_KEYS);
  if (value.normalizationVersion !== TRANSCRIPT_NORMALIZATION_VERSION) {
    throw blobError('library_blob_schema_unsupported');
  }
  const identity = parseConversationIdentity(value.identity);
  const normalized = parseNormalizedTranscript({
    normalizationVersion: value.normalizationVersion,
    turns: value.turns,
    characterCount: value.characterCount,
    contentHash: value.contentHash
  });
  if (normalized.normalizationVersion !== TRANSCRIPT_NORMALIZATION_VERSION) {
    throw blobError('library_blob_schema_unsupported');
  }
  const origin = parseOrigin(value.origin);
  verifyOriginAgainstNormalized(origin, identity, normalized);
  const parsed = {
    schemaVersion: LIBRARY_BLOB_SCHEMA_VERSION,
    identity,
    contentHash: normalized.contentHash,
    normalizationVersion: normalized.normalizationVersion,
    origin,
    capturedAt: parseIsoDateTime(value.capturedAt),
    turns: normalized.turns,
    characterCount: normalized.characterCount
  };
  const snapshotHash = checkedHash(hashBytes, Buffer.from(canonicalJson(snapshotPayload(parsed))));
  if (value.snapshotHash !== snapshotHash) throw blobError('library_blob_snapshot_hash_mismatch');
  return Object.freeze({ ...parsed, snapshotHash });
}

export function makeTranscriptSnapshotV2({
  identity,
  normalizedTranscript,
  origin,
  observation,
  capturedAt
}, {
  hashBytes = defaultHashBytes
} = {}) {
  const parsedIdentity = parseConversationIdentity(identity);
  const normalized = parseNormalizedTranscriptV2(normalizedTranscript, { identity: parsedIdentity });
  const parsedOrigin = parseOrigin(origin);
  verifyOriginAgainstNormalized(parsedOrigin, parsedIdentity, normalized);
  const parsedObservation = parseObservationV2(observation || {
    captureSource: parsedOrigin.kind === 'live-capture' ? 'dom' : 'archive',
    completeness: {
      topBoundaryVerified: true,
      bottomBoundaryVerified: true,
      branchVerified: true,
      continuityVerified: true,
      byteBudgetExceeded: false,
      paginationMetadataValid: true
    },
    filesStateByTurn: Object.fromEntries(normalized.turns.map((turn) => [
      turn.turnId,
      (turn.attachments.length > 0 || turn.artifacts.length > 0) ? 'observed' : 'verified_empty'
    ])),
    sources: { state: 'none', reason: null },
    toolUse: { state: 'none', reason: null }
  }, {
    turns: normalized.turns,
    requireComplete: parsedOrigin.kind === 'live-capture'
  });
  assertNoForbiddenSecrets({ identity: parsedIdentity, origin: parsedOrigin }, {
    field: 'snapshot',
    errorCode: 'privacy_projection_forbidden'
  });
  const parsed = {
    schemaVersion: LIBRARY_BLOB_SCHEMA_VERSION_V2,
    identity: parsedIdentity,
    contentHash: normalized.contentHash,
    normalizationVersion: normalized.normalizationVersion,
    origin: parsedOrigin,
    observation: parsedObservation,
    capturedAt: parseIsoDateTime(capturedAt),
    turns: normalized.turns,
    characterCount: normalized.characterCount
  };
  const snapshotHash = checkedHash(hashBytes, Buffer.from(canonicalJson(snapshotPayloadV2(parsed))));
  return Object.freeze({ ...parsed, snapshotHash });
}

export function makeTranscriptSnapshot({ identity, normalizedTranscript, origin, observation, capturedAt }, {
  hashBytes = defaultHashBytes
} = {}) {
  if (normalizedTranscript?.normalizationVersion === TRANSCRIPT_NORMALIZATION_VERSION_V2) {
    return makeTranscriptSnapshotV2({ identity, normalizedTranscript, origin, observation, capturedAt }, { hashBytes });
  }
  const parsedIdentity = parseConversationIdentity(identity);
  const normalized = parseNormalizedTranscript(normalizedTranscript);
  const parsed = {
    schemaVersion: LIBRARY_BLOB_SCHEMA_VERSION,
    identity: parsedIdentity,
    contentHash: normalized.contentHash,
    normalizationVersion: normalized.normalizationVersion,
    origin: parseOrigin(origin),
    capturedAt: parseIsoDateTime(capturedAt),
    turns: normalized.turns,
    characterCount: normalized.characterCount
  };
  const snapshotHash = checkedHash(hashBytes, Buffer.from(canonicalJson(snapshotPayload(parsed))));
  return parseTranscriptSnapshot({ ...parsed, snapshotHash }, { hashBytes });
}

export function projectSnapshotToQueryModel(snapshot) {
  if (!isRecord(snapshot) || (snapshot.schemaVersion !== LIBRARY_BLOB_SCHEMA_VERSION && snapshot.schemaVersion !== LIBRARY_BLOB_SCHEMA_VERSION_V2)) {
    throw blobError('library_blob_invalid_snapshot');
  }
  const identityKey = formatConversationIdentity(snapshot.identity);
  if (snapshot.schemaVersion === LIBRARY_BLOB_SCHEMA_VERSION_V2) {
    return Object.freeze({
      schemaVersion: LIBRARY_BLOB_SCHEMA_VERSION_V2,
      identity: snapshot.identity,
      identityKey,
      sourceKind: 'snapshot',
      coverage: 'complete',
      snapshotHash: snapshot.snapshotHash,
      contentHash: snapshot.contentHash,
      capturedAt: snapshot.capturedAt,
      turns: snapshot.turns,
      filesStateByTurn: snapshot.observation.filesStateByTurn,
      observation: snapshot.observation
    });
  }
  const projectedTurns = Object.freeze(snapshot.turns.map((turn) => Object.freeze({
    turnId: turn.turnId,
    ordinal: turn.ordinal,
    identity: turn.identity,
    exchangeId: null,
    parentTurnId: null,
    role: turn.role,
    rawRole: turn.rawRole,
    createdAt: null,
    text: turn.text,
    modelMeta: null,
    attachments: Object.freeze([]),
    artifacts: Object.freeze([])
  })));
  return Object.freeze({
    schemaVersion: LIBRARY_BLOB_SCHEMA_VERSION,
    identity: snapshot.identity,
    identityKey,
    sourceKind: 'snapshot',
    coverage: 'complete',
    snapshotHash: snapshot.snapshotHash,
    contentHash: snapshot.contentHash,
    capturedAt: snapshot.capturedAt,
    turns: projectedTurns,
    filesStateByTurn: Object.freeze({}),
    observation: null
  });
}

export function transcriptSnapshotByteLength(value) {
  return Buffer.byteLength(canonicalJson(parseTranscriptSnapshot(value)));
}

function bytesFromRawRecord(value, maxBytes) {
  const bytes = typeof value === 'string'
    ? Buffer.from(value)
    : Buffer.isBuffer(value) || value instanceof Uint8Array
      ? Buffer.from(value)
      : null;
  if (!bytes || bytes.length < 1) throw blobError('library_blob_invalid_raw_record');
  if (bytes.length > maxBytes) throw blobError('library_blob_size_limit');
  return bytes;
}

export function createPrivateLibraryBlobStore({
  stateDir,
  fileSystem = privateFileSystem,
  hashBytes = defaultHashBytes,
  maxRawBytes = 64 * 1024 * 1024,
  maxSnapshotBytes = DEFAULT_LIBRARY_MAX_SNAPSHOT_BYTES,
  maxCacheEntries = DEFAULT_SNAPSHOT_CACHE_MAX_ENTRIES,
  maxCacheBytes = DEFAULT_SNAPSHOT_CACHE_MAX_BYTES
} = {}) {
  if (typeof stateDir !== 'string' || !path.isAbsolute(stateDir)) throw blobError('library_blob_state_dir_required');
  const root = path.join(stateDir, 'transcript-library', 'blobs');
  const queues = new Map();
  const snapshotCache = new Map();
  let snapshotCacheBytes = 0;
  const cacheEntriesLimit = Number.isSafeInteger(maxCacheEntries) && maxCacheEntries > 0 ? maxCacheEntries : 0;
  const cacheBytesLimit = Number.isSafeInteger(maxCacheBytes) && maxCacheBytes > 0 ? maxCacheBytes : 0;

  function sameStatSignature(left, right) {
    return !!left && !!right &&
      left.dev === right.dev &&
      left.ino === right.ino &&
      left.size === right.size &&
      left.mtimeNs === right.mtimeNs &&
      left.ctimeNs === right.ctimeNs;
  }

  // A search can keep this check after eviction without retaining the
  // snapshot or any message text. A failed check requires a fresh read.
  function recheck(filePath, stat) {
    return async () => {
      try {
        const current = await fileSystem.statPrivateFile(filePath, { maxBytes: maxSnapshotBytes, boundaryPath: stateDir });
        return sameStatSignature(stat, current);
      } catch {
        return false;
      }
    };
  }

  function evictSnapshotCache(hash) {
    const existing = snapshotCache.get(hash);
    if (!existing) return;
    snapshotCache.delete(hash);
    snapshotCacheBytes = Math.max(0, snapshotCacheBytes - existing.byteLength);
  }

  function touchSnapshotCache(hash, entry) {
    snapshotCache.delete(hash);
    snapshotCache.set(hash, entry);
  }

  function rememberSnapshotCache(ref, snapshot, stat) {
    if (!stat || cacheEntriesLimit < 1 || cacheBytesLimit < 1 || ref.byteLength > cacheBytesLimit) return;
    evictSnapshotCache(ref.hash);
    while (
      snapshotCache.size >= cacheEntriesLimit ||
      (snapshotCacheBytes + ref.byteLength) > cacheBytesLimit
    ) {
      const oldestKey = snapshotCache.keys().next().value;
      if (!oldestKey) break;
      evictSnapshotCache(oldestKey);
    }
    snapshotCache.set(ref.hash, Object.freeze({
      snapshot,
      byteLength: ref.byteLength,
      contentHash: ref.contentHash,
      stat
    }));
    snapshotCacheBytes += ref.byteLength;
  }

  function filePathFor(kind, hash) {
    const extension = kind === 'raw' ? '.blob' : '.json';
    return path.join(root, kind, 'sha256', hash.slice(0, 2), `${hash}${extension}`);
  }

  async function ensureLayout() {
    try {
      await fileSystem.ensurePrivateDirectory(path.join(root, 'raw', 'sha256'), { boundaryPath: stateDir });
      await fileSystem.ensurePrivateDirectory(path.join(root, 'snapshot', 'sha256'), { boundaryPath: stateDir });
    } catch (error) {
      throw mapIoError(error);
    }
  }

  function enqueue(key, operation) {
    const previous = queues.get(key) || Promise.resolve();
    const next = previous.catch(() => {}).then(operation);
    const settled = next.finally(() => {
      if (queues.get(key) === settled) queues.delete(key);
    });
    queues.set(key, settled);
    return settled;
  }

  function mapIoError(error) {
    if (typeof error?.code === 'string' && error.code.startsWith('library_blob_')) return error;
    if (error?.code === 'ENOENT') return blobError('library_blob_not_found');
    if (typeof error?.code === 'string' && error.code.startsWith('private_')) {
      return blobError('library_blob_corrupt');
    }
    return blobError('library_blob_io');
  }

  async function readRawAt(filePath, ref) {
    let bytes;
    try {
      bytes = await fileSystem.readPrivateFile(filePath, { maxBytes: maxRawBytes, boundaryPath: stateDir });
    } catch (error) {
      throw mapIoError(error);
    }
    if (bytes.length !== ref.byteLength || checkedHash(hashBytes, bytes) !== ref.hash) {
      throw blobError('library_blob_corrupt');
    }
    return bytes;
  }

  async function readSnapshotAt(filePath, ref, { original = false } = {}) {
    let bytes;
    try {
      bytes = await fileSystem.readPrivateFile(filePath, { maxBytes: maxSnapshotBytes, boundaryPath: stateDir });
    } catch (error) {
      throw mapIoError(error);
    }
    if (ref.byteLength !== undefined && bytes.length !== ref.byteLength) throw blobError('library_blob_corrupt');
    let raw;
    try {
      raw = JSON.parse(bytes.toString('utf8'));
    } catch {
      throw blobError('library_blob_corrupt');
    }
    let snapshot;
    try {
      snapshot = parseTranscriptSnapshot(raw, { hashBytes });
    } catch (error) {
      if (error?.code === 'library_blob_schema_unsupported') throw error;
      throw blobError('library_blob_corrupt');
    }
    if (snapshot.snapshotHash !== ref.hash || snapshot.contentHash !== ref.contentHash) {
      throw blobError('library_blob_corrupt');
    }
    const canonicalBytes = Buffer.from(canonicalJson(snapshot));
    if (!canonicalBytes.equals(bytes)) throw blobError('library_blob_corrupt');
    if (original) return { bytes, snapshot };
    if (typeof fileSystem.statPrivateFile === 'function') {
      try {
        const stat = await fileSystem.statPrivateFile(filePath, { maxBytes: maxSnapshotBytes, boundaryPath: stateDir });
        if (stat.size === ref.byteLength) rememberSnapshotCache(ref, snapshot, stat);
      } catch {}
    }
    return snapshot;
  }

  async function publish(kind, ref, bytes, verifyExisting) {
    await ensureLayout();
    const filePath = filePathFor(kind, ref.hash);
    return await enqueue(filePath, async () => {
      try {
        const kindAtPath = await fileSystem.pathKind(filePath, { boundaryPath: stateDir });
        if (kindAtPath !== 'missing') {
          if (kindAtPath !== 'file') throw blobError('library_blob_corrupt');
          await fileSystem.settleImmutable(filePath, { boundaryPath: stateDir });
          const existing = await fileSystem.readPrivateFile(filePath, {
            maxBytes: kind === 'raw' ? maxRawBytes : maxSnapshotBytes,
            boundaryPath: stateDir
          });
          await verifyExisting(existing);
          if (!existing.equals(bytes)) throw blobError('library_blob_hash_collision');
          return ref;
        }
        const result = await fileSystem.publishImmutable(filePath, bytes, { boundaryPath: stateDir });
        if (!result.published) {
          await fileSystem.settleImmutable(filePath, { boundaryPath: stateDir });
          const existing = await fileSystem.readPrivateFile(filePath, {
            maxBytes: kind === 'raw' ? maxRawBytes : maxSnapshotBytes,
            boundaryPath: stateDir
          });
          await verifyExisting(existing);
          if (!existing.equals(bytes)) throw blobError('library_blob_hash_collision');
        }
        return ref;
      } catch (error) {
        throw mapIoError(error);
      }
    });
  }

  async function putRaw(value) {
    const bytes = bytesFromRawRecord(value, maxRawBytes);
    const hash = checkedHash(hashBytes, bytes);
    const ref = Object.freeze({ kind: 'raw', algorithm: 'sha256', hash, byteLength: bytes.length });
    return await publish('raw', ref, bytes, async (existing) => {
      if (existing.length < 1 || checkedHash(hashBytes, existing) !== hash) throw blobError('library_blob_corrupt');
    });
  }

  async function putSnapshot(value) {
    let snapshot;
    try {
      snapshot = parseTranscriptSnapshot(value, { hashBytes });
    } catch (error) {
      if (error?.code === 'library_blob_schema_unsupported' || error?.code === 'privacy_projection_forbidden') throw error;
      throw blobError('library_blob_invalid_snapshot');
    }
    const bytes = Buffer.from(canonicalJson(snapshot));
    if (bytes.length > maxSnapshotBytes) throw blobError('library_blob_size_limit');
    const ref = Object.freeze({
      kind: 'snapshot',
      algorithm: 'sha256',
      hash: snapshot.snapshotHash,
      contentHash: snapshot.contentHash,
      byteLength: bytes.length
    });
    const publishedRef = await publish('snapshot', ref, bytes, async (existing) => {
      let parsed;
      try {
        parsed = parseTranscriptSnapshot(JSON.parse(existing.toString('utf8')), { hashBytes });
      } catch (error) {
        if (error?.code === 'library_blob_schema_unsupported' || error?.code === 'privacy_projection_forbidden') throw error;
        throw blobError('library_blob_corrupt');
      }
      if (parsed.snapshotHash !== ref.hash || !Buffer.from(canonicalJson(parsed)).equals(existing)) {
        throw blobError('library_blob_corrupt');
      }
    });
    if (typeof fileSystem.statPrivateFile === 'function') {
      try {
        const filePath = filePathFor('snapshot', publishedRef.hash);
        const stat = await fileSystem.statPrivateFile(filePath, { maxBytes: maxSnapshotBytes, boundaryPath: stateDir });
        if (stat.size === publishedRef.byteLength) rememberSnapshotCache(publishedRef, snapshot, stat);
      } catch {}
    }
    return publishedRef;
  }

  return Object.freeze({
    putRaw,
    putSnapshot,
    createSnapshot: (input) => makeTranscriptSnapshot(input, { hashBytes }),
    createSnapshotV2: (input) => makeTranscriptSnapshotV2(input, { hashBytes }),
    async readSnapshotFile(value) {
      const ref = parseSnapshotRef(value);
      return readSnapshotAt(filePathFor('snapshot', ref.hash), ref, { original: true });
    },
    // Ready run pins have logical hashes but no byte length. Never follow
    // their saved path. The canonical encoding and both hashes still bind.
    async readPinnedSnapshot({ snapshotHash, contentHash }) {
      const ref = { hash: parseSha256(snapshotHash), contentHash: parseSha256(contentHash) };
      return readSnapshotAt(filePathFor('snapshot', ref.hash), ref, { original: true });
    },
    async getRaw(value) {
      const ref = parseRawRecordRef(value);
      await ensureLayout();
      return await readRawAt(filePathFor('raw', ref.hash), ref);
    },
    async readRawFile(value) {
      const ref = parseRawRecordRef(value);
      return readRawAt(filePathFor('raw', ref.hash), ref);
    },
    async getSnapshot(value) {
      const ref = parseSnapshotRef(value);
      const filePath = filePathFor('snapshot', ref.hash);
      const cached = snapshotCache.get(ref.hash);
      if (cached && typeof fileSystem.statPrivateFile === 'function') {
        if (cached.byteLength === ref.byteLength && cached.contentHash === ref.contentHash) {
          let stat;
          try {
            stat = await fileSystem.statPrivateFile(filePath, { maxBytes: maxSnapshotBytes, boundaryPath: stateDir });
          } catch (error) {
            evictSnapshotCache(ref.hash);
            throw mapIoError(error);
          }
          if (sameStatSignature(cached.stat, stat) && stat.size === ref.byteLength) {
            touchSnapshotCache(ref.hash, cached);
            return cached.snapshot;
          }
          evictSnapshotCache(ref.hash);
        }
      }
      return await readSnapshotAt(filePath, ref);
    },
    snapshotCheck(snapshot) {
      const cached = snapshotCache.get(snapshot.snapshotHash);
      return cached?.snapshot === snapshot
        ? recheck(filePathFor('snapshot', snapshot.snapshotHash), cached.stat)
        : null;
    },
    pathFor(value) {
      const ref = value?.kind === 'raw' ? parseRawRecordRef(value) : parseSnapshotRef(value);
      return filePathFor(ref.kind === 'raw' ? 'raw' : 'snapshot', ref.hash);
    },
    root
  });
}
