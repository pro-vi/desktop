import crypto from 'node:crypto';
import { formatConversationIdentity } from './conversation-identity.mjs';
import { assertNoForbiddenSecrets } from './privacy-projection.mjs';
import { TRANSCRIPT_TURN_ROLES } from './transcript-contract.mjs';

export const TRANSCRIPT_QUERY_DEFAULT_LIMIT = 20;
export const TRANSCRIPT_QUERY_MAX_LIMIT = 100;
export const TRANSCRIPT_QUERY_DEFAULT_AROUND = 2;
export const TRANSCRIPT_QUERY_DEFAULT_MAX_RESPONSE_BYTES = 200_000;
export const TRANSCRIPT_QUERY_MIN_RESPONSE_BYTES = 512;
export const TRANSCRIPT_QUERY_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

const REFRESH_MODES = Object.freeze(['auto', 'tail', 'full', 'never']);
const DIRECTIONS = Object.freeze(['forward', 'backward']);
const ORDERS = Object.freeze(['chronological', 'reverse']);
const RELATIONS = Object.freeze(['before', 'after', 'around']);
const PARSED_QUERIES = new WeakSet();

function markParsedQuery(query) {
  Object.freeze(query);
  PARSED_QUERIES.add(query);
  return query;
}

function queryError(code, data = {}) {
  const error = new Error(code);
  error.code = code;
  error.data = data;
  return error;
}

function isRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function parseIntInRange(value, field, { min, max }) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw queryError('transcript_query_invalid', { field, min, max });
  }
  return value;
}

function normalizeRoles(roles) {
  if (roles === undefined || roles === null) return null;
  if (!Array.isArray(roles) || roles.length === 0) {
    throw queryError('transcript_query_invalid', { field: 'roles' });
  }
  const unique = new Set();
  for (const r of roles) {
    const normalized = String(r || '').trim().toLowerCase();
    if (!TRANSCRIPT_TURN_ROLES.includes(normalized)) {
      throw queryError('transcript_query_invalid', { field: 'roles', value: r });
    }
    unique.add(normalized);
  }
  return Object.freeze([...unique].sort());
}

export function computeFilterHash({ roles = null, direction = 'forward', order = 'chronological' } = {}) {
  return sha256(JSON.stringify({
    roles: roles ? [...roles].sort() : null,
    direction,
    order
  }));
}

export function parseTranscriptQueryCursor(cursor) {
  if (cursor === undefined || cursor === null) return null;
  if (!isRecord(cursor)) throw queryError('transcript_cursor_mismatch', { reason: 'expected_object' });
  if (cursor.schemaVersion === 1) {
    if (
      typeof cursor.snapshotHash !== 'string' || !/^[a-f0-9]{64}$/.test(cursor.snapshotHash) ||
      typeof cursor.afterTurnId !== 'string' || !cursor.afterTurnId.trim()
    ) {
      throw queryError('transcript_cursor_mismatch', { reason: 'invalid_v1_cursor' });
    }
    return Object.freeze({
      schemaVersion: 1,
      kind: 'snapshot',
      identityKey: null,
      snapshotHash: cursor.snapshotHash,
      anchorTurnId: cursor.afterTurnId,
      direction: 'forward',
      order: 'chronological',
      filterHash: computeFilterHash({ roles: null, direction: 'forward', order: 'chronological' })
    });
  }
  if (cursor.schemaVersion !== 2) {
    throw queryError('transcript_cursor_mismatch', { reason: 'unsupported_cursor_version' });
  }
  if (cursor.kind !== 'snapshot' && cursor.kind !== 'live-window') {
    throw queryError('transcript_cursor_mismatch', { reason: 'invalid_cursor_kind' });
  }
  if (
    typeof cursor.identityKey !== 'string' || !cursor.identityKey.trim() ||
    typeof cursor.anchorTurnId !== 'string' || !cursor.anchorTurnId.trim() ||
    !DIRECTIONS.includes(cursor.direction) ||
    !ORDERS.includes(cursor.order) ||
    typeof cursor.filterHash !== 'string' || !/^[a-f0-9]{64}$/.test(cursor.filterHash)
  ) {
    throw queryError('transcript_cursor_mismatch', { reason: 'invalid_cursor_fields' });
  }
  if (cursor.kind === 'snapshot') {
    if (typeof cursor.snapshotHash !== 'string' || !/^[a-f0-9]{64}$/.test(cursor.snapshotHash)) {
      throw queryError('transcript_cursor_mismatch', { reason: 'invalid_snapshot_hash' });
    }
    return Object.freeze({
      schemaVersion: 2,
      kind: 'snapshot',
      identityKey: cursor.identityKey,
      snapshotHash: cursor.snapshotHash,
      anchorTurnId: cursor.anchorTurnId,
      direction: cursor.direction,
      order: cursor.order,
      filterHash: cursor.filterHash
    });
  }
  if (
    !Number.isSafeInteger(cursor.captureGeneration) || cursor.captureGeneration < 0 ||
    typeof cursor.windowId !== 'string' || !cursor.windowId.trim()
  ) {
    throw queryError('transcript_cursor_mismatch', { reason: 'invalid_live_window_cursor' });
  }
  return Object.freeze({
    schemaVersion: 2,
    kind: 'live-window',
    identityKey: cursor.identityKey,
    captureGeneration: cursor.captureGeneration,
    windowId: cursor.windowId,
    anchorTurnId: cursor.anchorTurnId,
    direction: cursor.direction,
    order: cursor.order,
    filterHash: cursor.filterHash
  });
}

