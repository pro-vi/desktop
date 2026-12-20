import crypto from 'node:crypto';
import {
  assertIdentityMatchesLocation,
  formatConversationIdentity,
  identityFromOwnedLocation,
  sameConversationIdentity
} from './conversation-identity.mjs';
import {
  conversationUrlForLocation,
  locationFromConversationUrl,
  projectUrlForLocation
} from './provider-location.mjs';
import { TURN_FILES_STATES } from './conversation-artifact-contract.mjs';
import { getProviderDescriptor } from './providers/descriptors.mjs';
import { makeTranscriptSnapshotV2, parseSnapshotRef } from './library-blob-store.mjs';
import {
  TRANSCRIPT_CAPTURE_REASONS,
  TRANSCRIPT_NORMALIZATION_VERSION_V2,
  deriveWindowComplete,
  normalizeLiveCaptureV2,
  parseConversationCapture
} from './transcript-contract.mjs';

const TRACK_KEYS = Object.freeze(['label', 'tags', 'key', 'identity', 'location']);
// Automatic tracking namespaces fresh sources under a canonical browser-profile
// namespace combined with any provider account/origin scope derived from location.
const AUTO_TRACK_PROFILE_SCOPE_ID = 'profile-main';
const TRANSPORT_CODES = new Set([
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'EPROTO',
  'ETIMEDOUT',
  'ERR_CONNECTION_CLOSED',
  'ERR_CONNECTION_RESET'
]);
const LOGIN_CODES = new Set(['authentication_required', 'login_required', 'not_authenticated']);
const CHALLENGE_CODES = new Set(['captcha_required', 'challenge_required', 'protective_challenge']);
const TAB_CODES = new Set(['page_closed', 'tab_closed', 'tab_not_found', 'target_closed']);
const COMPATIBILITY_CODES = new Set([
  'compatibility_drift',
  'transcript_capture_identity_mismatch',
  'transcript_capture_route_mismatch',
  'invalid_provider_conversation_id'
]);
const NAVIGATION_CODES = new Set([
  'invalid_chatgpt_url',
  'key_vendor_mismatch',
  'recipient_conflict',
  'max_tabs_reached',
  'navigation_failed',
  'tab_busy',
  'timeout_waiting_for_prompt'
]);
const PRECOMMIT_SNAPSHOT_CODES = new Set([
  'transcript_snapshot_content_hash_mismatch',
  'transcript_snapshot_identity_mismatch',
  'transcript_snapshot_origin_mismatch'
]);
const COMMIT_GUARD_REJECTION_CODES = new Set([
  'transcript_commit_stale_generation',
  'transcript_mutation_pending',
  'transcript_source_forgotten',
  'conversation_navigation_changed',
  'transcript_commit_incomplete_capture'
]);
const OBSERVATION_CAPTURE_SOURCES = new Set(['backend', 'dom', 'hybrid', 'archive']);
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

