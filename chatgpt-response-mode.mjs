import { locationFromConversationUrl } from './providers/chatgpt/location.mjs';
import { providerConversationIdFromOwnedLocation } from './conversation-identity.mjs';
import { MODE_READ_LIMIT, modeReadFailureDetail } from './run-recipient-contract.mjs';

export { MODE_READ_LIMIT, modeReadFailureDetail };

const INSTANT_FALLBACK_SLUG = 'gpt-instant-fallback';

// The fallback model that wrote an answer, or null when another model did. The
// menu still showed GPT-6.2 Sol while it answered (2026-12-24 UTC), so the model
// is read from the answer.
export function fallbackModelForEvidence(evidence) {
  const slug = evidence?.resolvedModelSlug || evidence?.modelSlug;
  return slug === INSTANT_FALLBACK_SLUG ? slug : null;
}

// The mode an answer's model metadata names:
// - a `-pro`, `-thinking` or `-instant` suffix after a numbered `gpt-`
//   generation, or that generation alone (`gpt-6-2`, Instant on chatgpt.com as
//   of 2026-12-04);
// - a work-mode (`-wm`) slug such as `gpt-6.3-astra-wm` or `gpt-6-2-thinking-wm`
//   (observed live on ChatGPT web 2026-12-16) ONLY when paired with its
//   `thinking_effort` metadata, because one `-wm` slug backs multiple slider
//   levels (`ultra` = Pro, `standard` / `medium` = Medium/Thinking; Light and
//   High stay unmapped so no unverified level claims a mode).
// - the fallback model `gpt-instant-fallback`, which answered while the menu
//   read Instant on an account inferred to be limited (2026-12-24 UTC). It is
//   Instant as a level, so a Pro or Thinking request it answers is a mismatch;
//   modeShortfall reports the model.
// Any other slug, such as `gpt-6-mini`, names no mode.
// Evidence: docs/probes/2026-12-04-instant-answer-model-slug.md,
// docs/probes/2026-12-16-chatgpt-work-chat-and-anchors.md and
// docs/probes/2026-12-23-chat-only-model-menu.md.
export function modeIntentForResponseModelSlug(value, { thinkingEffort = null } = {}) {
  const slug = String(value || '');
  if (slug === INSTANT_FALLBACK_SLUG) return 'instant';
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

// How an answer fell short of the mode it was asked for, as a run's
// `degradedFrom`: another mode, or the requested mode from a fallback model
// (which a mode recheck must name without a picker verification to read).
// Null when it did not, or when no mode was asked for or read.
export function modeShortfall(requestedMode, evidence) {
  const modeUsed = modeIntentForResponseModeEvidence(evidence);
  if (!requestedMode || !modeUsed) return null;
  if (modeUsed !== requestedMode) return { modeIntent: requestedMode };
  const fallbackModel = fallbackModelForEvidence(evidence);
  return fallbackModel ? { model: { afterAnswer: fallbackModel, source: evidence.source } } : null;
}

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