export function parseTranscriptQuery(input = {}) {
  if (PARSED_QUERIES.has(input)) return input;
  if (!isRecord(input)) throw queryError('transcript_query_invalid', { field: 'query' });

  const hasTurnId = input.turnId !== undefined && input.turnId !== null && input.turnId !== '';
  const hasAnchor = input.anchorTurnId !== undefined && input.anchorTurnId !== null && input.anchorTurnId !== '';
  const hasTail = input.tail !== undefined && input.tail !== null;
  const hasCursor = input.cursor !== undefined && input.cursor !== null;
  const hasSnapshotPin = input.snapshot !== undefined && input.snapshot !== null;

  if (hasTurnId && hasAnchor) {
    throw queryError('transcript_query_conflict', { fields: ['turnId', 'anchorTurnId'] });
  }
  if (hasTurnId && (hasTail || hasCursor)) {
    throw queryError('transcript_query_conflict', { fields: ['turnId', hasTail ? 'tail' : 'cursor'] });
  }
  if (hasAnchor && (hasTail || hasCursor)) {
    throw queryError('transcript_query_conflict', { fields: ['anchorTurnId', hasTail ? 'tail' : 'cursor'] });
  }
  if (hasTail && hasCursor) {
    throw queryError('transcript_query_conflict', { fields: ['tail', 'cursor'] });
  }
  if (hasTail && input.direction === 'forward') {
    throw queryError('transcript_query_conflict', { fields: ['tail', 'direction'] });
  }

  let refresh = input.refresh ?? (hasSnapshotPin ? 'never' : 'auto');
  if (!REFRESH_MODES.includes(refresh)) {
    throw queryError('transcript_query_invalid', { field: 'refresh', value: refresh });
  }
  if (hasSnapshotPin && (refresh === 'tail' || refresh === 'full')) {
    throw queryError('transcript_query_conflict', { fields: ['snapshot', 'refresh'] });
  }

  const roles = normalizeRoles(input.roles);
  const includeFiles = input.includeFiles !== undefined ? Boolean(input.includeFiles) : true;
  const previewChars = input.previewChars === undefined || input.previewChars === null
    ? null
    : parseIntInRange(input.previewChars, 'previewChars', { min: 16, max: 100_000 });
  const maxResponseBytes = input.maxResponseBytes === undefined || input.maxResponseBytes === null
    ? TRANSCRIPT_QUERY_DEFAULT_MAX_RESPONSE_BYTES
    : parseIntInRange(input.maxResponseBytes, 'maxResponseBytes', {
        min: TRANSCRIPT_QUERY_MIN_RESPONSE_BYTES,
        max: TRANSCRIPT_QUERY_MAX_RESPONSE_BYTES
      });

  if (hasTurnId) {
    const turnId = typeof input.turnId === 'number'
      ? parseIntInRange(input.turnId, 'turnId', { min: 0, max: 100_000 })
      : String(input.turnId).trim();
    if (turnId === '') throw queryError('transcript_query_invalid', { field: 'turnId' });
    return markParsedQuery({
      mode: 'turn',
      turnId,
      includeReply: Boolean(input.includeReply),
      roles,
      includeFiles,
      previewChars,
      maxResponseBytes,
      refresh,
      requiresCompleteHistory: typeof turnId === 'number'
    });
  }

  if (hasAnchor) {
    const anchorTurnId = typeof input.anchorTurnId === 'number'
      ? parseIntInRange(input.anchorTurnId, 'anchorTurnId', { min: 0, max: 100_000 })
      : String(input.anchorTurnId).trim();
    const relation = input.relation || 'around';
    if (!RELATIONS.includes(relation)) {
      throw queryError('transcript_query_invalid', { field: 'relation', value: relation });
    }
    if (relation === 'around' && input.limit !== undefined && input.limit !== null) {
      throw queryError('transcript_query_conflict', { fields: ['relation', 'limit'] });
    }
    const beforeCount = relation === 'around'
      ? (input.beforeCount === undefined || input.beforeCount === null
          ? TRANSCRIPT_QUERY_DEFAULT_AROUND
          : parseIntInRange(input.beforeCount, 'beforeCount', { min: 0, max: TRANSCRIPT_QUERY_MAX_LIMIT }))
      : null;
    const afterCount = relation === 'around'
      ? (input.afterCount === undefined || input.afterCount === null
          ? TRANSCRIPT_QUERY_DEFAULT_AROUND
          : parseIntInRange(input.afterCount, 'afterCount', { min: 0, max: TRANSCRIPT_QUERY_MAX_LIMIT }))
      : null;
    const limit = relation === 'around'
      ? null
      : (input.limit === undefined || input.limit === null
          ? TRANSCRIPT_QUERY_DEFAULT_LIMIT
          : parseIntInRange(input.limit, 'limit', { min: 1, max: TRANSCRIPT_QUERY_MAX_LIMIT }));
    const order = input.order || 'chronological';
    if (!ORDERS.includes(order)) throw queryError('transcript_query_invalid', { field: 'order', value: order });
    const includeAnchor = relation === 'around' ? true : Boolean(input.includeAnchor);
    return markParsedQuery({
      mode: 'anchor',
      anchorTurnId,
      relation,
      limit,
      beforeCount,
      afterCount,
      includeAnchor,
      roles,
      order,
      includeFiles,
      previewChars,
      maxResponseBytes,
      refresh,
      requiresCompleteHistory: true
    });
  }

  const cursor = parseTranscriptQueryCursor(input.cursor);
  const tail = hasTail ? parseIntInRange(input.tail, 'tail', { min: 1, max: TRANSCRIPT_QUERY_MAX_LIMIT }) : null;
  const direction = input.direction || (hasTail ? 'backward' : cursor?.direction || 'forward');
  if (!DIRECTIONS.includes(direction)) {
    throw queryError('transcript_query_invalid', { field: 'direction', value: direction });
  }
  const order = input.order || cursor?.order || 'chronological';
  if (!ORDERS.includes(order)) {
    throw queryError('transcript_query_invalid', { field: 'order', value: order });
  }
  const limit = tail !== null
    ? tail
    : (input.limit === undefined || input.limit === null
        ? TRANSCRIPT_QUERY_DEFAULT_LIMIT
        : parseIntInRange(input.limit, 'limit', { min: 1, max: TRANSCRIPT_QUERY_MAX_LIMIT }));
  if (tail !== null && roles !== null && refresh === 'tail') {
    throw queryError('transcript_full_capture_required', { reason: 'tail_with_roles_requires_complete' });
  }
  const requiresCompleteHistory =
    roles !== null ||
    direction === 'forward';
  return markParsedQuery({
    mode: 'page',
    direction,
    tail,
    order,
    roles,
    cursor,
    limit,
    includeFiles,
    previewChars,
    maxResponseBytes,
    refresh,
    requiresCompleteHistory
  });
}

