import { locationFromConversationUrl } from './chatgpt-location.mjs';
import { providerConversationIdFromOwnedLocation } from './conversation-identity.mjs';

// The mode an answer's model metadata names:
// - a `-pro`, `-thinking` or `-instant` suffix after a numbered `gpt-`
//   generation, or that generation alone (`gpt-6-2`, Instant on chatgpt.com as
//   of 2026-12-04);
// - a work-mode (`-wm`) slug such as `gpt-6.3-astra-wm` or `gpt-6-2-thinking-wm`
//   (observed live on ChatGPT web 2026-12-16) ONLY when paired with its
//   `thinking_effort` metadata, because one `-wm` slug backs multiple slider
//   levels (`ultra` = Pro, `standard` / `medium` = Medium/Thinking; Light and
//   High stay unmapped so no unverified level claims a mode).
// Any other slug, such as a fallback model's `gpt-6-mini`, names no mode.
// Evidence: docs/probes/2026-12-04-instant-answer-model-slug.md and
// docs/probes/2026-12-16-chatgpt-work-chat-and-anchors.md.
export function modeIntentForResponseModelSlug(value, { thinkingEffort = null } = {}) {
  const slug = String(value || '');
  const match = /^gpt-\d+(?:[.-]\d+)*(?:-(pro|thinking|instant))?$/.exec(slug);
  if (match) {
    const [, suffix = 'instant'] = match;
    return suffix === 'pro' ? 'extended-pro' : suffix;
  }
  if (/^gpt-\d+(?:[.-]\d+)*(?:-[a-z0-9]+)*-wm$/i.test(slug)) {
    const effort = String(thinkingEffort || '').trim().toLowerCase();
    if (effort === 'ultra') return 'extended-pro';
    if (effort === 'standard' || effort === 'medium') return 'thinking';
    return null;
  }
  return null;
}

export function modeIntentForResponseModeEvidence(evidence) {
  if (!evidence || typeof evidence !== 'object') return null;
  return modeIntentForResponseModelSlug(
    evidence.resolvedModelSlug || evidence.modelSlug,
    { thinkingEffort: evidence.thinkingEffort ?? null }
  );
}

// An answer's mode is read at most this many times before a run reports that
// it could not be read.
export const MODE_READ_LIMIT = 3;

// A read that failed for one of these reasons may succeed when made again: a
// browser step failed, the page's conversation response was not seen or not
// read, or the saved conversation did not yet hold the answer's metadata. Any
// other reason, known or new, is final, because another read returns the same.
const RETRYABLE_MODE_READ_REASONS = Object.freeze([
  'conversation_response_not_seen',
  'conversation_body_timeout',
  'conversation_body_unreadable',
  'conversation_body_not_json',
  'network_enable_failed',
  'page_reload_failed',
  'response_metadata_read_failed',
  'debugger_unavailable',
  'answer_message_not_found',
  'answer_model_slug_missing'
]);

export function isRetryableModeReadFailure(reason) {
  return RETRYABLE_MODE_READ_REASONS.includes(reason) || /^conversation_response_status_(?:429|[5-9]\d\d)$/.test(reason);
}

// The browser's own words for a read step that threw, kept so a run record can
// say why the read failed: the text as printable ASCII of bounded length, or
// null when there is none.
export function modeReadFailureDetail(text) {
  return typeof text === 'string' ? text.replace(/[^\x20-\x7E]+/g, ' ').trim().slice(0, 200) || null : null;
}

export function responseModeEvidenceForMessage(value, { conversationUrl, providerMessageId } = {}) {
  if (!value || value.source !== 'response_metadata' || !providerMessageId || value.providerMessageId !== providerMessageId) return null;
  let conversationId;
  try { conversationId = providerConversationIdFromOwnedLocation(locationFromConversationUrl(conversationUrl)); } catch { return null; }
  if (value.conversationId !== conversationId || typeof value.modelSlug !== 'string' || !/^[a-z0-9._-]{1,160}$/i.test(value.modelSlug)) return null;
  const thinkingEffort = typeof value.thinkingEffort === 'string' && /^[a-z0-9_-]{1,40}$/i.test(value.thinkingEffort)
    ? value.thinkingEffort.toLowerCase()
    : null;
  return {
    source: 'response_metadata',
    conversationId,
    providerMessageId,
    modelSlug: value.modelSlug,
    resolvedModelSlug: typeof value.resolvedModelSlug === 'string' && /^[a-z0-9._-]{1,160}$/i.test(value.resolvedModelSlug) ? value.resolvedModelSlug : null,
    requestedModelSlug: typeof value.requestedModelSlug === 'string' && /^[a-z0-9._-]{1,160}$/i.test(value.requestedModelSlug) ? value.requestedModelSlug : null,
    ...(thinkingEffort ? { thinkingEffort } : {})
  };
}

