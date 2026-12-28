import crypto from 'node:crypto';
import { formatConversationIdentity } from './conversation-identity.mjs';
import { assertNoForbiddenSecrets } from './privacy-projection.mjs';
import { TRANSCRIPT_TURN_MAX_TEXT_CHARS, TRANSCRIPT_TURN_ROLES } from './transcript-contract.mjs';

export const TRANSCRIPT_QUERY_DEFAULT_LIMIT = 20;
export const TRANSCRIPT_QUERY_MAX_LIMIT = 100;
export const TRANSCRIPT_QUERY_DEFAULT_AROUND = 2;
export const TRANSCRIPT_SEARCH_PREVIEW_CHARS = 384;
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

export function computeFilterHash({ roles = null, direction = 'forward', order = 'chronological', search, previewChars, flexibleWhitespace } = {}) {
  return sha256(JSON.stringify({
    roles: roles ? [...roles].sort() : null,
    direction,
    order,
    ...(search ? { search, previewChars } : {}),
    ...(flexibleWhitespace ? { flexibleWhitespace: true } : {})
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
    if (
      typeof cursor.snapshotHash !== 'string' || !/^[a-f0-9]{64}$/.test(cursor.snapshotHash) ||
      (cursor.matchStart !== undefined && (!Number.isSafeInteger(cursor.matchStart) || cursor.matchStart < 0))
    ) {
      throw queryError('transcript_cursor_mismatch', { reason: 'invalid_snapshot_hash' });
    }
    return Object.freeze({
      schemaVersion: 2,
      kind: 'snapshot',
      identityKey: cursor.identityKey,
      snapshotHash: cursor.snapshotHash,
      anchorTurnId: cursor.anchorTurnId,
      ...(cursor.matchStart !== undefined ? { matchStart: cursor.matchStart } : {}),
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
  const hasSearch = input.search !== undefined;
  if (input.flexibleWhitespace !== undefined &&
    (typeof input.flexibleWhitespace !== 'boolean' || (input.flexibleWhitespace && !hasSearch))) {
    throw queryError('transcript_query_invalid', { field: 'flexibleWhitespace' });
  }

  if (input.textStart !== undefined && (!hasTurnId || input.includeReply)) {
    throw queryError('transcript_query_conflict', { fields: ['textStart', hasTurnId ? 'includeReply' : 'turnId'] });
  }
  if (hasSearch && (hasTurnId || hasAnchor || input.includeReply)) {
    throw queryError('transcript_query_conflict', { fields: ['search', hasTurnId ? 'turnId' : hasAnchor ? 'anchorTurnId' : 'includeReply'] });
  }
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
  const includeFiles = input.includeFiles !== undefined ? Boolean(input.includeFiles) : !hasSearch;
  const previewChars = input.previewChars === undefined || input.previewChars === null
    ? (hasSearch ? TRANSCRIPT_SEARCH_PREVIEW_CHARS : null)
    : parseIntInRange(input.previewChars, 'previewChars', { min: 16, max: 100_000 });
  if (hasSearch && !searchFitsPreview(input.search, input.flexibleWhitespace, previewChars)) {
    throw queryError('transcript_query_invalid', { field: 'search' });
  }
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
      textStart: input.textStart === undefined ? undefined :
        parseIntInRange(input.textStart, 'textStart', { min: 0, max: TRANSCRIPT_TURN_MAX_TEXT_CHARS }),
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
  if (cursor && hasSearch !== (cursor.matchStart !== undefined)) {
    throw queryError('transcript_cursor_mismatch', { reason: 'filter_mismatch' });
  }
  if (hasSearch && refresh === 'tail') throw queryError('transcript_full_capture_required');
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
    hasSearch ||
    roles !== null ||
    direction === 'forward';
  return markParsedQuery({
    mode: 'page',
    search: input.search,
    ...(input.flexibleWhitespace ? { flexibleWhitespace: true } : {}),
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

export function findTurnIndex(turns, turnRef, { isPartial }) {
  if (typeof turnRef === 'number') {
    if (isPartial) throw queryError('transcript_ordinal_requires_complete', { turnId: turnRef });
    return turns.findIndex(t => t.ordinal === turnRef);
  }
  const exact = turns.findIndex(t => t.turnId === turnRef);
  if (exact >= 0) return exact;
  // A raw provider ID can equal a canonical turn ID outside this window.
  // Only a complete history can rule out the exact match in that case.
  if (isPartial && /^(provider|snapshot-local):/.test(turnRef)) return -1;
  return turns.findIndex(t => t.identity?.kind === 'provider' && t.identity.providerMessageId === turnRef);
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

export function endOffset(text, limit) {
  // A preview length is a JavaScript string offset. Keep surrogate pairs intact.
  const end = Math.min(text.length, limit);
  return end > 0 && text.codePointAt(end - 1) > 0xffff ? end - 1 : end;
}

function prefix(text, end) {
  return text.slice(0, endOffset(text, end));
}

export function passageStart(text, matchStart, width, matchLength) {
  if (matchLength >= width) return matchStart;
  const start = Math.max(0, matchStart - Math.floor((width - matchLength) / 2));
  return start > 0 && text.codePointAt(start - 1) > 0xffff ? start + 1 : start;
}

function excerptStart(text, { matchStart, matchEnd }, { previewChars: width, flexibleWhitespace }, pattern) {
  if (text.length <= width || matchStart === 0) return 0;
  const matchLength = matchEnd - matchStart;
  const start = passageStart(text, matchStart, width, matchLength);
  if (matchLength >= width || start + width >= text.length) return start;

  // Share context between the first and last hits already grouped into
  // this passage. Only inspect the selected excerpt, never the full suffix.
  const end = endOffset(text, start + width);
  let group = text.slice(matchStart, end);
  // A separator that continues past this window belongs to the next passage.
  if (flexibleWhitespace && /\s/u.test(text[end])) group = group.trimEnd();
  let span = matchLength;
  pattern.lastIndex = 0;
  for (let match = pattern.exec(group); match; match = nextTextMatch(group, pattern, match.index)) {
    span = pattern.lastIndex;
  }
  return passageStart(text, matchStart, width, span);
}

// Neither the privacy check nor a passage boundary survives a text change.
const checkedTurns = new WeakMap();
function checkMessageText(turn) {
  const previous = checkedTurns.get(turn);
  if (previous && previous.text === turn.text) return previous;
  assertNoForbiddenSecrets(turn.text, { field: 'turn.text' });
  const checked = { text: turn.text };
  checkedTurns.set(turn, checked);
  return checked;
}

export function searchFitsPreview(search, flexibleWhitespace, width) {
  return typeof search === 'string' && search.length <= TRANSCRIPT_SEARCH_PREVIEW_CHARS &&
    !!search.trim() && search.isWellFormed() && (flexibleWhitespace ? search.replace(/\s+/gu, ' ') : search).length <= width;
}

export function transcriptSearchPattern(search, flexibleWhitespace = false) {
  const literal = search.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
  if (!flexibleWhitespace) return new RegExp(literal, 'giu');
  // A leading space starts at the beginning of a run. Retrying from
  // every character of a long indent would scan it quadratically.
  const start = /^\s/u.test(search) ? '(?<!\\s)' : '';
  return new RegExp(start + literal.replace(/\s+/gu, '\\s+'), 'giu');
}

function nextTextMatch(text, pattern, at) {
  // A repeated phrase can overlap the current one.
  pattern.lastIndex = at + (text.codePointAt(at) > 0xffff ? 2 : 1);
  return pattern.exec(text);
}

export function findTextOccurrence(text, pattern, wanted) {
  pattern.lastIndex = 0;
  let hit = pattern.exec(text);
  for (let occurrence = 1; hit; occurrence++) {
    if (occurrence === wanted) return { matchStart: hit.index, occurrence };
    const next = nextTextMatch(text, pattern, hit.index);
    if (!next && wanted === 'last') return { matchStart: hit.index, occurrence };
    hit = next;
  }
  return null;
}

export function matchFields(matchStart, matchEnd, width, includeEnd) {
  if (!includeEnd) return { matchStart };
  return { matchStart, matchEnd, ...(matchEnd - matchStart > width ? { matchTruncated: true } : {}) };
}

export function textMatchExcerpt(text, pattern, { matchStart, occurrence }, width) {
  pattern.lastIndex = matchStart ?? 0;
  const hit = pattern.exec(text);
  if (!hit || (matchStart !== undefined && hit.index !== matchStart)) return null;
  const textStart = passageStart(text, hit.index, width, hit[0].length);
  const range = matchFields(hit.index, pattern.lastIndex, width, true);
  const next = nextTextMatch(text, pattern, hit.index);
  return {
    textStart, ...range,
    ...(occurrence ? { occurrence } : {}),
    ...(next ? { nextMatchStart: next.index } : {}),
    text: text.slice(textStart, endOffset(text, textStart + width))
  };
}

// A match crossing the right edge can contain at most this many non-space
// units to its left. Keep the whitespace before them for leading separators.
function firstOverlap(text, from, right, nonSpaceChars) {
  for (let i = right - 1; i >= from; i--) {
    if (!/\s/u.test(text[i]) && --nonSpaceChars < 0) return i + 1;
  }
  return from;
}

function* passageOffsets(text, pattern, { search, previewChars, flexibleWhitespace }, from = 0) {
  const nonSpaceChars = flexibleWhitespace && /\s/u.test(search) ? search.replace(/\s+/gu, '').length : 0;
  let right = 0;
  pattern.lastIndex = from;
  let match;
  while ((match = pattern.exec(text))) {
    const matchStart = match.index;
    const matchEnd = pattern.lastIndex;
    let next = matchStart + 1;
    if (matchEnd > right) {
      yield { matchStart, matchEnd };
      const start = passageStart(text, matchStart, previewChars, matchEnd - matchStart);
      right = endOffset(text, start + previewChars);
      if (right === text.length) return;
      if (!nonSpaceChars) next = right - search.length + 1;
      else if (right > matchEnd) next = firstOverlap(text, next, right, nonSpaceChars);
    }
    pattern.lastIndex = text.codePointAt(next - 1) > 0xffff ? next + 1 : next;
  }
}

// Count the whole conversation, but copy only the requested page. Check
// every turn before publishing any part of a previously unknown chat.
export function savedPassages(turns, query, skip, limit) {
  const { search, previewChars, roles } = query;
  const pattern = transcriptSearchPattern(search, query.flexibleWhitespace);
  const hits = [];
  let total = 0;
  for (const turn of turns) {
    checkMessageText(turn);
    const { turnId, role, text } = turn;
    if (!text.isWellFormed()) throw queryError('library_blob_invalid_snapshot');
    if (roles && !roles.includes(role)) continue;
    for (const hit of passageOffsets(text, pattern, query)) {
      if (total++ < skip || hits.length >= limit) continue;
      const textStart = excerptStart(text, hit, query, pattern);
      const excerpt = text.slice(textStart, endOffset(text, textStart + previewChars));
      hits.push({
        turnId, role, textStart, fullTextChars: text.length,
        ...matchFields(hit.matchStart, hit.matchEnd, previewChars, query.flexibleWhitespace),
        text: Buffer.from(excerpt).toString('utf8')
      });
    }
  }
  return { total, hits };
}

// Keep one page, its anchor and one lookahead. Group from the left in
// both directions so that the same matches share a passage.
function searchPassages(turns, query) {
  const { search, previewChars, direction, cursor, limit } = query;
  const pattern = transcriptSearchPattern(search, query.flexibleWhitespace);
  const filterHash = computeFilterHash(query);
  const backward = direction === 'backward';
  let i = backward ? turns.length - 1 : 0;
  if (cursor) {
    i = turns.findIndex(t => t.turnId === cursor.anchorTurnId);
    if (i < 0) throw queryError('transcript_cursor_mismatch');
  }
  const page = [];
  const capacity = limit + 1 + (cursor ? 1 : 0);
  for (; i >= 0 && i < turns.length && page.length < capacity; i += backward ? -1 : 1) {
    const turn = turns[i];
    // Older snapshots can contain a URL whose identifying prefix would
    // disappear from an excerpt. Check before matching, including on misses.
    const checked = checkMessageText(turn);
    const anchor = page.length ? undefined : cursor?.matchStart;
    const remaining = capacity - page.length;
    // Forward pages stop once full. For a backward page, keep only the
    // last matching offsets in a ring the size of the remaining page.
    const offsets = [];
    let count = 0;
    // A literal inside an earlier excerpt is not a passage boundary.
    // Resume directly only from a boundary we actually computed.
    const verified = anchor !== undefined && checked.filterHash === filterHash && checked.offsets.some(hit => hit.matchStart === anchor);
    for (const hit of passageOffsets(turn.text, pattern, query, !backward && verified ? anchor : 0)) {
      if (backward || anchor === undefined || hit.matchStart >= anchor) {
        offsets[count % remaining] = hit;
        count++;
        if (backward ? hit.matchStart === anchor : count === remaining) break;
      }
    }
    const offsetAt = j => offsets[backward ? (count - 1 - j) % remaining : j];
    if (anchor !== undefined && offsetAt(0)?.matchStart !== anchor) throw queryError('transcript_cursor_mismatch');
    if (!backward && offsets.length > 1) {
      checked.filterHash = filterHash;
      checked.offsets = offsets;
    }
    for (let j = 0; j < offsets.length; j++) {
      const hit = offsetAt(j);
      const textStart = excerptStart(turn.text, hit, query, pattern);
      page.push({ ...turn, textStart, ...matchFields(hit.matchStart, hit.matchEnd, previewChars, query.flexibleWhitespace) });
    }
  }
  return backward ? page.reverse() : page;
}

export function turnFilesState(turn, filesStateByTurn) {
  const observed = (Array.isArray(turn.attachments) && turn.attachments.length) ||
    (Array.isArray(turn.artifacts) && turn.artifacts.length);
  return filesStateByTurn?.[turn.turnId] || turn.filesState || (observed ? 'observed' : 'enumeration_unverified');
}

function projectTurnForResponse(turn, {
  isPartial,
  filesStateByTurn,
  includeFiles,
  previewChars,
  requestedStart,
  localLookup
}) {
  const fullText = String(turn.text || '');
  if (turn.matchStart === undefined) checkMessageText(turn);
  const textStart = turn.textStart ?? requestedStart ?? 0;
  const remaining = fullText.slice(textStart);
  const text = previewChars === null ? remaining : prefix(remaining, previewChars);
  const rawAttachments = Array.isArray(turn.attachments) ? turn.attachments : [];
  const rawArtifacts = Array.isArray(turn.artifacts) ? turn.artifacts : [];
  const filesState = turnFilesState(turn, filesStateByTurn);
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
    ...(turn.textStart !== undefined || requestedStart !== undefined ? { textStart } : {}),
    ...(turn.matchStart !== undefined ? { matchStart: turn.matchStart } : {}),
    ...(turn.matchEnd !== undefined ? { matchEnd: turn.matchEnd } : {}),
    ...(turn.matchTruncated ? { matchTruncated: true } : {}),
    ...(text.length < fullText.length ? { textTruncated: true, fullTextChars: fullText.length } : {}),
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

function makeCursor({ sourceKind, identityKey, snapshotHash, captureGeneration, windowId, anchorTurnId, matchStart, direction, order, filterHash }) {
  if (sourceKind === 'snapshot') {
    return Object.freeze({
      schemaVersion: 2,
      kind: 'snapshot',
      identityKey,
      snapshotHash,
      anchorTurnId,
      ...(matchStart !== undefined ? { matchStart } : {}),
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

function jsonBytes(value) {
  return Buffer.byteLength(JSON.stringify(value));
}

export function fitTranscriptPage(turns, pivot, maxBytes, envelope, around = false) {
  // Grow a contiguous range from the requested turn, or the page's leading
  // edge. Measure turns once. The cursors can change size or disappear when
  // the range reaches a boundary, so check the largest possible range first.
  const ranges = [];
  let start = pivot;
  let end = pivot;
  let bytes = 0;
  let left = 0;
  let right = turns.length;
  while (start > left || end < right) {
    const takeLeft = start > left && (end === right || pivot - start < end - pivot);
    const nextStart = takeLeft ? start - 1 : start;
    const nextEnd = takeLeft ? end : end + 1;
    const turn = turns[takeLeft ? nextStart : end];
    const available = around
      ? maxBytes - jsonBytes(envelope(nextStart, nextEnd, nextEnd - nextStart < turns.length))
      : maxBytes;
    const cost = turn.text.length > available - bytes ? Infinity : jsonBytes(turn) + (ranges.length ? 1 : 0);
    if (bytes + cost > available) {
      // A large neighbor closes just its side of an around slice.
      if (!around || !ranges.length) break;
      if (takeLeft) left = start;
      else right = end;
      continue;
    }
    start = nextStart;
    end = nextEnd;
    bytes += cost;
    ranges.push({ start, end, bytes });
  }
  for (const range of ranges.reverse()) {
    const result = envelope(range.start, range.end, range.end - range.start < turns.length);
    if (jsonBytes(result) + range.bytes <= maxBytes) {
      result.turns = turns.slice(range.start, range.end);
      return result;
    }
  }

  const result = envelope(pivot, pivot + (turns.length ? 1 : 0), true);
  if (!turns.length) {
    result.truncatedByBytes = false;
    if (jsonBytes(result) > maxBytes) throw queryError('transcript_query_budget_too_small');
    return result;
  }

  // Only a single turn can be clipped. Account for JSON escaping as well as
  // UTF-8 and never return an empty prefix in place of a nonempty message.
  const turn = turns[pivot];
  // Clipping a search hit could cut out the literal or skip another hit
  // grouped into this passage.
  if (turn.matchStart !== undefined) throw queryError('transcript_query_budget_too_small');
  const clipped = { ...turn, text: '', textTruncated: true, fullTextChars: turn.fullTextChars ?? turn.text.length };
  result.turns.push(clipped);
  const available = maxBytes - jsonBytes(result);
  let low = 0;
  let high = Math.min(available, turn.text.length);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (jsonBytes(prefix(turn.text, mid)) - 2 <= available) low = mid;
    else high = mid - 1;
  }
  clipped.text = prefix(turn.text, low);
  if (!clipped.text) throw queryError('transcript_query_budget_too_small');
  return result;
}

// An exchange ID may be absent or derived on just one side. Prefer direct
// matches and always stop at the next user, including the ordered fallback.
export function pairedAssistantTurns(turns, index) {
  const { exchangeId } = turns[index];
  const ordered = [], paired = [];
  for (let j = index + 1; j < turns.length; j++) {
    const turn = turns[j];
    if (turn.role === 'user') break;
    if (turn.role !== 'assistant') continue;
    ordered.push(turn);
    if (exchangeId && turn.exchangeId === exchangeId) paired.push(turn);
  }
  return paired.length ? paired : ordered;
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
  if (isPartial && query.search) throw queryError('transcript_full_capture_required');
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
    if (query.textStart !== undefined) {
      const { textStart } = query;
      if (textStart > target.text.length || target.text.codePointAt(textStart - 1) > 0xffff) {
        throw queryError('transcript_query_invalid', { field: 'textStart' });
      }
    }
    if (query.includeReply && target.role === 'user') {
      selectedRaw = [target, ...pairedAssistantTurns(turns, idx)];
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
      pivot: query.relation === 'around' ? selectedRaw.indexOf(turns[anchorIdx]) : null,
      hasEarlier,
      hasLater,
      pageMeta: null
    };
  }

  // Paginated listing / tail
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
    if (c.filterHash !== computeFilterHash(query)) {
      throw queryError('transcript_cursor_mismatch', { reason: 'filter_mismatch' });
    }
  }

  const scoped = query.roles ? turns.filter((t) => query.roles.includes(t.role)) : turns;
  const filtered = query.search ? searchPassages(scoped, query) : scoped;
  let startIdx = 0;
  let endIdx = filtered.length;

  if (query.cursor) {
    const c = query.cursor;
    const anchorPos = filtered.findIndex((t) => t.turnId === c.anchorTurnId && t.matchStart === c.matchStart);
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

  if (query.search && query.cursor && startIdx === endIdx) throw queryError('transcript_cursor_mismatch');
  return {
    selectedRaw: filtered.slice(startIdx, endIdx),
    hasEarlier: isPartial ? Boolean(hasEarlierInSource) : false,
    hasLater: isPartial ? Boolean(hasLaterInSource) : false,
    pageMeta: { filtered, startIdx }
  };
}

function selectedFileKeys(selectedRaw) {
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

export function queryTranscript(input = {}) {
  return prepareTranscriptQuery(input).render(input.localArtifactLookup);
}

// Resolve the selection once. Local download metadata can change its byte
// size, so render only after looking up the selected files.
export function prepareTranscriptQuery({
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
  responseMetadata = {},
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

  const selected = selection.selectedRaw;
  const backward = query.direction === 'backward' || query.relation === 'before';
  const pivot = selection.pivot ?? (backward ? Math.max(0, selected.length - 1) : 0);

  function envelope(start, end, truncatedByBytes) {
    const result = {
      ...responseMetadata,
      ...(query.flexibleWhitespace ? { flexibleWhitespace: true } : {}),
      identityKey,
      sourceKind,
      coverage,
      snapshotHash: sourceKind === 'snapshot' ? snapshotHash : null,
      windowId: sourceKind === 'live-window' ? windowId : null,
      captureGeneration: sourceKind === 'live-window' ? captureGeneration : null,
      totalTurns: isPartial ? null : turns.length,
      windowTurnCount: turns.length,
      turns: [],
      hasEarlier: selection.hasEarlier || start > 0,
      hasLater: selection.hasLater || end < selected.length,
      truncatedByBytes,
      nextCursor: null,
      prevCursor: null
    };
    if (!selection.pageMeta || start === end) return result;
    const { filtered, startIdx } = selection.pageMeta;
    const earlier = startIdx + start > 0;
    const later = startIdx + end < filtered.length;
    result.hasEarlier ||= earlier;
    result.hasLater ||= later;
    const cursor = (direction, turn) => makeCursor({
      sourceKind, identityKey, snapshotHash, captureGeneration, windowId,
      anchorTurnId: turn.turnId,
      matchStart: turn.matchStart,
      direction,
      order: query.order,
      filterHash: computeFilterHash({ ...query, direction })
    });
    // A partial window may advertise older history beyond the cached page.
    // Only the next cursor may lead out of the window.
    if (backward ? result.hasEarlier : result.hasLater) {
      result.nextCursor = cursor(query.direction, selected[backward ? start : end - 1]);
    }
    if (backward ? later : earlier) {
      result.prevCursor = cursor(backward ? 'forward' : 'backward', selected[backward ? end - 1 : start]);
    }
    return result;
  }

  return {
    fileKeys: () => query.includeFiles ? selectedFileKeys(selected) : [],
    render(localLookup) {
      const projected = selected.map(turn => projectTurnForResponse(turn, {
        isPartial,
        filesStateByTurn,
        includeFiles: query.includeFiles,
        previewChars: query.previewChars,
        requestedStart: query.textStart,
        localLookup
      }));
      const result = fitTranscriptPage(projected, pivot, query.maxResponseBytes, envelope, query.relation === 'around');
      if (query.order === 'reverse') result.turns.reverse();
      assertNoForbiddenSecrets(result, { field: 'queryResult' });
      return result;
    }
  };
}