export function matchesTurnRef(turn, turnRef) {
  if (!turn) return false;
  if (typeof turnRef === 'number') {
    return turn.ordinal === turnRef;
  }
  const str = String(turnRef);
  return (
    turn.turnId === str ||
    (turn.identity?.kind === 'provider' && turn.identity.providerMessageId === str)
  );
}

function findTurnIndex(turns, turnRef, { isPartial }) {
  if (typeof turnRef === 'number' && isPartial) {
    throw queryError('transcript_ordinal_requires_complete', { turnId: turnRef });
  }
  return turns.findIndex((t) => matchesTurnRef(t, turnRef));
}

function attachLocalDownload(descriptor, localLookup) {
  const local = localLookup instanceof Map
    ? (localLookup.get(descriptor.fileKey) || null)
    : typeof localLookup === 'function'
      ? localLookup(descriptor.fileKey)
      : null;
  if (!local) return descriptor;
  return Object.freeze({
    ...descriptor,
    localDownload: Object.freeze({
      localArtifactId: local.localArtifactId,
      path: local.path,
      savedAt: local.savedAt,
      bytes: local.bytes,
      sha256: local.sha256
    })
  });
}

function projectTurnForResponse(turn, {
  isPartial,
  filesStateByTurn,
  includeFiles,
  previewChars,
  localLookup
}) {
  const fullText = String(turn.text || '');
  const clippedByPreview = previewChars !== null && fullText.length > previewChars;
  const text = clippedByPreview ? fullText.slice(0, previewChars) : fullText;
  const rawAttachments = Array.isArray(turn.attachments) ? turn.attachments : [];
  const rawArtifacts = Array.isArray(turn.artifacts) ? turn.artifacts : [];
  const filesState =
    filesStateByTurn?.[turn.turnId] ||
    turn.filesState ||
    (rawAttachments.length > 0 || rawArtifacts.length > 0 ? 'observed' : 'enumeration_unverified');
  const out = {
    turnId: turn.turnId,
    ordinal: isPartial ? null : turn.ordinal,
    ...(isPartial ? { windowOrdinal: turn.windowOrdinal ?? null } : {}),
    identity: turn.identity,
    ...(turn.identity?.kind === 'snapshot-local' && isPartial ? { idScope: 'capture-local' } : {}),
    exchangeId: turn.exchangeId ?? null,
    parentTurnId: turn.parentTurnId ?? null,
    role: turn.role,
    rawRole: turn.rawRole ?? null,
    createdAt: turn.createdAt ?? null,
    modelMeta: turn.modelMeta ?? null,
    text,
    ...(clippedByPreview ? { textTruncated: true, fullTextChars: fullText.length } : {}),
    filesState,
    attachmentCount: rawAttachments.length,
    artifactCount: rawArtifacts.length
  };
  if (includeFiles) {
    out.attachments = rawAttachments.map((item) => attachLocalDownload(item, localLookup));
    out.artifacts = rawArtifacts.map((item) => attachLocalDownload(item, localLookup));
  }
  return out;
}