function syncError(code) {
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

function failureReason(error) {
  const explicitCode = String(error?.code || '').trim();
  const message = String(error?.message || '').trim();
  const code = (explicitCode || (
    LOGIN_CODES.has(message) ||
    CHALLENGE_CODES.has(message) ||
    TAB_CODES.has(message) ||
    COMPATIBILITY_CODES.has(message) ||
    NAVIGATION_CODES.has(message)
      ? message
      : ''
  )).toLowerCase();
  const blockedKind = String(error?.data?.kind || error?.blockedKind || '').trim().toLowerCase();
  if (blockedKind === 'login' || LOGIN_CODES.has(code)) return 'login';
  if (['captcha', 'challenge', 'blocked'].includes(blockedKind) || CHALLENGE_CODES.has(code)) return 'challenge';
  if (TAB_CODES.has(code)) return 'tab_closed';
  if (TRANSPORT_CODES.has(code.toUpperCase()) || ['provider_transport', 'browser_transport', 'cdp_disconnected'].includes(code)) {
    return 'provider_transport';
  }
  if (COMPATIBILITY_CODES.has(code)) return 'compatibility_drift';
  if (NAVIGATION_CODES.has(code)) return 'navigation_failed';
  return 'capture_failed';
}

function capturePortFailure(error, phase) {
  const explicitCode = String(error?.code || '');
  if (['transcript_capture_identity_mismatch', 'transcript_capture_route_mismatch'].includes(explicitCode)) {
    return syncError(explicitCode);
  }
  const reason = failureReason(error);
  if (reason !== 'capture_failed') {
    const codeForReason = {
      login: 'login_required',
      challenge: 'challenge_required',
      tab_closed: 'tab_closed',
      navigation_failed: 'navigation_failed',
      provider_transport: 'provider_transport',
      compatibility_drift: 'compatibility_drift'
    };
    return syncError(codeForReason[reason]);
  }
  return syncError(phase === 'navigation' || phase === 'tab' ? 'navigation_failed' : 'capture_failed');
}

function isProvablyPrecommitSnapshotFailure(error) {
  const code = String(error?.code || error?.message || '');
  return code.startsWith('library_blob_') || PRECOMMIT_SNAPSHOT_CODES.has(code);
}

function isCommitGuardRejection(error) {
  const code = String(error?.code || error?.message || '');
  return COMMIT_GUARD_REJECTION_CODES.has(code);
}

function isV2CapturePayload(value) {
  if (!isRecord(value)) return false;
  return (
    isRecord(value.completeness) ||
    typeof value.complete === 'boolean' ||
    Array.isArray(value.turns) ||
    isRecord(value.normalized) ||
    isRecord(value.normalizedTranscript) ||
    typeof value.captureSource === 'string'
  );
}

export function normalizeObservationCaptureSource(value) {
  if (value === 'backend-api') return 'backend';
  if (typeof value === 'string' && OBSERVATION_CAPTURE_SOURCES.has(value)) return value;
  return 'dom';
}

export function extractNormalizedLiveCaptureV2(captured, identity) {
  const preNormalized = captured?.normalized || captured?.normalizedTranscript || null;
  if (
    preNormalized &&
    preNormalized.normalizationVersion === TRANSCRIPT_NORMALIZATION_VERSION_V2 &&
    Array.isArray(preNormalized.turns) &&
    preNormalized.turns.length > 0
  ) {
    return preNormalized;
  }
  const rawTurns = Array.isArray(captured?.turns)
    ? captured.turns
    : Array.isArray(captured?.rawTurns)
      ? captured.rawTurns
      : [];
  return normalizeLiveCaptureV2({ identity, rawTurns });
}

export function buildFilesStateByTurn(normalized, rawFilesStateByTurn = null) {
  const sourceMap = isRecord(rawFilesStateByTurn) ? rawFilesStateByTurn : null;
  const filesStateByTurn = {};
  for (const turn of normalized.turns) {
    const candidateState = sourceMap && Object.hasOwn(sourceMap, turn.turnId)
      ? sourceMap[turn.turnId]
      : null;
    filesStateByTurn[turn.turnId] =
      typeof candidateState === 'string' && TURN_FILES_STATES.includes(candidateState)
        ? candidateState
        : (turn.attachments.length > 0 || turn.artifacts.length > 0 ? 'observed' : 'verified_empty');
  }
  return filesStateByTurn;
}

export function buildLiveCaptureSnapshotV2(captured, {
  identity,
  expectedDocumentUrl = null,
  now = () => new Date().toISOString()
} = {}) {
  const normalized = extractNormalizedLiveCaptureV2(captured, identity);
  const completeness = isRecord(captured?.completeness)
    ? {
        topBoundaryVerified: Boolean(captured.completeness.topBoundaryVerified),
        bottomBoundaryVerified: Boolean(captured.completeness.bottomBoundaryVerified),
        branchVerified: Boolean(captured.completeness.branchVerified),
        continuityVerified: Boolean(captured.completeness.continuityVerified),
        byteBudgetExceeded: Boolean(captured.completeness.byteBudgetExceeded),
        paginationMetadataValid: Boolean(captured.completeness.paginationMetadataValid)
      }
    : {
        topBoundaryVerified: true,
        bottomBoundaryVerified: true,
        branchVerified: true,
        continuityVerified: true,
        byteBudgetExceeded: false,
        paginationMetadataValid: true
      };

  const providerIdCount = normalized.turns.filter((turn) => turn?.identity?.kind === 'provider').length;
  const rawEvidence = isRecord(captured?.evidence) ? captured.evidence : null;
  const hasValidRawEvidence =
    rawEvidence &&
    exactKeys(rawEvidence, CAPTURE_EVIDENCE_KEYS) &&
    rawEvidence.topBoundary === true &&
    rawEvidence.bottomBoundary === true &&
    rawEvidence.orderedWindowStitching === true &&
    Number.isSafeInteger(rawEvidence.scrollPasses) && rawEvidence.scrollPasses >= 0 &&
    Number.isSafeInteger(rawEvidence.windowCount) && rawEvidence.windowCount >= 1 &&
    Number.isSafeInteger(rawEvidence.byteCount) && rawEvidence.byteCount >= 0 &&
    rawEvidence.messageCount === normalized.turns.length &&
    rawEvidence.providerIdCount === providerIdCount;
  const captureEvidence = hasValidRawEvidence
    ? rawEvidence
    : {
        topBoundary: Boolean(completeness.topBoundaryVerified),
        bottomBoundary: Boolean(completeness.bottomBoundaryVerified),
        orderedWindowStitching: Boolean(completeness.continuityVerified),
        scrollPasses: Number.isSafeInteger(rawEvidence?.scrollPasses) && rawEvidence.scrollPasses >= 0 ? rawEvidence.scrollPasses : 0,
        windowCount: Number.isSafeInteger(rawEvidence?.windowCount) && rawEvidence.windowCount >= 1 ? rawEvidence.windowCount : 1,
        messageCount: normalized.turns.length,
        providerIdCount,
        byteCount: Math.max(0, Number(normalized.characterCount) || 0)
      };

  const filesStateByTurn = buildFilesStateByTurn(normalized, captured?.filesStateByTurn);
  const captureSource = normalizeObservationCaptureSource(captured?.captureSource);
  const conversationUrl =
    (typeof captured?.conversationUrl === 'string' && captured.conversationUrl.trim() ? captured.conversationUrl.trim() : null) ||
    (typeof captured?.documentUrl === 'string' && captured.documentUrl.trim() ? captured.documentUrl.trim() : null) ||
    expectedDocumentUrl;
  const capturedAt = typeof captured?.capturedAt === 'string' && captured.capturedAt.trim()
    ? captured.capturedAt.trim()
    : now();

  const snapshot = makeTranscriptSnapshotV2({
    identity,
    normalizedTranscript: normalized,
    origin: {
      kind: 'live-capture',
      conversationUrl,
      captureEvidence
    },
    observation: {
      captureSource,
      completeness,
      filesStateByTurn,
      sources: isRecord(captured?.sources) ? captured.sources : { state: 'none', reason: null },
      toolUse: isRecord(captured?.toolUse) ? captured.toolUse : { state: 'none', reason: null }
    },
    capturedAt
  });

  return {
    normalized,
    snapshot,
    completeness,
    filesStateByTurn,
    captureSource,
    capturedAt,
    observedDocumentUrl: conversationUrl
  };
}

function partialReasonForCapture(captured) {
  if (typeof captured?.reason === 'string' && TRANSCRIPT_CAPTURE_REASONS.includes(captured.reason)) {
    return captured.reason;
  }
  if (captured?.completeness?.byteBudgetExceeded) return 'max_capture_bytes';
  if (captured?.completeness?.topBoundaryVerified === false) return 'conversation_top_not_reached';
  if (captured?.completeness?.bottomBoundaryVerified === false) return 'conversation_generation_active';
  return 'compatibility_drift';
}

function normalizeCaptureForSync(rawCaptured, { source, expectedDocumentUrl }) {
  if (!isRecord(rawCaptured)) {
    throw syncError('capture_failed');
  }
  const isV2 = isV2CapturePayload(rawCaptured);
  const captured = isV2 ? rawCaptured : parseConversationCapture(rawCaptured);

  if (captured.status === 'partial') {
    return { status: 'partial', reason: partialReasonForCapture(captured) };
  }
  if (isV2) {
    const completenessComplete = isRecord(captured.completeness)
      ? deriveWindowComplete(captured.completeness)
      : true;
    if (captured.complete === false || !completenessComplete) {
      return { status: 'partial', reason: partialReasonForCapture(captured) };
    }
  } else if (captured.status !== 'complete') {
    return { status: 'partial', reason: partialReasonForCapture(captured) };
  }

  const built = buildLiveCaptureSnapshotV2(captured, {
    identity: source.identity,
    expectedDocumentUrl
  });

  return {
    status: 'complete',
    normalized: built.normalized,
    snapshot: built.snapshot,
    completeness: built.completeness,
    observedDocumentUrl: built.observedDocumentUrl
  };
}

function tabClosedAfterFailure(tabs, tabId) {
  try {
    tabs.getControllerById(tabId);
    return false;
  } catch (error) {
    return failureReason(error) === 'tab_closed';
  }
}

function assertCapturePort(value) {
  if (!value || typeof value.captureOwnedSource !== 'function') {
    throw syncError('transcript_capture_port_required');
  }
  return value;
}

function assertServiceDependencies(store, blobs) {
  for (const method of [
    'register', 'list', 'getSource', 'beginAttempt', 'commitComplete', 'finishIncomplete', 'forget'
  ]) {
    if (typeof store?.[method] !== 'function') throw syncError('transcript_store_required');
  }
  if (typeof blobs?.putSnapshot !== 'function') throw syncError('transcript_blobs_required');
}

function validateCapturePortDeps({ tabs, providerTabOperations, maxCaptureBytes, navigationTimeoutMs }) {
  if (
    !tabs ||
    typeof tabs.ensureTab !== 'function' ||
    typeof tabs.getControllerById !== 'function'
  ) {
    throw syncError('transcript_tabs_required');
  }
  const captureLimit = Math.floor(Number(maxCaptureBytes));
  if (!Number.isSafeInteger(captureLimit) || captureLimit < 1 || captureLimit > 16 * 1024 * 1024) {
    throw syncError('transcript_capture_limit_invalid');
  }
  const timeoutMs = Math.floor(Number(navigationTimeoutMs));
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10 * 60_000) {
    throw syncError('transcript_navigation_timeout_invalid');
  }
  if (
    !providerTabOperations ||
    typeof providerTabOperations.currentOwnerId !== 'function' ||
    typeof providerTabOperations.reserve !== 'function' ||
    typeof providerTabOperations.release !== 'function'
  ) {
    throw syncError('transcript_tab_operations_required');
  }
  return { captureLimit, timeoutMs };
}

