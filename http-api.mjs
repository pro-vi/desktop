import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { URL } from 'node:url';
import crypto from 'node:crypto';
import { DOT_PAGE_FAILURE_REASONS } from './chatgpt-dot-ui.mjs';
import { writeToken, readProjects, writeProjects } from './state.mjs';
import {
  DOT_HTTP_ERROR_STATUS,
  derivedDotKey,
  dotConversationScope,
  initialDotSubmission,
  parseChatGptRecipient,
  parseDotBinding,
  parseDotOperationRequest,
  parseDotCursor,
  parseDotMessageBatch,
  parseDotSubmission,
  parseDotRunFields,
  sameDotBinding,
  assertSameDotBinding
} from './chatgpt-recipient.mjs';
import { parseCompletionEvidence } from './chatgpt-completion-evidence.mjs';
import { modeIntentForResponseModeEvidence, responseModeEvidenceForMessage } from './chatgpt-response-mode.mjs';
import { parseChatGptCompatibilityStatus } from './chatgpt-compatibility.mjs';
import {
  CHATGPT_MODE_INTENTS,
  isChatGptModeIntentOptOut,
  normalizeChatGptModelIntent,
  normalizeChatGptModeIntent,
  normalizePersistedChatGptKeyMeta,
  resolveChatGptChatProfile,
  resolveChatGptQueryProfile
} from './chatgpt-mode-intent.mjs';
import {
  chatGptProjectIdFromUrl,
  conversationUrlForLocation,
  derivedChatKey,
  locationFromConversationUrl,
  locationFromProjectUrl,
  parseChatGptEntryTarget,
  projectUrlForLocation
} from './chatgpt-location.mjs';
import {
  LIBRARY_LOCAL_ID_PATTERN,
  identityFromOwnedLocation,
  parseProfileScopeId,
  providerConversationIdFromOwnedLocation,
  sameConversationIdentity
} from './conversation-identity.mjs';
import {
  parseImportCounts,
  parseImportCursor,
  parseIsoDateTime
} from './conversation-catalog-contract.mjs';
import { parseExportGrantId } from './export-import-grants.mjs';
import { parseTranscriptSourceKey } from './transcript-source-contract.mjs';
import {
  parseConversationArtifactDownloadBatch,
  parseConversationArtifactDownloadOutcome,
  parseConversationArtifactDownloadRequest,
  parseConversationArtifactProvenance
} from './conversation-artifact-contract.mjs';
import {
  ensureArtifactsDir,
  ensureRunArtifactsDir,
  listArtifacts,
  registerArtifact,
  artifactsRoot,
  assertArtifactFileReady
} from './artifact-store.mjs';
import { deleteBundle, getBundle, listBundles, saveBundle } from './bundle-store.mjs';
import { assertWithin } from './orchestrator/security.mjs';
import { CONTEXT_LIMIT_CAPS, prepareQueryContext } from './context-packer.mjs';
import { createRunStore, parseModeReadFailures, parseResponseDebug, parseResponseRecovery, runRecordPath } from './run-store.mjs';
import { createProviderSlotLeases } from './provider-slot-leases.mjs';
import { providerTabOperationEvidence } from './provider-tab-operation-leases.mjs';
import { isTerminalRunStatus } from './run-lifecycle.mjs';
import {
  runFailureFor,
  runFailureLabel,
  runFailureText,
  savedRunSubmission,
  stampRunFailure,
  strongerSubmission
} from './run-failure.mjs';
import { atomicWriteFile, atomicWriteJson } from './fs-utils.mjs';
import {
  catalogHttpStatusForErrorCode,
  transcriptHttpStatusForErrorCode
} from './library-http-errors.mjs';
import { ONESHOT_ERRORS, adapterGeneratesImages, normalizeToolUse, toolUseCounts } from './oneshot-engine.mjs';
import { oneShotAdapterFor } from './oneshot-sites/index.mjs';

function isLoopback(remoteAddress) {
  const a = String(remoteAddress || '');
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

function sendJson(res, code, body) {
  const data = JSON.stringify(body);
  res.writeHead(code, {
    'content-type': 'application/json',
    'cache-control': 'no-store, max-age=0',
    'access-control-allow-origin': 'http://127.0.0.1',
    'access-control-allow-headers': 'authorization, content-type',
    'access-control-allow-methods': 'GET,POST,OPTIONS'
  });
  res.end(data);
  // Per-route tool usage, attached per request after auth (see the handler).
  // Counting here keeps every JSON response — success and error — observable
  // at one exit point without threading context through each route.
  try { res.__agentifyRecordUsage?.(code, Buffer.byteLength(data)); } catch {}
}

async function parseBody(req, { maxBytes = 2_000_000 } = {}) {
  const chunks = [];
  let total = 0;
  for await (const c of req) {
    total += c.length;
    if (total > maxBytes) throw new Error('body_too_large');
    chunks.push(c);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error('invalid_json');
  }
}

function authOk(req, token) {
  const hdr = String(req.headers.authorization || '');
  if (!hdr.startsWith('Bearer ')) return false;
  return hdr.slice('Bearer '.length).trim() === token;
}

// A reconcile timeout with a changed page means the answer likely rendered but
// was not recognised; an unchanged page means nothing new arrived. The detail
// string is the only line most callers read, so it carries that distinction.
function reconcileTimeoutDetail(debug) {
  const base = 'No complete new assistant turn was available before the service hard deadline.';
  if (!debug || debug.pageTextChanged !== true) return base;
  const before = Number.isFinite(debug.preSendPageTextChars) ? debug.preSendPageTextChars : null;
  const now = Number.isFinite(debug.pageTextChars) ? debug.pageTextChars : null;
  const growth = before !== null && now !== null ? ` from ${before} to ${now} chars` : '';
  const count = Number.isFinite(debug.count) ? debug.count : 'unknown';
  return `The page text changed after send${growth} but no complete assistant turn was recognised before the service hard deadline (assistant nodes: ${count}).`;
}

function mapErrorToHttp(error) {
  const msg = String(error?.message || '');
  if (error?.code === 'invalid_conversation_artifact_contract') {
    return { code: 400, body: { error: 'invalid_conversation_artifact_contract', data: error?.data || null } };
  }
  if (msg === 'body_too_large') return { code: 413, body: { error: 'body_too_large' } };
  if (msg === 'invalid_json') return { code: 400, body: { error: 'invalid_json' } };
  if (msg === 'invalid_vendor') return { code: 400, body: { error: 'invalid_vendor', data: error?.data || null } };
  if (msg === 'invalid_artifact_mode') return { code: 400, body: { error: 'invalid_artifact_mode', data: error?.data || null } };
  if (msg === 'model_intent_unsupported') return { code: 400, body: { error: 'model_intent_unsupported', data: error?.data || null } };
  if (Object.hasOwn(ONESHOT_ERRORS, msg)) return { code: ONESHOT_ERRORS[msg].status, body: { error: msg, data: error?.data || null } };
  if (msg === 'invalid_chatgpt_url') return { code: 400, body: { error: 'invalid_chatgpt_url', data: error?.data || null } };
  if (msg === 'chatgpt_location_conflict') return { code: 400, body: { error: 'chatgpt_location_conflict', data: error?.data || null } };
  if (msg === 'chat_url_unsupported_for_image') return { code: 400, body: { error: 'chat_url_unsupported_for_image' } };
  if (msg === 'relative_path_not_allowed') return { code: 400, body: { error: 'relative_path_not_allowed', data: error?.data || null } };
  if (msg === 'missing_url') return { code: 400, body: { error: 'missing_url' } };
  if (msg === 'missing_prompt') return { code: 400, body: { error: 'missing_prompt' } };
  if (msg === 'invalid_run_id') return { code: 400, body: { error: 'invalid_run_id' } };
  if (msg === 'run_id_conflict') return { code: 409, body: { error: 'run_id_conflict' } };
  if (msg === 'missing_attachment_path') return { code: 400, body: { error: 'missing_attachment_path', data: error?.data || null } };
  if (msg === 'missing_context_path') return { code: 400, body: { error: 'missing_context_path', data: error?.data || null } };
  if (msg === 'missing_bundle_name') return { code: 400, body: { error: 'missing_bundle_name' } };
  if (msg === 'bundle_name_too_large') return { code: 400, body: { error: 'bundle_name_too_large' } };
  if (msg === 'bundle_not_found') return { code: 404, body: { error: 'bundle_not_found', data: error?.data || null } };
  if (msg === 'missing_watch_folder_path') return { code: 400, body: { error: 'missing_watch_folder_path' } };
  if (msg === 'missing_watch_folder_name') return { code: 400, body: { error: 'missing_watch_folder_name' } };
  if (msg === 'watch_folder_not_directory') return { code: 400, body: { error: 'watch_folder_not_directory' } };
  if (msg === 'watch_folder_overlaps_existing') return { code: 409, body: { error: 'watch_folder_overlaps_existing' } };
  if (msg === 'watch_folder_cannot_be_filesystem_root') return { code: 400, body: { error: 'watch_folder_cannot_be_filesystem_root' } };
  if (msg === 'watch_folder_not_found') return { code: 404, body: { error: 'watch_folder_not_found' } };
  if (msg === 'prompt_too_large') return { code: 400, body: { error: 'prompt_too_large' } };
  if (msg === 'attachment_upload_failed') return { code: 409, body: { error: 'attachment_upload_failed', data: error?.data || null } };
  if (msg === 'attachment_upload_stalled') return { code: 409, body: { error: 'attachment_upload_stalled', data: error?.data || null } };
  if (msg === 'missing_staged_prompt') return { code: 409, body: { error: 'missing_staged_prompt', data: error?.data || null } };
  if (msg === 'prompt_focus_failed') return { code: 409, body: { error: msg, data: error?.data || null } };
  if (msg === 'prompt_staging_failed') return { code: 409, body: { error: msg, ...stagingFailureFields(error?.data), data: error?.data || null } };
  if (msg === 'send_not_triggered') return { code: 409, body: { error: 'send_not_triggered', data: error?.data || null } };
  if (msg === 'composer_submit_disabled') return { code: 409, body: { error: 'composer_submit_disabled', data: error?.data || null } };
  if (msg === 'submission_not_recorded') return { code: 500, body: { error: 'submission_not_recorded', data: error?.data || null } };
  if (msg === 'shared_chat_materialization_failed') return { code: 409, body: { error: 'shared_chat_materialization_failed', data: error?.data || null } };
  if (msg === 'conversation-not-live-bound') return { code: 409, body: { error: 'conversation-not-live-bound' } };
  if (msg === 'missing_tabId') return { code: 400, body: { error: 'missing_tabId' } };
  if (msg === 'missing_key') return { code: 400, body: { error: 'missing_key' } };
  if (msg === 'missing_run_id') return { code: 400, body: { error: 'missing_run_id' } };
  if (msg === 'run_not_found') return { code: 404, body: { error: 'run_not_found' } };
  if (msg === 'run_not_retryable') return { code: 409, body: { error: 'run_not_retryable' } };
  if (msg === 'run_mode_recheck_unsupported' || msg === 'run_answer_identity_missing' || msg === 'run_metadata_unavailable') return { code: 409, body: { error: msg, data: error?.data || null } };
  if (msg === 'run_wait_unsupported') return { code: 409, body: { error: 'run_wait_unsupported' } };
  if (msg === 'tab_busy') return { code: 409, body: { error: 'tab_busy', data: error?.data || null } };
  if (msg === 'key_vendor_mismatch') return { code: 409, body: { error: 'key_vendor_mismatch' } };
  if (msg === 'tab_not_found') return { code: 404, body: { error: 'tab_not_found' } };
  if (msg === 'selector_conflict') return { code: 400, body: { error: 'selector_conflict', data: error?.data || null } };
  if (msg === 'tab_closed') return { code: 409, body: { error: 'tab_closed' } };
  if (msg === 'default_tab_protected') return { code: 409, body: { error: 'default_tab_protected' } };
  if (msg === 'max_tabs_reached') return { code: 409, body: { error: 'max_tabs_reached' } };
  if (msg === 'rate_limited') return { code: 429, body: { error: 'rate_limited', ...(error?.data || {}) } };
  if (msg === 'query_aborted') return { code: 409, body: { error: 'query_aborted', data: error?.data || null } };
  if (msg === 'timeout_waiting_for_navigation') return { code: 408, body: { error: 'timeout_waiting_for_navigation', data: error?.data || null } };
  if (msg === 'timeout_waiting_for_prompt') return { code: 408, body: { error: 'timeout_waiting_for_prompt', data: error?.data || null } };
  if (msg === 'timeout_waiting_for_response') return { code: 408, body: { error: 'timeout_waiting_for_response', data: error?.data || null } };
  if (msg === 'response_reconcile_timeout') {
    const recovery = parseResponseRecovery(error?.data?.recovery);
    return {
      code: 408,
      body: {
        error: 'response_reconcile_timeout',
        data: {
          label: 'Response reconciliation timed out',
          detail: reconcileTimeoutDetail(parseResponseDebug(error?.data?.responseDebug)),
          conversationUrl: String(error?.data?.conversationUrl || '').trim() || null,
          responseDebug: parseResponseDebug(error?.data?.responseDebug),
          recovery
        }
      }
    };
  }
  if (msg === 'artifacts_folder_open_failed') return { code: 500, body: { error: 'artifacts_folder_open_failed', data: error?.data || null } };
  if (msg === 'artifact_save_failed') return { code: 500, body: { error: 'artifact_save_failed', data: error?.data || null } };
  if (msg === 'research_requires_chatgpt') return { code: 409, body: { error: 'research_requires_chatgpt', data: error?.data || null } };
  if (msg === 'research_mode_activation_failed') return { code: 409, body: { error: 'research_mode_activation_failed', data: error?.data || null } };
  if (msg === 'mode_intent_activation_failed') return { code: 409, body: { error: 'mode_intent_activation_failed', data: error?.data || null } };
  if (msg === 'chat_surface_activation_failed') return { code: 409, body: { error: 'chat_surface_activation_failed', data: error?.data || null } };
  if (msg === 'project_unavailable' || msg === 'run_location_mismatch' || msg === 'read_location_mismatch') return { code: 409, body: { error: msg, data: error?.data || null } };
  if (Object.hasOwn(DOT_HTTP_ERROR_STATUS, msg)) {
    const data = {};
    if (typeof error?.data?.runId === 'string') {
      try { Object.assign(data, { runId: error.data.runId }, parseDotRunFields(error.data)); } catch {}
    }
    if (msg === 'dot_binding_mismatch' && Array.isArray(error?.data?.mismatchedFields)) {
      data.mismatchedFields = error.data.mismatchedFields.filter((field) => ['conversationId', 'roomId', 'peerAeonId', 'accountKey', 'dotUrl'].includes(field));
    }
    if (msg === 'dot_binding_unconfirmed' && DOT_PAGE_FAILURE_REASONS.includes(error?.data?.reason)) data.reason = error.data.reason;
    if (msg === 'dot_message_too_large' && typeof error?.data?.messageId === 'string' && Number.isSafeInteger(error?.data?.requiredChars)) Object.assign(data, { messageId: error.data.messageId, requiredChars: error.data.requiredChars });
    return { code: DOT_HTTP_ERROR_STATUS[msg], body: { error: msg, ...(Object.keys(data).length ? { data } : {}) } };
  }
  if (msg === 'model_intent_activation_failed') return { code: 409, body: { error: 'model_intent_activation_failed', data: error?.data || null } };
  const transcript = transcriptHttpError(error);
  if (transcript.body.error !== 'internal_error') return transcript;
  const catalog = catalogHttpError(error);
  if (catalog.body.error !== 'internal_error') return catalog;
  return null;
}

const TRANSCRIPT_REQUEST_KEYS = Object.freeze({
  track: Object.freeze(['label', 'tags', 'key', 'profileScopeId']),
  sync: Object.freeze(['sourceId']),
  get: Object.freeze(['identity', 'snapshot', 'cursor', 'limit', 'includePaths']),
  forget: Object.freeze(['sourceId', 'confirm'])
});

const CATALOG_REQUEST_KEYS = Object.freeze({
  grant: Object.freeze(['profileScopeId']),
  import: Object.freeze(['grantId', 'profileScopeId']),
  verify: Object.freeze(['identity', 'key']),
  reassign: Object.freeze(['importId', 'newProfileScopeId', 'confirm'])
});
const MAX_CATALOG_IMPORT_SUMMARIES = 100;

function isExactRecord(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function transcriptHttpError(error) {
  const code = String(error?.code || error?.message || '');
  const status = transcriptHttpStatusForErrorCode(code);
  if (status !== null) return { code: status, body: { error: code } };
  return { code: 500, body: { error: 'internal_error' } };
}

async function sendTranscriptResponse(res, operation) {
  try {
    return sendJson(res, 200, await operation());
  } catch (error) {
    const mapped = transcriptHttpError(error);
    return sendJson(res, mapped.code, mapped.body);
  }
}

function catalogHttpError(error) {
  const code = String(error?.code || error?.message || '');
  const status = catalogHttpStatusForErrorCode(code);
  if (status !== null) return { code: status, body: { error: code } };
  return { code: 500, body: { error: 'internal_error' } };
}

async function sendCatalogResponse(res, operation) {
  try {
    return sendJson(res, 200, await operation());
  } catch (error) {
    const mapped = catalogHttpError(error);
    return sendJson(res, mapped.code, mapped.body);
  }
}

function catalogRequestError(code = 'catalog_request_invalid') {
  const error = new Error(code);
  error.code = code;
  return error;
}

function transcriptRequestError(code = 'transcript_request_invalid') {
  const error = new Error(code);
  error.code = code;
  return error;
}

function safeExportGrantOutcome(value, expectedProfileScopeId) {
  if (value?.status === 'cancelled') return { status: 'cancelled' };
  try {
    if (value?.status !== 'granted' || !value.grant || typeof value.grant !== 'object') {
      throw new Error('invalid_grant_outcome');
    }
    const profileScopeId = parseProfileScopeId(value.grant.profileScopeId);
    if (profileScopeId !== expectedProfileScopeId) throw new Error('grant_scope_mismatch');
    return {
      status: 'granted',
      grant: {
        grantId: parseExportGrantId(value.grant.grantId),
        profileScopeId,
        expiresAt: parseIsoDateTime(value.grant.expiresAt, 'grant.expiresAt')
      }
    };
  } catch {
    throw catalogRequestError('catalog_service_unavailable');
  }
}

function safeCatalogImportSummary(value) {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_import');
    if (typeof value.id !== 'string' || !LIBRARY_LOCAL_ID_PATTERN.test(value.id)) throw new Error('invalid_import_id');
    if (!['open', 'complete', 'partial'].includes(value.status)) throw new Error('invalid_import_status');
    if (value.readOnlyReason !== null && value.readOnlyReason !== 'legacy-record-limit') {
      throw new Error('invalid_read_only_reason');
    }
    const profileScopeId = parseProfileScopeId(value.assignment?.profileScopeId);
    if (value.assignment?.confirmed !== true) throw new Error('unconfirmed_scope');
    let suspension = null;
    if (value.suspension !== null) {
      if (!value.suspension || !['interrupted', 'scope-reassigned'].includes(value.suspension.reason)) {
        throw new Error('invalid_suspension');
      }
      suspension = {
        reason: value.suspension.reason,
        observedAt: parseIsoDateTime(value.suspension.observedAt, 'suspension.observedAt')
      };
    }
    return {
      schemaVersion: 1,
      importId: value.id,
      profileScopeId,
      status: value.status,
      readOnlyReason: value.readOnlyReason,
      cursor: parseImportCursor(value.cursor),
      counts: parseImportCounts(value.counts),
      suspension,
      createdAt: parseIsoDateTime(value.createdAt, 'createdAt'),
      updatedAt: parseIsoDateTime(value.updatedAt, 'updatedAt')
    };
  } catch {
    throw catalogRequestError('catalog_service_unavailable');
  }
}

function getTabIdFromUrl(url) {
  const tabId = String(url.searchParams.get('tabId') || '').trim();
  return tabId || null;
}

function envShowTabsDefault() {
  const v = String(process.env.AGENTIFY_DESKTOP_SHOW_TABS || '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

function positiveIntOr(value, fallback, max = Number.POSITIVE_INFINITY) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(1, Math.min(max, Math.floor(n)));
}

function normalizeAbsolutePathList(items, { field } = {}) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(items) ? items : []) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) continue;
    if (!path.isAbsolute(trimmed)) {
      const err = new Error('relative_path_not_allowed');
      err.data = { field: field || null, path: trimmed };
      throw err;
    }
    const resolved = path.resolve(trimmed);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    out.push(resolved);
  }
  return out;
}

function normalizeAbsoluteSinglePath(value, { field } = {}) {
  const trimmed = String(value || '').trim();
  if (!trimmed) return '';
  if (!path.isAbsolute(trimmed)) {
    const err = new Error('relative_path_not_allowed');
    err.data = { field: field || null, path: trimmed };
    throw err;
  }
  return path.resolve(trimmed);
}

async function runExclusive(controller, fn) {
  if (controller && typeof controller.runExclusive === 'function') return await controller.runExclusive(fn);
  return await fn();
}