function makeCursor({ sourceKind, identityKey, snapshotHash, captureGeneration, windowId, anchorTurnId, direction, order, filterHash }) {
  if (sourceKind === 'snapshot') {
    return Object.freeze({
      schemaVersion: 2,
      kind: 'snapshot',
      identityKey,
      snapshotHash,
      anchorTurnId,
      direction,
      order,
      filterHash
    });
  }
  return Object.freeze({
    schemaVersion: 2,
    kind: 'live-window',
    identityKey,
    captureGeneration,
    windowId,
    anchorTurnId,
    direction,
    order,
    filterHash
  });
}

function applyResponseByteBudget(projectedTurns, maxResponseBytes, {
  envelopeOverheadBytes = 512,
  admitFromEnd = false
} = {}) {
  const turnBudget = Math.max(256, maxResponseBytes - envelopeOverheadBytes);
  const scanList = admitFromEnd ? projectedTurns.slice().reverse() : projectedTurns;
  const admitted = [];
  let usedBytes = 2; // "[]"
  let truncatedByBytes = false;

  for (let i = 0; i < scanList.length; i += 1) {
    const turn = scanList[i];
    const serialized = JSON.stringify(turn);
    const turnBytes = Buffer.byteLength(serialized, 'utf8') + (admitted.length > 0 ? 1 : 0);
    if (admitted.length > 0 && usedBytes + turnBytes > turnBudget) {
      truncatedByBytes = true;
      break;
    }
    if (admitted.length === 0 && usedBytes + turnBytes > turnBudget) {
      // Always admit at least 1 turn, clipping its text cleanly to fit budget.
      const fullLen = turn.fullTextChars ?? turn.text.length;
      const baseWithoutText = Buffer.byteLength(JSON.stringify({
        ...turn,
        text: '',
        textTruncated: true,
        fullTextChars: fullLen
      }), 'utf8');
      const availableTextBytes = Math.max(16, turnBudget - 2 - baseWithoutText - 16);
      let clippedText = turn.text;
      if (Buffer.byteLength(clippedText, 'utf8') > availableTextBytes) {
        clippedText = clippedText.slice(0, availableTextBytes);
        while (clippedText.length > 16 && Buffer.byteLength(clippedText, 'utf8') > availableTextBytes) {
          clippedText = clippedText.slice(0, Math.max(16, Math.floor(clippedText.length * 0.85)));
        }
      }
      const clipped = {
        ...turn,
        text: clippedText,
        textTruncated: true,
        fullTextChars: fullLen
      };
      admitted.push(clipped);
      usedBytes += Buffer.byteLength(JSON.stringify(clipped), 'utf8');
      truncatedByBytes = true;
      if (i + 1 < scanList.length) break;
      continue;
    }
    admitted.push(turn);
    usedBytes += turnBytes;
  }
  const kept = admitFromEnd ? admitted.reverse() : admitted;
  return { turns: kept, truncatedByBytes };
}