function verifyObservedConversationIdentity(identity, observedUrl, { mismatchCode = null } = {}) {
  if (!observedUrl) return;
  const observedLocation = locationFromConversationUrl(observedUrl, { provider: identity.provider });
  try {
    assertIdentityMatchesLocation(identity, observedLocation);
  } catch (error) {
    if (mismatchCode) throw syncError(mismatchCode);
    throw error;
  }
  const observedIdentity = identityFromOwnedLocation(identity.profileScopeId, observedLocation);
  if (!sameConversationIdentity(observedIdentity, identity)) {
    throw syncError(mismatchCode || 'transcript_capture_identity_mismatch');
  }
}

async function withReservedCaptureTab({
  tabs,
  providerTabOperations,
  identity,
  location,
  source = null,
  key = null,
  requestedTabId = null,
  kind = 'transcript-sync',
  operationSource = 'transcript-library',
  timeoutMs = 30_000,
  mapErrors = false,
  runCapture
}) {
  const effectiveLocation = location || source?.target?.location || null;
  const conversationUrl = conversationUrlForLocation(effectiveLocation);
  if (!conversationUrl || !identity) {
    throw syncError('transcript_capture_source_invalid');
  }
  const descriptor = getProviderDescriptor(identity.provider);
  const resolvedVendorId = descriptor.id || 'chatgpt';
  const resolvedVendorName = descriptor.name || 'ChatGPT';
  const effectiveKey = key || source?.key || `${resolvedVendorId}-query-${identity.providerConversationId.slice(0, 12)}`;
  const ownerId = providerTabOperations.currentOwnerId() || crypto.randomUUID();
  const operation = {
    id: ownerId,
    kind,
    key: effectiveKey,
    source: operationSource,
    phase: 'resolving_tab',
    startedAt: Date.now()
  };
  const acquiredScopes = [];
  const reserveScope = (scope) => {
    if (!scope || acquiredScopes.includes(scope)) return;
    if (providerTabOperations.reserve(scope, operation)) acquiredScopes.push(scope);
  };
  let tabId = null;
  let controller = null;
  try {
    try {
      reserveScope(`key:${effectiveKey}`);
      // A sync may recover the key from a stored source. Recheck both the
      // key and the selected tab before reusing an existing controller.
      const inventory = tabs.listTabs?.() || [];
      const keyedTab = inventory.find((tab) => tab?.key === effectiveKey);
      const requestedTab = requestedTabId && inventory.find((tab) => tab?.id === requestedTabId);
      for (const tab of [keyedTab, requestedTab]) {
        if (tab?.recipient?.kind === 'dot') throw syncError('recipient_conflict');
        if (tab?.vendorId && tab.vendorId !== resolvedVendorId) throw syncError('key_vendor_mismatch');
      }
      const existingTabId = requestedTabId || keyedTab?.id || null;
      if (existingTabId) reserveScope(`tab:${existingTabId}`);
      if (!existingTabId) {
        tabId = await tabs.ensureTab({
          key: effectiveKey,
          name: source?.label || resolvedVendorName,
          url: conversationUrl,
          vendorId: resolvedVendorId,
          vendorName: resolvedVendorName,
          show: false,
          projectUrl: projectUrlForLocation(effectiveLocation)
        });
      } else {
        tabId = existingTabId;
      }
      reserveScope(`tab:${tabId}`);
      controller = tabs.getControllerById(tabId);
    } catch (error) {
      throw mapErrors ? capturePortFailure(error, 'tab') : error;
    }
    if (
      !controller ||
      typeof controller.runExclusive !== 'function' ||
      typeof controller.captureConversation !== 'function'
    ) {
      throw syncError('transcript_capture_controller_invalid');
    }
    try {
      return await controller.runExclusive(async () => {
        if (typeof controller.prepareChatEntry === 'function') {
          try {
            await controller.prepareChatEntry({ chatUrl: conversationUrl, timeoutMs });
          } catch (error) {
            throw mapErrors ? capturePortFailure(error, 'navigation') : error;
          }
        }
        try {
          return await runCapture({ controller, tabId, conversationUrl });
        } catch (error) {
          throw mapErrors ? capturePortFailure(error, 'capture') : error;
        }
      });
    } catch (error) {
      if (mapErrors && tabClosedAfterFailure(tabs, tabId)) throw syncError('tab_closed');
      throw mapErrors ? capturePortFailure(error, 'capture') : error;
    }
  } finally {
    for (const scope of acquiredScopes.reverse()) providerTabOperations.release(scope, ownerId);
  }
}

