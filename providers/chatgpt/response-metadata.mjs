import { locationFromConversationUrl } from './location.mjs';
import { providerConversationIdFromOwnedLocation } from '../../conversation-identity.mjs';
import {
  MODE_READ_LIMIT,
  isRetryableModeReadFailure,
  modeIntentForResponseModeEvidence,
  modeReadFailureDetail,
  responseModeEvidenceForMessage,
  responseModeFromConversation
} from '../../chatgpt-response-mode.mjs';

export {
  MODE_READ_LIMIT,
  isRetryableModeReadFailure,
  modeIntentForResponseModeEvidence,
  modeReadFailureDetail,
  responseModeEvidenceForMessage,
  responseModeFromConversation
};

// Reads saved ChatGPT answer metadata over the generic browser-backend
// `captureNetworkJson` primitive when available, falling back to legacy
// `page.readResponseMode` for test doubles that provide only the legacy hook.
export async function readChatGptResponseMetadataFromPage(rawPage, {
  conversationUrl,
  providerMessageId,
  timeoutMs = 30_000
} = {}) {
  if (!rawPage) return { unavailable: 'response_metadata_unsupported' };
  if (typeof rawPage.captureNetworkJson === 'function') {
    let conversationId;
    try {
      conversationId = providerConversationIdFromOwnedLocation(locationFromConversationUrl(conversationUrl));
    } catch {
      return { unavailable: 'conversation_url_unowned' };
    }
    if (!providerMessageId) return { unavailable: 'answer_message_id_missing' };
    const expectedPath = `/backend-api/conversations/${conversationId}`;
    const captured = await rawPage.captureNetworkJson({
      matchUrl: (urlStr) => {
        try {
          const parsed = new URL(urlStr);
          return parsed.origin === 'https://chatgpt.com' && parsed.pathname === expectedPath;
        } catch {
          return false;
        }
      },
      trigger: 'reload',
      timeoutMs
    });
    if (!captured?.ok) {
      if (captured?.reason === 'http_error' && Number.isInteger(captured.status)) {
        return { unavailable: `conversation_response_status_${captured.status}` };
      }
      const mapped = {
        response_not_seen: 'conversation_response_not_seen',
        response_body_timeout: 'conversation_body_timeout',
        response_body_not_json: 'conversation_body_not_json',
        response_body_unreadable: 'conversation_body_unreadable',
        network_enable_failed: 'network_enable_failed',
        trigger_failed: 'page_reload_failed',
        debugger_unavailable: 'debugger_unavailable'
      };
      return {
        unavailable: mapped[captured?.reason] || captured?.reason || 'response_metadata_unavailable',
        ...(captured?.detail ? { detail: captured.detail } : {})
      };
    }
    return responseModeFromConversation(captured.body, { conversationUrl, providerMessageId });
  }
  if (typeof rawPage.readResponseMode === 'function') {
    return await rawPage.readResponseMode({ conversationUrl, providerMessageId, timeoutMs });
  }
  return { unavailable: 'response_metadata_unsupported' };
}