function selectQueryTurns({
  identityKey,
  sourceKind,
  snapshotHash,
  captureGeneration,
  windowId,
  isPartial,
  hasEarlierInSource,
  hasLaterInSource,
  turns,
  query
}) {
  if (isPartial && query.mode === 'page' && query.roles !== null) {
    throw queryError('transcript_full_capture_required', { reason: 'role_filter_requires_complete' });
  }
  if (isPartial && query.mode === 'anchor') {
    throw queryError('transcript_full_capture_required', { reason: 'anchor_query_requires_complete' });
  }

  if (query.mode === 'turn') {
    const idx = findTurnIndex(turns, query.turnId, { isPartial });
    if (idx < 0) throw queryError('transcript_turn_not_found', { turnId: query.turnId });
    const target = turns[idx];
    let selectedRaw = [target];
    if (query.includeReply && target.role === 'user') {
      const paired = [];
      if (target.exchangeId) {
        for (let j = idx + 1; j < turns.length; j += 1) {
          if (turns[j].role === 'assistant' && turns[j].exchangeId === target.exchangeId) {
            paired.push(turns[j]);
          } else if (turns[j].role === 'user') {
            break;
          }
        }
      }
      if (paired.length === 0) {
        for (let j = idx + 1; j < turns.length; j += 1) {
          if (turns[j].role === 'user') break;
          if (turns[j].role === 'assistant') paired.push(turns[j]);
        }
      }
      selectedRaw = [target, ...paired];
    }
    return {
      selectedRaw,
      hasEarlier: idx > 0 || (isPartial && Boolean(hasEarlierInSource)),
      hasLater: idx + selectedRaw.length < turns.length || (isPartial && Boolean(hasLaterInSource)),
      pageMeta: null
    };
  }

  if (query.mode === 'anchor') {
    const anchorIdx = findTurnIndex(turns, query.anchorTurnId, { isPartial });
    if (anchorIdx < 0) throw queryError('transcript_turn_not_found', { anchorTurnId: query.anchorTurnId });
    const roleMatches = (t) => !query.roles || query.roles.includes(t.role);
    const anchorMatches = roleMatches(turns[anchorIdx]);
    if (query.includeAnchor && !anchorMatches) {
      throw queryError('transcript_anchor_filtered_out', { anchorTurnId: turns[anchorIdx].turnId, roles: query.roles });
    }
    let selectedRaw = [];
    let hasEarlier = false;
    let hasLater = false;
    if (query.relation === 'before') {
      const candidates = turns.slice(0, anchorIdx).filter(roleMatches);
      const slice = candidates.slice(Math.max(0, candidates.length - query.limit));
      selectedRaw = query.includeAnchor ? [...slice, turns[anchorIdx]] : slice;
      hasEarlier = candidates.length > slice.length;
      hasLater = anchorIdx + 1 < turns.length;
    } else if (query.relation === 'after') {
      const candidates = turns.slice(anchorIdx + 1).filter(roleMatches);
      const slice = candidates.slice(0, query.limit);
      selectedRaw = query.includeAnchor ? [turns[anchorIdx], ...slice] : slice;
      hasEarlier = anchorIdx > 0;
      hasLater = candidates.length > slice.length;
    } else {
      const beforeAll = turns.slice(0, anchorIdx).filter(roleMatches);
      const afterAll = turns.slice(anchorIdx + 1).filter(roleMatches);
      const beforeSlice = beforeAll.slice(Math.max(0, beforeAll.length - query.beforeCount));
      const afterSlice = afterAll.slice(0, query.afterCount);
      selectedRaw = [...beforeSlice, turns[anchorIdx], ...afterSlice];
      hasEarlier = beforeAll.length > beforeSlice.length;
      hasLater = afterAll.length > afterSlice.length;
    }
    return {
      selectedRaw,
      hasEarlier,
      hasLater,
      pageMeta: null
    };
  }

  // Paginated listing / tail
  const filterHash = computeFilterHash({
    roles: query.roles,
    direction: query.direction,
    order: query.order
  });
  const filtered = query.roles ? turns.filter((t) => query.roles.includes(t.role)) : turns;
  let startIdx = 0;
  let endIdx = filtered.length;

  if (query.cursor) {
    const c = query.cursor;
    if (c.schemaVersion === 2 && c.identityKey !== identityKey) {
      throw queryError('transcript_cursor_mismatch', { reason: 'identity_mismatch' });
    }
    if (c.kind === 'snapshot') {
      if (sourceKind !== 'snapshot' || c.snapshotHash !== snapshotHash) {
        throw queryError('transcript_cursor_mismatch', { reason: 'snapshot_mismatch' });
      }
    } else {
      if (sourceKind !== 'live-window' || c.captureGeneration !== captureGeneration || c.windowId !== windowId) {
        throw queryError('transcript_cursor_mismatch', { reason: 'live_window_expired' });
      }
    }
    if (c.filterHash !== filterHash) {
      throw queryError('transcript_cursor_mismatch', { reason: 'filter_mismatch' });
    }
    const anchorPos = filtered.findIndex((t) => t.turnId === c.anchorTurnId);
    if (anchorPos < 0) {
      throw queryError('transcript_cursor_mismatch', { reason: 'anchor_not_found' });
    }
    if (query.direction === 'forward') {
      startIdx = anchorPos + 1;
      endIdx = Math.min(filtered.length, startIdx + query.limit);
    } else {
      endIdx = anchorPos;
      if (endIdx === 0 && isPartial && hasEarlierInSource) {
        throw queryError('transcript_window_exhausted_full_required', {
          identityKey,
          windowId,
          captureGeneration
        });
      }
      startIdx = Math.max(0, endIdx - query.limit);
    }
  } else if (query.direction === 'backward') {
    endIdx = filtered.length;
    startIdx = Math.max(0, endIdx - query.limit);
  } else {
    startIdx = 0;
    endIdx = Math.min(filtered.length, query.limit);
  }

  return {
    selectedRaw: filtered.slice(startIdx, endIdx),
    hasEarlier: isPartial ? Boolean(hasEarlierInSource) : false,
    hasLater: isPartial ? Boolean(hasLaterInSource) : false,
    pageMeta: { filtered, filterHash, startIdx, endIdx }
  };
}