export function createProviderTranscriptCapturePort({
  tabs,
  providerTabOperations,
  maxCaptureBytes = 4 * 1024 * 1024,
  navigationTimeoutMs = 30_000
} = {}) {
  const { captureLimit, timeoutMs } = validateCapturePortDeps({
    tabs,
    providerTabOperations,
    maxCaptureBytes,
    navigationTimeoutMs
  });

  async function runModeCapture({
    mode,
    identity,
    location,
    source = null,
    key = null,
    tabId: requestedTabId = null,
    show = false,
    kind = `transcript-query-${mode}`,
    operationSource = 'transcript-query',
    mapErrors = false
  } = {}) {
    return await withReservedCaptureTab({
      tabs,
      providerTabOperations,
      identity,
      location,
      source,
      key,
      requestedTabId,
      kind,
      operationSource,
      timeoutMs,
      mapErrors,
      runCapture: async ({ controller, conversationUrl, tabId }) => {
        if (show === true) {
          // A reused tab can still contain a different private conversation.
          const url = await controller.getUrl?.();
          if (!url) throw syncError('conversation_scope_mismatch');
          verifyObservedConversationIdentity(identity, url);
          const presenter = tabs.getWindowById(tabId);
          let shown;
          try {
            shown = presenter.isMinimized?.() ? await presenter.restore() : await presenter.show();
          } catch {
            throw syncError('transcript_tab_show_failed');
          }
          if (shown === false) throw syncError('transcript_tab_show_failed');
        }
        const captured = await controller.captureConversation({
          mode,
          v2: true,
          preferBackend: true,
          identity,
          maxCaptureBytes: captureLimit
        });
        const observedUrl =
          captured?.conversationUrl ||
          captured?.documentUrl ||
          (typeof controller.getUrl === 'function' ? await controller.getUrl().catch(() => null) : null);
        if (observedUrl) {
          verifyObservedConversationIdentity(identity, observedUrl, {
            mismatchCode: mapErrors ? 'transcript_capture_identity_mismatch' : null
          });
        }
        return {
          ...captured,
          conversationUrl: observedUrl || conversationUrl
        };
      }
    });
  }

  async function captureOwnedSource(source) {
    if (!source?.target?.location || !source?.identity || !source?.key) {
      throw syncError('transcript_capture_source_invalid');
    }
    return await runModeCapture({
      mode: 'full',
      identity: source.identity,
      location: source.target.location,
      source,
      key: source.key,
      kind: 'transcript-sync',
      operationSource: 'transcript-library',
      mapErrors: true
    });
  }

  return Object.freeze({
    captureOwnedSource,
    captureTail: (opts) => runModeCapture({ ...opts, mode: 'tail' }),
    captureFull: (opts) => runModeCapture({ ...opts, mode: 'full' })
  });
}

