import http from 'node:http';
import { URL } from 'node:url';
import { DOT_PAGE_FAILURE_REASONS } from '../chatgpt-dot-ui.mjs';
import { DOT_HTTP_ERROR_STATUS, parseDotRunFields } from '../chatgpt-recipient.mjs';
import { parseResponseDebug, parseResponseRecovery } from '../run-store.mjs';
import { createProviderSlotLeases } from '../provider-slot-leases.mjs';
import { catalogHttpStatusForErrorCode, transcriptHttpStatusForErrorCode } from '../library-http-errors.mjs';
import { CONVERSATION_LIST_ERRORS, MODE_CHECK_RUNNING, PROVIDER_ERRORS } from '../provider-errors.mjs';
import { redactForbiddenSecrets, sanitizeErrorPayload } from '../privacy-projection.mjs';
import { reconcileTimeoutDetail, stagingFailureFields } from './run-outcomes.mjs';

// The HTTP server every route runs behind (loopback and token checks, error
// responses, dispatch), and what routes share: JSON replies, the request body
// limit, library error codes, and the governor that paces provider requests.

function isLoopback(remoteAddress) {
  const a = String(remoteAddress || '');
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

export function sendJson(res, code, body) {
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

export async function parseBody(req, { maxBytes = 2_000_000 } = {}) {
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

function mapErrorToHttp(error) {
  const msg = String(error?.code || error?.message || '');
  const safeData = sanitizeErrorPayload(error).data ?? null;
  if (error?.code === 'invalid_conversation_artifact_contract') {
    return { code: 400, body: { error: 'invalid_conversation_artifact_contract', data: safeData } };
  }
  if ([
    'picker_intent_invalid',
    'picker_intent_conflict',
    'picker_intent_ambiguous',
    'effort_intent_unsupported',
    'surface_incompatible_with_model',
    'fast_toggle_unsupported',
    'provider_options_unsupported',
    'capability_unsupported',
    'conversation_artifacts_unsupported',
    'invalid_provider_url'
  ].includes(msg)) {
    return { code: 400, body: { error: msg, data: safeData } };
  }
  if ([
    'picker_confirmation_failed',
    'conversation_scope_mismatch',
    'conversation_changed',
    'attachment_changed',
    'retry_not_safe_to_resend',
    'retry_submission_uncertain'
  ].includes(msg)) {
    return { code: 409, body: { error: msg, data: safeData } };
  }
  if (msg === 'privacy_projection_forbidden') {
    return { code: 500, body: { error: 'privacy_projection_forbidden' } };
  }
  if (msg === 'address_not_allowed' || msg === 'retry_destination_unknown') {
    return {
      code: msg === 'address_not_allowed' ? 400 : 409,
      body: { error: msg, message: `${msg}: ${redactForbiddenSecrets(error.detail)}`, data: safeData }
    };
  }
  if (msg === 'body_too_large') return { code: 413, body: { error: 'body_too_large' } };
  if (msg === 'invalid_json') return { code: 400, body: { error: 'invalid_json' } };
  if (msg === 'invalid_vendor') return { code: 400, body: { error: 'invalid_vendor', data: safeData } };
  if (msg === 'invalid_artifact_mode') return { code: 400, body: { error: 'invalid_artifact_mode', data: safeData } };
  if (msg === 'model_intent_unsupported') return { code: 400, body: { error: 'model_intent_unsupported', data: safeData } };
  // A blocking caller reads this body and not the run record, and the code alone
  // does not say what is still open.
  if (msg === 'account_limited') return { code: PROVIDER_ERRORS[msg].status, body: { error: msg, detail: PROVIDER_ERRORS[msg].detail(safeData), data: safeData } };
  // An MCP client shows its caller `message`, so the whole sentence goes there.
  if (msg === 'site_not_queryable') return { code: PROVIDER_ERRORS[msg].status, body: { error: msg, message: `${msg}: ${PROVIDER_ERRORS[msg].detail(safeData)}`, data: safeData } };
  if (Object.hasOwn(CONVERSATION_LIST_ERRORS, msg)) {
    const { status, detail } = CONVERSATION_LIST_ERRORS[msg];
    return { code: status, body: { error: msg, message: `${msg}: ${detail(safeData)}`, data: safeData } };
  }
  if (Object.hasOwn(PROVIDER_ERRORS, msg)) return { code: PROVIDER_ERRORS[msg].status, body: { error: msg, data: safeData } };
  if (msg === 'invalid_chatgpt_url') return { code: 400, body: { error: 'invalid_chatgpt_url', data: safeData } };
  if (msg === 'chatgpt_location_conflict') return { code: 400, body: { error: 'chatgpt_location_conflict', data: safeData } };
  if (msg === 'chat_url_unsupported_for_image') return { code: 400, body: { error: 'chat_url_unsupported_for_image' } };
  if (msg === 'relative_path_not_allowed') return { code: 400, body: { error: 'relative_path_not_allowed', data: safeData } };
  if (msg === 'missing_url') return { code: 400, body: { error: 'missing_url' } };
  if (msg === 'missing_prompt') return { code: 400, body: { error: 'missing_prompt' } };
  if (msg === 'invalid_run_id') return { code: 400, body: { error: 'invalid_run_id' } };
  if (msg === 'invalid_run_filter') return { code: 400, body: { error: msg } };
  if (msg === 'invalid_context_selection') return { code: 400, body: { error: msg, data: safeData } };
  if (msg === 'invalid_answer_range') return { code: 400, body: { error: msg } };
  if (['run_answer_unavailable', 'run_answer_changed', 'run_reply_unavailable'].includes(msg)) return { code: 409, body: { error: msg } };
  if (msg === 'run_cursor_mismatch') return { code: 409, body: { error: msg } };
  if (msg === 'run_id_conflict') return { code: 409, body: { error: 'run_id_conflict' } };
  if (msg === 'missing_attachment_path') return { code: 400, body: { error: 'missing_attachment_path', data: safeData } };
  if (msg === 'missing_context_path') return { code: 400, body: { error: 'missing_context_path', data: safeData } };
  // Every MCP server shows `message`. One that started before folders were refused still offers them.
  if (msg === 'context_path_is_folder') return { code: 400, body: { error: msg, message: `${msg} ${safeData.path}: ${safeData.detail}`, data: safeData } };
  if (msg === 'missing_bundle_name') return { code: 400, body: { error: 'missing_bundle_name' } };
  if (msg === 'bundle_name_too_large') return { code: 400, body: { error: 'bundle_name_too_large' } };
  if (msg === 'bundle_not_found') return { code: 404, body: { error: 'bundle_not_found', data: safeData } };
  if (msg === 'missing_watch_folder_path') return { code: 400, body: { error: 'missing_watch_folder_path' } };
  if (msg === 'missing_watch_folder_name') return { code: 400, body: { error: 'missing_watch_folder_name' } };
  if (msg === 'watch_folder_not_directory') return { code: 400, body: { error: 'watch_folder_not_directory' } };
  if (msg === 'watch_folder_overlaps_existing') return { code: 409, body: { error: 'watch_folder_overlaps_existing' } };
  if (msg === 'watch_folder_cannot_be_filesystem_root') return { code: 400, body: { error: 'watch_folder_cannot_be_filesystem_root' } };
  if (msg === 'watch_folder_not_found') return { code: 404, body: { error: 'watch_folder_not_found' } };
  if (msg === 'prompt_too_large') return { code: 400, body: { error: 'prompt_too_large' } };
  if (msg === 'attachment_upload_failed') return { code: 409, body: { error: 'attachment_upload_failed', data: safeData } };
  if (msg === 'attachment_upload_stalled') return { code: 409, body: { error: 'attachment_upload_stalled', data: safeData } };
  if (msg === 'missing_staged_prompt') return { code: 409, body: { error: 'missing_staged_prompt', data: safeData } };
  if (msg === 'prompt_focus_failed') return { code: 409, body: { error: msg, data: safeData } };
  if (msg === 'prompt_staging_failed') return { code: 409, body: { error: msg, ...stagingFailureFields(safeData, error.runFailure?.failure), data: safeData } };
  if (msg === 'send_not_triggered') return { code: 409, body: { error: 'send_not_triggered', data: safeData } };
  if (msg === 'composer_submit_disabled') return { code: 409, body: { error: 'composer_submit_disabled', data: safeData } };
  if (msg === 'submission_not_recorded') return { code: 500, body: { error: 'submission_not_recorded', data: safeData } };
  if (msg === 'shared_chat_materialization_failed') return { code: 409, body: { error: 'shared_chat_materialization_failed', data: safeData } };
  if (msg === 'conversation-not-live-bound') return { code: 409, body: { error: 'conversation-not-live-bound' } };
  if (msg === 'missing_tabId') return { code: 400, body: { error: 'missing_tabId' } };
  if (msg === 'missing_key') return { code: 400, body: { error: 'missing_key' } };
  if (msg === 'missing_run_id') return { code: 400, body: { error: 'missing_run_id' } };
  if (msg === 'run_not_found') return { code: 404, body: { error: 'run_not_found' } };
  if (msg === 'runs_active') return { code: 409, body: { error: msg, data: error.data } };
  if (msg === 'run_not_retryable') return { code: 409, body: { error: 'run_not_retryable' } };
  if (msg === 'run_mode_recheck_unsupported' || msg === 'run_answer_identity_missing' || msg === 'run_metadata_unavailable') return { code: 409, body: { error: msg, data: safeData } };
  if (msg === 'run_wait_unsupported') return { code: 409, body: { error: 'run_wait_unsupported' } };
  if (msg === 'tab_busy' || msg === 'tab_quarantined') return { code: 409, body: { error: msg, data: safeData } };
  if (msg === 'key_vendor_mismatch') return { code: 409, body: { error: 'key_vendor_mismatch' } };
  if (msg === 'tab_not_found') return { code: 404, body: { error: 'tab_not_found' } };
  if (msg === 'selector_conflict') return { code: 400, body: { error: 'selector_conflict', data: safeData } };
  if (msg === 'tab_closed') return { code: 409, body: { error: 'tab_closed' } };
  if (msg === 'default_tab_protected') return { code: 409, body: { error: 'default_tab_protected' } };
  if (msg === 'max_tabs_reached') {
    return { code: 409, body: { error: msg, message: `${msg}: this needs a new tab, and the app has as many open as its settings allow. Nothing was sent. Close a tab of your own that no run is using, or have the tab limit raised in the Control Center.` } };
  }
  if (msg === 'rate_limited') return { code: 429, body: { error: 'rate_limited', ...(safeData || {}) } };
  if (msg === 'query_aborted') return { code: 409, body: { error: 'query_aborted', data: safeData } };
  if (msg === 'timeout_waiting_for_navigation') return { code: 408, body: { error: 'timeout_waiting_for_navigation', data: safeData } };
  if (msg === 'timeout_waiting_for_prompt') return { code: 408, body: { error: 'timeout_waiting_for_prompt', data: safeData } };
  if (msg === 'timeout_waiting_for_response') return { code: 408, body: { error: 'timeout_waiting_for_response', data: safeData } };
  if (msg === 'response_reconcile_timeout') {
    const recovery = parseResponseRecovery(safeData?.recovery);
    const responseDebug = parseResponseDebug(safeData?.responseDebug);
    return {
      code: 408,
      body: {
        error: 'response_reconcile_timeout',
        data: {
          label: 'Response reconciliation timed out',
          detail: reconcileTimeoutDetail(responseDebug),
          conversationUrl: String(safeData?.conversationUrl || '').trim() || null,
          responseDebug,
          recovery
        }
      }
    };
  }
  if (msg === 'artifacts_folder_open_failed') return { code: 500, body: { error: 'artifacts_folder_open_failed', data: safeData } };
  if (msg === 'artifact_save_failed') return { code: 500, body: { error: 'artifact_save_failed', data: safeData } };
  if (msg === 'research_requires_chatgpt') return { code: 409, body: { error: 'research_requires_chatgpt', data: safeData } };
  if (msg === 'research_mode_activation_failed') return { code: 409, body: { error: 'research_mode_activation_failed', data: safeData } };
  if (msg === 'mode_intent_activation_failed') return { code: 409, body: { error: 'mode_intent_activation_failed', data: safeData } };
  if (msg === 'chat_surface_activation_failed') return { code: 409, body: { error: 'chat_surface_activation_failed', data: safeData } };
  if (msg === 'project_unavailable' || msg === 'run_location_mismatch' || msg === 'read_location_mismatch') {
    const message = error.detail ? { message: `${msg}: ${redactForbiddenSecrets(error.detail)}` } : {};
    return { code: 409, body: { error: msg, ...message, data: safeData } };
  }
  if (Object.hasOwn(DOT_HTTP_ERROR_STATUS, msg)) {
    const data = {};
    if (typeof error?.data?.runId === 'string') {
      try { Object.assign(data, { runId: redactForbiddenSecrets(error.data.runId) }, parseDotRunFields(error.data)); } catch {}
    }
    if (msg === 'dot_binding_mismatch' && Array.isArray(error?.data?.mismatchedFields)) {
      data.mismatchedFields = error.data.mismatchedFields.filter((field) => ['conversationId', 'roomId', 'peerAeonId', 'accountKey', 'dotUrl'].includes(field));
    }
    if (msg === 'dot_binding_unconfirmed' && DOT_PAGE_FAILURE_REASONS.includes(error?.data?.reason)) data.reason = error.data.reason;
    if (msg === 'dot_message_too_large' && typeof error?.data?.messageId === 'string' && Number.isSafeInteger(error?.data?.requiredChars)) {
      Object.assign(data, { messageId: redactForbiddenSecrets(error.data.messageId), requiredChars: error.data.requiredChars });
    }
    return { code: DOT_HTTP_ERROR_STATUS[msg], body: { error: msg, ...(Object.keys(data).length ? { data } : {}) } };
  }
  if (msg === 'model_intent_activation_failed') return { code: 409, body: { error: 'model_intent_activation_failed', data: safeData } };
  const transcript = transcriptHttpError(error);
  if (transcript.body.error !== 'internal_error') return transcript;
  const catalog = catalogHttpError(error);
  if (catalog.body.error !== 'internal_error') return catalog;
  return null;
}

export function transcriptHttpError(error) {
  const code = String(error?.code || error?.message || '');
  const status = transcriptHttpStatusForErrorCode(code);
  if (status !== null) return { code: status, body: { error: code } };
  return { code: 500, body: { error: 'internal_error' } };
}

export function catalogHttpError(error) {
  const code = String(error?.code || error?.message || '');
  const status = catalogHttpStatusForErrorCode(code);
  if (status !== null) return { code: status, body: { error: code } };
  return { code: 500, body: { error: 'internal_error' } };
}

export function createGovernor({ getSettings, onProviderSlotsChanged }) {
  // Governor state (per-desktop instance).
  const providerSlots = createProviderSlotLeases({
    maxSlots: 3,
    onChange: onProviderSlotsChanged
  });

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

  return { providerSlots, lastQueryAt, getGovernor, checkAndConsumePacingBudget };
}

// `routes` maps 'METHOD /path' to the function that answers it. A path ending in
// `/*` answers every path under it. Each function receives the request, the
// response, the parsed URL and the governor settings read for this request.
export function createHttpRouter({ host, serverId, tokenRef, getGovernor, providerSlots, recordToolUsage, routes }) {
  const prefixRoutes = Object.keys(routes)
    .filter((route) => route.endsWith('/*'))
    .map((route) => ({ prefix: route.slice(0, -1), answer: routes[route] }));
  const answerFor = (route) => routes[route]
    ?? prefixRoutes.find(({ prefix }) => route.startsWith(prefix))?.answer;

  // What a refusal adds when a mode check is the reason for it.
  const modeCheckNotice = (error, code) => {
    const check = providerSlots.snapshot().activeLeases.find((lease) => lease.kind === 'mode-check');
    return check && (error.data?.reason === 'provider_slot' || error.data?.runId === check.runId)
      ? { message: `${code}: ${MODE_CHECK_RUNNING}` }
      : {};
  };

  const answerRequest = async (req, res) => {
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

      const answer = answerFor(`${req.method} ${url.pathname}`);
      if (answer) return await answer({ req, res, url, governor });

      return sendJson(res, 404, { error: 'not_found' });
    } catch (error) {
      // A blocking run that failed carries its run id and failure record, so
      // the caller learns whether the prompt reached the provider.
      const rawRunFailure = error?.runFailure && typeof error.runFailure === 'object' ? error.runFailure : null;
      const runFailure = rawRunFailure
        ? {
            ...rawRunFailure,
            ...(rawRunFailure.failure && typeof rawRunFailure.failure === 'object'
              ? {
                  failure: {
                    ...rawRunFailure.failure,
                    ...(typeof rawRunFailure.failure.detail === 'string'
                      ? { detail: redactForbiddenSecrets(rawRunFailure.failure.detail) }
                      : {})
                  }
                }
              : {})
          }
        : {};
      const mapped = mapErrorToHttp(error);
      if (mapped) return sendJson(res, mapped.code, { ...mapped.body, ...modeCheckNotice(error, mapped.body.error), ...runFailure });
      const sanitized = sanitizeErrorPayload(error);
      return sendJson(res, 500, {
        error: 'internal_error',
        message: sanitized.message,
        data: sanitized.data ?? null,
        ...runFailure
      });
    }
  };
  // Whatever is wrong with the error itself, the caller must not wait forever.
  return http.createServer((req, res) => answerRequest(req, res).catch(() => {
    if (!res.headersSent) sendJson(res, 500, { error: 'internal_error', message: 'internal_error', data: null });
    else if (!res.writableEnded) res.destroy();
  }));
}
