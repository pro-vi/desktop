import crypto from 'node:crypto';

// Page-side readers, injected into evaluated scripts with toString(), so a
// script asks for a message's role and id the same way on either markup.
// ChatGPT's earlier markup put data-message-author-role and data-message-id
// on each message. Its current markup (observed live 2026-09-25) lists a
// message's ids in data-chatgpt-search-message-ids on its container: a text
// message's container is a search unit whose key ends in its role
// (`fallback-turn-0:2:assistant`); an image reply's container is bare and
// follows its role heading (h4[data-conversation-role]). An assistant text's
// content element gains data-chatgpt-selection-message-id only once the answer
// is final, and the unit's id list can stay empty until a reload.
function chatgptMessageRole(node) {
  const legacy = String(node?.getAttribute?.('data-message-author-role') || '').trim();
  if (legacy) return legacy;
  const unit = node?.closest?.('[data-chatgpt-search-unit-key]');
  const matched = /:([A-Za-z]+)$/.exec(String(unit?.getAttribute?.('data-chatgpt-search-unit-key') || ''));
  if (matched) return matched[1];
  const container = node?.closest?.('[data-chatgpt-search-message-ids]');
  return String(container?.previousElementSibling?.getAttribute?.('data-conversation-role') || '').trim();
}

function chatgptMessageId(node, ownerSelector) {
  const legacy = node?.getAttribute?.('data-message-id') ||
    (ownerSelector ? node?.closest?.(ownerSelector)?.getAttribute?.('data-message-id') : '');
  if (legacy) return String(legacy);
  const selection = String(node?.getAttribute?.('data-chatgpt-selection-message-id') || '').trim();
  if (selection) return selection;
  const container = node?.closest?.('[data-chatgpt-search-message-ids]');
  const ids = String(container?.getAttribute?.('data-chatgpt-search-message-ids') || '').trim();
  return ids ? ids.split(/\s+/)[0] : '';
}

export { chatgptMessageId, chatgptMessageRole };

export function assistantCaptureSignatures(capture) {
  if (capture?.status !== 'complete' || !Array.isArray(capture.rawTurns)) return null;
  return capture.rawTurns
    .filter((turn) => String(turn?.role || '').trim().toLowerCase() === 'assistant')
    .map((turn) => {
      const providerMessageId = String(turn?.providerMessageId || '').trim();
      if (providerMessageId) return `provider:${providerMessageId}`;
      return `content:${crypto.createHash('sha256').update(String(turn?.text || '')).digest('hex')}`;
    });
}

export function captureExtendsAssistantBaseline(capture, baseline) {
  const current = assistantCaptureSignatures(capture);
  if (!current || !baseline || typeof baseline !== 'object') return false;
  if (baseline.kind === 'empty') return current.length > 0;
  if (baseline.kind !== 'provider-tail' || typeof baseline.signature !== 'string') return false;
  return current.length >= 2 && current[current.length - 2] === baseline.signature;
}

// Applies the role-qualified node basis to a wait-loop poll or a read of
// the last reply. The selector's broad alternatives (model-response, chat-message,
// …) can match whole-section containers while a page hydrates; the qualifying
// set is the matches that themselves carry data-message-author-role="assistant"
// — the same authority the structured capture narrows by. On strict
// (chatgpt-contract) pages a snapshot presenting only unqualified matches
// waits (count 0) instead of capturing a container. Snapshots without a
// qualifiedCount field pass through on the verbatim basis.
export function applyAssistantNodeBasis(snap, { roleStrict = false } = {}) {
  if (!snap || typeof snap !== 'object') return snap;
  const qualified = Number(snap.qualifiedCount);
  if (Number.isFinite(qualified) && qualified > 0) {
    return {
      ...snap,
      count: qualified,
      txt: String(snap.qualifiedTxt || ''),
      lastText: String(snap.qualifiedTxt || ''),
      providerMessageId: snap.qualifiedProviderMessageId || null,
      nodeBasis: 'role-qualified'
    };
  }
  if (roleStrict && qualified === 0 && (Number(snap.count) || 0) > 0) {
    return { ...snap, count: 0, txt: '', lastText: '', providerMessageId: null, nodeBasis: 'role-pending' };
  }
  return { ...snap, nodeBasis: 'verbatim' };
}