function normalizeVendorToken(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

// The mode a retry is asked to use instead of the run's own; undefined when
// none is named. For ChatGPT, none skips selection as on a query, and a value
// naming no ChatGPT mode is refused before anything is reserved, with the code
// a one-shot site gives a mode it does not offer. Other vendors take their own
// mode names, lowercased as their queries take them.
function retryModeIntentOverride(value, { vendorId = null } = {}) {
  const token = trimOrNull(value);
  if (!token) return undefined;
  if (vendorId && normalizeVendorToken(vendorId) !== 'chatgpt') return token.toLowerCase();
  if (isChatGptModeIntentOptOut(token)) return null;
  const intent = normalizeChatGptModeIntent(token, { fallback: null });
  if (intent) return intent;
  const err = new Error('mode_intent_unsupported');
  err.data = { vendorId: 'chatgpt', modeIntent: token.slice(0, 60), supported: [...CHATGPT_MODE_INTENTS, 'none'] };
  throw err;
}

function builtinChatGPTVendor() {
  return { id: 'chatgpt', name: 'ChatGPT', url: 'https://chatgpt.com/' };
}

function resolveVendor({ body, vendors = [] } = {}) {
  const raw = String(body?.vendorId || body?.model || '').trim();
  if (!raw) return null;
  const token = normalizeVendorToken(raw);
  const rows = Array.isArray(vendors) ? vendors : [];
  if (!rows.length && token === 'chatgpt') return builtinChatGPTVendor();
  const found = rows.find((item) => {
    const id = normalizeVendorToken(item?.id || '');
    const name = normalizeVendorToken(item?.name || '');
    return token && (token === id || token === name);
  });
  if (!found) {
    const err = new Error('invalid_vendor');
    err.data = { vendor: raw };
    throw err;
  }
  return found;
}

function defaultVendor(vendors = []) {
  const rows = Array.isArray(vendors) ? vendors : [];
  return rows.find((item) => String(item?.id || '').trim() === 'chatgpt') || rows[0] || builtinChatGPTVendor();
}

function trimOrNull(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

// A caller may choose its query's run id, so it can still find the run when
// its own connection ends before the response does.
function parseRequestedRunId(value) {
  if (value === undefined || value === null || value === '') return null;
  const id = String(value).trim().toLowerCase();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) throw new Error('invalid_run_id');
  return id;
}

function assertNoModelIntent(body) {
  const raw = trimOrNull(body?.modelIntent);
  if (!raw) return;
  const err = new Error('model_intent_unsupported');
  err.data = {
    modelIntent: raw,
    normalizedModelIntent: normalizeChatGptModelIntent(raw, { fallback: null }),
    reason: 'modelIntent is per-query only; tab/project defaults must use modeIntent.'
  };
  throw err;
}

function normalizeQueryModelIntent(body, { isChatGpt = true } = {}) {
  const raw = trimOrNull(body?.modelIntent);
  if (!raw) return null;
  if (!isChatGpt) {
    const err = new Error('model_intent_unsupported');
    err.data = {
      modelIntent: raw,
      normalizedModelIntent: normalizeChatGptModelIntent(raw, { fallback: null }),
      reason: 'modelIntent is supported only for ChatGPT query requests.'
    };
    throw err;
  }
  const normalized = normalizeChatGptModelIntent(raw, { fallback: null });
  if (normalized && !body?.imageGeneration) return normalized;
  const err = new Error('model_intent_unsupported');
  err.data = {
    modelIntent: raw,
    normalizedModelIntent: normalized,
    reason: body?.imageGeneration
      ? 'Image-generation requests use modeIntent only; modelIntent is text-query only.'
      : 'Unsupported ChatGPT modelIntent. Supported values are gpt-5.5-pro and gpt-5.4-pro.'
  };
  throw err;
}

function chatGptTabMetaPatch({ projectUrl, modeIntent } = {}) {
  const patch = {};
  if (projectUrl) patch.projectUrl = projectUrl;
  if (modeIntent) patch.modeIntent = modeIntent;
  return patch;
}

function chatGptPersistedMetaPatch({ projectUrl, modeIntent } = {}) {
  const patch = {};
  if (projectUrl) patch.projectUrl = projectUrl;
  if (modeIntent) patch.modeIntent = modeIntent;
  return patch;
}

function listedTabMatchesModeIntent(tab, modeIntent) {
  const expected = normalizeChatGptModeIntent(modeIntent, { fallback: null });
  if (!expected) return true;
  return normalizeChatGptModeIntent(tab?.modeIntent, { fallback: null }) === expected;
}

function listedTabMatchesVendor(tab, vendor) {
  if (!vendor) return true;
  const tabVendor = normalizeVendorToken(tab?.vendorId || '');
  const requestedVendor = normalizeVendorToken(vendor?.id || '');
  if (tabVendor && requestedVendor) return tabVendor === requestedVendor;
  const tabUrl = String(tab?.url || '').trim();
  const requestedUrl = String(vendor?.url || '').trim();
  if (tabUrl && requestedUrl) return tabUrl.startsWith(requestedUrl) || requestedUrl.startsWith(tabUrl);
  return false;
}

function normalizeLocationUrl(value) {
  const text = String(value || '').trim();
  if (!text) return null;
  try {
    return new URL(text).toString();
  } catch {
    return text;
  }
}

function extractConversationUrl(value) {
  const text = normalizeLocationUrl(value);
  if (!text) return null;
  try {
    const parsed = new URL(text);
    return /\/c\/[^/]+\/?$/.test(parsed.pathname) ? parsed.toString() : null;
  } catch {
    return /\/c\/[^/?#]+/.test(text) ? text : null;
  }
}

function extractProjectUrl(value) {
  const text = normalizeLocationUrl(value);
  if (!text) return null;
  try {
    const parsed = new URL(text);
    return /\/project\/?$/.test(parsed.pathname) ? parsed.toString() : null;
  } catch {
    return /\/project\/?$/.test(text) ? text : null;
  }
}

function conversationIdFromUrl(value) {
  try {
    return providerConversationIdFromOwnedLocation(locationFromConversationUrl(value));
  } catch {
    return null;
  }
}

// Throws `code` unless the served URL names the same conversation or project as
// the target. A target or served URL without a readable id fails the check.
function assertServedLocation({ idOf, target, servedUrl, code }) {
  const targetId = idOf(target);
  if (targetId !== null && idOf(servedUrl) === targetId) return;
  const error = new Error(code);
  error.data = { expected: target, servedUrl: servedUrl || null };
  throw error;
}

function stagingMismatchDetail(firstDifference) {
  const base = 'The composer text did not match the requested prompt';
  if (!firstDifference) return `${base}. No prompt was sent.`;
  const where = firstDifference.expected
    ? `${firstDifference.line ? `on line ${firstDifference.line}, ` : ''}starting at ${JSON.stringify(firstDifference.expected)}`
    : 'because the composer held extra text after it';
  return `${base} ${where}. No prompt was sent.`;
}

// promptStaging keeps counts and positions only; `detail` quotes the prompt where the texts differ.
function stagingFailureFields(data) {
  const diff = data?.firstDifference;
  return {
    detail: stagingMismatchDetail(diff),
    promptStaging: data
      ? { expectedChars: data.expectedChars, stagedChars: data.stagedChars, firstDifference: diff ? { at: diff.at, line: diff.line } : null }
      : null
  };
}

function deriveProjectUrlFromConversationUrl(value) {
  const conversationUrl = extractConversationUrl(value);
  if (!conversationUrl) return null;
  try {
    const parsed = new URL(conversationUrl);
    const idx = parsed.pathname.indexOf('/c/');
    const prefix = idx > 0 ? parsed.pathname.slice(0, idx) : '';
    if (!prefix || prefix === '/') return null;
    parsed.pathname = `${prefix}/project`;
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    const match = conversationUrl.match(/^(https?:\/\/[^/]+(?:\/[^/?#]+)+)\/c\/[^/?#]+/);
    return match ? `${match[1]}/project` : null;
  }
}

function locationPatchForPersistence({ url = null, projectUrl = null, conversationUrl = null } = {}) {
  const nextConversationUrl = extractConversationUrl(conversationUrl || url);
  const nextProjectUrl =
    extractProjectUrl(projectUrl || url) ||
    deriveProjectUrlFromConversationUrl(conversationUrl || url) ||
    null;
  const patch = {};
  if (nextConversationUrl) {
    try {
      const location = locationFromConversationUrl(nextConversationUrl);
      patch.location = location;
      patch.projectUrl = projectUrlForLocation(location);
      patch.conversationUrl = conversationUrlForLocation(location);
    } catch {}
  } else if (nextProjectUrl) {
    try {
      const location = locationFromProjectUrl(nextProjectUrl);
      patch.location = location;
      patch.projectUrl = projectUrlForLocation(location);
      patch.conversationUrl = null;
    } catch {}
  }
  return patch;
}

function advisoryTabIdForRequest({ tabs, defaultTabId, body, url, vendors = [], overrideKey = null }) {
  const explicitTabId = (body?.tabId ? String(body.tabId).trim() : '') || getTabIdFromUrl(url) || null;
  if (explicitTabId) return explicitTabId;
  const key = trimOrNull(overrideKey) || trimOrNull(body?.key);
  const rows = Array.isArray(tabs?.listTabs?.()) ? tabs.listTabs() : [];
  if (key) return rows.find((item) => item?.key === key)?.id || null;
  const explicitVendor = resolveVendor({ body, vendors });
  if (!explicitVendor) return defaultTabId;
  const defaultMeta = rows.find((item) => String(item?.id || '') === String(defaultTabId || '')) || null;
  if (listedTabMatchesVendor(defaultMeta, explicitVendor)) return defaultTabId;
  const vendorKey = `vendor:${explicitVendor.id}`;
  return rows.find((item) => item?.key === vendorKey)?.id || null;
}

// beforeEnsureTab(vendor) runs before resolveTab asks for a tab it may open,
// so a caller can refuse a vendor without loading its page.
async function resolveTab({ tabs, defaultTabId, body, url, showTabsByDefault = false, createIfMissing = true, vendors = [], beforeEnsureTab = null }) {
  const tabId = (body?.tabId ? String(body.tabId).trim() : '') || getTabIdFromUrl(url) || null;
  const key = (body?.key ? String(body.key).trim() : '') || null;
  const name = (body?.name ? String(body.name).trim() : '') || null;
  const recipient = Object.hasOwn(body || {}, 'recipient') ? parseChatGptRecipient(body.recipient) : undefined;
  const explicitVendor = recipient?.kind === 'dot' ? builtinChatGPTVendor() : resolveVendor({ body, vendors });
  const vendor = explicitVendor || defaultVendor(vendors);
  if (tabId) return tabId;
  if (key) {
    if (!createIfMissing) {
      const existing = (tabs.listTabs?.() || []).find((t) => t?.key === key);
      if (explicitVendor && existing?.id && !listedTabMatchesVendor(existing, explicitVendor)) throw new Error('key_vendor_mismatch');
      if (existing?.id) return existing.id;
      throw new Error('tab_not_found');
    }
    beforeEnsureTab?.(vendor);
    return await tabs.ensureTab({
      key,
      name,
      show: envShowTabsDefault() || showTabsByDefault,
      url: recipient?.kind === 'dot' ? recipient.dotUrl : vendor?.url,
      vendorId: vendor?.id,
      vendorName: vendor?.name,
      ...(recipient ? { recipient } : {})
    });
  }
  if (explicitVendor) {
    const rows = Array.isArray(tabs.listTabs?.()) ? tabs.listTabs() : [];
    const defaultTab = rows.find((item) => String(item?.id || '') === String(defaultTabId || '')) || null;
    if (listedTabMatchesVendor(defaultTab, explicitVendor)) return defaultTabId;
    if (!createIfMissing) throw new Error('tab_not_found');
    beforeEnsureTab?.(explicitVendor);
    return await tabs.ensureTab({
      key: `vendor:${explicitVendor.id}`,
      name: explicitVendor.name || explicitVendor.id,
      show: envShowTabsDefault() || showTabsByDefault,
      url: explicitVendor.url,
      vendorId: explicitVendor.id,
      vendorName: explicitVendor.name
    });
  }
  return defaultTabId;
}

function getTabMeta(tabs, tabId) {
  const rows = Array.isArray(tabs?.listTabs?.()) ? tabs.listTabs() : [];
  return rows.find((row) => String(row?.id || '') === String(tabId || '')) || null;
}

function contextBudgetForVendor(vendorId) {
  const key = String(vendorId || 'chatgpt').trim().toLowerCase() || 'chatgpt';
  const presets = {
    chatgpt: {
      maxContextChars: 110_000,
      maxFiles: 80,
      maxFileChars: 18_000,
      maxChunkChars: 6_000,
      maxChunksPerFile: 3,
      maxInlineFiles: 18,
      maxAttachmentFiles: 10
    },
    claude: {
      maxContextChars: 140_000,
      maxFiles: 100,
      maxFileChars: 22_000,
      maxChunkChars: 7_500,
      maxChunksPerFile: 3,
      maxInlineFiles: 20,
      maxAttachmentFiles: 12
    },
    gemini: {
      maxContextChars: 90_000,
      maxFiles: 70,
      maxFileChars: 16_000,
      maxChunkChars: 5_500,
      maxChunksPerFile: 3,
      maxInlineFiles: 16,
      maxAttachmentFiles: 10
    },
    aistudio: {
      maxContextChars: 120_000,
      maxFiles: 90,
      maxFileChars: 20_000,
      maxChunkChars: 6_500,
      maxChunksPerFile: 3,
      maxInlineFiles: 18,
      maxAttachmentFiles: 12
    },
    perplexity: {
      maxContextChars: 70_000,
      maxFiles: 55,
      maxFileChars: 12_000,
      maxChunkChars: 4_500,
      maxChunksPerFile: 2,
      maxInlineFiles: 12,
      maxAttachmentFiles: 8
    },
    grok: {
      maxContextChars: 80_000,
      maxFiles: 60,
      maxFileChars: 14_000,
      maxChunkChars: 5_000,
      maxChunksPerFile: 2,
      maxInlineFiles: 14,
      maxAttachmentFiles: 8
    }
  };
  return presets[key] || presets.chatgpt;
}

// Request field -> prepareQueryContext() budget field.
const CONTEXT_BUDGET_FIELDS = {
  maxContextChars: 'maxContextChars',
  maxContextFiles: 'maxFiles',
  maxContextFileChars: 'maxFileChars',
  maxContextChunkChars: 'maxChunkChars',
  maxContextChunksPerFile: 'maxChunksPerFile',
  maxContextInlineFiles: 'maxInlineFiles',
  maxContextAttachments: 'maxAttachmentFiles'
};

function effectiveContextBudget(body, vendorBudget) {
  const budget = {};
  const clampedLimits = {};
  for (const [param, field] of Object.entries(CONTEXT_BUDGET_FIELDS)) {
    const cap = CONTEXT_LIMIT_CAPS[param];
    budget[field] = positiveIntOr(body?.[param], vendorBudget[field], cap);
    const requested = Number(body?.[param]);
    if (Number.isFinite(requested) && Math.floor(requested) > cap) {
      clampedLimits[param] = { requested: Math.floor(requested), applied: cap };
    }
  }
  // Raising the file or chunk size without naming a chunk count asks for the
  // file size to be the limit, so give each file enough chunks to reach it.
  const sizeRequested = positiveIntOr(body?.maxContextFileChars, 0) || positiveIntOr(body?.maxContextChunkChars, 0);
  if (sizeRequested && !positiveIntOr(body?.maxContextChunksPerFile, 0)) {
    budget.maxChunksPerFile = Math.min(
      CONTEXT_LIMIT_CAPS.maxContextChunksPerFile,
      Math.max(budget.maxChunksPerFile, Math.ceil(budget.maxFileChars / budget.maxChunkChars))
    );
  }
  return { budget, clampedLimits };
}

function defaultResearchMeta({ tabId = null, outputDir = null } = {}) {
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

function cloneResearchMeta(researchMeta, { tabId = null, outputDir = null } = {}) {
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

function responseMarkdownContent(text) {
  const body = String(text || '');
  return body.endsWith('\n') ? body : `${body}\n`;
}

// The controller's completion evidence decides which captures may become
// artifacts and receipts. Each flow accepts only the sources that name a final
// surface it understands; a bare nonempty result text qualifies for nothing.
const COMPLETION_EVIDENCE_ALLOWED = Object.freeze({
  query: new Set(['assistant-node', 'image-output', 'structured-recovery']),
  // A research run may also finish through the structured-recovery tail: the
  // controller qualified the recovered final assistant turn, so the recovered
  // report is final output, not a planning surface.
  research: new Set(['deep-research-report', 'structured-recovery'])
});

function completionEvidenceForResult(result, flowKind, recipient = undefined) {
  const allowed = COMPLETION_EVIDENCE_ALLOWED[flowKind];
  const evidence = parseCompletionEvidence(result?.meta?.completionEvidence);
  if (!allowed || !evidence || typeof evidence !== 'object' || Array.isArray(evidence)) return null;
  if (recipient?.kind === 'dot') return null;
  return allowed.has(evidence.source) ? evidence : null;
}

async function writeResearchResponseFile({ outDir, text }) {
  await fs.mkdir(outDir, { recursive: true });
  const responsePath = path.join(outDir, 'response.md');
  await atomicWriteFile(responsePath, responseMarkdownContent(text), { mode: 0o600 });
  return responsePath;
}

async function writeQueryResponseFile({ outDir, text }) {
  await fs.mkdir(outDir, { recursive: true });
  const responsePath = path.join(outDir, 'assistant_response.md');
  await atomicWriteFile(responsePath, responseMarkdownContent(text), { mode: 0o600 });
  return responsePath;
}

// A one-shot answer keeps its plain text and its structured sources beside the
// Markdown answer, so a caller can grade either without re-parsing Markdown.
async function writeOneShotAnswerFiles({ outDir, meta }) {
  const sources = Array.isArray(meta?.sources) ? meta.sources : [];
  const toolUse = normalizeToolUse(meta?.toolUse);
  const responseTextPath = path.join(outDir, 'assistant_response.txt');
  const sourcesPath = path.join(outDir, 'sources.json');
  const toolUsePath = path.join(outDir, 'tool_use.json');
  await atomicWriteFile(responseTextPath, responseMarkdownContent(meta?.plainText || ''), { mode: 0o600 });
  await atomicWriteJson(sourcesPath, { sources }, { mode: 0o600 });
  await atomicWriteJson(toolUsePath, toolUse, { mode: 0o600 });
  return {
    answerSettings: meta?.answerSettings || null,
    modeApplied: meta?.modeApplied || null,
    freshChatUrl: meta?.freshChatUrl || null,
    responseTextPath,
    sourcesPath,
    sourceCount: sources.length,
    attachments: Array.isArray(meta?.attachments) ? meta.attachments : [],
    attachmentDelivery: meta?.attachmentDelivery || null,
    toolUsePath,
    toolUseCounts: toolUseCounts(toolUse),
    // What the engine did to the page beyond typing and sending, so a reader
    // of the record can see it without the result.
    typingAttempts: meta?.sendDebug?.typingAttempts ?? null,
    trimmedTrailingChars: meta?.sendDebug?.trimmedTrailingChars ?? 0,
    draftAttachmentsRemoved: Array.isArray(meta?.draftAttachmentsRemoved) ? meta.draftAttachmentsRemoved : [],
    captureNotes: meta?.captureNotes || null,
    pageNotices: Array.isArray(meta?.pageNotices) ? meta.pageNotices : []
  };
}

async function collectRegisteredArtifacts({
  stateDir,
  tabId,
  tabKey = null,
  vendorId = null,
  runId = null,
  outDir,
  candidates = []
}) {
  const realOutDir = await fs.realpath(outDir);
  const prepared = [];
  for (const item of Array.isArray(candidates) ? candidates : []) {
    if (!item || typeof item !== 'object') continue;
    const rawPath = String(item.filePath || '').trim();
    if (!rawPath) {
      const err = new Error('artifact_save_failed');
      err.data = { reason: 'missing_artifact_path', kind: item?.kind || null };
      throw err;
    }
    let ready = null;
    try {
      ready = await assertArtifactFileReady(rawPath);
    } catch (error) {
      const err = new Error('artifact_save_failed');
      err.data = { reason: String(error?.message || 'artifact_invalid'), kind: item?.kind || null, filePath: path.resolve(rawPath) };
      throw err;
    }
    try {
      assertWithin({ filePath: ready.realFilePath || ready.filePath, allowedRoots: [realOutDir] });
    } catch (error) {
      if (String(error?.message || '') === 'path_not_allowed') {
        const err = new Error('artifact_save_failed');
        err.data = { reason: 'artifact_outside_output_dir', kind: item?.kind || null, filePath: ready.filePath, outDir };
        throw err;
      }
      throw error;
    }
    prepared.push({
      ...item,
      readyFilePath: ready.filePath
    });
  }
  const saved = [];
  for (const item of prepared) {
    const record = await registerArtifact({
      stateDir,
      tabId,
      tabKey,
      vendorId,
      kind: item.kind || 'file',
      filePath: item.readyFilePath,
      originalName: item.originalName || null,
      mime: item.mime || null,
      source: item.source || null,
      meta: {
        ...(item.meta && typeof item.meta === 'object' ? item.meta : {}),
        runId: runId || null
      }
    });
    saved.push(record);
  }
  return saved;
}

async function saveArtifactsForTab({
  stateDir,
  tabs,
  tabId,
  controller,
  mode = 'images',
  maxImages = 6,
  maxFiles = 6
}) {
  const normalizedMode = String(mode || 'images').trim().toLowerCase();
  if (!['images', 'files', 'all'].includes(normalizedMode)) {
    const err = new Error('invalid_artifact_mode');
    err.data = { mode };
    throw err;
  }
  const meta = getTabMeta(tabs, tabId);
  const outDir = await ensureArtifactsDir({
    stateDir,
    tabId,
    tabKey: meta?.key || null,
    vendorId: meta?.vendorId || null
  });
  const realOutDir = await fs.realpath(outDir);
  const candidates = [];

  if ((normalizedMode === 'images' || normalizedMode === 'all') && typeof controller.downloadLastAssistantImages === 'function') {
    const images = await controller.downloadLastAssistantImages({ maxImages, outDir });
    for (const item of images || []) {
      candidates.push({
        kind: 'image',
        filePath: item?.path,
        originalName: item?.name || null,
        mime: item?.mime || null,
        source: item?.source || null,
        meta: { alt: item?.alt || null }
      });
    }
  }

  if ((normalizedMode === 'files' || normalizedMode === 'all') && typeof controller.downloadLastAssistantFiles === 'function') {
    const files = await controller.downloadLastAssistantFiles({ maxFiles, outDir });
    for (const item of files || []) {
      candidates.push({
        kind: 'file',
        filePath: item?.path,
        originalName: item?.name || null,
        mime: item?.mime || null,
        source: item?.source || null,
        meta: null
      });
    }
  }

  const saved = await collectRegisteredArtifacts({
    stateDir,
    tabId,
    tabKey: meta?.key || null,
    vendorId: meta?.vendorId || null,
    outDir: realOutDir,
    candidates
  });

  return { dir: outDir, items: saved };
}

async function registerConversationArtifactOutcome({
  stateDir,
  tabs,
  tabId,
  outDir,
  controllerOutcome
}) {
  const artifactKey = String(controllerOutcome?.artifactKey || '');
  if (controllerOutcome?.status !== 'downloaded') {
    return parseConversationArtifactDownloadOutcome(controllerOutcome);
  }
  const rawPath = String(controllerOutcome.filePath || '').trim();
  try {
    const provenance = parseConversationArtifactProvenance(controllerOutcome.provenance);
    if (provenance.artifactKey !== artifactKey) throw new Error('artifact_key_mismatch');
    const ready = await assertArtifactFileReady(rawPath);
    const realOutDir = await fs.realpath(outDir);
    assertWithin({
      filePath: ready.realFilePath || ready.filePath,
      allowedRoots: [realOutDir]
    });
    const tabMeta = getTabMeta(tabs, tabId);
    const record = await registerArtifact({
      stateDir,
      tabId,
      tabKey: tabMeta?.key || null,
      vendorId: tabMeta?.vendorId || null,
      kind: 'file',
      filePath: ready.realFilePath || ready.filePath,
      originalName: provenance.name,
      mime: controllerOutcome.mime || null,
      source: null,
      meta: { conversationArtifact: provenance }
    });
    return parseConversationArtifactDownloadOutcome({
      status: 'saved',
      artifactKey,
      artifact: {
        id: record.id,
        path: record.path,
        name: record.name,
        mime: record.mime,
        kind: 'file',
        savedAt: record.savedAt
      },
      provenance
    });
  } catch {
    if (rawPath) {
      try {
        assertWithin({
          filePath: path.resolve(rawPath),
          allowedRoots: [path.resolve(outDir)]
        });
        await fs.rm(rawPath, { force: true }).catch(() => {});
      } catch {}
    }
    return parseConversationArtifactDownloadOutcome({
      status: 'download_failed',
      artifactKey,
      reason: 'artifact_invalid'
    });
  }
}

async function exportResearchArtifactsForTab({
  stateDir,
  tabs,
  tabId,
  controller,
  maxFiles = 6,
  timeoutMs = 20_000
}) {
  const meta = getTabMeta(tabs, tabId);
  const outDir = await ensureArtifactsDir({
    stateDir,
    tabId,
    tabKey: meta?.key || null,
    vendorId: meta?.vendorId || null
  });
  const realOutDir = await fs.realpath(outDir);
  const exported = typeof controller.exportResearchReport === 'function'
    ? await controller.exportResearchReport({ maxFiles, outDir, timeoutMs })
    : {
        files: await controller.downloadLastAssistantFiles({ maxFiles, outDir, linkMode: 'export' }),
        exportedMarkdownPath: null,
        state: null
      };
  const candidates = [];
  for (const item of exported?.files || []) {
    candidates.push({
      kind: 'file',
      filePath: item?.path,
      originalName: item?.name || null,
      mime: item?.mime || null,
      source: item?.source || null,
      meta: { role: 'download' }
    });
  }
  const saved = await collectRegisteredArtifacts({
    stateDir,
    tabId,
    tabKey: meta?.key || null,
    vendorId: meta?.vendorId || null,
    outDir: realOutDir,
    candidates
  });
  return {
    dir: outDir,
    items: saved,
    exportState: exported?.state || null,
    exportedMarkdownPath: exported?.exportedMarkdownPath || null
  };
}

function mergeQueryInputs({ bundle, promptPrefix, attachments, contextPaths }) {
  const mergedAttachments = normalizeAbsolutePathList([...(bundle?.attachments || []), ...(attachments || [])], {
    field: 'attachments'
  });
  const mergedContextPaths = normalizeAbsolutePathList([...(bundle?.contextPaths || []), ...(contextPaths || [])], {
    field: 'contextPaths'
  });
  const mergedPrefix = [String(bundle?.promptPrefix || '').trim(), String(promptPrefix || '').trim()].filter(Boolean).join('\n\n');
  return { promptPrefix: mergedPrefix, attachments: mergedAttachments, contextPaths: mergedContextPaths };
}

export function startHttpApi({
  host = '127.0.0.1',
  port,
  token,
  tabs,
  defaultTabId,
  vendors = [],
  serverId,
  stateDir,
  onShow,
  onHide,
  onShutdown,
  onOpenArtifactsFolder,
  onWatchFoldersList,
  onAddWatchFolder,
  onRemoveWatchFolder,
  onOpenWatchFolder,
  onScanWatchFolder,
  getStatus,
  getCompatibilityStatus = () => null,
  getSettings,
  onRuntimeChanged,
  onRunsChanged,
  transcriptSync,
  transcriptRead,
  catalogSync,
  requestExportGrant,
  providerTabOperations,
  idleTabCloseMs = 15 * 60_000,
  idleTabSweepMs = 60_000
}) {
  if (
    typeof providerTabOperations?.assertAvailable !== 'function' ||
    typeof providerTabOperations?.reserve !== 'function' ||
    typeof providerTabOperations?.release !== 'function' ||
    typeof providerTabOperations?.runWithOwner !== 'function'
  ) {
    const error = new Error('http_tab_operations_required');
    error.code = 'http_tab_operations_required';
    throw error;
  }
  const tokenRef = typeof token === 'string' ? { current: token } : token;

  // Persistent key -> { projectUrl, conversationUrl, modeIntent } map.
  let keyMetaByKey = {};
  let keyMetaWriteQueue = Promise.resolve();
  const projectsReady = readProjects(stateDir).then((p) => { keyMetaByKey = p; }).catch(() => {});
  function persistKeyMeta(key, patch) {
    if (!key || !patch) return Promise.resolve(null);
    const operation = keyMetaWriteQueue.catch(() => {}).then(async () => {
      const hasExisting = Object.hasOwn(keyMetaByKey, key);
      const existing = normalizePersistedChatGptKeyMeta(keyMetaByKey[key]);
      const dotPatch = patch.recipient?.kind === 'dot';
      if (dotPatch && hasExisting && existing.recipient?.kind !== 'dot') throw new Error('recipient_conflict');
      if (!dotPatch && existing.recipient?.kind === 'dot') throw new Error('recipient_conflict');
      const updated = normalizePersistedChatGptKeyMeta(dotPatch ? patch : { ...existing, ...patch });
      if (JSON.stringify(existing) === JSON.stringify(updated)) return updated;
      const previous = keyMetaByKey;
      const snapshot = { ...previous, [key]: updated };
      keyMetaByKey = snapshot;
      try {
        await writeProjects(snapshot, stateDir);
      } catch (error) {
        if (dotPatch) {
          keyMetaByKey = previous;
          throw error;
        }
      }
      return updated;
    });
    keyMetaWriteQueue = operation;
    return operation;
  }
  function getPersistedKeyMeta(key) {
    return key ? normalizePersistedChatGptKeyMeta(keyMetaByKey[key]) : null;
  }

  const assertChatTarget = async (body, requestUrl) => {
    await projectsReady;
    const key = body?.key ? String(body.key).trim() : null;
    const tabId = advisoryTabIdForRequest({ tabs, defaultTabId, body, url: requestUrl, vendors });
    const keyedTab = key ? (tabs.listTabs?.() || []).find((row) => row?.key === key) : null;
    if ((key && getPersistedKeyMeta(key)?.recipient?.kind === 'dot') || (keyedTab?.recipient?.kind === 'dot') || (tabId && getTabMeta(tabs, tabId)?.recipient?.kind === 'dot')) throw new Error('recipient_conflict');
  };

  // Per-route tool usage: call count, error count, and cumulative response
  // bytes per HTTP route, persisted to tool-usage.json so how agents use the
  // API stays measurable across restarts without transcripts. responseBytes
  // is the cost proxy for read-shaped tools; query/research output size also
  // lands in each run's artifacts. Liveness/auth transports (/health, OPTIONS,
  // 401/403) and /usage itself are not tool usage and stay uncounted.
  const toolUsagePath = path.join(stateDir, 'tool-usage.json');
  // waitRequestKinds.requests counts /runs/wait requests by
  // "<asked>/<ended>/<runState>", to tell apart the callers behind the route's
  // volume. asked: afterRevision against the run's revision at entry (missing:
  // absent or null; zero: any other value read as 0; current: at or above it).
  // ended: how the request ended (terminal: the run had already ended;
  // immediate: a live run returned without waiting; error:
  // run_status_unconfirmed). runState: whether the run last changed within
  // WAIT_QUIET_MS before entry, or `ended`. maxWaitersOnOneRun is the most
  // requests seen waiting on one run at once.
  const WAIT_ASKED = ['missing', 'zero', 'below', 'current'];
  const WAIT_ENDED = ['terminal', 'immediate', 'change', 'timeout', 'closed', 'error'];
  const WAIT_RUN_STATES = ['fresh', 'quiet', 'ended'];
  const WAIT_QUIET_MS = 10 * 60_000;
  const WAIT_REQUEST_KEYS = new Set(WAIT_ASKED.flatMap((asked) => WAIT_ENDED.flatMap((ended) => WAIT_RUN_STATES
    .filter((runState) => (ended === 'terminal') === (runState === 'ended'))
    .map((runState) => `${asked}/${ended}/${runState}`))));
  const toolUsage = {
    version: 1,
    counts: Object.create(null),
    waitRequestKinds: { since: Date.now(), maxWaitersOnOneRun: 0, requests: {} }
  };
  const addWaitRequests = (key, n) => {
    const requests = toolUsage.waitRequestKinds.requests;
    requests[key] = (requests[key] || 0) + n;
  };
  // Adds stored counts to the ones taken since start, so a request counted
  // before the file loads is not lost; a key outside WAIT_REQUEST_KEYS is dropped.
  const restoreWaitRequestKinds = (stored) => {
    if (!stored || typeof stored !== 'object') return;
    const kinds = toolUsage.waitRequestKinds;
    const since = Number(stored.since);
    if (Number.isFinite(since) && since > 0) kinds.since = Math.min(kinds.since, since);
    kinds.maxWaitersOnOneRun = Math.max(kinds.maxWaitersOnOneRun, Math.floor(Number(stored.maxWaitersOnOneRun) || 0));
    for (const [key, value] of Object.entries(stored.requests || {})) {
      const n = Math.floor(Number(value) || 0);
      if (WAIT_REQUEST_KEYS.has(key) && n > 0) addWaitRequests(key, n);
    }
  };
  let toolUsageWriteQueue = fs.readFile(toolUsagePath, 'utf8')
    .then((raw) => {
      const parsed = JSON.parse(raw);
      restoreWaitRequestKinds(parsed?.waitRequestKinds);
      const counts = parsed && typeof parsed === 'object' ? parsed.counts : null;
      if (!counts || typeof counts !== 'object') return;
      for (const [route, entry] of Object.entries(counts)) {
        if (!entry || typeof entry !== 'object') continue;
        toolUsage.counts[route] = {
          count: Math.max(0, Math.floor(Number(entry.count) || 0)),
          errors: Math.max(0, Math.floor(Number(entry.errors) || 0)),
          responseBytes: Math.max(0, Math.floor(Number(entry.responseBytes) || 0)),
          firstAt: Number(entry.firstAt) || Date.now(),
          lastAt: Number(entry.lastAt) || null
        };
      }
    })
    .catch(() => {});
  // A write gathers a burst for 250 ms and starts at least
  // TOOL_USAGE_WRITE_GAP_MS after the previous one (on the monotonic clock), so
  // a steady stream of calls costs one rewrite per gap. flushToolUsage writes a
  // pending change at once; shutdown drains through it.
  const TOOL_USAGE_WRITE_GAP_MS = 10_000;
  let toolUsageFlushTimer = null;
  let toolUsageLastWriteAt = -Infinity;
  const flushToolUsage = async () => {
    if (toolUsageFlushTimer) {
      clearTimeout(toolUsageFlushTimer);
      toolUsageFlushTimer = null;
      toolUsageLastWriteAt = performance.now();
      toolUsageWriteQueue = toolUsageWriteQueue
        .catch(() => {})
        .then(() => atomicWriteFile(toolUsagePath, `${JSON.stringify(toolUsage, null, 2)}\n`, { mode: 0o600 }))
        .catch(() => {});
    }
    await toolUsageWriteQueue;
  };
  const scheduleToolUsageFlush = () => {
    if (toolUsageFlushTimer) return;
    const delay = Math.max(250, toolUsageLastWriteAt + TOOL_USAGE_WRITE_GAP_MS - performance.now());
    toolUsageFlushTimer = setTimeout(() => { void flushToolUsage(); }, delay);
    toolUsageFlushTimer.unref?.();
  };
  const recordToolUsage = (route, statusCode, responseBytes) => {
    if (!route || route === '/health' || route === '/usage') return;
    const entry = toolUsage.counts[route] || (toolUsage.counts[route] = {
      count: 0,
      errors: 0,
      responseBytes: 0,
      firstAt: Date.now(),
      lastAt: null
    });
    entry.count += 1;
    if (statusCode >= 400) entry.errors += 1;
    entry.responseBytes += Math.max(0, Math.floor(Number(responseBytes) || 0));
    entry.lastAt = Date.now();
    scheduleToolUsageFlush();
  };
  const waitAskedKind = (requested, after, revision) => {
    if (requested === undefined || requested === null) return 'missing';
    if (after === 0) return 'zero';
    return after < revision ? 'below' : 'current';
  };
  const recordWaitRequest = (asked, ended, runState) => {
    const key = `${asked}/${ended}/${runState}`;
    if (!WAIT_REQUEST_KEYS.has(key)) return;
    addWaitRequests(key, 1);
    // A request whose client has gone sends no response, so no route count
    // schedules this write; the write gap makes scheduling again free.
    scheduleToolUsageFlush();
  };
  const noteWaitersOnOneRun = (waiting) => {
    const kinds = toolUsage.waitRequestKinds;
    if (waiting <= kinds.maxWaitersOnOneRun) return;
    kinds.maxWaitersOnOneRun = waiting;
    scheduleToolUsageFlush();
  };

  function liveContinuationError() {
    const error = new Error('conversation-not-live-bound');
    error.code = 'conversation-not-live-bound';
    return error;
  }

  function assertLiveContinuationSelectors(body, requestUrl) {
    const hasSelector = (value) => value !== null && value !== undefined && String(value).trim() !== '';
    if (
      hasSelector(body?.tabId) ||
      hasSelector(body?.model) ||
      hasSelector(body?.vendorId) ||
      hasSelector(body?.projectUrl) ||
      body?.imageGeneration === true ||
      getTabIdFromUrl(requestUrl)
    ) {
      throw liveContinuationError();
    }
  }

  function assertLiveContinuationTab(source, tabMeta) {
    if (
      !source ||
      !tabMeta ||
      tabMeta.key !== source.key ||
      normalizeVendorToken(tabMeta.vendorId || '') !== 'chatgpt'
    ) {
      throw liveContinuationError();
    }
  }

  function assertLiveContinuationTabInventory(source) {
    const rows = tabs.listTabs?.();
    if (!Array.isArray(rows)) throw liveContinuationError();
    const matches = rows.filter((tab) => tab?.key === source?.key);
    if (matches.length > 1) throw liveContinuationError();
    if (matches.length === 1) assertLiveContinuationTab(source, matches[0]);
  }

  function assertLiveContinuationServedRoute(source, requestedUrl, servedUrl) {
    try {
      const sourceIdentity = identityFromOwnedLocation(
        source.identity.profileScopeId,
        source.target.location
      );
      const requestedIdentity = identityFromOwnedLocation(
        source.identity.profileScopeId,
        locationFromConversationUrl(requestedUrl)
      );
      const servedIdentity = identityFromOwnedLocation(
        source.identity.profileScopeId,
        locationFromConversationUrl(servedUrl)
      );
      if (
        sameConversationIdentity(sourceIdentity, source.identity) &&
        sameConversationIdentity(requestedIdentity, source.identity) &&
        sameConversationIdentity(servedIdentity, source.identity)
      ) return;
    } catch {}
    throw liveContinuationError();
  }

  async function requireLiveContinuationBinding({ liveSourceId, key, conversationUrl } = {}) {
    const sourceId = trimOrNull(liveSourceId);
    const requestedUrl = trimOrNull(conversationUrl);
    let sourceKey;
    try {
      sourceKey = parseTranscriptSourceKey(key);
    } catch {
      throw liveContinuationError();
    }
    if (
      !sourceId ||
      !LIBRARY_LOCAL_ID_PATTERN.test(sourceId) ||
      !requestedUrl ||
      !transcriptSync ||
      typeof transcriptSync.list !== 'function'
    ) {
      throw liveContinuationError();
    }
    let requestedLocation;
    try {
      requestedLocation = locationFromConversationUrl(requestedUrl);
    } catch {
      throw liveContinuationError();
    }
    let sources;
    try {
      sources = await transcriptSync.list();
    } catch (error) {
      const code = String(error?.code || error?.message || '');
      if (code === 'transcript_service_unavailable' || code.startsWith('transcript_store_')) {
        const safe = new Error(code);
        safe.code = code;
        throw safe;
      }
      throw liveContinuationError();
    }
    if (!Array.isArray(sources)) throw liveContinuationError();
    const matches = sources.filter((source) => {
      let storedSourceKey;
      try {
        storedSourceKey = parseTranscriptSourceKey(source?.key);
      } catch {
        return false;
      }
      if (
        source?.id !== sourceId ||
        source?.enabled !== true ||
        storedSourceKey !== sourceKey ||
        !source?.identity ||
        source?.target?.kind !== 'owned-conversation' ||
        !source.target.location
      ) return false;
      try {
        const sourceIdentity = identityFromOwnedLocation(
          source.identity.profileScopeId,
          source.target.location
        );
        const requestedIdentity = identityFromOwnedLocation(
          source.identity.profileScopeId,
          requestedLocation
        );
        if (
          !sameConversationIdentity(sourceIdentity, source.identity) ||
          !sameConversationIdentity(requestedIdentity, source.identity)
        ) return false;
        return true;
      } catch {
        return false;
      }
    });
    if (matches.length !== 1) throw liveContinuationError();
    return matches[0];
  }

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
        const resolved = await transcriptSync.resolveSource({ key, location });
        if (resolved?.status !== 'resolved' || !resolved?.source?.id) {
          await attachTranscriptState(runId, { state: 'not_applicable', reason: resolved?.reason || 'source_unresolved' });
          return;
        }
        sourceId = resolved.source.id;
      }
      try {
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
      const { runs } = await runStore.list({ limit: 200 });
      for (const run of runs || []) {
        const transcript = run?.outputManifest?.transcript;
        if (transcript?.state !== 'pending') continue;
        publishRunTranscript({
          runId: run.id,
          liveSourceId: run.logicalRequest?.liveSourceId || null,
          key: run.key,
          conversationUrl: run.conversationUrl,
          providerMessageId: run.responseDebug?.providerMessageId || null
        });
      }
    } catch {}
  }

  // Whether a served URL is a canonical owned conversation — the transcript
  // publication gate. parseChatGptEntryTarget throws on non-conforming
  // conversation ids, so callers route through this instead.
  function isCanonicalConversationUrl(url) {
    try {
      return parseChatGptEntryTarget(url)?.kind === 'canonical-conversation';
    } catch {
      return false;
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

  function persistKeyLocation(key, { url = null, projectUrl = null, conversationUrl = null, sourceUrl = null } = {}) {
    if (!key) return Promise.resolve(null);
    const patch = locationPatchForPersistence({ url, projectUrl, conversationUrl });
    if (!Object.keys(patch).length) return Promise.resolve(null);
    if (sourceUrl && patch.location && patch.conversationUrl) {
      patch.location = { ...patch.location, sourceUrl };
    }
    return Promise.resolve(persistKeyMeta(key, patch)).then(() => patch);
  }

  const runStore = createRunStore(stateDir);
  const unconfirmedRunTerminals = new Set();
  const terminalFailureWaiters = new Map();
  // A run whose last terminal write was rejected cannot publish a durable
  // transition. Wake its waiters with an explicit error instead of leaving them
  // watching a record that still looks active after ownership ended. Only the
  // run's owner knows when its last attempt failed, so each owner calls this.
  const markRunStatusUnconfirmed = (op, tabId) => {
    if (runStore.get(op.id)?.finishedAt) return;
    unconfirmedRunTerminals.add(op.id);
    for (const listener of terminalFailureWaiters.get(op.id) || []) listener();
    setLastOutcome(tabId, {
      status: 'error', kind: op.kind, source: op.source, runId: op.id,
      label: 'Run status unconfirmed',
      detail: 'The final run status could not be saved. The recorded status is stale.',
      finishedAt: Date.now()
    });
    emitRunsChanged();
  };
  const runsSnapshot = ({ includeArchived = false, limit = 100 } = {}) => runStore.list({ includeArchived, limit }).map((run) => (
    unconfirmedRunTerminals.has(run.id)
      ? { ...run, terminalStatusUnconfirmed: true, label: 'Run status unconfirmed' }
      : run
  ));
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
  const runSubmissionRecorder = (runId) => async (state) => {
    const saved = await runStore.patch(runId, { submission: state });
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

  // Governor state (per-desktop instance).
  const providerSlots = createProviderSlotLeases({
    maxSlots: 3,
    onChange: () => emitRuntimeChanged()
  });
  const operationScopes = providerTabOperations;
  const activeQueries = new Map(); // tabId -> runtime status
  const lastOutcomes = new Map(); // tabId -> last finished outcome
  const preProviderStops = new Map(); // runId -> local stop marker before provider send
  const lastQueryAt = new Map(); // tabId -> ms
  let lastAnyQueryAt = 0;
  const bucket = { tokens: null, lastRefillAt: Date.now(), lastCap: null };

  const getGovernor = async () => {
    const s = (await getSettings?.().catch(() => null)) || {};
    const maxInflightQueries = Math.max(1, Number(s.maxInflightQueries || 3) || 3);
    const maxQueriesPerMinute = Math.max(1, Number(s.maxQueriesPerMinute || 12) || 12);
    const minTabGapMs = Math.max(0, Number(s.minTabGapMs || 0) || 0);
    const minGlobalGapMs = Math.max(0, Number(s.minGlobalGapMs || 0) || 0);
    const showTabsByDefault = !!s.showTabsByDefault;
    providerSlots.setMaxSlots(maxInflightQueries);
    return { maxInflightQueries, maxQueriesPerMinute, minTabGapMs, minGlobalGapMs, showTabsByDefault };
  };

  const checkAndConsumePacingBudget = ({ tabId, governor }) => {
    const now = Date.now();
    const lastTab = lastQueryAt.get(tabId) || 0;
    const tabWait = governor.minTabGapMs - (now - lastTab);
    if (tabWait > 0) {
      const err = new Error('rate_limited');
      err.data = { reason: 'tab_gap', retryAfterMs: tabWait };
      throw err;
    }

    const globalWait = governor.minGlobalGapMs - (now - lastAnyQueryAt);
    if (globalWait > 0) {
      const err = new Error('rate_limited');
      err.data = { reason: 'global_gap', retryAfterMs: globalWait };
      throw err;
    }

    // Token bucket (per minute).
    const cap = governor.maxQueriesPerMinute;
    const ratePerMs = cap / 60_000;
    const elapsed = Math.max(0, now - bucket.lastRefillAt);
    if (bucket.tokens == null) bucket.tokens = cap;
    if (bucket.lastCap == null) bucket.lastCap = cap;
    if (cap !== bucket.lastCap) {
      if (cap > bucket.lastCap) bucket.tokens = Math.min(cap, bucket.tokens + (cap - bucket.lastCap));
      else bucket.tokens = Math.min(cap, bucket.tokens);
      bucket.lastCap = cap;
    }
    bucket.tokens = Math.min(cap, bucket.tokens + elapsed * ratePerMs);
    bucket.lastRefillAt = now;

    if (bucket.tokens < 1) {
      const needed = 1 - bucket.tokens;
      const retryAfterMs = Math.ceil(needed / ratePerMs);
      const err = new Error('rate_limited');
      err.data = { reason: 'qpm', retryAfterMs: Math.max(50, retryAfterMs) };
      throw err;
    }

    bucket.tokens -= 1;
    lastQueryAt.set(tabId, now);
    lastAnyQueryAt = now;
  };

  const trimPreview = (value, max = 140) => {
    const text = String(value || '').replace(/\s+/g, ' ').trim();
    if (!text) return '';
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
  };

  const requestSourceForBody = (body) => {
    const raw = String(body?.source || '').trim().toLowerCase();
    if (raw === 'mcp' || raw === 'cli') return 'mcp';
    if (raw === 'ui') return 'ui';
    return 'http';
  };

  const blockedLabelForKind = (kind) => {
    if (kind === 'login') return 'Needs sign-in';
    if (kind === 'captcha') return 'Needs CAPTCHA';
    if (kind === 'blocked') return 'Access blocked';
    if (kind === 'ui') return 'Needs page ready';
    return 'Needs attention';
  };

  // The failure record of a run that ends on this error. Its step is the one
  // stamped where the error was raised (by the controller or engine step that
  // ran, or `finalize` once the provider answered), else the code's
  // registered step. Its submission is the strongest evidence the attempt
  // holds, in memory or saved in its run record.
  const runFailureForError = (error, op) => runFailureFor({
    code: String(error?.message || 'error'),
    step: error?.failureStep || op?.failureStep || null,
    submission: strongerSubmission(error?.failureSubmission, op?.failureSubmission, savedRunSubmission(runRecordForId(op?.id)))
  });

  // The provider call returned, so its send was acknowledged; whatever fails
  // after this fails while this layer finalizes the run.
  const noteProviderReturned = (op) => stampRunFailure(op, { step: 'finalize', submission: 'submitted' });

  const outcomeFromError = (error, op) => {
    const failure = runFailureForError(error, op);
    const outcome = errorOutcome(error, op, failure);
    return { ...outcome, ...runFailureText(failure, outcome) };
  };

  const errorOutcome = (error, op, failure) => {
    const message = String(error?.message || 'error');
    const detail = error?.data || null;
    const base = {
      source: op?.source || 'http',
      kind: op?.kind || 'query',
      finishedAt: Date.now(),
      durationMs: Math.max(0, Date.now() - Number(op?.startedAt || Date.now())),
      failure,
      // The code's registered label; a branch below that names its own wins.
      label: runFailureLabel(failure),
      ...(error?.attachmentDebug ? { attachmentDebug: error.attachmentDebug } : {})
    };
    if (message === 'query_aborted') {
      return {
        ...base,
        status: 'stopped',
        detail: 'Break-glass stop requested.'
      };
    }
    if (message === 'provider_slot_cancelled') {
      return {
        ...base,
        status: 'stopped',
        detail: 'Queued run was stopped before a provider slot opened.'
      };
    }
    if (message === 'timeout_waiting_for_navigation') {
      return {
        ...base,
        status: 'error',
        detail: 'The provider tab did not finish navigation before its deadline.'
      };
    }
    if (message === 'project_unavailable') {
      return {
        ...base,
        status: 'error',
        detail: `ChatGPT refused the project (HTTP ${detail?.status}) for the signed-in account. No prompt was sent. Pass another projectUrl or change defaultProjectUrl.`
      };
    }
    if (message === 'run_location_mismatch') {
      return {
        ...base,
        status: 'error',
        detail: 'The tab was not on the requested project or conversation when the prompt was due. No prompt was sent.'
      };
    }
    if (message === 'timeout_waiting_for_prompt') {
      const kind = String(detail?.kind || '').trim() || 'blocked';
      return {
        ...base,
        status: 'blocked',
        label: blockedLabelForKind(kind),
        detail: kind === 'login'
          ? 'Timed out waiting for sign-in in the provider window; the run ended. Sign in, then retry.'
          : kind === 'captcha'
            ? 'Timed out waiting for CAPTCHA or human verification; the run ended. Complete it, then retry.'
            : 'Timed out waiting for the page to become ready; the run ended. Check the provider tab, then retry.',
        blocked: true,
        blockedKind: kind
      };
    }
    if (message === 'timeout_waiting_for_response') {
      return {
        ...base,
        status: 'error',
        detail: 'The provider did not finish responding in time.',
        conversationUrl: detail?.conversationUrl || null
      };
    }
    if (message === 'response_reconcile_timeout') {
      return {
        ...base,
        status: 'error',
        detail: reconcileTimeoutDetail(parseResponseDebug(detail?.responseDebug)),
        conversationUrl: detail?.conversationUrl || null,
        responseDebug: parseResponseDebug(detail?.responseDebug),
        recovery: parseResponseRecovery(detail?.recovery)
      };
    }
    if (message === 'attachment_upload_failed') {
      return {
        ...base,
        status: 'error',
        label: detail?.reason === 'renderer_exception' ? 'Attachment failed' : 'Attachment rejected',
        detail: detail?.reason === 'renderer_exception'
          ? 'The attachment could not be prepared in the browser before send.'
          : detail?.detail ? `The provider rejected the attachment: ${detail.detail}` : 'The provider rejected the attachment before send.',
        attachmentDebug: error?.attachmentDebug || detail || null
      };
    }
    if (message === 'attachment_upload_stalled') {
      return {
        ...base,
        status: 'error',
        detail: detail?.pendingText ? `Attachment never finished uploading: ${detail.pendingText}` : 'Attachment never finished uploading.',
        attachmentDebug: error?.attachmentDebug || detail || null
      };
    }
    if (Object.hasOwn(ONESHOT_ERRORS, message)) {
      const known = ONESHOT_ERRORS[message];
      return {
        ...base,
        status: 'error',
        detail: known.detail(detail),
        ...(detail?.stage ? { failureStage: detail.stage } : {}),
        ...(detail?.conversationUrl ? { conversationUrl: detail.conversationUrl } : {}),
        ...(known.attachment ? { attachmentDebug: detail || null } : {}),
        // The answer's text, or why the full-size download failed.
        ...(known.imageDebug ? { imageDebug: detail || null } : {})
      };
    }
    if (message === 'missing_staged_prompt') {
      return {
        ...base,
        status: 'error',
        detail: 'The prompt never appeared in the active composer.'
      };
    }
    if (message === 'prompt_focus_failed') {
      return {
        ...base,
        status: 'error',
        detail: 'The composer could not receive typing input. No prompt was sent.'
      };
    }
    if (message === 'prompt_staging_failed') {
      return {
        ...base,
        status: 'error',
        ...stagingFailureFields(detail)
      };
    }
    if (message === 'send_not_triggered') {
      return {
        ...base,
        status: 'error',
        // The ChatGPT controller raises this after a send gesture, the
        // one-shot engine when it clicked nothing.
        detail: failure.submission === 'not-submitted'
          ? 'The send action was never issued. No prompt was sent.'
          : 'The send action was issued, and the provider UI never acknowledged it. The prompt may have reached the provider: check the conversation before sending again.',
        sendDebug: detail?.sendDebug || null
      };
    }
    if (message === 'composer_submit_disabled') {
      return {
        ...base,
        status: 'error',
        detail: 'Send stayed disabled, usually because an attachment never finished uploading. No prompt was sent.'
      };
    }
    if (message === 'submission_not_recorded') {
      return {
        ...base,
        status: 'error',
        detail: `The run record could not be saved before the send${detail?.reason ? ` (${detail.reason})` : ''}, so the send action was not issued. No prompt was sent.`
      };
    }
    if (message === 'rate_limited') {
      return {
        ...base,
        status: 'error',
        detail: detail?.reason ? `Governor blocked this run (${detail.reason}).` : 'Governor blocked this run.'
      };
    }
    if (message === 'tab_busy') {
      return {
        ...base,
        status: 'error',
        detail: 'Another run is already active on this tab.'
      };
    }
    if (message === 'research_requires_chatgpt') {
      return {
        ...base,
        status: 'error',
        detail: 'Research runs only support ChatGPT in this build.'
      };
    }
    if (message === 'research_mode_activation_failed') {
      const triggerAction = detail?.trigger?.action ? String(detail.trigger.action) : null;
      const triggerLabel = detail?.trigger?.label ? trimPreview(detail.trigger.label, 60) : null;
      const stateMenuOpen = typeof detail?.state?.menuOpen === 'boolean' ? detail.state.menuOpen : null;
      const stateDialog = detail?.state?.dialogText ? trimPreview(detail.state.dialogText, 80) : null;
      const stateComposerHint = Array.isArray(detail?.state?.composerHints) && detail.state.composerHints.length
        ? trimPreview(detail.state.composerHints.join(' | '), 100)
        : null;
      const debugSuffix = [triggerAction, triggerLabel, stateMenuOpen === null ? null : `menuOpen=${stateMenuOpen}`, stateDialog, stateComposerHint]
        .filter(Boolean)
        .join('; ');
      return {
        ...base,
        status: 'error',
        detail: detail?.reason
          ? `ChatGPT Deep Research could not be activated: ${detail.reason}${debugSuffix ? ` (${debugSuffix})` : ''}`
          : 'ChatGPT Deep Research could not be activated on this tab.'
      };
    }
    if (message === 'chat_surface_activation_failed') {
      // Name why Chat was not confirmed and what the page showed, so a changed
      // page can be told apart from a conversation that really is outside Chat.
      const why = [
        detail?.reason || 'chat_surface_unconfirmed',
        detail?.state?.mode ? `mode=${trimPreview(detail.state.mode, 40)}` : null,
        detail?.state?.composerLabel ? `composer=${trimPreview(detail.state.composerLabel, 80)}` : null,
        Array.isArray(detail?.attempts) && detail.attempts.length
          ? `attempts=${trimPreview(detail.attempts.map((item) => `${item.action}:${item.label || ''}`).join(' | '), 200)}`
          : null
      ].filter(Boolean).join('; ');
      return {
        ...base,
        status: 'error',
        detail: `Agentify sends only in Chat. Use a Chat conversation or start a new one. (${why})`
      };
    }
    if (message === 'mode_intent_activation_failed') {
      const targetIntent = detail?.targetIntent ? String(detail.targetIntent) : null;
      const activeIntent = detail?.state?.activeIntent ? String(detail.state.activeIntent) : null;
      if (detail?.reason === 'mode_intent_downgrade_detected') {
        const savedAnswer = detail.outputManifest?.responsePath ? ' The answer was saved.' : '';
        return {
          ...base,
          status: 'error',
          label: 'ChatGPT mode downgraded',
          detail: targetIntent && activeIntent
            ? `ChatGPT mode intent requested ${targetIntent}, but the completed response used ${activeIntent}.${savedAnswer}`
            : `ChatGPT completed the response in a different mode than requested.${savedAnswer}`,
          conversationUrl: detail.conversationUrl || null,
          modeUsed: activeIntent,
          degradedFrom: { modeIntent: targetIntent },
          outputManifest: detail.outputManifest || null
        };
      }
      const label = detail?.state?.label ? trimPreview(detail.state.label, 60) : null;
      const stateMenuOpen = typeof detail?.state?.menuOpen === 'boolean' ? detail.state.menuOpen : null;
      const stateMenuText = detail?.state?.menuText ? trimPreview(detail.state.menuText, 80) : null;
      const attempts = Array.isArray(detail?.attempts) && detail.attempts.length
        ? `attempts=${trimPreview(detail.attempts.map((item) => `${item.action}:${item.label || ''}`).join(' | '), 500)}`
        : null;
      const composerHints = Array.isArray(detail?.state?.composerHints) && detail.state.composerHints.length
        ? trimPreview(detail.state.composerHints.join(' | '), 100)
        : null;
      const debugSuffix = [targetIntent ? `target=${targetIntent}` : null, activeIntent ? `active=${activeIntent}` : null, label, stateMenuOpen === null ? null : `menuOpen=${stateMenuOpen}`, stateMenuText, attempts, composerHints]
        .filter(Boolean)
        .join('; ');
      return {
        ...base,
        status: 'error',
        ...(detail?.stage ? { failureStage: detail.stage } : {}),
        ...(detail?.modeIntentProvenance ? { modeIntentProvenance: detail.modeIntentProvenance } : {}),
        detail: detail?.reason
          ? `ChatGPT mode intent could not be confirmed before send: ${detail.reason}${debugSuffix ? ` (${debugSuffix})` : ''}`
          : 'ChatGPT mode intent could not be confirmed before send.'
      };
    }
    if (message === 'model_intent_activation_failed') {
      const targetIntent = detail?.targetIntent ? String(detail.targetIntent) : null;
      const activeIntent = detail?.state?.activeIntent ? String(detail.state.activeIntent) : null;
      const label = detail?.state?.label ? trimPreview(detail.state.label, 60) : null;
      const stateMenuOpen = typeof detail?.state?.menuOpen === 'boolean' ? detail.state.menuOpen : null;
      const stateMenuText = detail?.state?.menuText ? trimPreview(detail.state.menuText, 180) : null;
      const optionHints = Array.isArray(detail?.state?.optionHints) && detail.state.optionHints.length
        ? `options=${trimPreview(detail.state.optionHints.join(' | '), 160)}`
        : null;
      const configureHints = Array.isArray(detail?.state?.configureHints) && detail.state.configureHints.length
        ? `configure=${trimPreview(detail.state.configureHints.join(' | '), 160)}`
        : null;
      const versionDropdownHints = Array.isArray(detail?.state?.versionDropdownHints) && detail.state.versionDropdownHints.length
        ? `version=${trimPreview(detail.state.versionDropdownHints.join(' | '), 180)}`
        : null;
      const attempts = Array.isArray(detail?.attempts) && detail.attempts.length
        ? `attempts=${trimPreview(detail.attempts.map((item) => `${item.action}:${item.label || ''}`).join(' | '), 500)}`
        : null;
      const composerHints = Array.isArray(detail?.state?.composerHints) && detail.state.composerHints.length
        ? trimPreview(detail.state.composerHints.join(' | '), 100)
        : null;
      const debugSuffix = [targetIntent ? `target=${targetIntent}` : null, activeIntent ? `active=${activeIntent}` : null, label, stateMenuOpen === null ? null : `menuOpen=${stateMenuOpen}`, stateMenuText, optionHints, configureHints, versionDropdownHints, attempts, composerHints]
        .filter(Boolean)
        .join('; ');
      return {
        ...base,
        status: 'error',
        // The check after an answer arrives (assertConfirmedModelIntent) also
        // throws this, with no stage: its prompt was sent.
        ...(detail?.stage ? { failureStage: detail.stage } : {}),
        ...(detail?.modelIntentProvenance ? { modelIntentProvenance: detail.modelIntentProvenance } : {}),
        detail: detail?.reason
          ? `ChatGPT model intent could not be confirmed before send: ${detail.reason}${debugSuffix ? ` (${debugSuffix})` : ''}`
          : 'ChatGPT model intent could not be confirmed before send.'
      };
    }
    if (message === 'research_output_incomplete') {
      return {
        ...base,
        status: 'error',
        detail: detail?.reason === 'completion_evidence_missing'
          ? 'Deep Research never showed its native completion marker, so the captured surface stayed progress and was not saved as the report.'
          : detail?.preview
            ? `Deep Research finished, but the captured output still looked like placeholder UI text: ${detail.preview}`
            : 'Deep Research finished, but the final report could not be captured cleanly.',
        conversationUrl: detail?.conversationUrl || null
      };
    }
    if (message === 'image_output_missing') {
      return {
        ...base,
        status: 'error',
        detail: 'The image answer finished, but no image file was saved, so the run has no output.'
      };
    }
    if (message === 'completion_evidence_missing') {
      return {
        ...base,
        status: 'error',
        detail: detail?.preview
          ? `The captured surface was never qualified as final output, so nothing was saved: ${detail.preview}`
          : 'The captured surface was never qualified as final output, so nothing was saved.'
      };
    }
    return {
      ...base,
      status: 'error',
      detail: message
    };
  };

  const logicalQueryRequest = ({
    body,
    prompt,
    promptPrefix,
    attachments,
    contextPaths,
    bundleName,
    timeoutMs,
    source,
    fireAndForget,
    chatUrl,
    projectUrl,
    imageGeneration,
    modeIntent,
    modelIntent,
    oneShot = false
  }) => ({
    prompt: String(prompt || ''),
    promptPrefix: String(promptPrefix || ''),
    attachments: Array.isArray(attachments) ? attachments.map(String) : [],
    contextPaths: Array.isArray(contextPaths) ? contextPaths.map(String) : [],
    bundleName: String(bundleName || '').trim() || null,
    timeoutMs: Number(timeoutMs) || null,
    source: String(source || 'http'),
    fireAndForget: !!fireAndForget,
    ...(Object.prototype.hasOwnProperty.call(body || {}, 'liveSourceId')
      ? { liveSourceId: String(body.liveSourceId || '').trim() }
      : {}),
    key: body?.key ? String(body.key).trim() : null,
    tabId: body?.tabId ? String(body.tabId).trim() : null,
    vendorId: body?.vendorId ? String(body.vendorId).trim() : (body?.model ? String(body.model).trim() : null),
    model: body?.model ? String(body.model).trim() : null,
    chatUrl: String(chatUrl || '').trim() || null,
    projectUrl: String(projectUrl || '').trim() || null,
    imageGeneration: !!imageGeneration,
    ...(oneShot && imageGeneration && body?.maxImages !== undefined ? { maxImages: positiveIntOr(body.maxImages, 6, 50) } : {}),
    // A one-shot site's intents are its own words; ChatGPT normalization would drop them.
    modeIntent: oneShot ? trimOrNull(modeIntent) : normalizeChatGptModeIntent(modeIntent, { fallback: null }),
    modelIntent: normalizeChatGptModelIntent(modelIntent, { fallback: null }),
  });

  const logicalResearchRequest = ({
    body,
    prompt,
    attachments,
    contextPaths,
    bundleName,
    timeoutMs,
    source,
    projectUrl,
    modeIntent,
    modelIntent
  }) => ({
    prompt: String(prompt || ''),
    attachments: Array.isArray(attachments) ? attachments.map(String) : [],
    contextPaths: Array.isArray(contextPaths) ? contextPaths.map(String) : [],
    bundleName: String(bundleName || '').trim() || null,
    timeoutMs: Number(timeoutMs) || null,
    source: String(source || 'http'),
    fireAndForget: true,
    key: body?.key ? String(body.key).trim() : null,
    tabId: body?.tabId ? String(body.tabId).trim() : null,
    vendorId: 'chatgpt',
    projectUrl: String(projectUrl || '').trim() || null,
    modeIntent: normalizeChatGptModeIntent(modeIntent, { fallback: null }),
    modelIntent: normalizeChatGptModelIntent(modelIntent, { fallback: null })
  });

  const materializedReplay = ({ packed, timeoutMs, kind = 'query' }) => ({
    kind: String(kind || 'query'),
    prompt: String(packed?.prompt || ''),
    attachments: Array.isArray(packed?.attachments) ? packed.attachments.map(String) : [],
    timeoutMs: Number(timeoutMs) || null
  });

  const assertConfirmedModelIntent = ({ modelIntent, activeQuery }) => {
    const targetIntent = normalizeChatGptModelIntent(modelIntent, { fallback: null });
    if (!targetIntent) return;
    const provenance = activeQuery?.modelIntentProvenance || null;
    const provenanceIntent = normalizeChatGptModelIntent(
      provenance?.requestedIntent || provenance?.targetIntent || provenance?.activeIntent,
      { fallback: null }
    );
    if (provenance?.confirmed === true && provenanceIntent === targetIntent) return;
    const err = new Error('model_intent_activation_failed');
    err.data = {
      reason: 'model_intent_unconfirmed_after_query',
      targetIntent,
      state: {
        phase: activeQuery?.phase || null,
        modelIntentProvenance: provenance
      }
    };
    throw err;
  };

  const queryUsageForResult = ({ result, conversationUrl, modeIntent = null, modelIntent = null, activeQuery = null } = {}) => {
    const resultMeta = result?.meta && typeof result.meta === 'object' ? result.meta : {};
    const modelProvenance = activeQuery?.modelIntentProvenance || null;
    const responseModeEvidence = responseModeEvidenceForMessage(resultMeta.responseModeEvidence, { conversationUrl, providerMessageId: resultMeta.providerMessageId });
    const modeUsed = modeIntentForResponseModeEvidence(responseModeEvidence);
    const modelUsed = normalizeChatGptModelIntent(
      resultMeta.modelUsed ||
        resultMeta.actualModelIntent ||
        modelProvenance?.activeIntent ||
        (modelIntent ? modelProvenance?.requestedIntent || modelIntent : null),
      { fallback: null }
    );
    const targetIntent = normalizeChatGptModeIntent(modeIntent, { fallback: null });
    const degradedFrom = responseModeEvidence && targetIntent && modeUsed && modeUsed !== targetIntent
      ? { modeIntent: targetIntent }
      : null;
    const modeVerification = responseModeEvidence && modeUsed ? 'observed' : resultMeta.modeVerification != null || resultMeta.responseModeEvidence != null ? 'unverified' : null;
    return {
      modeIntent: normalizeChatGptModeIntent(modeIntent, { fallback: null }),
      modelIntent: normalizeChatGptModelIntent(modelIntent, { fallback: null }),
      modeUsed,
      modelUsed,
      degradedFrom,
      responseModeEvidence,
      modeVerification,
      // Only the evidence check against this layer's conversation URL is new
      // here; every other reason comes from the controller, and a result
      // carrying none gets `response_metadata_unavailable`.
      modeVerificationReason: modeVerification !== 'unverified'
        ? null
        : !responseModeEvidence && resultMeta.responseModeEvidence != null
          ? 'evidence_identity_mismatch'
          : resultMeta.modeVerificationReason ?? 'response_metadata_unavailable',
      modeReadFailures: parseModeReadFailures(resultMeta.modeReadFailures)
    };
  };

  // The fields a read of an answer's mode decides. metadata.json, the run's
  // outputManifest, the query result and a recheck's update all take them from
  // here, so a field added once reaches every one of them.
  const modeFieldsFromUsage = (usage) => ({
    modeUsed: usage.modeUsed || null,
    degradedFrom: usage.degradedFrom || null,
    responseModeEvidence: usage.responseModeEvidence,
    modeVerification: usage.modeVerification,
    modeVerificationReason: usage.modeVerificationReason,
    ...(usage.modeReadFailures ? { modeReadFailures: usage.modeReadFailures } : {})
  });

  const assertNoModeDowngrade = ({ modeIntent, result, conversationUrl, outputManifest } = {}) => {
    const targetIntent = normalizeChatGptModeIntent(modeIntent, { fallback: null });
    if (!targetIntent) return;
    const meta = result?.meta && typeof result.meta === 'object' ? result.meta : {};
    const evidence = responseModeEvidenceForMessage(meta.responseModeEvidence, { conversationUrl, providerMessageId: meta.providerMessageId });
    const modeUsed = modeIntentForResponseModeEvidence(evidence);
    if (!modeUsed || modeUsed === targetIntent) return;
    const err = new Error('mode_intent_activation_failed');
    err.data = {
      reason: 'mode_intent_downgrade_detected',
      targetIntent,
      conversationUrl,
      outputManifest,
      state: {
        activeIntent: modeUsed,
        actualMode: {
          intent: modeUsed,
          label: meta.actualModeLabel || null,
          source: 'response_metadata',
          modelSlug: evidence.resolvedModelSlug || evidence.modelSlug,
          ...(evidence.thinkingEffort ? { thinkingEffort: evidence.thinkingEffort } : {})
        }
      }
    };
    throw err;
  };

  const durableRunPatchFromActive = async (item) => {
    if (!item?.id) return;
    try {
      await patchRunRecord(item.id, {
        status: item.status || (item.blocked ? 'blocked' : 'running'),
        phase: item.phase || null,
        tabId: item.tabId || null,
        key: item.key || null,
        vendorId: item.vendorId || null,
        vendorName: item.vendorName || null,
        location: item.location || null,
        sourceChatUrl: item.sourceChatUrl || null,
        projectUrl: item.projectUrl || null,
        modeIntent: item.modeIntent || null,
        modelIntent: item.modelIntent || null,
        promptPreview: item.promptPreview || null,
        blocked: !!item.blocked,
        blockedKind: item.blockedKind || null,
        blockedTitle: item.blockedTitle || null,
        stopRequested: !!item.stopRequested,
        stopRequestedAt: item.stopRequestedAt || null,
        ...(item.modeIntentProvenance
          ? { modeIntentProvenance: JSON.parse(JSON.stringify(item.modeIntentProvenance)) }
          : {}),
        ...(item.modelIntentProvenance
          ? { modelIntentProvenance: JSON.parse(JSON.stringify(item.modelIntentProvenance)) }
          : {}),
        ...(item.providerSlot
          ? { providerSlot: JSON.parse(JSON.stringify(item.providerSlot)) }
          : {}),
        ...(item.responseDebug
          ? { responseDebug: JSON.parse(JSON.stringify(item.responseDebug)) }
          : {}),
        ...(item.conversationUrl
          ? { conversationUrl: item.conversationUrl }
          : {}),
        ...(item.researchMeta
          ? { researchMeta: cloneResearchMeta(item.researchMeta, { tabId: item.tabId || null }) }
          : {})
      });
    } catch {}
  };

  const providerSlotForRun = (runId, { terminalStatus = null } = {}) => {
    const id = String(runId || '').trim();
    if (!id) return null;
    let providerSlot = null;
    for (const item of activeQueries.values()) {
      if (item?.id === id && item.providerSlot) {
        providerSlot = item.providerSlot;
        break;
      }
    }
    if (!providerSlot) {
      try {
        providerSlot = runStore.get(id)?.providerSlot || null;
      } catch {}
    }
    if (!providerSlot || typeof providerSlot !== 'object' || Array.isArray(providerSlot)) return null;
    const next = JSON.parse(JSON.stringify(providerSlot));
    if (terminalStatus) {
      next.status = terminalStatus;
      next.releasedAt = Date.now();
    }
    return next;
  };

  // A blocking run that failed finishes its record, then throws a fresh error
  // that carries its run id and failure record, so the caller learns whether
  // the prompt reached the provider. The error is new per request because a
  // provider error (a dropped browser connection) can be shared by several.
  const throwRunFailure = async (error, runId, outcome, extra = {}) => {
    const runFailure = { runId, ...extra, failure: outcome.failure };
    let thrown = error;
    try { await durableRunFinalizeFromOutcome(runId, outcome); }
    catch (finalizeError) { thrown = finalizeError; }
    const tagged = new Error(String(thrown?.message || thrown || 'internal_error'), { cause: thrown });
    if (thrown && typeof thrown === 'object') {
      tagged.data = thrown.data;
      tagged.code = thrown.code;
    }
    tagged.runFailure = runFailure;
    throw tagged;
  };

  const durableRunFinalizeFromOutcome = async (runId, outcome) => {
    if (!runId || !outcome) return null;
    const currentProviderSlot = providerSlotForRun(runId);
    const terminalProviderSlot = currentProviderSlot
      ? providerSlotForRun(runId, {
        terminalStatus:
          outcome.status === 'stopped' && currentProviderSlot.status === 'queued'
            ? 'cancelled'
            : 'released'
      })
      : null;
    return await finalizeRunRecord(runId, {
      // 'blocked' is a tab state; the run ended, so it finishes as an error
      // and blockedKind keeps why.
      status: isTerminalRunStatus(outcome.status) ? outcome.status : 'error',
      label: outcome.label || null,
      detail: outcome.detail || null,
      blocked: !!outcome.blocked,
      blockedKind: outcome.blockedKind || null,
      blockedTitle: outcome.blockedKind ? blockedLabelForKind(outcome.blockedKind) : null,
      conversationUrl: outcome.conversationUrl || null,
      modeUsed: outcome.modeUsed || null,
      modelUsed: outcome.modelUsed || null,
      degradedFrom: outcome.degradedFrom || null,
      outputManifest: outcome.outputManifest || null,
      completionReceipt: outcome.completionReceipt || null,
      ...(outcome.promptDelivery ? { promptDelivery: outcome.promptDelivery } : {}),
      ...(outcome.promptStaging ? { promptStaging: outcome.promptStaging } : {}),
      ...(outcome.sendDebug ? { sendDebug: outcome.sendDebug } : {}),
      ...(outcome.attachmentDebug ? { attachmentDebug: outcome.attachmentDebug } : {}),
      ...(outcome.imageDebug ? { imageDebug: outcome.imageDebug } : {}),
      ...(outcome.failureStage ? { failureStage: outcome.failureStage } : {}),
      ...(outcome.failure ? { failure: outcome.failure } : {}),
      ...(outcome.modeIntentProvenance ? { modeIntentProvenance: outcome.modeIntentProvenance } : {}),
      ...(outcome.modelIntentProvenance ? { modelIntentProvenance: outcome.modelIntentProvenance } : {}),
      ...(outcome.responseDebug ? { responseDebug: outcome.responseDebug } : {}),
      ...(outcome.recovery ? { recovery: outcome.recovery } : {}),
      ...(terminalProviderSlot ? { providerSlot: terminalProviderSlot } : {})
    });
  };

  const vendorForId = (vendorId) => {
    const token = normalizeVendorToken(vendorId || '');
    if (!token) return defaultVendor(vendors);
    return vendors.find((item) => normalizeVendorToken(item?.id || '') === token) || defaultVendor(vendors);
  };

  const resolveRunTab = async ({ run, show = false } = {}) => {
    const vendor = vendorForId(run?.vendorId);
    const key = String(run?.key || '').trim() || null;
    if (key) {
      return await tabs.ensureTab({
        key,
        name: key,
        show,
        url: vendor?.url,
        vendorId: vendor?.id || run?.vendorId || null,
        vendorName: vendor?.name || run?.vendorName || null,
        projectUrl: run?.projectUrl || null,
        modeIntent: run?.modeIntent || null,
        modelIntent: run?.modelIntent || null
      });
    }
    const rows = Array.isArray(tabs.listTabs?.()) ? tabs.listTabs() : [];
    const advisoryTab = run?.tabId ? rows.find((item) => String(item?.id || '') === String(run.tabId || '')) || null : null;
    if (advisoryTab) {
      return advisoryTab.id;
    }
    const vendorTab = vendor
      ? rows.find((item) => {
        if (!listedTabMatchesVendor(item, vendor)) return false;
        if (!listedTabMatchesModeIntent(item, run?.modeIntent || null)) return false;
        if (!run?.projectUrl) return true;
        return String(item?.projectUrl || '').trim() === String(run.projectUrl || '').trim();
      }) || rows.find((item) =>
        listedTabMatchesVendor(item, vendor) &&
        listedTabMatchesModeIntent(item, run?.modeIntent || null)
      ) || null
      : null;
    if (vendorTab) {
      return vendorTab.id;
    }
    if (vendor) {
      return await tabs.createTab({
        name: run?.vendorName || vendor.name || vendor.id,
        show,
        url: vendor.url,
        vendorId: vendor.id,
        vendorName: vendor.name,
        projectUrl: run?.projectUrl || null,
        modeIntent: run?.modeIntent || null,
        modelIntent: run?.modelIntent || null
      });
    }
    return defaultTabId;
  };

  const ensureRunLocation = async ({ controller, tabId, timeoutMs, conversationUrl, projectUrl }) => {
    const targetConversation = String(conversationUrl || '').trim() || null;
    const targetProject = String(projectUrl || '').trim() || null;
    const readUrl = async () => typeof controller.getUrl === 'function' ? await controller.getUrl().catch(() => '') : '';
    const currentUrl = await readUrl();
    // Readiness only proves that some composer is visible. The tab can leave the
    // target while it waits (a redirect, or a person using the shown window), and a
    // prompt sent from there lands in another conversation.
    const assertServedRunLocation = async (idOf, target) => assertServedLocation({
      idOf,
      target,
      servedUrl: await readUrl(),
      code: 'run_location_mismatch'
    });
    if (targetConversation) {
      if (currentUrl !== targetConversation) {
        patchActiveQuery(tabId, { phase: 'resuming_conversation' });
        await controller.navigate(targetConversation);
        if (typeof controller.ensureReady === 'function') await controller.ensureReady({ timeoutMs });
      }
      await assertServedRunLocation(conversationIdFromUrl, targetConversation);
      return;
    }
    if (targetProject) {
      const projectBase = targetProject.replace(/\/project\/?$/, '');
      if (!currentUrl.startsWith(projectBase)) {
        patchActiveQuery(tabId, { phase: 'navigating_to_project' });
        await controller.navigate(targetProject);
        if (typeof controller.ensureReady === 'function') await controller.ensureReady({ timeoutMs });
      }
      await assertServedRunLocation(chatGptProjectIdFromUrl, targetProject);
    }
  };

  const researchTimeoutMs = (value, fallback = 45 * 60_000) => positiveIntOr(value, fallback, 90 * 60_000);

  // A one-shot vendor has no latest-image download: Gemini's image run saved
  // its images already and Kimi makes none, and an empty list here would read
  // as "no images". It is checked on the vendor before a tab is opened, so a
  // refusal loads no page, and again on the tab resolveTab returned.
  const assertLatestImageDownload = (vendorId) => {
    const adapter = oneShotAdapterFor(vendorId);
    if (!adapter) return;
    const error = new Error('image_download_unsupported');
    error.data = { vendorId, generatesImages: adapterGeneratesImages(adapter) };
    throw error;
  };
  const resolveLatestImageTab = async ({ body, url, showTabsByDefault }) => {
    const tabId = await resolveTab({
      tabs,
      defaultTabId,
      body,
      url,
      showTabsByDefault,
      createIfMissing: true,
      vendors,
      beforeEnsureTab: (vendor) => assertLatestImageDownload(vendor?.id)
    });
    assertLatestImageDownload(getTabMeta(tabs, tabId)?.vendorId);
    return tabId;
  };

  const assertResearchTab = (tabId) => {
    const tabMeta = getTabMeta(tabs, tabId);
    const vendorId = normalizeVendorToken(tabMeta?.vendorId || '');
    if (vendorId === 'chatgpt') return tabMeta || null;
    const err = new Error('research_requires_chatgpt');
    err.data = { tabId, vendorId: tabMeta?.vendorId || null };
    throw err;
  };

  const finalizeResearchOutputs = async ({
    runId,
    tabId,
    tabMeta,
    outDir,
    result,
    researchOutput
  } = {}) => {
    // Only a controller-qualified research completion may produce an artifact
    // or receipt. The controller observed ChatGPT's native completion marker
    // before claiming the nested frame; HTTP does not re-guess provider
    // semantics from the text shape.
    const completionEvidence = completionEvidenceForResult(result, 'research');
    if (!completionEvidence) {
      const err = new Error('research_output_incomplete');
      err.data = {
        reason: 'completion_evidence_missing',
        preview: trimPreview(result?.text, 180),
        exportState: researchOutput?.exportState || null
      };
      throw err;
    }
    let responseText = String(result?.text || '');
    const exportedMarkdownFile = (Array.isArray(researchOutput?.files) ? researchOutput.files : []).find((item) => {
      const name = String(item?.name || item?.path || '').trim();
      const mime = String(item?.mime || '').trim();
      return /\.md$/i.test(name) || /markdown/i.test(mime);
    }) || null;
    // Under qualified completion the downloaded Markdown is the native export
    // of the finished report, so it is canonical whenever it exists — the
    // written response.md and the receipt-hashed bytes then agree.
    if (exportedMarkdownFile?.path) {
      try {
        responseText = await fs.readFile(exportedMarkdownFile.path, 'utf8');
      } catch {}
    }
    const responsePath = await writeResearchResponseFile({ outDir, text: responseText });
    const candidates = [
      {
        kind: 'file',
        filePath: responsePath,
        originalName: path.basename(responsePath),
        mime: 'text/markdown',
        source: 'agentify_research',
        meta: { role: 'canonical_response' }
      }
    ];
    for (const item of researchOutput?.files || []) {
      candidates.push({
        kind: 'file',
        filePath: item?.path,
        originalName: item?.name || null,
        mime: item?.mime || null,
        source: item?.source || null,
        meta: { role: 'download' }
      });
    }
    const artifacts = await collectRegisteredArtifacts({
      stateDir,
      tabId,
      tabKey: tabMeta?.key || null,
      vendorId: tabMeta?.vendorId || null,
      runId,
      outDir,
      candidates
    });
    const exportedMarkdown = artifacts.find((item) => item?.meta?.role === 'download' && /\.md$/i.test(String(item?.name || item?.path || '')))
      || artifacts.find((item) => item?.meta?.role === 'download' && /markdown/i.test(String(item?.mime || '')));
    return {
      dir: outDir,
      responsePath,
      exportedMarkdownPath: exportedMarkdown?.path || null,
      files: artifacts.map((item) => ({
        id: item.id,
        path: item.path,
        name: item.name,
        mime: item.mime || null,
        source: item.source || null,
        role: item?.meta?.role || null
      }))
    };
  };

  const queryOutDir = async ({ runId, tabMeta }) => await ensureRunArtifactsDir({
    stateDir,
    runId,
    kind: 'query',
    tabKey: tabMeta?.key || null,
    vendorId: tabMeta?.vendorId || null
  });

  // A one-shot image run saves its full-size images while the page still
  // shows them, into the folder its outputs are registered from afterwards.
  const oneShotImageArgs = async ({ runId, tabMeta, imageGeneration, maxImages }) => {
    if (!imageGeneration || !oneShotAdapterFor(tabMeta?.vendorId)) return {};
    return { imageOutDir: await queryOutDir({ runId, tabMeta }), maxImages: positiveIntOr(maxImages, 6, 50) };
  };

  const finalizeQueryOutputs = async ({
    runId,
    tabId,
    tabMeta,
    result,
    conversationUrl = null,
    modeIntent = null,
    modelIntent = null,
    activeQuery = null,
    transcriptState = null
  } = {}) => {
    // Bare nonempty text proves nothing about finality: the controller must
    // have qualified the capture (final assistant answer, image output, or a
    // complete structured recovery) before any artifact or receipt exists.
    const completionEvidence = completionEvidenceForResult(result, 'query');
    if (!completionEvidence) {
      const err = new Error('completion_evidence_missing');
      err.data = {
        reason: 'completion_evidence_missing',
        preview: trimPreview(result?.text, 180),
        recoveredBy: result?.meta?.recoveredBy || null
      };
      throw err;
    }
    const outDir = await queryOutDir({ runId, tabMeta });
    // A one-shot site's mode intent is its own word, which ChatGPT
    // normalization would drop; what its page showed is in answerSettings.
    const oneShot = result?.meta?.oneShot === true;
    const usage = {
      ...queryUsageForResult({ result, conversationUrl, modeIntent, modelIntent, activeQuery }),
      ...(oneShot ? { modeIntent: trimOrNull(modeIntent), degradedFrom: result.meta.degradedFrom || null } : {})
    };
    // A one-shot image answer is its saved images: one that saved none is not a success.
    const savedImages = oneShot && completionEvidence.source === 'image-output'
      ? (Array.isArray(result.meta.images) ? result.meta.images : [])
      : null;
    if (savedImages && !savedImages.length) {
      const err = new Error('image_output_missing');
      err.data = { reason: 'no_saved_image', imagesShown: result.meta.imagesShown ?? null };
      throw err;
    }
    const responsePath = await writeQueryResponseFile({ outDir, text: result?.text || '' });
    const oneShotRecord = oneShot ? await writeOneShotAnswerFiles({ outDir, meta: result.meta }) : null;
    // The registered artifact keeps the file's real path, so the record does too.
    const images = savedImages
      ? await Promise.all(savedImages.map(async (image) => ({ ...image, path: await fs.realpath(image.path).catch(() => image.path) })))
      : null;
    const metadataPath = path.join(outDir, 'metadata.json');
    await atomicWriteFile(
      metadataPath,
      `${JSON.stringify({
        runId: String(runId || '').trim() || null,
        tabId: String(tabId || '').trim() || null,
        key: tabMeta?.key || null,
        vendorId: tabMeta?.vendorId || null,
        vendorName: tabMeta?.vendorName || null,
        conversationUrl: conversationUrl || null,
        modeIntent: usage.modeIntent || null,
        modelIntent: usage.modelIntent || null,
        modelUsed: usage.modelUsed || null,
        ...modeFieldsFromUsage(usage),
        completionEvidence: { source: completionEvidence.source, observedAt: completionEvidence.observedAt },
        responsePath,
        ...(oneShotRecord || {}),
        ...(images ? { images } : {}),
        capturedAt: new Date().toISOString()
      }, null, 2)}\n`,
      { mode: 0o600 }
    );
    const artifacts = await collectRegisteredArtifacts({
      stateDir,
      tabId,
      tabKey: tabMeta?.key || null,
      vendorId: tabMeta?.vendorId || null,
      runId,
      outDir,
      candidates: [
        {
          kind: 'file',
          filePath: responsePath,
          originalName: path.basename(responsePath),
          mime: 'text/markdown',
          source: 'agentify_query',
          meta: { role: 'assistant_response' }
        },
        {
          kind: 'metadata',
          filePath: metadataPath,
          originalName: path.basename(metadataPath),
          mime: 'application/json',
          source: 'agentify_query',
          meta: { role: 'metadata' }
        },
        ...(oneShotRecord ? [
          { kind: 'file', filePath: oneShotRecord.responseTextPath, originalName: path.basename(oneShotRecord.responseTextPath), mime: 'text/plain', source: 'agentify_query', meta: { role: 'assistant_response_text' } },
          { kind: 'file', filePath: oneShotRecord.sourcesPath, originalName: path.basename(oneShotRecord.sourcesPath), mime: 'application/json', source: 'agentify_query', meta: { role: 'sources' } },
          { kind: 'file', filePath: oneShotRecord.toolUsePath, originalName: path.basename(oneShotRecord.toolUsePath), mime: 'application/json', source: 'agentify_query', meta: { role: 'tool_use' } }
        ] : []),
        ...(images ? images.map((image) => ({
          kind: 'image',
          filePath: image.path,
          originalName: image.name,
          mime: image.mime,
          source: 'agentify_image_gen',
          meta: { role: 'generated_image', width: image.width, height: image.height }
        })) : [])
      ]
    });
    const outputManifest = {
      dir: outDir,
      responsePath,
      metadataPath,
      ...(oneShotRecord || {}),
      ...(images ? { images } : {}),
      modelUsed: usage.modelUsed || null,
      ...modeFieldsFromUsage(usage),
      // Transcript publication state persisted with the manifest: `pending`
      // means the detached post-query publication owes this run a terminal
      // state; `not_applicable` means no publication will run.
      ...(transcriptState ? { transcript: { state: usage.degradedFrom ? 'not_applicable' : transcriptState } } : {}),
      files: artifacts.map((item) => ({
        id: item.id,
        path: item.path,
        name: item.name,
        mime: item.mime || null,
        source: item.source || null,
        role: item?.meta?.role || null
      }))
    };
    assertNoModeDowngrade({ modeIntent, result, conversationUrl, outputManifest });
    return outputManifest;
  };

  const completionReceiptForManifest = async ({ kind, outputManifest, conversationUrl = null } = {}) => {
    const responsePath = String(outputManifest?.exportedMarkdownPath || outputManifest?.responsePath || '').trim();
    if (!responsePath) throw new Error('completion_receipt_missing_response');
    const ready = await assertArtifactFileReady(responsePath);
    const resolvedPath = ready.realFilePath || ready.filePath;
    const bytes = await fs.readFile(resolvedPath);
    if (!bytes.length) throw new Error('completion_receipt_empty_response');
    return {
      version: 1,
      kind,
      responsePath: resolvedPath,
      metadataPath: String(outputManifest?.metadataPath || '').trim() || null,
      artifactIds: Array.isArray(outputManifest?.files)
        ? outputManifest.files.map((item) => String(item?.id || '').trim()).filter(Boolean)
        : [],
      responseSha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      conversationUrl: conversationUrl || null,
      capturedAt: Date.now()
    };
  };

  const finalizeCompatibilityTerminal = async (controller, capabilityId, terminal) => {
    if (typeof controller?.finalizeCompatibilityTerminal !== 'function') return { accepted: false, reason: 'unsupported' };
    try {
      return await controller.finalizeCompatibilityTerminal(capabilityId, terminal);
    } catch {
      return { accepted: false, reason: 'observation-sink-failed' };
    }
  };

  const executeResearchFlow = async ({
    op,
    tabId,
    tabMeta,
    controller,
    prompt,
    attachments = [],
    timeoutMs,
    outDir,
    existingConversationUrl = null,
    projectUrl = null,
    effectiveKey = null
  } = {}) => {
    let result;
    let conversationUrl;
    try {
      await runExclusive(controller, async () => {
        await ensureRunLocation({
          controller,
          tabId,
          timeoutMs,
          conversationUrl: existingConversationUrl,
          projectUrl
        });
      });
      // ChatGPTController.research owns its mutex for activation, send, response,
      // and export. Calling it from inside runExclusive deadlocks the non-reentrant
      // mutex. The provider-tab operation lease remains held across both sections,
      // so another public operation cannot change the tab between navigation and
      // research acquisition.
      assertProviderSendAllowed(op.id);
      result = await controller.research({
        prompt,
        attachments,
        timeoutMs,
        outDir,
        onProgress: (patch) => patchActiveQuery(tabId, patch),
        recordSubmission: runSubmissionRecorder(op.id)
      });
      noteProviderReturned(op);
      conversationUrl = typeof controller.getUrl === 'function'
        ? await controller.getUrl().catch(() => existingConversationUrl || null)
        : existingConversationUrl || null;
    } catch (error) {
      await finalizeCompatibilityTerminal(controller, 'research', { mode: 'receipt-backed', status: 'failed' });
      throw error;
    }
    if (effectiveKey && conversationUrl) persistKeyLocation(effectiveKey, { conversationUrl, projectUrl });
    let outputManifest;
    try {
      outputManifest = await finalizeResearchOutputs({
        runId: op.id,
        tabId,
        tabMeta,
        outDir,
        result,
        researchOutput: result?.research || null
      });
    } catch (error) {
      await finalizeCompatibilityTerminal(controller, 'research', { mode: 'receipt-backed', status: 'failed' });
      if (String(error?.message || '') === 'research_output_incomplete') {
        error.data = {
          ...(error?.data && typeof error.data === 'object' ? error.data : {}),
          conversationUrl
        };
      }
      throw error;
    }
    const researchMeta = cloneResearchMeta(result?.researchMeta || null, {
      tabId,
      outputDir: outDir
    });
    researchMeta.activation.activated = true;
    researchMeta.activation.error = null;
    researchMeta.activation.tabId = tabId;
    researchMeta.activation.conversationUrl = conversationUrl || researchMeta.activation.conversationUrl || null;
    researchMeta.outputManifest = outputManifest;
    await patchRunRecord(op.id, { researchMeta });
    let completionReceipt;
    try {
      completionReceipt = await completionReceiptForManifest({ kind: 'research-report', outputManifest, conversationUrl });
    } catch (error) {
      await finalizeCompatibilityTerminal(controller, 'research', { mode: 'receipt-backed', status: 'failed' });
      throw error;
    }
    await finalizeCompatibilityTerminal(controller, 'research', { mode: 'receipt-backed', status: 'satisfied' });
    const outcome = successOutcomeForResult({ result, op, conversationUrl, outputManifest, completionReceipt });
    setLastOutcome(tabId, outcome);
    await durableRunFinalizeFromOutcome(op.id, outcome);
    return { result, researchMeta, outputManifest, conversationUrl };
  };

  // Delivery (ADR 0014) and mode checks report on a saved answer, never fail
  // it; the label is the one line every read path shows, so it carries each
  // notice. A downgrade reaches a success only through a later mode recheck.
  const successLabel = ({ promptDelivery, modeVerification, degradedFrom = null, captureNotes = null }) => {
    const notices = [];
    if (promptDelivery?.checked === true && promptDelivery.complete === false) notices.push('prompt incomplete');
    if (modeVerification === 'unverified') notices.push('mode unverified');
    if (degradedFrom) notices.push('mode downgraded');
    // A one-shot capture that could not read every citation saved fewer sources.
    if (captureNotes?.sourcesComplete === false) notices.push('sources incomplete');
    return `Response received${notices.length ? ` (${notices.join('; ')})` : ''}`;
  };

  const successOutcomeForResult = ({ result, op, conversationUrl, outputManifest = null, completionReceipt = null }) => {
    const now = Date.now();
    const meta = result?.meta && typeof result.meta === 'object' ? result.meta : {};
    const modeUsage = Object.hasOwn(outputManifest || {}, 'modeUsed') ? outputManifest : meta;
    return {
      status: 'success',
      label: successLabel({ promptDelivery: meta.promptDelivery, modeVerification: modeUsage.modeVerification, degradedFrom: modeUsage.degradedFrom, captureNotes: meta.captureNotes }),
      detail: result?.text ? trimPreview(result.text, 180) : 'The provider returned a response.',
      conversationUrl: conversationUrl || null,
      source: op?.source || 'http',
      kind: op?.kind || 'query',
      finishedAt: now,
      durationMs: Math.max(0, now - Number(op?.startedAt || now)),
      modeUsed: normalizeChatGptModeIntent(modeUsage.modeUsed || modeUsage.actualModeIntent, { fallback: null }),
      modelUsed: outputManifest?.modelUsed || normalizeChatGptModelIntent(meta.modelUsed || meta.actualModelIntent, { fallback: null }),
      degradedFrom: modeUsage.degradedFrom && typeof modeUsage.degradedFrom === 'object' ? modeUsage.degradedFrom : null,
      recovery: parseResponseRecovery(result?.recovery),
      outputManifest: outputManifest || null,
      completionReceipt,
      promptDelivery: meta.promptDelivery && typeof meta.promptDelivery === 'object' ? meta.promptDelivery : null,
      ...(meta.sendDebug?.proUsageWarning ? { sendDebug: { proUsageWarning: meta.sendDebug.proUsageWarning } } : {})
    };
  };

  const runtimeSnapshot = () => {
    const providerSlotsSnapshot = providerSlots.snapshot();
    return {
      inflightQueries: providerSlotsSnapshot.activeCount,
      providerSlots: providerSlotsSnapshot,
      activeQueries: Array.from(activeQueries.values())
        .map((item) => ({ ...item }))
        .sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0)),
      lastOutcomes: Array.from(lastOutcomes.entries())
        .map(([tabId, item]) => ({ tabId, ...item }))
        .sort((a, b) => (b.finishedAt || 0) - (a.finishedAt || 0))
    };
  };

  const emitRuntimeChanged = () => {
    try {
      onRuntimeChanged?.(runtimeSnapshot());
    } catch {}
  };

  const setActiveQuery = (tabId, item) => {
    if (!tabId || !item) return;
    const next = { ...item, updatedAt: Date.now() };
    activeQueries.set(tabId, next);
    if (next.key && next.persistKeyLocation !== false && next.conversationUrl) {
      persistKeyLocation(next.key, {
        conversationUrl: next.conversationUrl,
        projectUrl: next.projectUrl,
        sourceUrl: next.sourceChatUrl || null
      });
    }
    durableRunPatchFromActive(next);
    emitRuntimeChanged();
  };

  const requestScopeForBody = (body, { overrideKey = null } = {}) => {
    const key = trimOrNull(overrideKey) || (body?.key ? String(body.key).trim() : '');
    if (key) return `key:${key}`;
    const tabId = body?.tabId ? String(body.tabId).trim() : '';
    if (tabId) return `tab:${tabId}`;
    const vendorId = body?.vendorId ? String(body.vendorId).trim() : '';
    if (vendorId) return `vendor:${vendorId}`;
    const model = body?.model ? String(body.model).trim() : '';
    if (model) return `vendor:${model}`;
    return `tab:${defaultTabId}`;
  };

  const scopesForListedTab = (tabIdValue) => {
    const tabId = trimOrNull(tabIdValue);
    if (!tabId) return [];
    const scopes = [`tab:${tabId}`];
    const tabKey = trimOrNull(getTabMeta(tabs, tabId)?.key);
    if (tabKey) scopes.push(`key:${tabKey}`);
    return scopes;
  };

  const distinctScopes = (...groups) => Array.from(new Set(
    groups.flat().filter((scope) => typeof scope === 'string' && scope.trim())
  ));

  const requestOperationScopes = (body, { overrideKey = null, requestUrl = null } = {}) => {
    const scope = requestScopeForBody(body, { overrideKey });
    const advisoryTabId = advisoryTabIdForRequest({
      tabs,
      defaultTabId,
      body,
      url: requestUrl,
      vendors,
      overrideKey
    });
    return {
      scope,
      advisoryTabId,
      scopes: distinctScopes(scope, scopesForListedTab(advisoryTabId))
    };
  };

  const reserveOperationScopes = ({ heldScopes, scopes, operation, tabId = null }) => {
    const additions = distinctScopes(scopes).filter((scope) => !heldScopes.has(scope));
    for (const scope of additions) assertScopeNotBusy(scope);
    for (const scope of additions) {
      if (reserveScope(scope, { ...operation, ...(tabId ? { tabId } : {}), scope }) === true) {
        heldScopes.add(scope);
      }
    }
  };

  const releaseOperationScopes = (heldScopes, operationId) => {
    for (const scope of heldScopes) clearScope(scope, operationId);
    heldScopes.clear();
  };

  const assertTabNotBusy = (tabId) => {
    const current = activeQueries.get(tabId);
    if (!current) return;
    const err = new Error('tab_busy');
    err.data = {
      tabId,
      activeQuery: providerTabOperationEvidence(current)
    };
    throw err;
  };

  const assertScopeNotBusy = (scope) => {
    operationScopes.assertAvailable(scope);
  };

  const reserveScope = (scope, item) => {
    if (!scope || !item) return;
    return operationScopes.reserve(scope, item);
  };

  const clearScope = (scope, expectedId = null) => {
    if (!scope) return;
    const released = operationScopes.release(scope, expectedId);
    // Idle time counts from the end of a tab's last operation, not its start.
    if (released && scope.startsWith('tab:')) tabs.touchTab?.(scope.slice('tab:'.length));
    return released;
  };

  // A hidden provider window keeps rendering at the display's refresh rate
  // whether or not background throttling is on, so an unused tab costs GPU
  // time until it is closed. The key's conversation URL is persisted, and the
  // next request for that key opens a new tab on the same conversation.
  const closeIdleTabs = async () => {
    for (const tabId of tabs.idleTabIds?.({ idleMs: idleTabCloseMs }) || []) {
      if (tabId === defaultTabId || activeQueries.has(tabId)) continue;
      // A request may have used this tab while an earlier close was awaited.
      if (!tabs.idleTabIds({ idleMs: idleTabCloseMs }).includes(tabId)) continue;
      const operation = { id: `idle-tab-close:${tabId}`, kind: 'idle_tab_close', tabId, startedAt: Date.now() };
      const heldScopes = new Set();
      try {
        reserveOperationScopes({ heldScopes, scopes: scopesForListedTab(tabId), operation, tabId });
        await tabs.closeTab(tabId);
      } catch {
        // Busy or already closed; the next sweep looks again.
      } finally {
        releaseOperationScopes(heldScopes, operation.id);
      }
    }
  };

  const patchActiveQuery = (tabId, patch) => {
    const current = activeQueries.get(tabId);
    if (!current) return null;
    const next = { ...current, ...(patch || {}), updatedAt: Date.now() };
    if (patch?.conversationUrl) {
      try {
        next.location = locationFromConversationUrl(patch.conversationUrl, { sourceUrl: next.sourceChatUrl || null });
        next.projectUrl = projectUrlForLocation(next.location);
      } catch {}
    }
    if (current?.researchMeta || patch?.researchMeta) {
      next.researchMeta = cloneResearchMeta({
        ...(current?.researchMeta || {}),
        ...(patch?.researchMeta || {}),
        activation: {
          ...(current?.researchMeta?.activation || {}),
          ...(patch?.researchMeta?.activation || {})
        },
        outputManifest: {
          ...(current?.researchMeta?.outputManifest || {}),
          ...(patch?.researchMeta?.outputManifest || {})
        }
      }, {
        tabId: next.tabId || null,
        outputDir:
          patch?.researchMeta?.outputManifest?.dir ||
          current?.researchMeta?.outputManifest?.dir ||
          null
      });
    }
    activeQueries.set(tabId, next);
    if (next.key && next.persistKeyLocation !== false && patch?.conversationUrl) {
      persistKeyLocation(next.key, {
        conversationUrl: next.conversationUrl,
        projectUrl: next.projectUrl,
        sourceUrl: next.sourceChatUrl || null
      });
    }
    durableRunPatchFromActive(next);
    emitRuntimeChanged();
    return next;
  };

  const setLastOutcome = (tabId, item) => {
    if (!tabId || !item) return;
    // A run can finish after its tab closed, and forgetTab has already run
    // for that tab, so its outcome would stay until the app quits.
    if (!getTabMeta(tabs, tabId)) return;
    lastOutcomes.set(tabId, { ...item, updatedAt: Date.now() });
    emitRuntimeChanged();
  };

  const clearActiveQuery = (tabId, expectedId = null) => {
    const current = activeQueries.get(tabId);
    if (!current) return;
    if (expectedId && current.id !== expectedId) return;
    activeQueries.delete(tabId);
    emitRuntimeChanged();
  };

  const activeQueryByRunId = (runId) => {
    const id = String(runId || '').trim();
    if (!id) return null;
    for (const item of activeQueries.values()) {
      if (item?.id === id) return { ...item };
    }
    return null;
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

  const queryAbortedError = (runId, reason = 'user_stop') => {
    const err = new Error('query_aborted');
    err.data = { reason, runId: String(runId || '').trim() || null };
    return err;
  };

  const assertProviderSendAllowed = (runId) => {
    const id = String(runId || '').trim();
    if (!id) throw new Error('missing_run_id');
    const marker = preProviderStops.get(id);
    if (marker) throw queryAbortedError(id, marker.reason || 'user_stop');
    const active = activeQueryByRunId(id);
    if (active?.stopRequested) throw queryAbortedError(id, 'user_stop');
    const run = runRecordForId(id);
    if (run?.finishedAt && String(run.status || '') === 'stopped') {
      throw queryAbortedError(id, 'user_stop');
    }
  };

  const providerSlotPatch = (lease, status) => lease ? {
    providerSlot: {
      status,
      leaseId: lease.leaseId || null,
      runId: lease.runId || null,
      tabId: lease.tabId || null,
      key: lease.key || null,
      vendorId: lease.vendorId || null,
      kind: lease.kind || null,
      source: lease.source || null,
      acquiredAt: lease.acquiredAt || null,
      heartbeatAt: lease.heartbeatAt || null
    }
  } : {};

  const providerSlotRateLimitError = (error) => {
    const err = new Error('rate_limited');
    err.data = {
      reason: 'provider_slot',
      legacyReason: 'max_inflight',
      retryAfterMs: Number(error?.data?.retryAfterMs || 250) || 250,
      providerSlots: providerSlots.snapshot()
    };
    return err;
  };

  const patchProviderSlotWait = async ({ op, tabId, queuePosition = null }) => {
    const patch = {
      status: 'queued',
      phase: 'waiting_for_provider_slot',
      blocked: false,
      blockedKind: null,
      providerSlot: {
        status: 'queued',
        runId: op.id,
        tabId: tabId || null,
        key: op.key || null,
        vendorId: op.vendorId || null,
        kind: op.kind || null,
        source: op.source || null,
        queuedAt: Date.now(),
        queuePosition
      }
    };
    if (tabId) patchActiveQuery(tabId, patch);
    try {
      await patchRunRecord(op.id, patch);
    } catch {}
  };

  const patchProviderSlotLease = async ({ op, tabId, lease }) => {
    const patch = {
      status: 'running',
      phase: 'provider_slot_acquired',
      ...providerSlotPatch(lease, 'leased')
    };
    if (tabId) patchActiveQuery(tabId, patch);
    try {
      await patchRunRecord(op.id, patch);
    } catch {}
  };

  const withProviderSlot = async ({
    op,
    tabId,
    tabMeta = null,
    key = null,
    vendorId = null,
    mode = 'fail-fast'
  }, fn) => {
    if (!op?.id) throw new Error('missing_run_id');
    const requestedKey = key || op.key || tabMeta?.key || null;
    const requestedVendorId = normalizeVendorToken(vendorId || op.vendorId || tabMeta?.vendorId || 'chatgpt') || null;
    await getGovernor();
    assertProviderSendAllowed(op.id);
    if (mode === 'queue') {
      const currentQueue = providerSlots.snapshot().queued.find((item) => item.runId === op.id);
      await patchProviderSlotWait({ op: { ...op, key: requestedKey, vendorId: requestedVendorId }, tabId, queuePosition: currentQueue?.position || null });
      assertProviderSendAllowed(op.id);
    }
    let lease = null;
    try {
      lease = await providerSlots.acquire({
        runId: op.id,
        tabId,
        key: requestedKey,
        vendorId: requestedVendorId,
        kind: op.kind,
        source: op.source,
        mode
      });
    } catch (error) {
      if (String(error?.message || '') === 'provider_slot_unavailable') throw providerSlotRateLimitError(error);
      throw error;
    }
    try {
      assertProviderSendAllowed(op.id);
      await patchProviderSlotLease({ op: { ...op, key: requestedKey, vendorId: requestedVendorId }, tabId, lease });
      checkAndConsumePacingBudget({ tabId, governor: await getGovernor() });
      assertProviderSendAllowed(op.id);
      return await fn(lease);
    } finally {
      providerSlots.release(op.id);
    }
  };

  const stopQueuedProviderRun = async ({ runId, reason = 'user_stop' } = {}) => {
    const id = String(runId || '').trim();
    if (!id) return null;
    const cancelled = providerSlots.cancelQueued(id, { reason });
    if (!cancelled.cancelled) return null;
    const active = activeQueryByRunId(id);
    let stoppedActive = active;
    const stoppedAt = Date.now();
    const failure = runFailureFor({ code: 'provider_slot_cancelled', submission: 'not-submitted' });
    if (active?.tabId) {
      stoppedActive = patchActiveQuery(active.tabId, { stopRequested: true, stopRequestedAt: stoppedAt }) || active;
      setLastOutcome(active.tabId, {
        status: 'stopped',
        label: runFailureLabel(failure),
        detail: 'Queued run stopped before a provider slot opened.',
        source: active.source || 'http',
        kind: active.kind || 'query',
        finishedAt: stoppedAt,
        durationMs: Math.max(0, stoppedAt - Number(active.startedAt || stoppedAt)),
        failure
      });
      clearActiveQuery(active.tabId, id);
    }
    await durableRunFinalizeFromOutcome(id, {
      status: 'stopped',
      label: runFailureLabel(failure),
      detail: 'Queued run stopped before a provider slot opened.',
      failure,
      source: active?.source || 'http',
      kind: active?.kind || 'query',
      finishedAt: stoppedAt,
      durationMs: Math.max(0, stoppedAt - Number(active?.startedAt || stoppedAt))
    });
    return { cancelled, active: stoppedActive };
  };

  const stopPendingProviderRun = async ({ runId, reason = 'user_stop' } = {}) => {
    const id = String(runId || '').trim();
    if (!id) return null;
    const active = activeQueryByRunId(id);
    const durable = runRecordForId(id);
    const slotStatus = active?.providerSlot?.status || durable?.providerSlot?.status || null;
    if (slotStatus === 'leased') return null;
    if (!active && (!durable || durable.finishedAt)) return null;

    const stoppedAt = Date.now();
    preProviderStops.set(id, { reason, stoppedAt });
    const tabId = active?.tabId || durable?.tabId || null;
    let stoppedActive = active;
    // No provider slot was leased, so no send step has begun; the record's
    // saved evidence (a Dot run's checkpoint) says how far a send got.
    const failure = runFailureFor({ code: 'query_aborted', submission: savedRunSubmission(durable) });
    if (tabId) {
      stoppedActive = patchActiveQuery(tabId, { stopRequested: true, stopRequestedAt: stoppedAt }) || active;
      setLastOutcome(tabId, {
        status: 'stopped',
        label: runFailureLabel(failure),
        detail: 'Run stopped before a provider request was sent.',
        source: active?.source || durable?.source || 'http',
        kind: active?.kind || durable?.kind || 'query',
        finishedAt: stoppedAt,
        durationMs: Math.max(0, stoppedAt - Number(active?.startedAt || durable?.startedAt || stoppedAt)),
        failure
      });
      clearActiveQuery(tabId, id);
    }
    await durableRunFinalizeFromOutcome(id, {
      status: 'stopped',
      label: runFailureLabel(failure),
      detail: 'Run stopped before a provider request was sent.',
      failure,
      source: active?.source || durable?.source || 'http',
      kind: active?.kind || durable?.kind || 'query',
      finishedAt: stoppedAt,
      durationMs: Math.max(0, stoppedAt - Number(active?.startedAt || durable?.startedAt || stoppedAt))
    });
    return { active: stoppedActive, run: durable, stoppedAt };
  };

  const getRunRecordOrThrow = (runId) => {
    const id = String(runId || '').trim();
    if (!id) throw new Error('missing_run_id');
    if (unconfirmedRunTerminals.has(id)) throw new Error('run_status_unconfirmed');
    const run = runStore.get(id);
    if (!run) throw new Error('run_not_found');
    return run;
  };

  const getRunSummaryOrThrow = (runId) => {
    const id = String(runId || '').trim();
    if (!id) throw new Error('missing_run_id');
    const run = runStore.getSummary(id, { includeResearchMeta: true });
    if (!run) throw new Error('run_not_found');
    return run;
  };

  const compactRunViewRequested = (body = {}) => {
    if (body.full === false || body.compact === true) return true;
    const view = String(body.view || '').trim().toLowerCase();
    return view === 'summary' || view === 'compact' || view === 'poll';
  };

  const outputManifestForRun = (run) => {
    const queryManifest = run?.outputManifest && typeof run.outputManifest === 'object' ? run.outputManifest : null;
    const researchManifest = run?.researchMeta?.outputManifest && typeof run.researchMeta.outputManifest === 'object'
      ? run.researchMeta.outputManifest
      : null;
    const hasOutputPath = (manifest) => !!String(manifest?.responsePath || manifest?.exportedMarkdownPath || '').trim();
    if (hasOutputPath(queryManifest)) return queryManifest;
    if (hasOutputPath(researchManifest)) return researchManifest;
    return queryManifest || researchManifest || null;
  };

  // Resolves a saved artifact file and refuses one outside the artifacts root.
  const artifactFileInsideRoot = async (filePath) => {
    const ready = await assertArtifactFileReady(filePath);
    const realFilePath = ready.realFilePath || ready.filePath;
    const realArtifactsRoot = await fs.realpath(artifactsRoot(stateDir)).catch(() => path.resolve(artifactsRoot(stateDir)));
    assertWithin({ filePath: realFilePath, allowedRoots: [realArtifactsRoot] });
    return realFilePath;
  };

  const readRunOutputText = async (run, { maxOutputChars } = {}) => {
    const max = positiveIntOr(maxOutputChars, 200_000, 1_000_000);
    const manifest = outputManifestForRun(run);
    const outputPath = String(manifest?.responsePath || manifest?.exportedMarkdownPath || '').trim();
    const base = {
      outputPath: outputPath || null,
      outputText: null,
      outputTruncated: false,
      outputChars: 0,
      maxOutputChars: max
    };
    if (!outputPath) return base;
    try {
      const realOutputPath = await artifactFileInsideRoot(outputPath);
      const text = await fs.readFile(realOutputPath, 'utf8');
      return {
        ...base,
        outputPath: realOutputPath,
        outputText: text.length > max ? text.slice(0, max) : text,
        outputTruncated: text.length > max,
        outputChars: text.length
      };
    } catch (error) {
      return {
        ...base,
        outputError: String(error?.message || 'output_read_failed')
      };
    }
  };

  const getRunPayload = async (body = {}) => {
    const fullRun = getRunRecordOrThrow(body.runId);
    const run = compactRunViewRequested(body)
      ? getRunSummaryOrThrow(body.runId)
      : fullRun;
    const payload = { ok: true, run };
    if (body.includeOutputText === true) {
      Object.assign(payload, await readRunOutputText(fullRun, { maxOutputChars: body.maxOutputChars }));
    }
    return payload;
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
    });
  };

  const listRunsAction = async ({ includeArchived = false, limit = 100 } = {}) => {
    await runsReady;
    return runsSnapshot({ includeArchived, limit });
  };

  const withDotTarget = async (body, operation, callback, { expectedBinding = null } = {}) => {
    await projectsReady;
    const recipient = parseChatGptRecipient({ kind: 'dot', ...(body.dotUrl ? { dotUrl: body.dotUrl } : {}) });
    const key = body.key || derivedDotKey(recipient.dotUrl);
    const saved = getPersistedKeyMeta(key);
    if (Object.hasOwn(keyMetaByKey, key) && saved?.recipient?.kind !== 'dot') throw new Error('recipient_conflict');
    const cursor = body.after ? parseDotCursor(body.after) : null;
    if (expectedBinding) expectedBinding = parseDotBinding(expectedBinding);
    if (expectedBinding && saved?.dotBinding) assertSameDotBinding(expectedBinding, saved.dotBinding);
    if (expectedBinding && cursor) assertSameDotBinding(expectedBinding, cursor.binding);
    if (cursor && saved?.dotBinding) assertSameDotBinding(cursor.binding, saved.dotBinding);
    const op = { id: crypto.randomUUID(), kind: operation, source: requestSourceForBody(body), key, tabId: null, startedAt: Date.now(), phase: 'resolving_tab' };
    const heldScopes = new Set();
    reserveOperationScopes({ heldScopes, scopes: [`key:${key}`], operation: op });
    let tabId = null;
    let runCreated = false;
    try {
      tabId = await tabs.ensureTab({ key, vendorId: 'chatgpt', vendorName: 'ChatGPT', recipient, url: recipient.dotUrl || 'https://chatgpt.com/', show: false });
      op.tabId = tabId;
      assertTabNotBusy(tabId);
      reserveOperationScopes({ heldScopes, scopes: scopesForListedTab(tabId), operation: op, tabId });
      const controller = tabs.getControllerById(tabId);
      if (operation === 'send') {
        await createRunRecord({ ...op, status: 'running', vendorId: 'chatgpt', recipient, dotBinding: expectedBinding || saved?.dotBinding || null, dotSubmission: initialDotSubmission(), dotCursor: null, logicalRequest: { operation: 'dot-talk', ...body }, materializedReplay: { text: body.text } });
        runCreated = true;
        setActiveQuery(tabId, { ...op, recipient, vendorId: 'chatgpt' });
      }
      return await runExclusive(controller, async () => {
        if (operation === 'send') assertProviderSendAllowed(op.id);
        const binding = parseDotBinding(await controller.prepareDotEntry({ recipient, dotBinding: expectedBinding || saved?.dotBinding || cursor?.binding || null, timeoutMs: Math.min(body.timeoutMs || 30_000, 30_000) }));
        for (const expected of [expectedBinding, saved?.dotBinding, cursor?.binding]) {
          if (expected) assertSameDotBinding(expected, binding);
        }
        if (operation === 'send') {
          reserveOperationScopes({ heldScopes, scopes: [dotConversationScope(binding)], operation: op, tabId });
          await patchRunRecord(op.id, { dotBinding: binding });
        }
        await persistKeyMeta(key, { recipient: { kind: 'dot', dotUrl: binding.dotUrl }, dotBinding: binding });
        return await callback({ controller, binding, op, tabId, key, recipient });
      });
    } catch (error) {
      if (runCreated) {
        const submission = getRunRecordOrThrow(op.id).dotSubmission;
        const outcome = outcomeFromError(error, op);
        if (submission.state === 'submitted') {
          outcome.label = 'Dot message delivered';
          outcome.detail = 'The accepted message checkpoint is retained. Local observation ended without resubmission.';
        } else if (submission.state === 'unknown') {
          outcome.label = 'Dot delivery unconfirmed';
          outcome.detail = 'The recorded delivery checkpoint is retained. Do not resend automatically.';
        }
        try { await durableRunFinalizeFromOutcome(op.id, outcome); }
        catch {
          unconfirmedRunTerminals.add(op.id);
          error = new Error('run_status_unconfirmed');
          outcome.label = submission.state === 'submitted' ? 'Dot message delivered; run status unconfirmed' : 'Dot run status unconfirmed';
          outcome.detail = 'The last durable delivery checkpoint is retained.';
        }
        setLastOutcome(tabId, outcome);
        error.data = { ...(error.data || {}), runId: op.id, ...parseDotRunFields(runStore.get(op.id)) };
      }
      throw error;
    } finally {
      if (runCreated && tabId) clearActiveQuery(tabId, op.id);
      releaseOperationScopes(heldScopes, op.id);
    }
  };

  const talkDotAction = async (body, expectedBinding = null) => await withDotTarget(body, 'send', async ({ controller, binding, op, tabId, key }) => {
    const recordDotSubmission = async (value) => {
      assertProviderSendAllowed(op.id);
      const next = parseDotSubmission(value);
      const current = parseDotSubmission(getRunRecordOrThrow(op.id).dotSubmission);
      if (!((current.state === 'not-submitted' && next.state === 'unknown') || (current.state === 'unknown' && next.state === 'submitted' && current.requestId === next.requestId))) throw new Error('dot_submission_transition_invalid');
      await patchRunRecord(op.id, { dotSubmission: next });
      assertProviderSendAllowed(op.id);
    };
    const recordDotCursor = async (cursor) => {
      assertSameDotBinding(binding, parseDotCursor(cursor).binding);
      await patchRunRecord(op.id, { dotCursor: cursor });
      assertProviderSendAllowed(op.id);
    };
    const tabMeta = getTabMeta(tabs, tabId);
    await withProviderSlot({ op, tabId, tabMeta, key, vendorId: 'chatgpt', mode: 'fail-fast' }, async () => {
      await controller.talkDot({ text: body.text, binding, timeoutMs: positiveIntOr(body.timeoutMs, 30_000, 30 * 60_000), recordDotSubmission, recordDotCursor });
      noteProviderReturned(op);
    });
    const observed = parseDotBinding(await controller.inspectDotBinding());
    const record = getRunRecordOrThrow(op.id);
    if (!sameDotBinding(observed, binding) || record.dotSubmission.state !== 'submitted' || !record.dotCursor) throw new Error('dot_delivery_unconfirmed');
    const outcome = { status: 'success', label: 'Dot message delivered', detail: 'The native outgoing message was accepted. Incoming messages are read separately.', conversationUrl: binding.dotUrl, kind: 'send', source: op.source, finishedAt: Date.now() };
    await durableRunFinalizeFromOutcome(op.id, outcome);
    setLastOutcome(tabId, outcome);
    return { ok: true, runId: op.id, tabId, key, ...parseDotRunFields(getRunRecordOrThrow(op.id)) };
  }, { expectedBinding });

  const readDotAction = async (body) => await withDotTarget(body, 'dot-read', async ({ controller, binding }) => parseDotMessageBatch(await controller.readDotMessages({ binding, after: body.after, limit: body.limit || 32, maxChars: body.maxChars || 20_000 })));

  const openRunAction = async ({ runId, timeoutMs = 30_000, show = true } = {}) => {
    await runsReady;
    const run = getRunRecordOrThrow(runId);
    if (run.recipient?.kind === 'dot') {
      const fields = parseDotRunFields(run);
      if (!fields.dotBinding) throw new Error('dot_binding_unconfirmed');
      return await withDotTarget({ key: run.key, dotUrl: fields.dotBinding.dotUrl, after: fields.dotCursor || undefined }, 'dot-open', async ({ tabId, binding }) => {
        assertSameDotBinding(fields.dotBinding, binding);
        if (show) await onShow?.({ tabId });
        return { ok: true, tabId, run };
      }, { expectedBinding: fields.dotBinding });
    }
    const { tabId, run: resolvedRun } = await withRunLocation({ run, kind: 'open-run', timeoutMs });
    if (show) await onShow?.({ tabId }).catch(() => {});
    return { ok: true, tabId, run: resolvedRun };
  };

  // Brings a tab to a run's saved conversation (or project) under the run's
  // operation scopes, then runs `atLocation` in the same exclusive controller
  // section, so nothing can move the tab between arriving and `atLocation`.
  const withRunLocation = async ({ run, kind, timeoutMs }, atLocation = async () => null) => {
    const savedMeta = getPersistedKeyMeta(run.key);
    const imageGeneration = !!run?.logicalRequest?.imageGeneration;
    const resolvedRun = {
      ...run,
      projectUrl: run.projectUrl || savedMeta?.projectUrl || null,
      conversationUrl: run.conversationUrl || (imageGeneration ? null : savedMeta?.conversationUrl || null),
      modeIntent: run.modeIntent || run.logicalRequest?.modeIntent || savedMeta?.modeIntent || null,
      modelIntent: run.modelIntent || run.logicalRequest?.modelIntent || null
    };
    const scope = resolvedRun.key
      ? `key:${resolvedRun.key}`
      : resolvedRun.tabId
        ? `tab:${resolvedRun.tabId}`
        : resolvedRun.vendorId
          ? `vendor:${resolvedRun.vendorId}`
          : `run:${resolvedRun.id}`;
    const rows = Array.isArray(tabs.listTabs?.()) ? tabs.listTabs() : [];
    const runVendor = vendorForId(resolvedRun.vendorId);
    const advisoryTabId = resolvedRun.key
      ? (rows.find((item) => item?.key === resolvedRun.key)?.id || null)
      : resolvedRun.tabId
        ? (rows.find((item) => String(item?.id || '') === String(resolvedRun.tabId))?.id || null)
        : runVendor
          ? (rows.find((item) =>
            listedTabMatchesVendor(item, runVendor) &&
            listedTabMatchesModeIntent(item, resolvedRun.modeIntent || null) &&
            (!resolvedRun.projectUrl || String(item?.projectUrl || '').trim() === String(resolvedRun.projectUrl).trim())
          )?.id || null)
          : null;
    const initialScopes = distinctScopes(scope, scopesForListedTab(advisoryTabId));
    const op = {
      id: crypto.randomUUID(),
      kind,
      tabId: null,
      startedAt: Date.now(),
      source: 'ui',
      phase: 'resolving_tab',
      scope
    };
    const heldScopes = new Set();
    reserveOperationScopes({ heldScopes, scopes: initialScopes, operation: op });
    let tabId = null;
    try {
      tabId = await resolveRunTab({ run: resolvedRun, show: false });
      assertTabNotBusy(tabId);
      reserveOperationScopes({ heldScopes, scopes: scopesForListedTab(tabId), operation: op, tabId });
      const patch = chatGptTabMetaPatch({ projectUrl: resolvedRun.projectUrl || null, modeIntent: resolvedRun.modeIntent || null, modelIntent: resolvedRun.modelIntent || null });
      if (Object.keys(patch).length) tabs.updateTabMeta?.(tabId, patch);
      const controller = tabs.getControllerById(tabId);
      const value = await runExclusive(controller, async () => {
        await ensureRunLocation({
          controller,
          tabId,
          timeoutMs,
          conversationUrl: resolvedRun.conversationUrl || null,
          projectUrl: resolvedRun.projectUrl || null
        });
        return await atLocation({ controller });
      });
      return { tabId, run: resolvedRun, value };
    } finally {
      releaseOperationScopes(heldScopes, op.id);
    }
  };

  // A finished query whose answer-mode reads all failed at completion can read
  // it again: the run saved both inputs, its conversation URL and its answer's
  // provider message id. The last completion-time failure reason moves into
  // `modeRecheck`, because a successful recheck clears `modeVerificationReason`;
  // the earlier ones stay in `modeReadFailures`.
  const recheckRunModeAction = async ({ runId, timeoutMs } = {}) => {
    await runsReady;
    const run = getRunRecordOrThrow(runId);
    const manifest = run.outputManifest || {};
    const alreadyObserved = (current) => ({ ok: true, runId: current.id, changed: false, modeVerification: 'observed', modeUsed: current.outputManifest?.modeUsed || null, updatedPaths: [] });
    if (manifest.modeVerification === 'observed') return alreadyObserved(run);
    if (run.kind !== 'query' || run.status !== 'success' || run.recipient?.kind === 'dot' || manifest.modeVerification !== 'unverified') {
      const error = new Error('run_mode_recheck_unsupported');
      error.data = { runId: run.id, kind: run.kind, status: run.status, modeVerification: manifest.modeVerification ?? null };
      throw error;
    }
    const conversationUrl = run.conversationUrl;
    const providerMessageId = run.responseDebug?.providerMessageId;
    // The saved id is the wait loop's last snapshot; when it still equals the
    // turn before the prompt, it does not name this run's answer.
    if (!conversationUrl || !providerMessageId || providerMessageId === run.responseDebug?.preSendProviderMessageId) {
      const error = new Error('run_answer_identity_missing');
      error.data = { runId: run.id, conversationUrl: conversationUrl || null, providerMessageId: providerMessageId || null };
      throw error;
    }
    // Checked before the page reload, so a file that cannot be rewritten does
    // not cost a reload and then discard the mode it read.
    let metadataPath;
    let metadata;
    try {
      metadataPath = await artifactFileInsideRoot(manifest.metadataPath);
      metadata = JSON.parse(await fs.readFile(metadataPath, 'utf8'));
    } catch (cause) {
      const error = new Error('run_metadata_unavailable');
      error.data = { runId: run.id, metadataPath: manifest.metadataPath || null, reason: String(cause?.message || cause) };
      throw error;
    }
    // Both writes happen while the run's operation scopes are held: a second
    // recheck is refused as busy until they finish, then finds `observed`.
    const { value } = await withRunLocation({ run, kind: 'recheck-run-mode', timeoutMs }, async ({ controller }) => {
      const current = getRunRecordOrThrow(run.id);
      if (current.outputManifest?.modeVerification === 'observed') return alreadyObserved(current);
      const { responseModeEvidence, unverifiedReason } = await controller.readAnswerMode({ conversationUrl, providerMessageId });
      const usage = queryUsageForResult({
        result: { meta: { providerMessageId, responseModeEvidence, modeVerification: 'unverified', modeVerificationReason: unverifiedReason } },
        conversationUrl,
        modeIntent: current.modeIntent
      });
      if (usage.modeVerification !== 'observed') return { ok: true, runId: run.id, changed: false, modeVerification: 'unverified', reason: usage.modeVerificationReason, updatedPaths: [] };
      // The failed reads recorded when the run completed stay: the read above
      // keeps only the evidence and the reason from `readAnswerMode`, so this
      // usage carries no `modeReadFailures` and the saved key is not written
      // over.
      const modeFields = {
        ...modeFieldsFromUsage(usage),
        modeRecheck: { checkedAt: new Date().toISOString(), completionReason: current.outputManifest?.modeVerificationReason ?? null }
      };
      // metadata.json first: if the record write then fails, the record still
      // says `unverified`, and a later recheck whose read succeeds rewrites both.
      await atomicWriteFile(metadataPath, `${JSON.stringify({ ...metadata, ...modeFields }, null, 2)}\n`, { mode: 0o600 });
      await runStore.recordModeRecheck(run.id, {
        modeFields,
        label: successLabel({ promptDelivery: current.promptDelivery, modeVerification: 'observed', degradedFrom: modeFields.degradedFrom })
      });
      emitRunsChanged();
      return { ok: true, runId: run.id, changed: true, ...modeFields, updatedPaths: [runRecordPath(stateDir, run.id), metadataPath] };
    });
    return value;
  };

  const retryRunAction = async ({ runId, timeoutMs = null, fireAndForget = false, show = false, modeIntent, source = 'ui' } = {}) => {
    await runsReady;
    const original = getRunRecordOrThrow(runId);
    const modeIntentOverride = retryModeIntentOverride(modeIntent, { vendorId: original.vendorId });
    if (original.recipient?.kind === 'dot') {
      const fields = parseDotRunFields(original);
      if (fields.dotSubmission.state === 'submitted') return { ok: true, runId: original.id, ...fields };
      if (fields.dotSubmission.state !== 'not-submitted') throw new Error('dot_delivery_unconfirmed');
      if (!original.materializedReplay?.text) throw new Error('run_not_retryable');
      return await talkDotAction(parseDotOperationRequest({ key: original.key, ...(fields.dotBinding ? { dotUrl: fields.dotBinding.dotUrl } : {}), text: original.materializedReplay.text, ...(timeoutMs ? { timeoutMs } : {}), source }, 'talk', { allowSource: true }), fields.dotBinding);
    }
    const savedMeta = getPersistedKeyMeta(original.key);
    const imageGeneration = !!original?.logicalRequest?.imageGeneration;
    const hasLiveContinuation = Object.prototype.hasOwnProperty.call(
      original?.logicalRequest || {},
      'liveSourceId'
    );
    const liveSourceId = trimOrNull(original?.logicalRequest?.liveSourceId);
    const liveContinuationKey = trimOrNull(original?.logicalRequest?.key);
    const liveContinuationUrl = trimOrNull(original?.logicalRequest?.chatUrl);
    const persistKeyLocationForRun = !imageGeneration;
    const originalProjectUrl = original.projectUrl || savedMeta?.projectUrl || null;
    const originalConversationUrl = hasLiveContinuation
      ? liveContinuationUrl
      : original.conversationUrl || (imageGeneration ? null : savedMeta?.conversationUrl || null);
    const retryModeIntent = modeIntentOverride !== undefined
      ? modeIntentOverride
      : original.modeIntent || original.logicalRequest?.modeIntent || savedMeta?.modeIntent || null;
    const originalModelIntent = original.modelIntent || original.logicalRequest?.modelIntent || null;
    const replay = original.materializedReplay || null;
    if (!replay?.prompt) throw new Error('run_not_retryable');
    const nextKind = String(original.kind || replay.kind || 'query').trim() || 'query';
    const effectiveTimeoutMs = nextKind === 'research'
      ? researchTimeoutMs(timeoutMs, replay.timeoutMs || 45 * 60_000)
      : positiveIntOr(timeoutMs, replay.timeoutMs || 10 * 60_000, 30 * 60_000);
    let liveContinuationSource = null;
    if (hasLiveContinuation) {
      if (nextKind !== 'query' || liveContinuationKey !== trimOrNull(original.key)) {
        throw liveContinuationError();
      }
      liveContinuationSource = await requireLiveContinuationBinding({
        liveSourceId,
        key: liveContinuationKey,
        conversationUrl: liveContinuationUrl
      });
      assertLiveContinuationTabInventory(liveContinuationSource);
    }
    const scope = original.key
      ? `key:${original.key}`
      : original.vendorId
        ? `vendor:${original.vendorId}`
        : original.tabId
          ? `tab:${original.tabId}`
          : `run:${original.id}`;
    const advisoryTabId = original.key
      ? ((tabs.listTabs?.() || []).find((item) => item?.key === original.key)?.id || null)
      : original.tabId
        ? ((tabs.listTabs?.() || []).find((item) => String(item?.id || '') === String(original.tabId))?.id || null)
        : null;
    const initialScopes = distinctScopes(scope, scopesForListedTab(advisoryTabId));
    const op = {
      id: crypto.randomUUID(),
      kind: nextKind,
      tabId: null,
      startedAt: Date.now(),
      promptPreview: original.promptPreview || trimPreview(replay.prompt),
      source,
      phase: 'resolving_tab',
      stopRequested: false,
      stopRequestedAt: null,
      blocked: false,
      blockedKind: null,
      scope
    };
    const heldScopes = new Set();
    reserveOperationScopes({ heldScopes, scopes: initialScopes, operation: op });
    let tabId = null;
    let runCreated = false;
    let outputDir = null;
    let detachedRetryStarted = false;
    try {
      tabId = await resolveRunTab({
        run: {
          ...original,
          projectUrl: originalProjectUrl,
          conversationUrl: originalConversationUrl,
          modeIntent: retryModeIntent,
          modelIntent: originalModelIntent
        },
        show
      });
      assertTabNotBusy(tabId);
      reserveOperationScopes({ heldScopes, scopes: scopesForListedTab(tabId), operation: op, tabId });
      let tabMeta = getTabMeta(tabs, tabId);
      if (hasLiveContinuation) assertLiveContinuationTab(liveContinuationSource, tabMeta);
      const retryTabPatch = chatGptTabMetaPatch({ projectUrl: originalProjectUrl, modeIntent: retryModeIntent, modelIntent: originalModelIntent });
      if (Object.keys(retryTabPatch).length) tabs.updateTabMeta?.(tabId, retryTabPatch);
      op.tabId = tabId;
      if (nextKind === 'research') {
        tabMeta = assertResearchTab(tabId);
        outputDir = await ensureRunArtifactsDir({
          stateDir,
          runId: op.id,
          kind: 'research',
          tabKey: original.key || tabMeta?.key || null,
          vendorId: tabMeta?.vendorId || null
        });
      }
      const effectiveKey = original.key || tabMeta?.key || null;
      await createRunRecord({
        id: op.id,
        kind: nextKind,
        source,
        status: 'running',
        phase: op.phase,
        tabId,
        key: effectiveKey,
        vendorId: tabMeta?.vendorId || original.vendorId || null,
        vendorName: tabMeta?.vendorName || original.vendorName || null,
        projectUrl: originalProjectUrl,
        modeIntent: retryModeIntent,
        modelIntent: originalModelIntent,
        conversationUrl: originalConversationUrl,
        promptPreview: op.promptPreview,
        startedAt: op.startedAt,
        retryOf: original.id,
        logicalRequest: {
          ...(original.logicalRequest || {}),
          source,
          fireAndForget: !!fireAndForget,
          timeoutMs: effectiveTimeoutMs,
          key: effectiveKey,
          tabId,
          vendorId: tabMeta?.vendorId || original.vendorId || null,
          projectUrl: originalProjectUrl,
          modeIntent: retryModeIntent,
          modelIntent: originalModelIntent
        },
        materializedReplay: {
          kind: nextKind,
          prompt: String(replay.prompt || ''),
          attachments: Array.isArray(replay.attachments) ? replay.attachments.map(String) : [],
          timeoutMs: effectiveTimeoutMs
        },
        packedContextSummary: original.packedContextSummary || null,
        packedContextBudget: original.packedContextBudget || null,
        ...(nextKind === 'research'
          ? { researchMeta: defaultResearchMeta({ tabId, outputDir }) }
          : {})
      });
      runCreated = true;
      setActiveQuery(tabId, {
        ...op,
        key: effectiveKey,
        vendorId: tabMeta?.vendorId || original.vendorId || null,
        vendorName: tabMeta?.vendorName || original.vendorName || null,
        projectUrl: originalProjectUrl,
        modeIntent: retryModeIntent,
        modelIntent: originalModelIntent,
        conversationUrl: originalConversationUrl,
        persistKeyLocation: persistKeyLocationForRun,
        ...(nextKind === 'research'
          ? { researchMeta: defaultResearchMeta({ tabId, outputDir }) }
          : {})
      });
      const controller = tabs.getControllerById(tabId);
      const executeRetry = async () => {
        const imageGeneration = !!original.logicalRequest?.imageGeneration;
        if (nextKind === 'research') {
          return await executeResearchFlow({
            op,
            tabId,
            tabMeta,
            controller,
            prompt: String(replay.prompt || ''),
            attachments: Array.isArray(replay.attachments) ? replay.attachments.map(String) : [],
            timeoutMs: effectiveTimeoutMs,
            outDir: outputDir,
            existingConversationUrl: originalConversationUrl,
            projectUrl: originalProjectUrl,
            effectiveKey
          });
        }
        const execution = await runExclusive(controller, async () => {
          await ensureRunLocation({
            controller,
            tabId,
            timeoutMs: effectiveTimeoutMs,
            conversationUrl: originalConversationUrl,
            projectUrl: originalProjectUrl
          }).catch((error) => {
            // Live-bound callers already receive route drift as their own contract error.
            if (hasLiveContinuation && error?.message === 'run_location_mismatch') throw liveContinuationError();
            throw error;
          });
          if (hasLiveContinuation) {
            const preSendSource = await requireLiveContinuationBinding({
              liveSourceId,
              key: liveContinuationKey,
              conversationUrl: liveContinuationUrl
            });
            const servedUrl = typeof controller.getUrl === 'function'
              ? await controller.getUrl().catch(() => null)
              : null;
            assertLiveContinuationServedRoute(preSendSource, liveContinuationUrl, servedUrl);
          }
          assertProviderSendAllowed(op.id);
          const queryResult = await controller.query({
            prompt: String(replay.prompt || ''),
            attachments: Array.isArray(replay.attachments) ? replay.attachments.map(String) : [],
            timeoutMs: effectiveTimeoutMs,
            onProgress: (patch) => patchActiveQuery(tabId, patch),
            recordSubmission: runSubmissionRecorder(op.id),
            imageGeneration,
            ...(await oneShotImageArgs({ runId: op.id, tabMeta, imageGeneration, maxImages: original.logicalRequest?.maxImages })),
            modeIntent: retryModeIntent,
            modelIntent: originalModelIntent,
            durableObservation: true
          });
          noteProviderReturned(op);
          const servedUrl = extractConversationUrl(queryResult?.meta?.conversationUrl) || (typeof controller.getUrl === 'function'
            ? await controller.getUrl().catch(() => originalConversationUrl || null)
            : originalConversationUrl || null);
          return { result: queryResult, conversationUrl: servedUrl };
        });
        const result = execution.result;
        const activeQuery = activeQueries.get(tabId);
        assertConfirmedModelIntent({ modelIntent: originalModelIntent, activeQuery });
        const conversationUrl = execution.conversationUrl;
        if (hasLiveContinuation) {
          assertLiveContinuationServedRoute(
            liveContinuationSource,
            liveContinuationUrl,
            conversationUrl
          );
        }
        if (persistKeyLocationForRun && effectiveKey && conversationUrl) {
          persistKeyLocation(effectiveKey, { conversationUrl, projectUrl: originalProjectUrl });
        }
        let outputManifest;
        let completionReceipt;
        try {
          outputManifest = await finalizeQueryOutputs({
            runId: op.id,
            tabId,
            tabMeta,
            result,
            conversationUrl,
            modeIntent: retryModeIntent,
            modelIntent: originalModelIntent,
            activeQuery,
            transcriptState: imageGeneration || !effectiveKey || !conversationUrl || !transcriptSync || !isCanonicalConversationUrl(conversationUrl) ? 'not_applicable' : 'pending'
          });
          completionReceipt = await completionReceiptForManifest({ kind: 'assistant-response', outputManifest, conversationUrl });
        } catch (error) {
          await finalizeCompatibilityTerminal(controller, 'response', { mode: 'receipt-backed', status: 'failed' });
          throw error;
        }
        await finalizeCompatibilityTerminal(controller, 'response', { mode: 'receipt-backed', status: 'satisfied' });
        const outcome = successOutcomeForResult({ result, op, conversationUrl, outputManifest, completionReceipt });
        const resultWithMeta = {
          ...result,
          meta: {
            ...(result?.meta && typeof result.meta === 'object' ? result.meta : {}),
            ...modeFieldsFromUsage(outputManifest),
            // Only the saved, parsed list reaches the caller.
            modeReadFailures: outputManifest.modeReadFailures,
            modelUsed: outputManifest.modelUsed || null,
            actualModeIntent: outputManifest.modeUsed || null,
            actualModeLabel: outputManifest.modeUsed ? result?.meta?.actualModeLabel || null : null,
            actualModeSource: outputManifest.responseModeEvidence ? 'response_metadata' : null,
            outputManifest,
            durationMs: outcome.durationMs
          }
        };
        setLastOutcome(tabId, outcome);
        await durableRunFinalizeFromOutcome(op.id, outcome);
        return { result: resultWithMeta, conversationUrl };
      };
      const runRetryWithLease = async () => await withProviderSlot({
        op: {
          ...op,
          key: effectiveKey,
          vendorId: tabMeta?.vendorId || original.vendorId || null
        },
        tabId,
        tabMeta,
        key: effectiveKey,
        vendorId: tabMeta?.vendorId || original.vendorId || null,
        mode: fireAndForget ? 'queue' : 'fail-fast'
      }, executeRetry);

      if (fireAndForget) {
        detachedRetryStarted = true;
        runRetryWithLease().then(async (completed) => {
          if (nextKind === 'query') {
            publishRunTranscript({
              runId: op.id,
              liveSourceId,
              key: effectiveKey,
              conversationUrl: completed?.conversationUrl || null,
              providerMessageId: completed?.result?.meta?.providerMessageId || null,
              operationId: op.id
              });
          }
          return completed;
        }).catch((error) => {
          const outcome = outcomeFromError(error, op);
          setLastOutcome(tabId, outcome);
          return durableRunFinalizeFromOutcome(op.id, outcome);
        }).catch(() => markRunStatusUnconfirmed(op, tabId)).finally(() => {
          clearActiveQuery(tabId, op.id);
          releaseOperationScopes(heldScopes, op.id);
        });
        return { ok: true, async: true, tabId, runId: op.id, retryOf: original.id };
      }

      const completed = await runRetryWithLease();
      if (nextKind === 'query') {
        publishRunTranscript({
          runId: op.id,
          liveSourceId,
          key: effectiveKey,
          conversationUrl: completed?.conversationUrl || null,
          providerMessageId: completed?.result?.meta?.providerMessageId || null,
          operationId: op.id
          });
      }
      return { ok: true, tabId, runId: op.id, retryOf: original.id, result: completed?.result || null };
    } catch (error) {
      if (tabId) {
        const outcome = outcomeFromError(error, op);
        setLastOutcome(tabId, outcome);
        if (runCreated) await throwRunFailure(error, op.id, outcome, { retryOf: original.id });
      }
      throw error;
    } finally {
      if (!detachedRetryStarted) {
        if (tabId) clearActiveQuery(tabId, op.id);
        releaseOperationScopes(heldScopes, op.id);
      }
    }
  };

  const server = http.createServer(async (req, res) => {
    try {
      if (!isLoopback(req.socket?.remoteAddress)) return sendJson(res, 403, { error: 'forbidden' });
      if (req.method === 'OPTIONS') return sendJson(res, 200, { ok: true });

      const url = new URL(req.url || '/', `http://${host}`);
      if (url.pathname === '/health' && req.method === 'GET') return sendJson(res, 200, { ok: true, serverId: serverId || null });

      if (!authOk(req, tokenRef.current)) return sendJson(res, 401, { error: 'unauthorized' });

      // Attached only for authenticated requests: every sendJson response on
      // this request — success or error — lands in the per-route usage map.
      res.__agentifyRecordUsage = (code, bytes) => recordToolUsage(url.pathname, code, bytes);

      const governor = await getGovernor();

      if (url.pathname === '/usage' && req.method === 'GET') {
        // Await the load so a fresh server merges the persisted map before
        // reporting; counts themselves read from memory, so a pending
        // write never hides a call.
        await toolUsageWriteQueue.catch(() => {});
        await runsReady.catch(() => {});
        return sendJson(res, 200, {
          ok: true,
          version: toolUsage.version,
          counts: toolUsage.counts,
          waitRequestKinds: toolUsage.waitRequestKinds,
          // Read from the run records at request time: failed runs whose
          // failure is explained, unregistered, or not recorded.
          runFailures: runStore.countFailures()
        });
      }

      if (url.pathname === '/status' && req.method === 'GET') {
        const statusBody = {
          tabId: url.searchParams.get('tabId') || '',
          key: url.searchParams.get('key') || '',
          vendorId: url.searchParams.get('vendorId') || '',
          model: url.searchParams.get('model') || ''
        };
        const hasScopedTab = !!(statusBody.tabId || statusBody.key || statusBody.vendorId || statusBody.model);
        const tabId = hasScopedTab
          ? await resolveTab({ tabs, defaultTabId, body: statusBody, url, showTabsByDefault: governor.showTabsByDefault, createIfMissing: false, vendors })
          : defaultTabId;
        const st = await getStatus({ tabId });
        let compatibility;
        try {
          compatibility = parseChatGptCompatibilityStatus(await getCompatibilityStatus());
        } catch {
          compatibility = parseChatGptCompatibilityStatus(null);
        }
        return sendJson(res, 200, {
          ...st,
          maxTabs: tabs.maxTabs ?? null,
          compatibility,
          activeQuery: activeQueries.get(tabId) || null,
          runtime: runtimeSnapshot()
        });
      }

      if (url.pathname === '/show' && req.method === 'POST') {
        const body = await parseBody(req);
        const tabId = await resolveTab({ tabs, defaultTabId, body, url, showTabsByDefault: governor.showTabsByDefault, createIfMissing: true, vendors });
        await onShow?.({ tabId });
        return sendJson(res, 200, { ok: true });
      }
      if (url.pathname === '/hide' && req.method === 'POST') {
        const body = await parseBody(req);
        const tabId = await resolveTab({ tabs, defaultTabId, body, url, showTabsByDefault: governor.showTabsByDefault, createIfMissing: false, vendors });
        await onHide?.({ tabId });
        return sendJson(res, 200, { ok: true });
      }

      if (url.pathname === '/tabs' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, tabs: tabs.listTabs(), defaultTabId });
      }
      if (url.pathname === '/catalog/export-grant' && req.method === 'POST') {
        return await sendCatalogResponse(res, async () => {
          if (url.search) throw catalogRequestError();
          const body = await parseBody(req);
          if (!isExactRecord(body, CATALOG_REQUEST_KEYS.grant) || typeof body.profileScopeId !== 'string') {
            throw catalogRequestError();
          }
          if (typeof requestExportGrant !== 'function') throw catalogRequestError('catalog_service_unavailable');
          const profileScopeId = parseProfileScopeId(body.profileScopeId);
          return safeExportGrantOutcome(await requestExportGrant({ profileScopeId }), profileScopeId);
        });
      }
      if (url.pathname === '/catalog/import' && req.method === 'POST') {
        return await sendCatalogResponse(res, async () => {
          if (url.search) throw catalogRequestError();
          const body = await parseBody(req);
          if (
            !isExactRecord(body, CATALOG_REQUEST_KEYS.import) ||
            typeof body.grantId !== 'string' || typeof body.profileScopeId !== 'string'
          ) {
            throw catalogRequestError();
          }
          if (!catalogSync || typeof catalogSync.importExport !== 'function') {
            throw catalogRequestError('catalog_service_unavailable');
          }
          return await catalogSync.importExport(body);
        });
      }
      if (url.pathname === '/catalog/verify' && req.method === 'POST') {
        return await sendCatalogResponse(res, async () => {
          if (url.search) throw catalogRequestError();
          const body = await parseBody(req);
          if (
            !isExactRecord(body, CATALOG_REQUEST_KEYS.verify) ||
            !body.identity || typeof body.key !== 'string'
          ) {
            throw catalogRequestError();
          }
          if (!catalogSync || typeof catalogSync.verifyByNavigation !== 'function') {
            throw catalogRequestError('catalog_service_unavailable');
          }
          return await catalogSync.verifyByNavigation(body.identity, body.key);
        });
      }
      if (url.pathname === '/catalog/reassign' && req.method === 'POST') {
        return await sendCatalogResponse(res, async () => {
          if (url.search) throw catalogRequestError();
          const body = await parseBody(req);
          if (
            !isExactRecord(body, CATALOG_REQUEST_KEYS.reassign) ||
            typeof body.importId !== 'string' || typeof body.newProfileScopeId !== 'string' ||
            typeof body.confirm !== 'boolean'
          ) {
            throw catalogRequestError();
          }
          if (!catalogSync || typeof catalogSync.reassignImportScope !== 'function') {
            throw catalogRequestError('catalog_service_unavailable');
          }
          return await catalogSync.reassignImportScope(body);
        });
      }
      if (url.pathname === '/catalog/imports' && req.method === 'GET') {
        return await sendCatalogResponse(res, async () => {
          if (url.search) throw catalogRequestError();
          if (!catalogSync || typeof catalogSync.listImports !== 'function') {
            throw catalogRequestError('catalog_service_unavailable');
          }
          const imports = await catalogSync.listImports();
          if (!Array.isArray(imports)) throw catalogRequestError('catalog_service_unavailable');
          const summaries = imports
            .map(safeCatalogImportSummary)
            .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
          return {
            items: summaries.slice(0, MAX_CATALOG_IMPORT_SUMMARIES),
            truncated: summaries.length > MAX_CATALOG_IMPORT_SUMMARIES
          };
        });
      }
      if (url.pathname === '/catalog/list' && req.method === 'GET') {
        return await sendCatalogResponse(res, async () => {
          if (!catalogSync || typeof catalogSync.list !== 'function') {
            throw catalogRequestError('catalog_service_unavailable');
          }
          const allowed = new Set(['profileScopeId', 'cursor', 'limit']);
          for (const key of url.searchParams.keys()) {
            if (!allowed.has(key) || url.searchParams.getAll(key).length !== 1) throw catalogRequestError();
          }
          const request = {};
          if (url.searchParams.has('profileScopeId')) request.profileScopeId = url.searchParams.get('profileScopeId');
          if (url.searchParams.has('cursor')) request.cursor = url.searchParams.get('cursor');
          if (url.searchParams.has('limit')) {
            const rawLimit = url.searchParams.get('limit');
            if (!/^[1-9]\d{0,2}$/.test(rawLimit || '')) throw catalogRequestError();
            request.limit = Number(rawLimit);
          }
          return await catalogSync.list(request);
        });
      }
      if (url.pathname === '/transcripts/track' && req.method === 'POST') {
        return await sendTranscriptResponse(res, async () => {
          if (url.search) throw transcriptRequestError();
          const body = await parseBody(req);
          if (
            !isExactRecord(body, TRANSCRIPT_REQUEST_KEYS.track) ||
            typeof body.label !== 'string' ||
            typeof body.key !== 'string' ||
            typeof body.profileScopeId !== 'string' ||
            !Array.isArray(body.tags) ||
            !body.key.trim()
          ) {
            throw transcriptRequestError();
          }
          if (!transcriptSync || typeof transcriptSync.track !== 'function') throw transcriptRequestError('transcript_service_unavailable');
          const scope = `key:${body.key}`;
          const advisoryTabId = advisoryTabIdForRequest({
            tabs,
            defaultTabId,
            body: { key: body.key },
            url,
            vendors
          });
          const initialScopes = distinctScopes(scope, scopesForListedTab(advisoryTabId));
          const op = {
            id: crypto.randomUUID(),
            kind: 'transcript-track',
            tabId: null,
            key: body.key,
            startedAt: Date.now(),
            source: requestSourceForBody(body),
            phase: 'resolving_tab',
            scope
          };
          const heldScopes = new Set();
          reserveOperationScopes({ heldScopes, scopes: initialScopes, operation: op });
          try {
            const tabId = await resolveTab({
              tabs,
              defaultTabId,
              body: { key: body.key },
              url,
              showTabsByDefault: governor.showTabsByDefault,
              createIfMissing: false,
              vendors
            });
            assertTabNotBusy(tabId);
            reserveOperationScopes({ heldScopes, scopes: scopesForListedTab(tabId), operation: op, tabId });
            const controller = tabs.getControllerById(tabId);
            const tabMeta = getTabMeta(tabs, tabId);
            if (normalizeVendorToken(tabMeta?.vendorId) !== 'chatgpt') {
              throw transcriptRequestError('owned_conversation_required');
            }
            if (
              !controller ||
              typeof controller.runExclusive !== 'function' ||
              typeof controller.getUrl !== 'function'
            ) {
              throw transcriptRequestError('transcript_controller_unavailable');
            }
            const currentUrl = await runExclusive(controller, async () => await controller.getUrl());
            let target;
            try {
              target = parseChatGptEntryTarget(currentUrl);
            } catch {
              throw transcriptRequestError('owned_conversation_required');
            }
            if (target?.kind !== 'canonical-conversation') {
              throw transcriptRequestError('owned_conversation_required');
            }
            const location = locationFromConversationUrl(target.chatUrl);
            const identity = identityFromOwnedLocation(body.profileScopeId, location);
            return await transcriptSync.track({
              label: body.label,
              tags: body.tags,
              key: body.key,
              identity,
              location
            });
          } finally {
            releaseOperationScopes(heldScopes, op.id);
          }
        });
      }
      if (url.pathname === '/transcripts/sync' && req.method === 'POST') {
        return await sendTranscriptResponse(res, async () => {
          if (url.search) throw transcriptRequestError();
          const body = await parseBody(req);
          if (
            !isExactRecord(body, TRANSCRIPT_REQUEST_KEYS.sync) ||
            typeof body.sourceId !== 'string' ||
            !LIBRARY_LOCAL_ID_PATTERN.test(body.sourceId)
          ) {
            throw transcriptRequestError();
          }
          if (!transcriptSync || typeof transcriptSync.sync !== 'function') throw transcriptRequestError('transcript_service_unavailable');
          return await transcriptSync.sync(body.sourceId, 'manual');
        });
      }
      if (url.pathname === '/transcripts/list' && req.method === 'GET') {
        return await sendTranscriptResponse(res, async () => {
          if (url.search) throw transcriptRequestError();
          if (!transcriptSync || typeof transcriptSync.list !== 'function') throw transcriptRequestError('transcript_service_unavailable');
          return await transcriptSync.list();
        });
      }
      if (url.pathname === '/transcripts/get' && req.method === 'POST') {
        return await sendTranscriptResponse(res, async () => {
          if (url.search) throw transcriptRequestError();
          const body = await parseBody(req);
          if (
            !body ||
            typeof body !== 'object' ||
            Array.isArray(body) ||
            !Object.hasOwn(body, 'identity') ||
            Object.keys(body).some((key) => !TRANSCRIPT_REQUEST_KEYS.get.includes(key))
          ) {
            throw transcriptRequestError();
          }
          if (!transcriptRead || typeof transcriptRead.get !== 'function') {
            throw transcriptRequestError('transcript_service_unavailable');
          }
          return await transcriptRead.get(body);
        });
      }
      if (url.pathname === '/transcripts/forget' && req.method === 'POST') {
        return await sendTranscriptResponse(res, async () => {
          if (url.search) throw transcriptRequestError();
          const body = await parseBody(req);
          if (
            !isExactRecord(body, TRANSCRIPT_REQUEST_KEYS.forget) ||
            typeof body.sourceId !== 'string' ||
            !LIBRARY_LOCAL_ID_PATTERN.test(body.sourceId)
          ) {
            throw transcriptRequestError();
          }
          if (body.confirm !== true) throw transcriptRequestError('transcript_confirmation_required');
          if (!transcriptSync || typeof transcriptSync.forget !== 'function') throw transcriptRequestError('transcript_service_unavailable');
          return await transcriptSync.forget(body.sourceId);
        });
      }
      if (url.pathname === '/bundles/list' && req.method === 'GET') {
        const bundles = await listBundles(stateDir);
        return sendJson(res, 200, { ok: true, bundles });
      }
      if (url.pathname === '/watch-folders/list' && req.method === 'GET') {
        const folders = (await onWatchFoldersList?.()) || [];
        return sendJson(res, 200, { ok: true, folders });
      }
      if (url.pathname === '/watch-folders/add' && req.method === 'POST') {
        const body = await parseBody(req);
        const folder = await onAddWatchFolder?.({
          name: String(body.name || '').trim(),
          folderPath: normalizeAbsoluteSinglePath(body.path, { field: 'path' })
        });
        return sendJson(res, 200, { ok: true, folder });
      }
      if (url.pathname === '/watch-folders/delete' && req.method === 'POST') {
        const body = await parseBody(req);
        const deleted = await onRemoveWatchFolder?.({ name: String(body.name || '').trim() });
        return sendJson(res, 200, { ok: true, deleted: !!deleted });
      }
      if (url.pathname === '/tabs/create' && req.method === 'POST') {
        await projectsReady;
        const body = await parseBody(req);
        await assertChatTarget(body, url);
        assertNoModelIntent(body);
        const key = (body.key ? String(body.key).trim() : '') || null;
        const name = (body.name ? String(body.name).trim() : '') || null;
        const show = typeof body.show === 'boolean' ? body.show : envShowTabsDefault() || governor.showTabsByDefault;
        const vendor = resolveVendor({ body, vendors }) || defaultVendor(vendors);
        const settings = await getSettings?.() || {};
        const savedMeta = getPersistedKeyMeta(key);
        const isChatGpt = normalizeVendorToken(vendor?.id || '') === 'chatgpt';
        const chatProfile = isChatGpt
          ? resolveChatGptChatProfile({
            key,
            projectUrl: trimOrNull(body.projectUrl),
            modeIntent: trimOrNull(body.modeIntent),
            settings,
            savedMeta
          })
          : null;
        const projectUrl = chatProfile
          ? chatProfile.projectUrl
          : trimOrNull(body.projectUrl) || savedMeta?.projectUrl || settings.defaultProjectUrl || null;
        const modeIntent = chatProfile?.modeIntent || null;
        const tabId = key
          ? await tabs.ensureTab({
            key,
            name,
            show,
            url: vendor?.url,
            vendorId: vendor?.id,
            vendorName: vendor?.name,
            projectUrl,
            modeIntent
          })
          : await tabs.createTab({ name, show, url: vendor?.url, vendorId: vendor?.id, vendorName: vendor?.name, projectUrl, modeIntent });
        const tabPatch = chatGptTabMetaPatch({ projectUrl, modeIntent });
        if (Object.keys(tabPatch).length) {
          tabs.updateTabMeta?.(tabId, tabPatch);
        }
        if (key && isChatGpt) {
          const persistedPatch = chatGptPersistedMetaPatch({
            projectUrl,
            modeIntent
          });
          if (Object.keys(persistedPatch).length) await persistKeyMeta(key, persistedPatch);
        }
        if (show) await onShow?.({ tabId }).catch(() => {});
        return sendJson(res, 200, { ok: true, tabId });
      }
      if (url.pathname === '/tabs/close' && req.method === 'POST') {
        const body = await parseBody(req);
        const tabId = (body.tabId ? String(body.tabId).trim() : '') || null;
        if (!tabId) return sendJson(res, 400, { error: 'missing_tabId' });
        if (tabId === defaultTabId) throw new Error('default_tab_protected');
        await tabs.closeTab(tabId);
        return sendJson(res, 200, { ok: true });
      }

      if (url.pathname === '/shutdown' && req.method === 'POST') {
        // Must be authenticated. Best-effort: return OK then let caller quit the app.
        const body = await parseBody(req);
        const scope = String(body.scope || 'app');
        if (scope !== 'app') return sendJson(res, 400, { error: 'invalid_scope' });
        sendJson(res, 200, { ok: true });
        await onHide?.({ tabId: defaultTabId }).catch(() => {});
        await onShutdown?.().catch(() => {});
        return;
      }

      if (url.pathname === '/rotate-token' && req.method === 'POST') {
        if (!stateDir) return sendJson(res, 500, { error: 'misconfigured_stateDir' });
        const next = crypto.randomBytes(24).toString('hex');
        await writeToken(next, stateDir);
        tokenRef.current = next;
        return sendJson(res, 200, { ok: true });
      }

      if (url.pathname === '/navigate' && req.method === 'POST') {
        const body = await parseBody(req);
        await assertChatTarget(body, url);
        const to = String(body.url || '').trim();
        if (!to) return sendJson(res, 400, { error: 'missing_url' });
        const { scope, scopes: initialScopes } = requestOperationScopes(body, { requestUrl: url });
        const op = {
          id: crypto.randomUUID(),
          kind: 'navigate',
          tabId: null,
          startedAt: Date.now(),
          source: requestSourceForBody(body),
          phase: 'resolving_tab',
          scope
        };
        const heldScopes = new Set();
        reserveOperationScopes({ heldScopes, scopes: initialScopes, operation: op });
        try {
          const tabId = await resolveTab({ tabs, defaultTabId, body, url, showTabsByDefault: governor.showTabsByDefault, createIfMissing: true, vendors });
          assertTabNotBusy(tabId);
          reserveOperationScopes({ heldScopes, scopes: scopesForListedTab(tabId), operation: op, tabId });
          const controller = tabs.getControllerById(tabId);
          await runExclusive(controller, async () => controller.navigate(to));
          const currentUrl = await controller.getUrl();
          const tabMeta = getTabMeta(tabs, tabId);
          const tabKey = (body.key ? String(body.key).trim() : '') || tabMeta?.key || null;
          const persistedLocation = tabKey
            ? await persistKeyLocation(tabKey, { url: currentUrl, projectUrl: tabMeta?.projectUrl || null })
            : null;
          if (persistedLocation?.projectUrl) tabs.updateTabMeta?.(tabId, { projectUrl: persistedLocation.projectUrl });
          return sendJson(res, 200, { ok: true, tabId, url: currentUrl });
        } finally {
          releaseOperationScopes(heldScopes, op.id);
        }
      }

      if (url.pathname === '/ensure-ready' && req.method === 'POST') {
        const body = await parseBody(req);
        await assertChatTarget(body, url);
        const timeoutMs = positiveIntOr(body.timeoutMs, 10 * 60_000, 30 * 60_000);
        const tabId = await resolveTab({ tabs, defaultTabId, body, url, showTabsByDefault: governor.showTabsByDefault, createIfMissing: true, vendors });
        const controller = tabs.getControllerById(tabId);
        const st = await runExclusive(controller, async () => controller.ensureReady({ timeoutMs }));
        return sendJson(res, 200, { ok: true, tabId, state: st });
      }

      if (url.pathname === '/research' && req.method === 'POST') {
        await projectsReady;
        await runsReady;
        const body = await parseBody(req, { maxBytes: 5_000_000 });
        await assertChatTarget(body, url);
        if (parseChatGptRecipient(body?.recipient).kind !== 'chat') throw new Error('recipient_conflict');
        const timeoutMs = researchTimeoutMs(body.timeoutMs, 45 * 60_000);
        const prompt = String(body.prompt || '');
        if (!prompt.trim()) throw new Error('missing_prompt');
        if (prompt.length > 200_000) throw new Error('prompt_too_large');
        const source = requestSourceForBody(body);
        const attachments = Array.isArray(body.attachments) ? body.attachments.map(String) : [];
        const contextPaths = Array.isArray(body.contextPaths) ? body.contextPaths.map(String) : [];
        const bundleName = String(body.bundleName || '').trim() || null;
        const tabKey = (body.key ? String(body.key).trim() : '') || null;
        const researchBody = { ...body, vendorId: 'chatgpt' };
        const settings = await getSettings?.() || {};
        const savedMeta = getPersistedKeyMeta(tabKey);
        const chatProfile = resolveChatGptChatProfile({
          key: tabKey,
          tabId: body?.tabId ? String(body.tabId).trim() : null,
          projectUrl: trimOrNull(body.projectUrl),
          modeIntent: trimOrNull(body.modeIntent),
          settings,
          savedMeta
        });
        const projectUrl = chatProfile.projectUrl;
        const savedConversationUrl = chatProfile.conversationUrl;
        const modeIntent = chatProfile.modeIntent;
        const { scope, scopes: initialScopes } = requestOperationScopes(researchBody, {
          overrideKey: chatProfile.requestedKey,
          requestUrl: url
        });
        const op = {
          id: crypto.randomUUID(),
          kind: 'research',
          tabId: body?.tabId ? String(body.tabId).trim() : null,
          startedAt: Date.now(),
          promptPreview: trimPreview(prompt),
          source,
          phase: 'queued',
          stopRequested: false,
          stopRequestedAt: null,
          blocked: false,
          blockedKind: null,
          scope
        };
        const heldScopes = new Set();
        reserveOperationScopes({ heldScopes, scopes: initialScopes, operation: op });
        let detachedResearchStarted = false;
        try {
          const researchPersistPatch = chatGptPersistedMetaPatch({
            projectUrl: trimOrNull(body.projectUrl),
            modeIntent: trimOrNull(body.modeIntent) ? modeIntent : null
          });
          if (tabKey && Object.keys(researchPersistPatch).length) await persistKeyMeta(tabKey, researchPersistPatch);
          await createRunRecord({
            id: op.id,
            kind: 'research',
            source,
            status: 'queued',
            phase: op.phase,
            tabId: op.tabId || null,
            key: tabKey || null,
            vendorId: 'chatgpt',
            vendorName: 'ChatGPT',
            projectUrl: projectUrl || null,
            modeIntent: modeIntent || null,
            conversationUrl: savedConversationUrl || null,
            promptPreview: op.promptPreview,
            startedAt: op.startedAt,
            logicalRequest: logicalResearchRequest({
              body,
              prompt,
              attachments,
              contextPaths,
              bundleName,
              timeoutMs,
              source,
              projectUrl,
              modeIntent
            }),
            researchMeta: defaultResearchMeta({ tabId: op.tabId || null })
          });

          detachedResearchStarted = true;
          void (async () => {
          let tabId = null;
          try {
            tabId = await resolveTab({
              tabs,
              defaultTabId,
              body: researchBody,
              url,
              showTabsByDefault: governor.showTabsByDefault,
              createIfMissing: true,
              vendors
            });
            assertTabNotBusy(tabId);
            reserveOperationScopes({ heldScopes, scopes: scopesForListedTab(tabId), operation: op, tabId });
            let tabMeta = assertResearchTab(tabId);
            const researchTabPatch = chatGptTabMetaPatch({ projectUrl, modeIntent });
            if (Object.keys(researchTabPatch).length) tabs.updateTabMeta?.(tabId, researchTabPatch);
            op.tabId = tabId;
            const effectiveKey = tabKey || tabMeta?.key || null;
            const outputDir = await ensureRunArtifactsDir({
              stateDir,
              runId: op.id,
              kind: 'research',
              tabKey: effectiveKey,
              vendorId: tabMeta?.vendorId || null
            });
            const activeOp = {
              ...op,
              phase: 'resolving_tab',
              key: effectiveKey,
              vendorId: tabMeta?.vendorId || 'chatgpt',
              vendorName: tabMeta?.vendorName || 'ChatGPT',
              projectUrl: projectUrl || null,
              modeIntent: modeIntent || null,
              researchMeta: defaultResearchMeta({ tabId, outputDir })
            };
            assertProviderSendAllowed(op.id);
            await patchRunRecord(op.id, {
              status: 'running',
              phase: activeOp.phase,
              tabId,
              key: effectiveKey,
              vendorId: activeOp.vendorId,
              vendorName: activeOp.vendorName,
              projectUrl: projectUrl || null,
              modeIntent: modeIntent || null,
              researchMeta: activeOp.researchMeta
            });
            assertProviderSendAllowed(op.id);
            setActiveQuery(tabId, activeOp);

            const bundle = bundleName ? await getBundle(stateDir, bundleName) : null;
            if (bundleName && !bundle) {
              const err = new Error('bundle_not_found');
              err.data = { name: bundleName };
              throw err;
            }
            patchActiveQuery(tabId, { phase: 'preparing_context', blocked: false, blockedKind: null });
            const vendorBudget = contextBudgetForVendor('chatgpt');
            const merged = mergeQueryInputs({ bundle, promptPrefix: '', attachments, contextPaths });
            const { budget: effectiveBudget, clampedLimits } = effectiveContextBudget(body, vendorBudget);
            const packed = await prepareQueryContext({
              prompt,
              promptPrefix: merged.promptPrefix,
              attachments: merged.attachments,
              contextPaths: merged.contextPaths,
              maxContextChars: effectiveBudget.maxContextChars,
              maxFiles: effectiveBudget.maxFiles,
              maxFileChars: effectiveBudget.maxFileChars,
              maxChunkChars: effectiveBudget.maxChunkChars,
              maxChunksPerFile: effectiveBudget.maxChunksPerFile,
              maxInlineFiles: effectiveBudget.maxInlineFiles,
              maxAttachmentFiles: effectiveBudget.maxAttachmentFiles
            });
            packed.context.summary.clampedLimits = clampedLimits;
            await patchRunRecord(op.id, {
              materializedReplay: materializedReplay({ packed, timeoutMs, kind: 'research' }),
              packedContextSummary: packed.context?.summary || null,
              packedContextBudget: effectiveBudget
            });
            const controller = tabs.getControllerById(tabId);
            await withProviderSlot({
              op: {
                ...op,
                key: effectiveKey,
                vendorId: tabMeta?.vendorId || 'chatgpt'
              },
              tabId,
              tabMeta,
              key: effectiveKey,
              vendorId: tabMeta?.vendorId || 'chatgpt',
              mode: 'queue'
            }, async () => {
              await executeResearchFlow({
                op,
                tabId,
                tabMeta,
                controller,
                prompt: packed.prompt,
                attachments: packed.attachments,
                timeoutMs,
                outDir: outputDir,
                existingConversationUrl: savedConversationUrl || null,
                projectUrl: projectUrl || tabMeta?.projectUrl || null,
                effectiveKey
              });
            });
          } catch (error) {
            const outcome = outcomeFromError(error, op);
            if (tabId) setLastOutcome(tabId, outcome);
            if (String(error?.message || '') === 'research_mode_activation_failed') {
              const current = tabId ? activeQueries.get(tabId) : null;
              const researchMeta = cloneResearchMeta(current?.researchMeta || null, {
                tabId,
                outputDir: current?.researchMeta?.outputManifest?.dir || null
              });
              researchMeta.activation.error = error?.data?.reason ? String(error.data.reason) : String(error?.message || 'research_mode_activation_failed');
              await patchRunRecord(op.id, { researchMeta }).catch(() => markRunStatusUnconfirmed(op, tabId));
            }
            await durableRunFinalizeFromOutcome(op.id, outcome).catch(() => markRunStatusUnconfirmed(op, tabId));
          } finally {
            if (tabId) clearActiveQuery(tabId, op.id);
            releaseOperationScopes(heldScopes, op.id);
          }
          })();

          return sendJson(res, 202, {
            ok: true,
            async: true,
            runId: op.id,
            queryId: op.id,
            key: tabKey || null,
            tabId: op.tabId || null
          });
        } finally {
          if (!detachedResearchStarted) releaseOperationScopes(heldScopes, op.id);
        }
      }

      if (url.pathname.startsWith('/dot/') && req.method === 'POST') {
        const operation = url.pathname.slice('/dot/'.length);
        if (!['talk', 'read', 'wait'].includes(operation)) throw new Error('dot_operation_unsupported');
        const body = parseDotOperationRequest(await parseBody(req, { maxBytes: 5_000_000 }), operation, { allowSource: true });
        await runsReady;
        if (operation === 'talk') return sendJson(res, 200, await talkDotAction(body));
        if (operation === 'read') return sendJson(res, 200, await readDotAction(body));
        const abortController = new AbortController();
        res.once('close', () => abortController.abort());
        const deadline = Date.now() + positiveIntOr(body.timeoutMs, 25_000, 30_000);
        while (!abortController.signal.aborted) {
          let batch;
          try { batch = await readDotAction(body); }
          catch (error) {
            if (error.message !== 'tab_busy') throw error;
          }
          if (Date.now() >= deadline) {
            const cursor = parseDotCursor(body.after);
            return sendJson(res, 200, parseDotMessageBatch({ binding: cursor.binding, messages: [], cursor: body.after, hasMore: false, timedOut: true }));
          }
          if (batch?.messages.length || batch?.hasMore) return sendJson(res, 200, batch);
          await new Promise((resolve) => {
            const timer = setTimeout(finish, Math.min(200, Math.max(1, deadline - Date.now())));
            function finish() { clearTimeout(timer); abortController.signal.removeEventListener('abort', finish); resolve(); }
            abortController.signal.addEventListener('abort', finish, { once: true });
          });
        }
        return;
      }

      if (url.pathname === '/query' && req.method === 'POST') {
        await projectsReady;
        await runsReady;
        let body = await parseBody(req, { maxBytes: 5_000_000 });
        const recipient = parseChatGptRecipient(body?.recipient);
        if (recipient.kind !== 'chat') throw new Error('recipient_conflict');
        const timeoutMs = positiveIntOr(body.timeoutMs, 10 * 60_000, 30 * 60_000);
        const prompt = String(body.prompt || '');
        if (!prompt.trim()) throw new Error('missing_prompt');
        if (prompt.length > 200_000) throw new Error('prompt_too_large');
        const source = requestSourceForBody(body);
        const attachments = Array.isArray(body.attachments) ? body.attachments.map(String) : [];
        const contextPaths = Array.isArray(body.contextPaths) ? body.contextPaths.map(String) : [];
        const promptPrefix = String(body.promptPrefix || '');
        const bundleName = String(body.bundleName || '').trim() || null;
        const imageGeneration = !!body.imageGeneration;
        const fireAndForget = !!body.fireAndForget;
        const suppliedChatUrl = trimOrNull(body.chatUrl);
        const hasLiveSourceId = Object.prototype.hasOwnProperty.call(body, 'liveSourceId');
        const liveSourceId = hasLiveSourceId ? trimOrNull(body.liveSourceId) : null;
        let liveContinuationSource = null;
        if (hasLiveSourceId) {
          assertLiveContinuationSelectors(body, url);
          liveContinuationSource = await requireLiveContinuationBinding({
            liveSourceId,
            key: body.key,
            conversationUrl: suppliedChatUrl
          });
          assertLiveContinuationTabInventory(liveContinuationSource);
        }
        if (imageGeneration && suppliedChatUrl) throw new Error('chat_url_unsupported_for_image');
        const tabKey = liveContinuationSource?.key || (body.key ? String(body.key).trim() : '') ||
          (!body?.tabId && suppliedChatUrl ? derivedChatKey(suppliedChatUrl) : null);
        const settings = await getSettings?.() || {};
        const vendor = resolveVendor({ body, vendors }) || defaultVendor(vendors);
        const advisoryTabMeta = body?.tabId
          ? getTabMeta(tabs, String(body.tabId).trim() || null)
          : tabKey
            ? ((tabs.listTabs?.() || []).find((item) => item?.key === tabKey) || null)
            : null;
        const effectiveVendorId = normalizeVendorToken(advisoryTabMeta?.vendorId || vendor?.id || '');
        if (advisoryTabMeta && (advisoryTabMeta.recipient?.kind || 'chat') !== recipient.kind) throw new Error('recipient_conflict');
        const isChatGpt = effectiveVendorId === 'chatgpt';
        // A one-shot site opens a fresh chat for every run (ADR 0017), so it never
        // reuses a saved conversation or a ChatGPT project, and takes its own modeIntent.
        const oneShot = !!oneShotAdapterFor(effectiveVendorId);
        if (oneShot) {
          const fields = [
            suppliedChatUrl ? 'chatUrl' : null,
            trimOrNull(body.projectUrl) ? 'projectUrl' : null,
            hasLiveSourceId ? 'liveSourceId' : null
          ].filter(Boolean);
          if (fields.length) {
            const error = new Error('oneshot_location_unsupported');
            error.data = { vendorId: effectiveVendorId, fields };
            throw error;
          }
        }
        const requestedModelIntent = normalizeQueryModelIntent({ ...body, imageGeneration }, { isChatGpt });
        const initialSavedMeta = getPersistedKeyMeta(tabKey);
        if (tabKey && Object.hasOwn(keyMetaByKey, tabKey) && (initialSavedMeta?.recipient?.kind || 'chat') !== recipient.kind) {
          throw new Error('recipient_conflict');
        }
        const chatProfile = isChatGpt
          ? resolveChatGptQueryProfile({
            imageGeneration,
            key: tabKey,
            tabId: body?.tabId ? String(body.tabId).trim() : null,
            chatUrl: suppliedChatUrl,
            projectUrl: trimOrNull(body.projectUrl),
            modeIntent: trimOrNull(body.modeIntent),
            modelIntent: requestedModelIntent,
            settings,
            savedMeta: initialSavedMeta
          })
          : null;
        const requestedKey = chatProfile?.requestedKey || tabKey;
        const { scope, scopes: initialScopes } = requestOperationScopes(body, {
          overrideKey: requestedKey,
          requestUrl: url
        });
        const savedMeta = getPersistedKeyMeta(requestedKey);
        const projectUrl = chatProfile
          ? chatProfile.projectUrl
          : oneShot ? null : trimOrNull(body.projectUrl) || savedMeta?.projectUrl || settings.defaultProjectUrl || null;
        const savedConversationUrl = chatProfile
          ? chatProfile.conversationUrl
          : (imageGeneration || oneShot ? null : savedMeta?.conversationUrl || null);
        const modeIntent = chatProfile?.modeIntent || (oneShot ? trimOrNull(body.modeIntent)?.toLowerCase() || null : null);
        const modelIntent = chatProfile?.modelIntent || requestedModelIntent || null;
        const persistKeyLocationForRun = (chatProfile ? chatProfile.persistKeyLocation : !imageGeneration && !oneShot);
        const entryTarget = chatProfile?.entryTarget || null;
        const requestedRunId = parseRequestedRunId(body.runId);
        if (requestedRunId && runStore.get(requestedRunId)) throw new Error('run_id_conflict');
        const op = {
          id: requestedRunId || crypto.randomUUID(),
          kind: 'query',
          tabId: null,
          startedAt: Date.now(),
          promptPreview: trimPreview(prompt),
          source,
          phase: 'resolving_tab',
          stopRequested: false,
          stopRequestedAt: null,
          blocked: false,
          blockedKind: null,
          scope
        };
        const heldScopes = new Set();
        reserveOperationScopes({ heldScopes, scopes: initialScopes, operation: op });
        let tabId = null;
        let runCreated = false;
        let detachedQueryStarted = false;
        try {
          const resolutionBody = requestedKey ? { ...body, key: requestedKey } : body;
          tabId = await resolveTab({ tabs, defaultTabId, body: resolutionBody, url, showTabsByDefault: governor.showTabsByDefault, createIfMissing: true, vendors });
          assertTabNotBusy(tabId);
          reserveOperationScopes({ heldScopes, scopes: scopesForListedTab(tabId), operation: op, tabId });
          const tabMeta = getTabMeta(tabs, tabId);
          if ((tabMeta?.recipient?.kind || 'chat') !== recipient.kind) throw new Error('recipient_conflict');
          if (hasLiveSourceId) assertLiveContinuationTab(liveContinuationSource, tabMeta);
          const tabPatch = oneShot ? {} : chatGptTabMetaPatch({ projectUrl, modeIntent });
          if (chatProfile?.locationSource === 'explicit-chat') tabPatch.projectUrl = projectUrl || null;
          if (Object.keys(tabPatch).length) tabs.updateTabMeta?.(tabId, tabPatch);
          const queryPersistPatch = requestedKey && persistKeyLocationForRun
            ? chatGptPersistedMetaPatch({
              projectUrl: trimOrNull(body.projectUrl),
              modeIntent: trimOrNull(body.modeIntent) ? modeIntent : null
            })
            : {};
          if (requestedKey && Object.keys(queryPersistPatch).length) await persistKeyMeta(requestedKey, queryPersistPatch);
          op.tabId = tabId;
          const effectiveKey = requestedKey || tabMeta?.key || null;
          const activeOp = {
            ...op,
            key: effectiveKey,
            vendorId: tabMeta?.vendorId || null,
            vendorName: tabMeta?.vendorName || null,
            projectUrl: projectUrl || null,
            sourceChatUrl: entryTarget?.chatUrl || null,
            modeIntent: modeIntent || null,
            modelIntent: modelIntent || null,
            conversationUrl: savedConversationUrl || null,
            persistKeyLocation: persistKeyLocationForRun
          };
          // Set active query before the durable disk write so /status reflects
          // in-flight queries without waiting for run-record persistence.
          setActiveQuery(tabId, activeOp);
          await createRunRecord({
            id: op.id,
            kind: 'query',
            source,
            status: 'running',
            phase: op.phase,
            tabId,
            key: effectiveKey,
            vendorId: tabMeta?.vendorId || null,
            vendorName: tabMeta?.vendorName || null,
            projectUrl: projectUrl || null,
            location: chatProfile?.location || null,
            sourceChatUrl: entryTarget?.chatUrl || null,
            modeIntent: modeIntent || null,
            modelIntent: modelIntent || null,
            conversationUrl: savedConversationUrl || null,
            promptPreview: op.promptPreview,
            startedAt: op.startedAt,
            logicalRequest: logicalQueryRequest({
              body,
              prompt,
              promptPrefix,
              attachments,
              contextPaths,
              bundleName,
              timeoutMs,
              source,
              fireAndForget,
              chatUrl: entryTarget?.chatUrl || null,
              projectUrl,
              imageGeneration,
              modeIntent,
              modelIntent,
              oneShot
            })
          });
          runCreated = true;
          const vendorBudget = contextBudgetForVendor(tabMeta?.vendorId || 'chatgpt');
          try {
            patchActiveQuery(tabId, { phase: 'preparing_context', blocked: false, blockedKind: null });
            const bundle = bundleName ? await getBundle(stateDir, bundleName) : null;
            if (bundleName && !bundle) {
              const err = new Error('bundle_not_found');
              err.data = { name: bundleName };
              throw err;
            }
            const merged = mergeQueryInputs({ bundle, promptPrefix, attachments, contextPaths });
            const { budget: effectiveBudget, clampedLimits } = effectiveContextBudget(body, vendorBudget);
            const packed = await prepareQueryContext({
              prompt,
              promptPrefix: merged.promptPrefix,
              attachments: merged.attachments,
              contextPaths: merged.contextPaths,
              maxContextChars: effectiveBudget.maxContextChars,
              maxFiles: effectiveBudget.maxFiles,
              maxFileChars: effectiveBudget.maxFileChars,
              maxChunkChars: effectiveBudget.maxChunkChars,
              maxChunksPerFile: effectiveBudget.maxChunksPerFile,
              maxInlineFiles: effectiveBudget.maxInlineFiles,
              maxAttachmentFiles: effectiveBudget.maxAttachmentFiles
            });
            packed.context.summary.clampedLimits = clampedLimits;
            const controller = tabs.getControllerById(tabId);
            const effectiveProjectUrl = oneShot ? null : projectUrl || getTabMeta(tabs, tabId)?.projectUrl || null;
            await patchRunRecord(op.id, {
              materializedReplay: materializedReplay({ packed, timeoutMs }),
              packedContextSummary: packed.context?.summary || null,
              packedContextBudget: effectiveBudget
            });
            const runQuery = async () => {
              const execution = await runExclusive(controller, async () => {
                if (entryTarget) {
                  patchActiveQuery(tabId, {
                    phase: entryTarget.kind === 'shared-snapshot' ? 'opening_shared_chat' : 'resuming_conversation'
                  });
                  await controller.prepareChatEntry({ chatUrl: entryTarget.chatUrl, timeoutMs });
                } else if (savedConversationUrl || effectiveProjectUrl) {
                  await ensureRunLocation({
                    controller,
                    tabId,
                    timeoutMs,
                    conversationUrl: savedConversationUrl,
                    projectUrl: effectiveProjectUrl
                  });
                }
                if (hasLiveSourceId) {
                  const preSendSource = await requireLiveContinuationBinding({
                    liveSourceId,
                    key: effectiveKey,
                    conversationUrl: suppliedChatUrl
                  });
                  const servedUrl = typeof controller.getUrl === 'function'
                    ? await controller.getUrl().catch(() => null)
                    : null;
                  assertLiveContinuationServedRoute(preSendSource, suppliedChatUrl, servedUrl);
                }
                // A stop sent while the page loaded reached no controller run; honor it here.
                assertProviderSendAllowed(op.id);
                const queryResult = await controller.query({
                  prompt: packed.prompt,
                  attachments: packed.attachments,
                  timeoutMs,
                  onProgress: (patch) => patchActiveQuery(tabId, patch),
                  recordSubmission: runSubmissionRecorder(op.id),
                  imageGeneration,
                  ...(await oneShotImageArgs({ runId: op.id, tabMeta, imageGeneration, maxImages: body.maxImages })),
                  modeIntent,
                  modelIntent,
                  durableObservation: true
                });
                noteProviderReturned(op);
                const servedUrl = extractConversationUrl(queryResult?.meta?.conversationUrl) || (typeof controller.getUrl === 'function'
                  ? await controller.getUrl().catch(() => null)
                  : null);
                return { result: queryResult, conversationUrl: servedUrl };
              });
              const result = execution.result;
              const activeQuery = activeQueries.get(tabId);
              assertConfirmedModelIntent({ modelIntent, activeQuery });
              // Keep the conversation URL associated with the captured answer.
              const conversationUrl = execution.conversationUrl;
              if (entryTarget?.kind === 'shared-snapshot' && !extractConversationUrl(conversationUrl)) {
                const error = new Error('shared_chat_materialization_failed');
                error.data = { sourceUrl: entryTarget.chatUrl, conversationUrl };
                throw error;
              }
              if (hasLiveSourceId) {
                assertLiveContinuationServedRoute(
                  liveContinuationSource,
                  suppliedChatUrl,
                  conversationUrl
                );
              }
              if (persistKeyLocationForRun && effectiveKey && conversationUrl) {
                await persistKeyLocation(effectiveKey, {
                  conversationUrl,
                  projectUrl: effectiveProjectUrl,
                  sourceUrl: entryTarget?.chatUrl || null
                });
              }
              let outputManifest;
              let completionReceipt;
              try {
                outputManifest = await finalizeQueryOutputs({
                  runId: op.id,
                  tabId,
                  tabMeta,
                  result,
                  conversationUrl,
                  modeIntent,
                  modelIntent,
                  activeQuery,
                  transcriptState: imageGeneration || !effectiveKey || !conversationUrl || !transcriptSync || !isCanonicalConversationUrl(conversationUrl) ? 'not_applicable' : 'pending'
                });
                completionReceipt = await completionReceiptForManifest({ kind: 'assistant-response', outputManifest, conversationUrl });
              } catch (error) {
                await finalizeCompatibilityTerminal(controller, 'response', { mode: 'receipt-backed', status: 'failed' });
                throw error;
              }
              await finalizeCompatibilityTerminal(controller, 'response', { mode: 'receipt-backed', status: 'satisfied' });
              const outcome = successOutcomeForResult({ result, op, conversationUrl, outputManifest, completionReceipt });
              const resultWithMeta = {
                ...result,
                meta: {
                  ...(result?.meta && typeof result.meta === 'object' ? result.meta : {}),
                  ...modeFieldsFromUsage(outputManifest),
                  // Only the saved, parsed list reaches the caller.
                  modeReadFailures: outputManifest.modeReadFailures,
                  modelUsed: outputManifest.modelUsed || null,
                  actualModeIntent: outputManifest.modeUsed || null,
                  actualModeLabel: outputManifest.modeUsed ? result?.meta?.actualModeLabel || null : null,
                  actualModeSource: outputManifest.responseModeEvidence ? 'response_metadata' : null,
                  outputManifest,
                  durationMs: outcome.durationMs
                }
              };
              setLastOutcome(tabId, outcome);
              await durableRunFinalizeFromOutcome(op.id, outcome);
              return { result: resultWithMeta, conversationUrl };
            };
            const runQueryWithLease = async () => await withProviderSlot({
              op: activeOp,
              tabId,
              tabMeta,
              key: effectiveKey,
              vendorId: tabMeta?.vendorId || null,
              mode: fireAndForget ? 'queue' : 'fail-fast'
            }, runQuery);

            if (fireAndForget) {
              const tabMeta = getTabMeta(tabs, tabId);
              detachedQueryStarted = true;
              runQueryWithLease().then(async (completed) => {
                publishRunTranscript({
                  runId: op.id,
                  liveSourceId,
                  key: effectiveKey,
                  conversationUrl: completed?.conversationUrl || null,
                  providerMessageId: completed?.result?.meta?.providerMessageId || null,
                  operationId: op.id
                  });
                return completed;
              }).catch((error) => {
                const outcome = outcomeFromError(error, op);
                setLastOutcome(tabId, outcome);
                return durableRunFinalizeFromOutcome(op.id, outcome);
              }).catch(() => markRunStatusUnconfirmed(op, tabId)).finally(() => {
                clearActiveQuery(tabId, op.id);
                releaseOperationScopes(heldScopes, op.id);
              });
              return sendJson(res, 202, {
                ok: true,
                async: true,
                tabId,
                key: tabMeta?.key || tabKey || null,
                queryId: op.id,
                runId: op.id,
                packedContextSummary: packed.context?.summary || null,
              });
            }

            const completed = await runQueryWithLease();
            publishRunTranscript({
              runId: op.id,
              liveSourceId,
              key: effectiveKey,
              conversationUrl: completed?.conversationUrl || null,
              providerMessageId: completed?.result?.meta?.providerMessageId || null,
              operationId: op.id
              });
            // Blocking callers get a bounded transcript-readiness grace: the
            // detached publication usually lands within it, so the common
            // response carries a ready pointer instead of a pending state.
            const withTranscript = await awaitRunTranscriptTerminal(op.id);
            const transcript = withTranscript?.outputManifest?.transcript || null;
            return sendJson(res, 200, {
              ok: true,
              tabId,
              runId: op.id,
              result: completed.result,
              providerMessageId: completed?.result?.meta?.providerMessageId || null,
              ...(transcript ? { transcript: { state: transcript.state, ...(transcript.state === 'ready' ? { snapshotPath: transcript.snapshotPath } : {}) } } : {}),
              packedContext: packed.context,
              packedContextSummary: packed.context?.summary || null,
              packedContextBudget: effectiveBudget,
              bundle
            });
          } catch (error) {
            const outcome = outcomeFromError(error, op);
            setLastOutcome(tabId, outcome);
            if (runCreated) await throwRunFailure(error, op.id, outcome);
            throw error;
          }
        } finally {
          if (!detachedQueryStarted) {
            if (tabId) clearActiveQuery(tabId, op.id);
            releaseOperationScopes(heldScopes, op.id);
          }
        }
      }

      if (url.pathname === '/send' && req.method === 'POST') {
        await projectsReady;
        await runsReady;
        const body = await parseBody(req, { maxBytes: 5_000_000 });
        await assertChatTarget(body, url);
        if (parseChatGptRecipient(body?.recipient).kind !== 'chat') throw new Error('recipient_conflict');
        const timeoutMs = positiveIntOr(body.timeoutMs, 3 * 60_000, 30 * 60_000);
        const text = String(body.text || '');
        if (!text.trim()) throw new Error('missing_prompt');
        if (text.length > 200_000) throw new Error('prompt_too_large');
        const source = requestSourceForBody(body);
        const suppliedChatUrl = trimOrNull(body.chatUrl);
        if (suppliedChatUrl && trimOrNull(body.projectUrl)) {
          const error = new Error('chatgpt_location_conflict');
          error.data = { fields: ['chatUrl', 'projectUrl'] };
          throw error;
        }
        const tabKey = (body.key ? String(body.key).trim() : '') ||
          (!body?.tabId && suppliedChatUrl ? derivedChatKey(suppliedChatUrl) : null);
        const sendBody = tabKey && !body.key ? { ...body, key: tabKey } : body;
        const { scope, scopes: initialScopes } = requestOperationScopes(sendBody, {
          overrideKey: tabKey,
          requestUrl: url
        });
        const stopAfterSend = !!body.stopAfterSend;
        const op = {
          id: crypto.randomUUID(),
          kind: 'send',
          tabId: null,
          startedAt: Date.now(),
          promptPreview: trimPreview(text),
          source,
          phase: 'resolving_tab',
          stopRequested: false,
          stopRequestedAt: null,
          blocked: false,
          blockedKind: null,
          scope
        };
        const heldScopes = new Set();
        reserveOperationScopes({ heldScopes, scopes: initialScopes, operation: op });
        let tabId = null;
        let runCreated = false;
        try {
          tabId = await resolveTab({ tabs, defaultTabId, body: sendBody, url, showTabsByDefault: governor.showTabsByDefault, createIfMissing: true, vendors });
          assertTabNotBusy(tabId);
          reserveOperationScopes({ heldScopes, scopes: scopesForListedTab(tabId), operation: op, tabId });
          op.tabId = tabId;
          const tabMeta = getTabMeta(tabs, tabId);
          const effectiveKey = tabKey || tabMeta?.key || null;
          const settings = await getSettings?.() || {};
          const isChatGpt = normalizeVendorToken(tabMeta?.vendorId || '') === 'chatgpt';
          if (suppliedChatUrl && !isChatGpt) throw new Error('invalid_vendor');
          // A one-shot site has no follow-up send: every query is a fresh chat.
          if (oneShotAdapterFor(tabMeta?.vendorId)) {
            const error = new Error('oneshot_send_unsupported');
            error.data = { vendorId: tabMeta?.vendorId || null };
            throw error;
          }
          const chatProfile = isChatGpt
            ? resolveChatGptChatProfile({
              key: effectiveKey,
              tabId,
              chatUrl: suppliedChatUrl,
              projectUrl: trimOrNull(body.projectUrl),
              settings,
              savedMeta: getPersistedKeyMeta(effectiveKey)
            })
            : null;
          const entryTarget = chatProfile?.entryTarget || null;
          const activeOp = {
            ...op,
            key: effectiveKey,
            vendorId: tabMeta?.vendorId || null,
            vendorName: tabMeta?.vendorName || null,
            location: chatProfile?.location || null,
            sourceChatUrl: entryTarget?.chatUrl || null,
            projectUrl: chatProfile?.projectUrl || null,
            conversationUrl: chatProfile?.conversationUrl || null,
            persistKeyLocation: !!chatProfile
          };
          setActiveQuery(tabId, activeOp);
          await createRunRecord({
            id: op.id,
            kind: 'send',
            source,
            status: 'running',
            phase: op.phase,
            tabId,
            key: effectiveKey,
            vendorId: tabMeta?.vendorId || null,
            vendorName: tabMeta?.vendorName || null,
            location: chatProfile?.location || null,
            sourceChatUrl: entryTarget?.chatUrl || null,
            projectUrl: chatProfile?.projectUrl || null,
            conversationUrl: chatProfile?.conversationUrl || null,
            promptPreview: op.promptPreview,
            startedAt: op.startedAt,
            logicalRequest: {
              kind: 'send',
              text,
              timeoutMs,
              stopAfterSend,
              source,
              tabId,
              key: effectiveKey,
              vendorId: tabMeta?.vendorId || null
            }
          });
          runCreated = true;
          const controller = tabs.getControllerById(tabId);
          const execution = await withProviderSlot({
            op: activeOp,
            tabId,
            tabMeta,
            key: effectiveKey,
            vendorId: tabMeta?.vendorId || null,
            mode: 'fail-fast'
          }, async () => await runExclusive(controller, async () => {
            if (entryTarget) {
              patchActiveQuery(tabId, {
                phase: entryTarget.kind === 'shared-snapshot' ? 'opening_shared_chat' : 'resuming_conversation'
              });
              await controller.prepareChatEntry({ chatUrl: entryTarget.chatUrl, timeoutMs });
            } else if (chatProfile?.conversationUrl || chatProfile?.projectUrl) {
              await ensureRunLocation({
                controller,
                tabId,
                timeoutMs,
                conversationUrl: chatProfile.conversationUrl,
                projectUrl: chatProfile.projectUrl
              });
            }
            assertProviderSendAllowed(activeOp.id);
            const sendResult = await controller.send({
              text,
              timeoutMs,
              stopAfterSend,
              onProgress: (patch) => patchActiveQuery(tabId, patch),
              recordSubmission: runSubmissionRecorder(op.id)
            });
            noteProviderReturned(op);
            const servedUrl = sendResult?.conversationUrl ||
              (typeof controller.getUrl === 'function' ? await controller.getUrl().catch(() => null) : null);
            return { result: sendResult, conversationUrl: servedUrl };
          }));
          const result = execution.result;
          const conversationUrl = execution.conversationUrl;
          if (entryTarget?.kind === 'shared-snapshot' && !extractConversationUrl(conversationUrl)) {
            const error = new Error('shared_chat_materialization_failed');
            error.data = { sourceUrl: entryTarget.chatUrl, conversationUrl };
            throw error;
          }
          if (effectiveKey && extractConversationUrl(conversationUrl)) {
            await persistKeyLocation(effectiveKey, {
              conversationUrl,
              projectUrl: chatProfile?.projectUrl || null,
              sourceUrl: entryTarget?.chatUrl || null
            });
          }
          const outcome = {
            status: 'success',
            label: 'Sent',
            detail: 'Prompt sent successfully.',
            source,
            kind: 'send',
            finishedAt: Date.now(),
            durationMs: Math.max(0, Date.now() - op.startedAt)
          };
          setLastOutcome(tabId, outcome);
          await durableRunFinalizeFromOutcome(op.id, outcome);
          return sendJson(res, 200, { ok: true, tabId, runId: op.id, result });
        } catch (error) {
          const outcome = outcomeFromError(error, op);
          if (tabId) setLastOutcome(tabId, outcome);
          if (runCreated) await throwRunFailure(error, op.id, outcome);
          throw error;
        } finally {
          if (tabId) clearActiveQuery(tabId, op.id);
          releaseOperationScopes(heldScopes, op.id);
        }
      }

      if (url.pathname === '/query/stop' && req.method === 'POST') {
        const body = await parseBody(req);
        const requestedRunId = body?.runId ? String(body.runId).trim() : '';
        if (requestedRunId) {
          const queuedStop = await stopQueuedProviderRun({ runId: requestedRunId, reason: 'user_stop' });
          if (queuedStop) {
            return sendJson(res, 200, {
              ok: true,
              runId: requestedRunId,
              tabId: queuedStop.active?.tabId || null,
              requested: true,
              clicked: false,
              activeQuery: queuedStop.active || null,
              runtime: runtimeSnapshot()
            });
          }
          const pendingStop = await stopPendingProviderRun({ runId: requestedRunId, reason: 'user_stop' });
          if (pendingStop) {
            return sendJson(res, 200, {
              ok: true,
              runId: requestedRunId,
              tabId: pendingStop.active?.tabId || pendingStop.run?.tabId || null,
              requested: true,
              clicked: false,
              activeQuery: pendingStop.active || null,
              runtime: runtimeSnapshot()
            });
          }
          const activeByRun = activeQueryByRunId(requestedRunId);
          if (activeByRun?.tabId) body.tabId = activeByRun.tabId;
        }
        const hasScopedTab = !!(
          (body?.tabId ? String(body.tabId).trim() : '') ||
          (body?.key ? String(body.key).trim() : '') ||
          (body?.vendorId ? String(body.vendorId).trim() : '') ||
          (body?.model ? String(body.model).trim() : '')
        );
        const tabId = hasScopedTab
          ? await resolveTab({ tabs, defaultTabId, body, url, showTabsByDefault: governor.showTabsByDefault, createIfMissing: false, vendors })
          : defaultTabId;
        const active = patchActiveQuery(tabId, { stopRequested: true, stopRequestedAt: Date.now() }) || null;
        if (active?.providerSlot?.status === 'queued') {
          const queuedStop = await stopQueuedProviderRun({ runId: active.id, reason: 'user_stop' });
          if (!queuedStop) {
            const pendingStop = await stopPendingProviderRun({ runId: active.id, reason: 'user_stop' });
            return sendJson(res, 200, {
              ok: true,
              tabId,
              runId: active.id,
              requested: !!pendingStop,
              clicked: false,
              activeQuery: pendingStop?.active || active || null,
              runtime: runtimeSnapshot()
            });
          }
          return sendJson(res, 200, {
            ok: true,
            tabId,
            runId: active.id,
            requested: true,
            clicked: false,
            activeQuery: queuedStop?.active || activeQueries.get(tabId) || active || null,
            runtime: runtimeSnapshot()
          });
        }
        if (active && active.providerSlot?.status !== 'leased') {
          const pendingStop = await stopPendingProviderRun({ runId: active.id, reason: 'user_stop' });
          return sendJson(res, 200, {
            ok: true,
            tabId,
            runId: active.id,
            requested: !!pendingStop,
            clicked: false,
            activeQuery: pendingStop?.active || active || null,
            runtime: runtimeSnapshot()
          });
        }
        const controller = tabs.getControllerById(tabId);
        const stopped = typeof controller?.requestStop === 'function'
          ? await controller.requestStop({ reason: 'user_stop' })
          : { ok: true, requested: false, clicked: false };
        return sendJson(res, 200, {
          ok: true,
          tabId,
          requested: !!stopped?.requested || !!active,
          clicked: !!stopped?.clicked,
          activeQuery: activeQueries.get(tabId) || active || null,
          runtime: runtimeSnapshot()
        });
      }

      if (url.pathname === '/runs/list' && (req.method === 'GET' || req.method === 'POST')) {
        const body = req.method === 'POST' ? await parseBody(req) : {};
        const includeArchived = body.includeArchived === true || String(url.searchParams.get('includeArchived') || '').trim().toLowerCase() === 'true';
        const limit = positiveIntOr(body.limit || url.searchParams.get('limit'), 100, 500);
        const runs = await listRunsAction({ includeArchived, limit });
        return sendJson(res, 200, { ok: true, runs });
      }

      if (url.pathname === '/runs/get' && req.method === 'POST') {
        await runsReady;
        const body = await parseBody(req);
        return sendJson(res, 200, await getRunPayload(body));
      }

      if (url.pathname === '/runs/wait' && req.method === 'POST') {
        const body = await parseBody(req);
        const abortController = new AbortController();
        res.once('close', () => abortController.abort());
        const waited = await waitForRunTransition({
          runId: body.runId,
          afterRevision: body.afterRevision,
          waitTimeoutMs: body.waitTimeoutMs,
          signal: abortController.signal
        });
        if (res.destroyed || !waited) return;
        if (isTerminalRunStatus(waited.status) && waited.status === 'success') {
          await awaitRunTranscriptTerminal(waited.id);
        }
        const payload = await getRunPayload({ ...body, runId: waited.id });
        return sendJson(res, isTerminalRunStatus(waited.status) ? 200 : 202, payload);
      }

      if (url.pathname === '/runs/archive' && req.method === 'POST') {
        await runsReady;
        const body = await parseBody(req);
        const archived = await archiveRunRecord(String(body.runId || '').trim());
        return sendJson(res, 200, {
          ok: true,
          runId: archived.id,
          archivedAt: archived.archivedAt || null
        });
      }

      if (url.pathname === '/runs/open' && req.method === 'POST') {
        const body = await parseBody(req);
        const timeoutMs = positiveIntOr(body.timeoutMs, 30_000, 30 * 60_000);
        const opened = await openRunAction({
          runId: body.runId,
          timeoutMs,
          show: body.show !== false
        });
        return sendJson(res, 200, opened);
      }

      if (url.pathname === '/runs/recheck-mode' && req.method === 'POST') {
        const body = await parseBody(req);
        return sendJson(res, 200, await recheckRunModeAction({
          runId: body.runId,
          timeoutMs: positiveIntOr(body.timeoutMs, 30_000, 5 * 60_000)
        }));
      }

      if (url.pathname === '/runs/retry' && req.method === 'POST') {
        const body = await parseBody(req);
        const retried = await retryRunAction({
          runId: body.runId,
          timeoutMs: body.timeoutMs,
          fireAndForget: !!body.fireAndForget,
          show: !!body.show,
          modeIntent: body.modeIntent,
          source: requestSourceForBody(body)
        });
        return sendJson(res, retried.async ? 202 : 200, retried);
      }

      if (url.pathname === '/read-page' && req.method === 'POST') {
        await projectsReady;
        const body = await parseBody(req);
        await assertChatTarget(body, url);
        const maxChars = positiveIntOr(body.maxChars, 200_000, 1_000_000);
        const { scope, scopes: initialScopes } = requestOperationScopes(body, { requestUrl: url });
        const op = {
          id: crypto.randomUUID(),
          kind: 'read-page',
          tabId: null,
          startedAt: Date.now(),
          source: requestSourceForBody(body),
          phase: 'resolving_tab',
          scope
        };
        const heldScopes = new Set();
        reserveOperationScopes({ heldScopes, scopes: initialScopes, operation: op });
        try {
          // An explicit tabId and an explicit key are two claims about one
          // target. Read-page resolves them jointly: when the listed tab's key
          // differs from the supplied key, the request is contradictory and is
          // rejected before any controller lookup, navigation, or read — the
          // key must not silently re-route the resolved tab to another
          // conversation. The tabId is read with resolveTab's precedence
          // (body first, then the URL query parameter) so the URL route
          // cannot bypass the check. Query and send intentionally keep
          // logical-key aliasing, so this check lives here, not in resolveTab.
          const explicitTabId = (body?.tabId ? String(body.tabId).trim() : '') || getTabIdFromUrl(url) || '';
          const explicitKey = body?.key ? String(body.key).trim() : '';
          if (explicitTabId && explicitKey) {
            const listedTab = getTabMeta(tabs, explicitTabId);
            if (listedTab && String(listedTab?.key || '') !== explicitKey) {
              const err = new Error('selector_conflict');
              err.data = {
                tabId: explicitTabId,
                key: explicitKey,
                tabKey: listedTab?.key || null
              };
              throw err;
            }
          }
          const tabId = await resolveTab({ tabs, defaultTabId, body, url, showTabsByDefault: governor.showTabsByDefault, createIfMissing: true, vendors });
          assertTabNotBusy(tabId);
          reserveOperationScopes({ heldScopes, scopes: scopesForListedTab(tabId), operation: op, tabId });
          const controller = tabs.getControllerById(tabId);
          const tabKey = (body.key ? String(body.key).trim() : '') || getTabMeta(tabs, tabId)?.key || null;
          let servedUrl = null;
          const page = await runExclusive(controller, async () => {
            // If tab is on base URL after restart, navigate to saved conversation
            if (tabKey && typeof controller.getUrl === 'function') {
              const currentUrl = await controller.getUrl().catch(() => '');
              const meta = getPersistedKeyMeta(tabKey);
              if (meta?.conversationUrl && meta.conversationUrl !== currentUrl &&
                  (currentUrl === 'https://chatgpt.com/' || currentUrl === 'about:blank' || !currentUrl)) {
                await controller.navigate(meta.conversationUrl);
                await controller.ensureReady({ timeoutMs: 30_000 });
              }
            }
            const pageResult = await controller.readPageText({ maxChars });
            // Served-page provenance comes from the controller under the same
            // exclusive lease, after any restoration — never from cached tab
            // metadata, which can lag a navigation or a restart.
            servedUrl = typeof controller.getUrl === 'function'
              ? await controller.getUrl().catch(() => null)
              : null;
            return pageResult;
          });
          return sendJson(res, 200, {
            ok: true,
            tabId,
            key: getTabMeta(tabs, tabId)?.key || null,
            servedUrl,
            text: String(page?.text || ''),
            truncated: page?.truncated ?? null,
            totalChars: Number.isFinite(Number(page?.totalChars)) ? Number(page.totalChars) : null
          });
        } finally {
          releaseOperationScopes(heldScopes, op.id);
        }
      }

      if (url.pathname === '/read-conversation' && req.method === 'POST') {
        await projectsReady;
        const body = await parseBody(req);
        await assertChatTarget(body, url);
        const maxChars = positiveIntOr(body.maxChars, 200_000, 1_000_000);
        // Entry by URL stays read-only: prepareChatEntry validates the target and
        // navigates, and never touches the composer or submit path, so capturing a
        // supplied conversation cannot append a turn to it. Parse before resolving
        // a tab so an unusable URL fails without creating one.
        const entryTarget = body.chatUrl ? parseChatGptEntryTarget(body.chatUrl) : null;
        const { scope, scopes: initialScopes } = requestOperationScopes(body, { requestUrl: url });
        const op = {
          id: crypto.randomUUID(),
          kind: 'read-conversation',
          tabId: null,
          startedAt: Date.now(),
          source: requestSourceForBody(body),
          phase: 'resolving_tab',
          scope
        };
        const heldScopes = new Set();
        reserveOperationScopes({ heldScopes, scopes: initialScopes, operation: op });
        try {
          const tabId = await resolveTab({ tabs, defaultTabId, body, url, showTabsByDefault: governor.showTabsByDefault, createIfMissing: true, vendors });
          assertTabNotBusy(tabId);
          reserveOperationScopes({ heldScopes, scopes: scopesForListedTab(tabId), operation: op, tabId });
          const controller = tabs.getControllerById(tabId);
          if (typeof controller?.readConversationText !== 'function') {
            return sendJson(res, 501, { error: 'conversation_read_unsupported' });
          }
          let servedUrl = null;
          const capture = await runExclusive(controller, async () => {
            if (entryTarget) await controller.prepareChatEntry({ chatUrl: entryTarget.chatUrl });
            const captured = await controller.readConversationText({ maxChars, includeTranscriptText: true });
            // Read under the same lease as the capture, so it names the page the
            // text came from rather than cached tab metadata.
            servedUrl = typeof controller.getUrl === 'function'
              ? await controller.getUrl().catch(() => null)
              : null;
            return captured;
          });
          // Navigation and readiness do not prove the tab ended on the requested
          // conversation, and an unreadable URL proves nothing, so the capture is
          // dropped unless the URL the tab served after it names that
          // conversation. This compares URLs, not page content.
          if (entryTarget?.kind === 'canonical-conversation') {
            assertServedLocation({
              idOf: conversationIdFromUrl,
              target: entryTarget.chatUrl,
              servedUrl,
              code: 'read_location_mismatch'
            });
          }
          const { transcriptText: rawTranscriptText, ...projection } = capture || {};
          const transcriptText = String(rawTranscriptText || '');
          if (!transcriptText) {
            return sendJson(res, 200, {
              ok: true,
              tabId,
              servedUrl,
              ...projection,
              preview: String(projection?.text || '')
            });
          }
          const tabMeta = getTabMeta(tabs, tabId);
          const outDir = await ensureArtifactsDir({
            stateDir,
            tabId,
            tabKey: tabMeta?.key || null,
            vendorId: tabMeta?.vendorId || null
          });
          const transcriptPath = path.join(outDir, `conversation-transcript-${crypto.randomUUID()}.md`);
          try {
            await atomicWriteFile(transcriptPath, transcriptText, { mode: 0o600 });
            const ready = await assertArtifactFileReady(transcriptPath);
            const realOutDir = await fs.realpath(outDir);
            assertWithin({ filePath: ready.realFilePath || ready.filePath, allowedRoots: [realOutDir] });
            const savedText = await fs.readFile(ready.realFilePath || ready.filePath, 'utf8');
            if (savedText !== transcriptText) throw new Error('conversation_transcript_verify_failed');
            const sha256 = crypto.createHash('sha256').update(savedText).digest('hex');
            const artifact = await registerArtifact({
              stateDir,
              tabId,
              tabKey: tabMeta?.key || null,
              vendorId: tabMeta?.vendorId || null,
              kind: 'transcript',
              filePath: ready.realFilePath || ready.filePath,
              originalName: path.basename(transcriptPath),
              mime: 'text/markdown',
              source: 'agentify_read_conversation',
              meta: { role: 'conversation_transcript', sha256, servedUrl }
            });
            return sendJson(res, 200, {
              ok: true,
              tabId,
              servedUrl,
              ...projection,
              preview: String(projection?.text || ''),
              transcriptPath: artifact.path,
              transcriptArtifactId: artifact.id,
              totalChars: transcriptText.length,
              totalBytes: Buffer.byteLength(transcriptText),
              sha256
            });
          } catch (error) {
            await fs.rm(transcriptPath, { force: true }).catch(() => {});
            throw error;
          }
        } finally {
          releaseOperationScopes(heldScopes, op.id);
        }
      }

      if (url.pathname === '/conversation-artifacts/download' && req.method === 'POST') {
        await projectsReady;
        const body = await parseBody(req);
        const downloadRequest = parseConversationArtifactDownloadRequest({
          artifactKeys: Array.isArray(body.artifactKeys) ? body.artifactKeys : [],
          maxFiles: positiveIntOr(body.maxFiles, 6, 50),
          maxBytesPerFile: positiveIntOr(body.maxBytesPerFile, 100 * 1024 * 1024, 1024 * 1024 * 1024),
          timeoutMs: positiveIntOr(body.timeoutMs, 20_000, 120_000)
        });
        const entryTarget = body.chatUrl ? parseChatGptEntryTarget(body.chatUrl) : null;
        const { scope, scopes: initialScopes } = requestOperationScopes(body, { requestUrl: url });
        const op = {
          id: crypto.randomUUID(),
          kind: 'conversation-artifact-download',
          tabId: null,
          startedAt: Date.now(),
          source: requestSourceForBody(body),
          phase: 'resolving_tab',
          scope
        };
        const heldScopes = new Set();
        reserveOperationScopes({ heldScopes, scopes: initialScopes, operation: op });
        try {
          const tabId = await resolveTab({
            tabs,
            defaultTabId,
            body,
            url,
            showTabsByDefault: governor.showTabsByDefault,
            createIfMissing: true,
            vendors
          });
          assertTabNotBusy(tabId);
          reserveOperationScopes({ heldScopes, scopes: scopesForListedTab(tabId), operation: op, tabId });
          const controller = tabs.getControllerById(tabId);
          if (typeof controller?.downloadConversationArtifacts !== 'function') {
            return sendJson(res, 501, { error: 'conversation_artifact_download_unsupported' });
          }
          const result = await runExclusive(controller, async () => {
            if (entryTarget) await controller.prepareChatEntry({ chatUrl: entryTarget.chatUrl });
            const tabMeta = getTabMeta(tabs, tabId);
            const outDir = await ensureArtifactsDir({
              stateDir,
              tabId,
              tabKey: tabMeta?.key || null,
              vendorId: tabMeta?.vendorId || null
            });
            const controllerOutcomes = await controller.downloadConversationArtifacts({
              ...downloadRequest,
              outDir
            });
            const requestedKeys = new Set(downloadRequest.artifactKeys);
            const outcomesByKey = new Map();
            const duplicateKeys = new Set();
            for (const controllerOutcome of Array.isArray(controllerOutcomes) ? controllerOutcomes : []) {
              const artifactKey = String(controllerOutcome?.artifactKey || '');
              if (!requestedKeys.has(artifactKey)) continue;
              if (outcomesByKey.has(artifactKey)) duplicateKeys.add(artifactKey);
              else outcomesByKey.set(artifactKey, controllerOutcome);
            }
            const outcomes = [];
            for (const artifactKey of downloadRequest.artifactKeys) {
              const controllerOutcome = duplicateKeys.has(artifactKey)
                ? null
                : outcomesByKey.get(artifactKey);
              try {
                outcomes.push(await registerConversationArtifactOutcome({
                  stateDir,
                  tabs,
                  tabId,
                  outDir,
                  controllerOutcome: controllerOutcome || {
                    status: 'download_failed',
                    artifactKey,
                    reason: 'artifact_invalid'
                  }
                }));
              } catch {
                outcomes.push(parseConversationArtifactDownloadOutcome({
                  status: 'download_failed',
                  artifactKey,
                  reason: 'artifact_invalid'
                }));
              }
            }
            const batch = parseConversationArtifactDownloadBatch({
              outcomes,
              requestedCount: downloadRequest.artifactKeys.length,
              savedCount: outcomes.filter((outcome) => outcome.status === 'saved').length
            });
            return { dir: outDir, batch };
          });
          return sendJson(res, 200, {
            ok: true,
            tabId,
            dir: result.dir,
            ...result.batch
          });
        } finally {
          releaseOperationScopes(heldScopes, op.id);
        }
      }

      if (url.pathname === '/download-images' && req.method === 'POST') {
        const body = await parseBody(req);
        const maxImages = positiveIntOr(body.maxImages, 6, 50);
        const tabId = await resolveLatestImageTab({ body, url, showTabsByDefault: governor.showTabsByDefault });
        const controller = tabs.getControllerById(tabId);
        let saved;
        try {
          saved = await runExclusive(controller, async () =>
            saveArtifactsForTab({ stateDir, tabs, tabId, controller, mode: 'images', maxImages })
          );
        } catch (error) {
          await finalizeCompatibilityTerminal(controller, 'image', { mode: 'artifact-backed', status: 'failed' });
          throw error;
        }
        const imageCount = saved.items.filter((item) => item?.kind === 'image').length;
        await finalizeCompatibilityTerminal(controller, 'image', {
          mode: 'artifact-backed', status: imageCount > 0 ? 'satisfied' : 'failed', artifactCount: imageCount
        });
        return sendJson(res, 200, { ok: true, tabId, files: saved.items, dir: saved.dir });
      }

      if (url.pathname === '/artifacts/save' && req.method === 'POST') {
        const body = await parseBody(req);
        const mode = String(body.mode || 'all').trim().toLowerCase();
        const maxImages = positiveIntOr(body.maxImages, 6, 50);
        const maxFiles = positiveIntOr(body.maxFiles, 6, 50);
        const tabId = mode === 'images' || mode === 'all'
          ? await resolveLatestImageTab({ body, url, showTabsByDefault: governor.showTabsByDefault })
          : await resolveTab({
            tabs,
            defaultTabId,
            body,
            url,
            showTabsByDefault: governor.showTabsByDefault,
            createIfMissing: true,
            vendors
          });
        const controller = tabs.getControllerById(tabId);
        let saved;
        try {
          saved = await runExclusive(controller, async () =>
            saveArtifactsForTab({ stateDir, tabs, tabId, controller, mode, maxImages, maxFiles })
          );
        } catch (error) {
          if (mode === 'images' || mode === 'all') {
            await finalizeCompatibilityTerminal(controller, 'image', { mode: 'artifact-backed', status: 'failed' });
          }
          throw error;
        }
        if (mode === 'images' || mode === 'all') {
          const imageCount = saved.items.filter((item) => item?.kind === 'image').length;
          await finalizeCompatibilityTerminal(controller, 'image', {
            mode: 'artifact-backed', status: imageCount > 0 ? 'satisfied' : 'failed', artifactCount: imageCount
          });
        }
        return sendJson(res, 200, { ok: true, tabId, artifacts: saved.items, dir: saved.dir });
      }

      if (url.pathname === '/research/export' && req.method === 'POST') {
        const body = await parseBody(req);
        const maxFiles = positiveIntOr(body.maxFiles, 6, 50);
        const timeoutMs = positiveIntOr(body.timeoutMs, 20_000, 60_000);
        const tabId = await resolveTab({
          tabs,
          defaultTabId,
          body,
          url,
          showTabsByDefault: governor.showTabsByDefault,
          createIfMissing: false,
          vendors
        });
        assertResearchTab(tabId);
        const controller = tabs.getControllerById(tabId);
        const saved = await runExclusive(controller, async () =>
          exportResearchArtifactsForTab({ stateDir, tabs, tabId, controller, maxFiles, timeoutMs })
        );
        return sendJson(res, 200, {
          ok: true,
          tabId,
          artifacts: saved.items,
          dir: saved.dir,
          exportState: saved.exportState,
          exportedMarkdownPath: saved.exportedMarkdownPath
        });
      }

      if (url.pathname === '/artifacts/list' && req.method === 'POST') {
        const body = await parseBody(req);
        const limit = positiveIntOr(body.limit, 50, 500);
        const hasScopedTab = !!(
          (body?.tabId ? String(body.tabId).trim() : '') ||
          (body?.key ? String(body.key).trim() : '') ||
          (body?.vendorId ? String(body.vendorId).trim() : '') ||
          (body?.model ? String(body.model).trim() : '') ||
          getTabIdFromUrl(url)
        );
        const tabId = hasScopedTab
          ? await resolveTab({ tabs, defaultTabId, body, url, showTabsByDefault: governor.showTabsByDefault, createIfMissing: false, vendors })
          : null;
        const artifacts = await listArtifacts({ stateDir, tabId, limit });
        return sendJson(res, 200, { ok: true, tabId, artifacts });
      }

      if (url.pathname === '/artifacts/open-folder' && req.method === 'POST') {
        const body = await parseBody(req);
        const hasScopedTab = !!(
          (body?.tabId ? String(body.tabId).trim() : '') ||
          (body?.key ? String(body.key).trim() : '') ||
          (body?.vendorId ? String(body.vendorId).trim() : '') ||
          (body?.model ? String(body.model).trim() : '')
        );
        const tabId = hasScopedTab
          ? await resolveTab({ tabs, defaultTabId, body, url, showTabsByDefault: governor.showTabsByDefault, createIfMissing: false, vendors })
          : null;
        const meta = tabId ? getTabMeta(tabs, tabId) : null;
        const folderPath = tabId
          ? await ensureArtifactsDir({ stateDir, tabId, tabKey: meta?.key || null, vendorId: meta?.vendorId || null })
          : artifactsRoot(stateDir);
        const opened = await onOpenArtifactsFolder?.({ tabId, folderPath });
        if (opened === false) {
          const err = new Error('artifacts_folder_open_failed');
          err.data = { folderPath };
          throw err;
        }
        return sendJson(res, 200, { ok: true, tabId, folderPath });
      }

      if (url.pathname === '/bundles/save' && req.method === 'POST') {
        const body = await parseBody(req);
        const bundle = await saveBundle(stateDir, {
          name: body.name,
          promptPrefix: body.promptPrefix,
          attachments: normalizeAbsolutePathList(body.attachments, { field: 'attachments' }),
          contextPaths: normalizeAbsolutePathList(body.contextPaths, { field: 'contextPaths' })
        });
        return sendJson(res, 200, { ok: true, bundle });
      }

      if (url.pathname === '/bundles/get' && req.method === 'POST') {
        const body = await parseBody(req);
        const bundle = await getBundle(stateDir, body.name);
        if (!bundle) {
          const err = new Error('bundle_not_found');
          err.data = { name: String(body.name || '').trim() };
          throw err;
        }
        return sendJson(res, 200, { ok: true, bundle });
      }

      if (url.pathname === '/bundles/delete' && req.method === 'POST') {
        const body = await parseBody(req);
        const deleted = await deleteBundle(stateDir, body.name);
        return sendJson(res, 200, { ok: true, deleted });
      }

      if (url.pathname === '/watch-folders/open' && req.method === 'POST') {
        const body = await parseBody(req);
        const folders = (await onWatchFoldersList?.()) || [];
        const targetName = String(body.name || 'inbox').trim() || 'inbox';
        const target = folders.find((item) => String(item?.name || '') === targetName) || null;
        if (!target) throw new Error('watch_folder_not_found');
        const folderPath = target?.path || null;
        if (!folderPath) return sendJson(res, 500, { error: 'watch_folder_unavailable' });
        const opened = await onOpenWatchFolder?.({ name: targetName, folderPath });
        if (opened === false) {
          const err = new Error('artifacts_folder_open_failed');
          err.data = { folderPath };
          throw err;
        }
        return sendJson(res, 200, { ok: true, folder: { name: targetName, path: folderPath } });
      }

      if (url.pathname === '/watch-folders/scan' && req.method === 'POST') {
        const result = await onScanWatchFolder?.();
        return sendJson(res, 200, { ok: true, ...(result || {}) });
      }

      return sendJson(res, 404, { error: 'not_found' });
    } catch (error) {
      // A blocking run that failed carries its run id and failure record, so
      // the caller learns whether the prompt reached the provider.
      const runFailure = error?.runFailure || {};
      const mapped = mapErrorToHttp(error);
      if (mapped) return sendJson(res, mapped.code, { ...mapped.body, ...runFailure });
      return sendJson(res, 500, { error: 'internal_error', message: error?.message || String(error), data: error?.data || null, ...runFailure });
    }
  });

  server.getRuntimeState = () => runtimeSnapshot();
  // The tab manager calls this once for each tab that closes. Tab ids are
  // never reused, so what is kept here for a closed tab is never read again,
  // and its outcome would make /status larger for as long as the app runs.
  // Returns whether anything was kept for the tab.
  server.forgetTab = (tabId) => {
    const hadOutcome = lastOutcomes.delete(tabId);
    const hadQueryTime = lastQueryAt.delete(tabId);
    if (hadOutcome) emitRuntimeChanged();
    return hadOutcome || hadQueryTime;
  };
  server.listRuns = async ({ includeArchived = false, limit = 100 } = {}) => {
    return await listRunsAction({ includeArchived, limit });
  };
  server.getRun = async ({ runId }) => {
    await runsReady;
    return getRunRecordOrThrow(runId);
  };
  server.archiveRun = async ({ runId }) => {
    await runsReady;
    return await archiveRunRecord(String(runId || '').trim());
  };
  server.openRun = async ({ runId, timeoutMs = 30_000, show = true } = {}) => {
    return await openRunAction({ runId, timeoutMs, show });
  };
  server.retryRun = async ({ runId, timeoutMs = null, fireAndForget = false, show = false, source = 'ui' } = {}) => {
    return await retryRunAction({ runId, timeoutMs, fireAndForget, show, source });
  };
  server.stopActiveQuery = async ({ tabId, runId = null }) => {
    if (runId) {
      const queuedStop = await stopQueuedProviderRun({ runId, reason: 'user_stop' });
      if (queuedStop) {
        return {
          ok: true,
          tabId: queuedStop.active?.tabId || tabId || null,
          runId,
          requested: true,
          clicked: false,
          activeQuery: queuedStop.active || null,
          runtime: runtimeSnapshot()
        };
      }
      const pendingStop = await stopPendingProviderRun({ runId, reason: 'user_stop' });
      if (pendingStop) {
        return {
          ok: true,
          tabId: pendingStop.active?.tabId || pendingStop.run?.tabId || tabId || null,
          runId,
          requested: true,
          clicked: false,
          activeQuery: pendingStop.active || null,
          runtime: runtimeSnapshot()
        };
      }
    }
    const active = patchActiveQuery(tabId, { stopRequested: true, stopRequestedAt: Date.now() }) || null;
    if (active?.providerSlot?.status === 'queued') {
      const queuedStop = await stopQueuedProviderRun({ runId: active.id, reason: 'user_stop' });
      if (!queuedStop) {
        const pendingStop = await stopPendingProviderRun({ runId: active.id, reason: 'user_stop' });
        return {
          ok: true,
          tabId,
          requested: !!pendingStop,
          clicked: false,
          activeQuery: pendingStop?.active || active || null,
          runtime: runtimeSnapshot()
        };
      }
      return {
        ok: true,
        tabId,
        requested: true,
        clicked: false,
        activeQuery: activeQueries.get(tabId) || active || null,
        runtime: runtimeSnapshot()
      };
    }
    if (active && active.providerSlot?.status !== 'leased') {
      const pendingStop = await stopPendingProviderRun({ runId: active.id, reason: 'user_stop' });
      return {
        ok: true,
        tabId,
        requested: !!pendingStop,
        clicked: false,
        activeQuery: pendingStop?.active || active || null,
        runtime: runtimeSnapshot()
      };
    }
    const controller = tabs.getControllerById(tabId);
    const stopped = typeof controller?.requestStop === 'function'
      ? await controller.requestStop({ reason: 'user_stop' })
      : { ok: true, requested: false, clicked: false };
    return {
      ok: true,
      tabId,
      requested: !!stopped?.requested || !!active,
      clicked: !!stopped?.clicked,
      activeQuery: activeQueries.get(tabId) || active || null,
      runtime: runtimeSnapshot()
    };
  };

  let idleSweepRunning = false;
  const idleTabSweep = idleTabSweepMs > 0
    ? setInterval(() => {
        if (idleSweepRunning) return;
        idleSweepRunning = true;
        closeIdleTabs().catch(() => {}).finally(() => { idleSweepRunning = false; });
      }, idleTabSweepMs)
    : null;
  idleTabSweep?.unref?.();
  server.flushToolUsage = flushToolUsage;
  server.once('close', () => {
    clearInterval(idleTabSweep);
    void flushToolUsage();
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}