export function createTranscriptSyncService({
  store,
  blobs,
  capture,
  onChanged = null,
  onSourceForgotten = null,
  localArtifactIndex = null,
  tailCache = null,
  providerTabOperations
} = {}) {
  assertServiceDependencies(store, blobs);
  const capturePort = assertCapturePort(capture);
  if (onChanged !== null && typeof onChanged !== 'function') {
    throw syncError('transcript_change_listener_invalid');
  }
  const operationScopes = providerTabOperations;
  if (
    !operationScopes ||
    typeof operationScopes.currentOwnerId !== 'function' ||
    typeof operationScopes.reserve !== 'function' ||
    typeof operationScopes.release !== 'function' ||
    typeof operationScopes.runWithOwner !== 'function'
  ) {
    throw syncError('transcript_tab_operations_required');
  }

  function notifyChanged() {
    if (!onChanged) return;
    try {
      Promise.resolve(onChanged()).catch(() => {});
    } catch {}
  }

  async function changedAfter(operation) {
    const result = await operation;
    notifyChanged();
    return result;
  }

  async function track(input) {
    if (!exactKeys(input, TRACK_KEYS)) throw syncError('transcript_track_invalid');
    return await changedAfter(store.register({
      label: input.label,
      tags: input.tags,
      key: input.key,
      identity: input.identity,
      target: { kind: 'owned-conversation', location: input.location }
    }));
  }

  // Idempotent resolution for automatic tracking keyed strictly by canonical
  // scoped identity (provider, profileScopeId, providerConversationId) so two
  // distinct accounts or origins sharing a provider-local conversation id never
  // alias. A key already bound to a different scoped conversation is never
  // rebound; register-exists races resolve by re-reading the same scoped winner.
  async function resolveSource({
    key,
    location,
    profileScopeId = undefined,
    identity: requestedIdentity = null,
    label = 'Auto-tracked conversation',
    tags = []
  } = {}) {
    const effectiveProfileScopeId =
      (typeof profileScopeId === 'string' && profileScopeId.trim() ? profileScopeId.trim() : null) ||
      (typeof requestedIdentity?.profileScopeId === 'string' && requestedIdentity.profileScopeId.trim()
        ? requestedIdentity.profileScopeId.trim()
        : null) ||
      AUTO_TRACK_PROFILE_SCOPE_ID;
    const identity = identityFromOwnedLocation(effectiveProfileScopeId, location);
    if (requestedIdentity && !sameConversationIdentity(requestedIdentity, identity)) {
      assertIdentityMatchesLocation(requestedIdentity, location);
    }
    const exact = await store.findSource(identity);
    if (exact) return { status: 'resolved', source: exact, created: false };
    const sources = await store.list();
    const sameScoped = sources.find(({ identity: candidate }) => sameConversationIdentity(candidate, identity));
    if (sameScoped) return { status: 'resolved', source: sameScoped, created: false };
    const keyOwner = sources.find((source) => source.key === key);
    if (keyOwner) return { status: 'skipped', reason: 'key-bound-elsewhere', source: null };
    try {
      const source = await changedAfter(store.register({
        label,
        tags,
        key,
        identity,
        target: { kind: 'owned-conversation', location }
      }));
      return { status: 'resolved', source, created: true };
    } catch (error) {
      if (error?.message !== 'transcript_source_exists' && error?.message !== 'transcript_source_key_exists') throw error;
      const raced = await store.findSource(identity) ||
        (await store.list()).find(({ identity: candidate }) => sameConversationIdentity(candidate, identity));
      if (raced) return { status: 'resolved', source: raced, created: false };
      return { status: 'skipped', reason: 'key-bound-elsewhere', source: null };
    }
  }

  async function syncOwnedSource(source, trigger) {
    const expectedDocumentUrl = conversationUrlForLocation(source?.target?.location) || null;
    const attempt = await changedAfter(store.beginAttempt(source.id, trigger));
    const startGen = typeof store.getGenerationState === 'function'
      ? await store.getGenerationState(source.identity)
      : null;

    let rawCaptured;
    try {
      rawCaptured = await capturePort.captureOwnedSource(source);
    } catch (error) {
      return await changedAfter(store.finishIncomplete(attempt.id, {
        kind: 'failed',
        reason: failureReason(error)
      }));
    }

    let prepared;
    try {
      prepared = normalizeCaptureForSync(rawCaptured, { source, expectedDocumentUrl });
    } catch {
      return await changedAfter(store.finishIncomplete(attempt.id, {
        kind: 'failed',
        reason: 'capture_failed'
      }));
    }

    if (prepared.status === 'partial') {
      return await changedAfter(store.finishIncomplete(attempt.id, {
        kind: 'partial',
        reason: prepared.reason
      }));
    }

    let snapshotRef;
    try {
      snapshotRef = await blobs.putSnapshot(prepared.snapshot);
    } catch {
      return await changedAfter(store.finishIncomplete(attempt.id, {
        kind: 'failed',
        reason: 'snapshot_write_failed'
      }));
    }

    const commitGuard = startGen
      ? {
          startGeneration: startGen.mutationGeneration,
          sourceLifetimeId: startGen.sourceLifetimeId,
          expectedDocumentUrl,
          actualDocumentUrl: prepared.observedDocumentUrl,
          completeness: prepared.completeness,
          preserveExistingSnapshotOnSameContent: false
        }
      : null;

    try {
      const committed = await changedAfter(
        store.commitComplete(attempt.id, snapshotRef, prepared.normalized.contentHash, commitGuard)
      );
      if (tailCache && typeof tailCache.evict === 'function') {
        tailCache.evict(formatConversationIdentity(source.identity));
      }
      return committed;
    } catch (error) {
      if (isCommitGuardRejection(error)) {
        await changedAfter(store.finishIncomplete(attempt.id, { kind: 'interrupted' }).catch(() => null));
        throw error;
      }
      if (!isProvablyPrecommitSnapshotFailure(error)) throw error;
      return await changedAfter(store.finishIncomplete(attempt.id, {
        kind: 'failed',
        reason: 'snapshot_write_failed'
      }));
    }
  }

  async function sync(sourceId, trigger = 'manual') {
    if (trigger !== 'manual' && trigger !== 'post-query') {
      throw syncError('transcript_attempt_trigger_invalid');
    }
    const source = await store.getSource(sourceId);
    const ownerId = (
      trigger === 'post-query'
        ? operationScopes.currentOwnerId()
        : null
    ) || crypto.randomUUID();
    const operation = {
      id: ownerId,
      kind: 'transcript-sync',
      key: source.key,
      source: 'transcript-library',
      phase: 'starting_attempt',
      startedAt: Date.now()
    };
    let acquiredKeyScope = false;
    try {
      acquiredKeyScope = operationScopes.reserve(`key:${source.key}`, operation);
      return await operationScopes.runWithOwner(
        ownerId,
        async () => await syncOwnedSource(source, trigger)
      );
    } finally {
      if (acquiredKeyScope) operationScopes.release(`key:${source.key}`, ownerId);
    }
  }

  // Only an assistant turn can verify that the snapshot contains the answer.
  // The turn and character counts still describe the entire conversation.
  async function inspectSnapshot(snapshotRef) {
    const ref = parseSnapshotRef(snapshotRef);
    const snapshot = await blobs.getSnapshot(ref);
    return {
      turnIds: snapshot.turns
        .filter((turn) => turn.role === 'assistant' && turn.identity?.providerMessageId)
        .map((turn) => turn.identity.providerMessageId),
      snapshotPath: blobs.pathFor(ref),
      snapshotHash: ref.hash,
      contentHash: ref.contentHash,
      turnCount: (snapshot.turns || []).length,
      characterCount: Number(snapshot.characterCount) || 0
    };
  }

  async function forget(sourceId) {
    const existing = await store.getSource(sourceId).catch(() => null);
    const rawOutcome = await changedAfter(store.forget(sourceId));
    const revokedLifetimeId = rawOutcome?.revokedLifetimeId || null;
    const identity = existing?.identity || null;
    const identityKey = identity ? formatConversationIdentity(identity) : null;
    if (revokedLifetimeId && typeof tailCache?.invalidateLifetime === 'function') {
      tailCache.invalidateLifetime(revokedLifetimeId);
    }
    if (identityKey && typeof tailCache?.evict === 'function') {
      tailCache.evict(identityKey);
    }
    if (typeof onSourceForgotten === 'function') {
      await Promise.resolve(onSourceForgotten({
        revokedLifetimeId,
        identity,
        identityKey,
        sourceId
      })).catch(() => {});
    }
    if (identity && typeof localArtifactIndex?.removeByIdentity === 'function') {
      await localArtifactIndex.removeByIdentity(identity).catch(() => {});
    }
    if (rawOutcome && typeof rawOutcome === 'object') {
      const { revokedLifetimeId: _revoked, ...publicOutcome } = rawOutcome;
      return publicOutcome;
    }
    return rawOutcome;
  }

  return Object.freeze({
    track,
    resolveSource,
    inspectSnapshot,
    sync,
    list: async () => await store.list(),
    forget
  });
}