export function selectTranscriptQueryFileKeys({
  sourceKind = 'snapshot',
  identity,
  snapshotHash = null,
  captureGeneration = 0,
  windowId = null,
  coverage = sourceKind === 'snapshot' ? 'complete' : 'tail-only',
  hasEarlierInSource = false,
  hasLaterInSource = false,
  turns = [],
  query: rawQuery = {}
} = {}) {
  const query = parseTranscriptQuery(rawQuery);
  if (!query.includeFiles) return [];
  const identityKey = typeof identity === 'string' ? identity : formatConversationIdentity(identity);
  const isPartial = sourceKind !== 'snapshot' || coverage !== 'complete';
  const { selectedRaw } = selectQueryTurns({
    identityKey,
    sourceKind,
    snapshotHash,
    captureGeneration,
    windowId,
    isPartial,
    hasEarlierInSource,
    hasLaterInSource,
    turns,
    query
  });
  const keys = new Set();
  for (const turn of selectedRaw) {
    for (const file of turn.attachments || []) {
      if (typeof file?.fileKey === 'string' && file.fileKey) keys.add(file.fileKey);
    }
    for (const file of turn.artifacts || []) {
      if (typeof file?.fileKey === 'string' && file.fileKey) keys.add(file.fileKey);
    }
  }
  return [...keys];
}