// Each refusal returns { unavailable: <reason> } naming the check that failed,
// so a run left unverified can record why.
export function responseModeFromConversation(payload, { conversationUrl, providerMessageId } = {}) {
  if (!Array.isArray(payload?.messages)) return { unavailable: 'conversation_messages_missing' };
  const matches = payload.messages.filter((item) => item?.id === providerMessageId);
  if (matches.length === 0) return { unavailable: 'answer_message_not_found' };
  if (matches.length > 1) return { unavailable: 'answer_message_ambiguous' };
  const message = matches[0];
  if (message.author?.role !== 'assistant') return { unavailable: 'answer_message_not_assistant' };
  if (message.metadata?.model_slug == null) return { unavailable: 'answer_model_slug_missing' };
  return responseModeEvidenceForMessage({
    source: 'response_metadata',
    conversationId: payload.conversation_id,
    providerMessageId: message.id,
    modelSlug: message.metadata?.model_slug,
    resolvedModelSlug: message.metadata?.resolved_model_slug,
    requestedModelSlug: message.metadata?.requested_model_slug,
    thinkingEffort: message.metadata?.thinking_effort
  }, { conversationUrl, providerMessageId }) || { unavailable: 'answer_metadata_invalid' };
}

// ChatGPT web observed 2026-10-11 loads saved message metadata through its own
// authenticated request when a conversation reloads. The composer reflects the
// next request's mode; it is not evidence of the model used for this answer.
export async function readChatGptResponseMode({ conversationUrl, providerMessageId, sendCommand, subscribe, timeoutMs = 30_000 } = {}) {
  let conversationId;
  try { conversationId = providerConversationIdFromOwnedLocation(locationFromConversationUrl(conversationUrl)); } catch { return { unavailable: 'conversation_url_unowned' }; }
  if (!providerMessageId) return { unavailable: 'answer_message_id_missing' };
  const expectedPath = `/backend-api/conversations/${conversationId}`;
  let settled = false;
  let finish;
  const outcome = new Promise((resolve) => { finish = (value) => { if (!settled) { settled = true; resolve(value); } }; });
  const requests = new Set();
  const bodyReads = new Set();
  let sawConversationResponse = false;
  let refusedStatus = null;
  const unsubscribeResponse = subscribe('Network.responseReceived', ({ requestId, response }) => {
    if (settled) return;
    let url;
    try { url = new URL(response?.url); } catch { return; }
    if (url.origin !== 'https://chatgpt.com' || url.pathname !== expectedPath) return;
    if (response.status === 200) {
      sawConversationResponse = true;
      requests.add(requestId);
    } else if (Number.isInteger(response.status)) refusedStatus = response.status;
  });
  const unsubscribeFinished = subscribe('Network.loadingFinished', async ({ requestId }) => {
    if (settled || !requests.delete(requestId)) return;
    const reading = Promise.resolve().then(() => sendCommand('Network.getResponseBody', { requestId }));
    bodyReads.add(reading);
    let payload;
    try {
      const response = await reading;
      payload = JSON.parse(response.base64Encoded ? Buffer.from(response.body, 'base64').toString('utf8') : response.body);
    } catch (error) {
      // A SyntaxError's message can quote part of the body it could not parse
      // (V8 in Node 25.2.1), so only a failed browser command keeps its text.
      return finish(error instanceof SyntaxError
        ? { unavailable: 'conversation_body_not_json' }
        : { unavailable: 'conversation_body_unreadable', detail: modeReadFailureDetail(error?.message) });
    } finally { bodyReads.delete(reading); }
    finish(responseModeFromConversation(payload, { conversationUrl, providerMessageId }));
  });
  const timer = setTimeout(() => finish({
    unavailable: sawConversationResponse
      ? 'conversation_body_timeout'
      : refusedStatus ? `conversation_response_status_${refusedStatus}` : 'conversation_response_not_seen'
  }), Math.max(1, timeoutMs));
  let step = 'network_enable_failed';
  try {
    await sendCommand('Network.enable');
    step = 'page_reload_failed';
    if (!settled) await sendCommand('Page.reload', { ignoreCache: false });
    return await outcome;
  } catch (error) {
    return { unavailable: step, detail: modeReadFailureDetail(error?.message) };
  } finally {
    settled = true;
    clearTimeout(timer);
    unsubscribeResponse();
    unsubscribeFinished();
    // Keep the operation pending until browser work settles. Its caller can
    // finish at a host deadline while quarantining this tab against late work.
    await Promise.allSettled([...bodyReads]);
    await sendCommand('Network.disable').catch(() => {});
  }
}