export function queryTranscript({
  sourceKind = 'snapshot',
  identity,
  snapshotHash = null,
  captureGeneration = 0,
  windowId = null,
  coverage = sourceKind === 'snapshot' ? 'complete' : 'tail-only',
  hasEarlierInSource = false,
  hasLaterInSource = false,
  turns = [],
  filesStateByTurn = {},
  localArtifactLookup = null,
  query: rawQuery = {}
} = {}) {
  const identityKey = typeof identity === 'string' ? identity : formatConversationIdentity(identity);
  const query = parseTranscriptQuery(rawQuery);
  const isPartial = sourceKind !== 'snapshot' || coverage !== 'complete';

  const selection = selectQueryTurns({
    identityKey,
    sourceKind,
    snapshotHash,
    captureGeneration,
    windowId,
    isPartial,
    hasEarlierInSource,
    hasLaterInSource,
    turns,
    query
  });

  const projectedChrono = selection.selectedRaw.map((turn) => projectTurnForResponse(turn, {
    isPartial,
    filesStateByTurn,
    includeFiles: query.includeFiles,
    previewChars: query.previewChars,
    localLookup: localArtifactLookup
  }));

  const cursorReserveBytes = query.mode === 'page' ? 640 : 0;
  const envelopeOverheadBytes = Buffer.byteLength(JSON.stringify({
    identityKey,
    sourceKind,
    coverage,
    snapshotHash: sourceKind === 'snapshot' ? snapshotHash : null,
    windowId: sourceKind === 'live-window' ? windowId : null,
    captureGeneration: sourceKind === 'live-window' ? captureGeneration : null,
    totalTurns: isPartial ? null : turns.length,
    windowTurnCount: turns.length,
    turns: [],
    hasEarlier: true,
    hasLater: true,
    truncatedByBytes: true,
    nextCursor: null,
    prevCursor: null
  }), 'utf8') + cursorReserveBytes;

  const admitFromEnd = query.mode === 'page'
    ? query.direction === 'backward'
    : (query.mode === 'anchor' && query.relation === 'before');

  const budgeted = applyResponseByteBudget(projectedChrono, query.maxResponseBytes, {
    envelopeOverheadBytes,
    admitFromEnd
  });

  const emittedTurns = query.order === 'reverse'
    ? budgeted.turns.slice().reverse()
    : budgeted.turns;
  const emittedCount = emittedTurns.length;

  let hasEarlier = selection.hasEarlier;
  let hasLater = selection.hasLater;
  let nextCursor = null;
  let prevCursor = null;

  if (query.mode === 'page') {
    const { filtered, filterHash, startIdx, endIdx } = selection.pageMeta;
    let emittedEarliestIdx = startIdx;
    let emittedLatestIdx = endIdx - 1;
    if (emittedCount > 0 && budgeted.truncatedByBytes) {
      const keptIds = new Set(budgeted.turns.map((t) => t.turnId));
      const keptIndices = [];
      for (let i = startIdx; i < endIdx; i += 1) {
        if (keptIds.has(filtered[i].turnId)) keptIndices.push(i);
      }
      if (keptIndices.length > 0) {
        emittedEarliestIdx = keptIndices[0];
        emittedLatestIdx = keptIndices.at(-1);
      }
    }
    hasEarlier = emittedCount > 0
      ? (emittedEarliestIdx > 0 || (isPartial && Boolean(hasEarlierInSource)))
      : (isPartial && Boolean(hasEarlierInSource));
    hasLater = emittedCount > 0
      ? (emittedLatestIdx + 1 < filtered.length || (isPartial && Boolean(hasLaterInSource)))
      : (isPartial && Boolean(hasLaterInSource));

    if (query.direction === 'forward' && hasLater && emittedCount > 0) {
      nextCursor = makeCursor({
        sourceKind,
        identityKey,
        snapshotHash,
        captureGeneration,
        windowId,
        anchorTurnId: filtered[emittedLatestIdx].turnId,
        direction: 'forward',
        order: query.order,
        filterHash
      });
    } else if (query.direction === 'backward' && hasEarlier && emittedCount > 0) {
      nextCursor = makeCursor({
        sourceKind,
        identityKey,
        snapshotHash,
        captureGeneration,
        windowId,
        anchorTurnId: filtered[emittedEarliestIdx].turnId,
        direction: 'backward',
        order: query.order,
        filterHash
      });
    }
    if (query.direction === 'forward' && emittedEarliestIdx > 0 && emittedCount > 0) {
      prevCursor = makeCursor({
        sourceKind,
        identityKey,
        snapshotHash,
        captureGeneration,
        windowId,
        anchorTurnId: filtered[emittedEarliestIdx].turnId,
        direction: 'backward',
        order: query.order,
        filterHash: computeFilterHash({ roles: query.roles, direction: 'backward', order: query.order })
      });
    } else if (query.direction === 'backward' && emittedLatestIdx + 1 < filtered.length && emittedCount > 0) {
      prevCursor = makeCursor({
        sourceKind,
        identityKey,
        snapshotHash,
        captureGeneration,
        windowId,
        anchorTurnId: filtered[emittedLatestIdx].turnId,
        direction: 'forward',
        order: query.order,
        filterHash: computeFilterHash({ roles: query.roles, direction: 'forward', order: query.order })
      });
    }
  } else {
    const droppedByBytes = budgeted.turns.length < projectedChrono.length;
    hasEarlier = hasEarlier || (admitFromEnd && droppedByBytes);
    hasLater = hasLater || (!admitFromEnd && droppedByBytes);
  }

  const result = {
    identityKey,
    sourceKind,
    coverage,
    snapshotHash: sourceKind === 'snapshot' ? snapshotHash : null,
    windowId: sourceKind === 'live-window' ? windowId : null,
    captureGeneration: sourceKind === 'live-window' ? captureGeneration : null,
    totalTurns: isPartial ? null : turns.length,
    windowTurnCount: turns.length,
    turns: emittedTurns,
    hasEarlier,
    hasLater,
    truncatedByBytes: budgeted.truncatedByBytes,
    nextCursor,
    prevCursor
  };
  assertNoForbiddenSecrets(result, { field: 'queryResult' });
  return result;
}
