import { locationFromConversationUrl, parseChatGptEntryTarget } from './location.mjs';
import { chatgptMessageId, chatgptMessageRole } from './message-identity.mjs';
import { expandChatGptUserMessages, sleep } from './page.mjs';
import {
  createConversationArtifactDescriptor,
  emptyPartialConversationArtifactInventory,
  parseConversationArtifactInventory
} from '../../conversation-artifact-contract.mjs';
import { providerConversationIdFromOwnedLocation } from '../../conversation-identity.mjs';
import {
  TRANSCRIPT_TURN_MAX_TEXT_CHARS,
  parseConversationCapture,
  projectLegacyConversationWindowText
} from '../../transcript-contract.mjs';
import { captureChatGptBackendConversation } from './backend-parser.mjs';
import { sanitizeBrowserText } from '../../privacy-projection.mjs';

// The scrollable ancestor holding every served message node; a box inside
// one message (a wide table, a collapsed long prompt) can scroll too.
function chatgptMessageArea(nodes) {
  const last = nodes[nodes.length - 1];
  for (let area = nodes[0]?.parentElement || null; area && area !== document.documentElement; area = area.parentElement) {
    if (!area.contains(last)) continue;
    const overflowY = String(getComputedStyle(area).overflowY || '');
    if (/auto|scroll|overlay/.test(overflowY) && area.scrollHeight > area.clientHeight + 1) return area;
  }
  return null;
}

// Moves the message area so the given message stays 40px inside the edge it
// is moving away from: that message stays served, so the next window overlaps
// this one. Lowering scrollTop moves toward the top in both normal and
// column-reverse containers. Returns whether the area moved.
function chatgptStepMessageArea(area, message, direction) {
  if (!area || !message) return false;
  const areaRectangle = area.getBoundingClientRect();
  const messageRectangle = message.getBoundingClientRect();
  const delta = direction === 'up'
    ? (areaRectangle.bottom - 40) - messageRectangle.top
    : messageRectangle.bottom - (areaRectangle.top + 40);
  const before = area.scrollTop;
  area.scrollTop = before + (direction === 'up' ? -1 : 1) * Math.max(1, delta);
  return Math.abs(area.scrollTop - before) > 0.5;
}

// While older history is still loading, ChatGPT serves a role=status spinner
// above the first message; the area then cannot move up yet, but that is not
// the top of the conversation.
function chatgptOlderHistoryLoading(area, first) {
  if (!first || !area) return false;
  return Array.from(area.querySelectorAll('[role="status"]'))
    .some((status) => (status.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0);
}

// The preview label contains the entire name. A nested title can be
// absent, repeated, or just a suffix of the name.
function chatgptFileCardName(label, card) {
  const text = String(label || '').trim();
  const prefix = 'Open preview of ';
  if (text.startsWith(prefix)) return text.slice(prefix.length).trim();
  const titles = Array.from(card?.querySelectorAll?.('[title]') || [])
    .map((element) => String(element.getAttribute?.('title') || '').trim())
    .filter((title) => title && title !== text && text.endsWith(title));
  return titles.length === 1 ? titles[0] : text;
}

function extractChatGptTranscriptMessageText(node) {
  if (!node || typeof node !== 'object') return '';
  const childNodes = node.childNodes;
  if (!childNodes || typeof childNodes.length !== 'number') {
    const innerText = typeof node.innerText === 'string' ? node.innerText : '';
    const textContent = typeof node.textContent === 'string' ? node.textContent : '';
    return innerText || textContent;
  }
  const blockTags = new Set([
    'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DD', 'DIV', 'DL', 'DT', 'FIELDSET',
    'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
    'HEADER', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'TABLE', 'TBODY',
    'TFOOT', 'THEAD', 'TR', 'UL'
  ]);
  const skippedTags = new Set(['BUTTON', 'CANVAS', 'NOSCRIPT', 'SCRIPT', 'STYLE', 'SVG', 'TEMPLATE']);
  const chunks = [];
  const append = (value) => {
    const text = String(value || '').replace(/\r\n?/g, '\n');
    if (text) chunks.push(text);
  };
  const boundary = () => {
    const last = chunks[chunks.length - 1] || '';
    if (!last.endsWith('\n')) chunks.push('\n');
  };
  const walk = (current, preserveWhitespace = false) => {
    if (!current) return;
    if (current.nodeType === 3) {
      const value = String(current.nodeValue || '');
      append(preserveWhitespace ? value : value.replace(/[\t\n\f\r ]+/g, ' '));
      return;
    }
    if (current.nodeType !== 1 && current !== node) return;
    const tagName = String(current.tagName || '').toUpperCase();
    if (
      skippedTags.has(tagName) ||
      current.hidden === true ||
      current.getAttribute?.('aria-hidden') === 'true'
    ) return;
    let whiteSpace = '';
    try {
      const style = typeof getComputedStyle === 'function' ? getComputedStyle(current) : null;
      if (
        style?.display === 'none' ||
        style?.visibility === 'hidden' ||
        style?.visibility === 'collapse' ||
        style?.contentVisibility === 'hidden'
      ) return;
      whiteSpace = String(style?.whiteSpace || '');
    } catch {}
    if (tagName === 'BR') {
      boundary();
      return;
    }
    if (tagName === 'IMG') {
      // Image alt attributes are not rendered transcript text and may change as
      // virtualized image grids hydrate. Image retrieval has its own controller path.
      return;
    }
    const isBlock = blockTags.has(tagName);
    if (isBlock) boundary();
    // A user turn is raw text in a container styled to keep its line breaks;
    // collapsing them like ordinary markup flattened every prompt to one line.
    const preserve = preserveWhitespace || tagName === 'PRE' || /^(pre|pre-wrap|pre-line|break-spaces)$/.test(whiteSpace);
    for (const child of Array.from(current.childNodes || [])) walk(child, preserve);
    if (tagName === 'TD' || tagName === 'TH') append('\t');
    if (isBlock) boundary();
  };
  walk(node);
  return chunks.join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export { chatgptFileCardName, chatgptMessageArea, chatgptOlderHistoryLoading, chatgptStepMessageArea };

function looksLikeResearchShellText(value) {
  const text = String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!text) return false;
  return (
    /chatgpt said:\s*deep research(?:\s+apps)?(?:\s+sites)?(?:\s+chatgpt can make mistakes\. check important info\.)?/.test(text) ||
    text === 'deep research' ||
    text === 'deep research apps' ||
    text === 'deep research apps sites' ||
    /^deep research(?:\s+apps)?(?:\s+sites)?(?:\s+chatgpt can make mistakes\. check important info\.)?$/.test(text)
  );
}

export async function inspectConversationRoute(page, { waitMs }) {
    if (page.recipient.kind === 'dot') throw new Error('dot_operation_unsupported');
    const messageSelector = page.transcriptDependencySelector(
      'transcript-message',
      '[data-message-author-role]'
    );
    const turnOrdinalSelector = page.transcriptDependencySelector(
      'transcript-turn-ordinal',
      '[data-testid^="conversation-turn-"]'
    );
    if (!messageSelector || !turnOrdinalSelector) {
      return { status: 'failed', reason: 'compatibility-drift' };
    }

    const inspectOnce = async () => await page.eval(`(() => {
      const messageSelector = ${JSON.stringify(messageSelector)};
      const turnOrdinalSelector = ${JSON.stringify(turnOrdinalSelector)};
      const isVisible = (node) => {
        if (!node || node.isConnected === false) return false;
        try {
          if (node.closest?.('[aria-hidden="true"], [inert]')) return false;
          const style = getComputedStyle(node);
          if (style?.display === 'none' || style?.visibility === 'hidden' || style?.opacity === '0') return false;
          const rect = node.getBoundingClientRect?.();
          return !!rect && Number(rect.width) > 0 && Number(rect.height) > 0;
        } catch {
          return false;
        }
      };
      const messageRole = ${chatgptMessageRole.toString()};
      const messageId = ${chatgptMessageId.toString()};
      const visibleTurns = new Set();
      const messages = Array.from(document.querySelectorAll(messageSelector)).slice(0, 2000);
      for (const message of messages) {
        if (!isVisible(message)) continue;
        if (!String(messageRole(message) || '').trim()) continue;
        // The search-unit markup has no turn ordinals; a served message
        // counts by its provider id instead.
        if (message.closest?.('[data-chatgpt-search-unit-key]')) {
          const id = messageId(message, null);
          if (id) visibleTurns.add('id:' + id);
          continue;
        }
        const turn = message.closest?.(turnOrdinalSelector);
        if (!isVisible(turn)) continue;
        const match = /^conversation-turn-([1-9]\\d*)$/.exec(
          String(turn.getAttribute?.('data-testid') || '')
        );
        if (!match) continue;
        const ordinal = Number(match[1]);
        if (!Number.isSafeInteger(ordinal) || ordinal <= 0) continue;
        visibleTurns.add(ordinal);
      }
      return visibleTurns.size;
    })()`);

    const deadline = Date.now() + waitMs;
    while (true) {
      const visibleTurnCount = await inspectOnce();
      if (!Number.isSafeInteger(visibleTurnCount) || visibleTurnCount < 0) {
        return { status: 'failed', reason: 'compatibility-drift' };
      }
      if (visibleTurnCount > 0) return { status: 'served', visibleTurnCount };
      if (Date.now() >= deadline) return { status: 'unavailable', reason: 'not-found' };
      await sleep(Math.min(150, Math.max(1, deadline - Date.now())));
    }
}

export async function readPageText(page, { maxChars = 200_000, readDeepResearchText = async () => '' } = {}) {
    const cap = Math.max(0, Math.floor(Number(maxChars) || 0));
    const result = await page.eval(`(() => {
      const cap = ${cap};
      const clean = (s) => String(s || '').replace(/\\u0000/g, '').replace(/\\s+\\n/g, '\\n').trim();
      const root = document.querySelector('main') || document.body || document.documentElement;

      let txt = clean(root?.innerText) || clean(document.body?.innerText) || clean(document.documentElement?.innerText);
      if (!txt) txt = clean(root?.textContent) || clean(document.body?.textContent) || clean(document.documentElement?.textContent);

      // Last fallback for heavily client-rendered/shell pages where innerText may be empty pre-hydration.
      if (!txt) {
        const hints = Array.from(document.querySelectorAll('button, a, input, textarea, [role=\"button\"], [aria-label], [placeholder]'))
          .slice(0, 400)
          .map((n) => [n.getAttribute('aria-label'), n.getAttribute('placeholder'), n.textContent].filter(Boolean).join(' ').trim())
          .filter(Boolean);
        txt = clean(hints.join('\\n'));
      }

      // Return the pre-slice length so the caller can tell the text was cut —
      // a silent slice turns a capped read into a convincing whole page.
      return { text: txt.slice(0, cap), totalChars: txt.length };
    })()`);
    const text = String(result?.text || '');
    const totalChars = Number.isFinite(Number(result?.totalChars)) ? Number(result.totalChars) : text.length;
    if (!text || looksLikeResearchShellText(text)) {
      const deepText = await readDeepResearchText({ maxChars }).catch(() => '');
      if (deepText) {
        // The nested reader caps internally without exposing the pre-slice
        // length; this branch's truncation state is unknown, not false.
        return { text: deepText, truncated: null, totalChars: null };
      }
    }
    return { text, truncated: totalChars > cap, totalChars };
}

function createInPageChatGptOlderPageFetcher(rawPage) {
  return async ({ conversationId, cursor, timeoutMs = 15_000, maxBodyBytes = 16 * 1024 * 1024 } = {}) => {
    if (!conversationId || !cursor) return null;
    const timeout = Math.max(1, Math.floor(Number(timeoutMs) || 15_000));
    const maxBytes = Math.max(1, Math.floor(Number(maxBodyBytes) || 16 * 1024 * 1024));
    const hostTimeoutMs = timeout + Math.min(2_000, Math.max(25, Math.floor(timeout * 0.25)));
    const script = `(async () => {
      const convId = ${JSON.stringify(String(conversationId))};
      const cur = ${JSON.stringify(String(cursor))};
      const cap = ${maxBytes};
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), ${timeout});
      try {
        let sess = null;
        try {
          const sessRes = await fetch('/api/auth/session', { credentials: 'include', signal: controller.signal });
          if (sessRes?.ok) sess = await sessRes.json().catch(() => null);
        } catch (error) {
          if (controller.signal.aborted || error?.name === 'AbortError') return null;
        }
        if (controller.signal.aborted) return null;
        const headers = { Accept: 'application/json' };
        if (sess?.accessToken) headers.Authorization = 'Bearer ' + sess.accessToken;
        const url = '/backend-api/conversations/' + encodeURIComponent(convId) +
          '?cursor=' + encodeURIComponent(cur);
        const res = await fetch(url, { credentials: 'include', headers, signal: controller.signal });
        if (!res || !res.ok) return null;
        const lenHeader = Number(res.headers?.get?.('content-length') || '0');
        if (Number.isFinite(lenHeader) && lenHeader > cap) {
          return { ok: false, reason: 'response_body_too_large', maxBodyBytes: cap, byteLength: lenHeader };
        }
        const text = await res.text();
        const byteLength = typeof TextEncoder === 'function'
          ? new TextEncoder().encode(text).byteLength
          : text.length;
        if (byteLength > cap) {
          return { ok: false, reason: 'response_body_too_large', maxBodyBytes: cap, byteLength };
        }
        let body;
        try {
          body = JSON.parse(text);
        } catch {
          return null;
        }
        return { ok: true, status: res.status, body, byteLength };
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    })()`;
    let hostTimer = null;
    try {
      const evalPromise = Promise.resolve().then(() => rawPage.evaluate(script)).catch(() => null);
      const hostTimeout = new Promise((resolve) => {
        hostTimer = setTimeout(() => resolve(null), hostTimeoutMs);
      });
      return await Promise.race([evalPromise, hostTimeout]);
    } finally {
      clearTimeout(hostTimer);
    }
  };
}

export async function captureChatGptConversationV2(page, {
  mode = 'full',
  identity = null,
  preferBackend = true,
  maxCaptureBytes = 4 * 1024 * 1024,
  timeoutMs = 15_000,
  firstMessageWaitMs = 10_000,
  firstMessagePollMs = 500,
  trigger = 'reload',
  fetchOlderPage = null,
  domFileCardsByMessageId = null
} = {}) {
  const rawPage = page?.raw || page?.page || page;
  let fallbackReason = null;
  if (preferBackend && rawPage && typeof rawPage.captureNetworkJson === 'function') {
    const conversationUrl = typeof page?.getUrl === 'function'
      ? await page.getUrl().catch(() => '')
      : (typeof rawPage?.getUrl === 'function' ? await rawPage.getUrl().catch(() => '') : '');
    const resolvedFetchOlderPage = typeof fetchOlderPage === 'function'
      ? fetchOlderPage
      : (typeof rawPage.evaluate === 'function' ? createInPageChatGptOlderPageFetcher(rawPage) : null);
    const backend = await captureChatGptBackendConversation({
      page: rawPage,
      conversationUrl,
      identity,
      mode,
      timeoutMs,
      maxBytes: Math.max(maxCaptureBytes, 16 * 1024 * 1024),
      trigger,
      fetchOlderPage: resolvedFetchOlderPage,
      domFileCardsByMessageId
    });
    if (backend?.ok && (mode !== 'full' || backend.complete)) {
      return backend;
    }
    fallbackReason = backend?.ok ? 'backend_partial_for_full_mode' : (backend?.reason || 'backend_capture_failed');
  } else {
    fallbackReason = 'backend_capture_unsupported';
  }
  const dom = await captureConversation(page, {
    maxCaptureBytes,
    firstMessageWaitMs,
    firstMessagePollMs
  });
  const domComplete = dom?.status === 'complete';
  const domMessages = Array.isArray(dom?.rawTurns)
    ? dom.rawTurns
    : (Array.isArray(dom?.messages) ? dom.messages : []);
  const topBoundaryVerified = Boolean(dom?.evidence?.topBoundary ?? domComplete);
  const bottomBoundaryVerified = Boolean(dom?.evidence?.bottomBoundary ?? domComplete);
  const turns = domMessages
    .map((msg, index) => ({
      role: msg.role,
      text: sanitizeBrowserText(String(msg.text || '')).trim(),
      providerMessageId: msg.providerMessageId ?? null,
      ordinal: index,
      windowOrdinal: index,
      attachments: [],
      artifacts: []
    }))
    .filter((turn) => turn.text.length > 0);
  return {
    status: dom?.status || (domComplete ? 'complete' : 'partial'),
    ...(dom?.reason ? { reason: dom.reason } : {}),
    conversationUrl: dom?.conversationUrl ?? null,
    capturedAt: dom?.capturedAt ?? new Date().toISOString(),
    ...(dom?.evidence ? { evidence: dom.evidence } : {}),
    turns,
    completeness: {
      topBoundaryVerified,
      bottomBoundaryVerified,
      branchVerified: domComplete,
      continuityVerified: Boolean(dom?.evidence?.orderedWindowStitching ?? domComplete),
      byteBudgetExceeded: false,
      paginationMetadataValid: true
    },
    hasEarlier: !topBoundaryVerified,
    hasLater: !bottomBoundaryVerified,
    captureSource: 'dom',
    fallbackReason,
    mode,
    complete: domComplete
  };
}

export async function captureConversation(page, { maxCaptureBytes = 4 * 1024 * 1024, firstMessageWaitMs = 10_000, firstMessagePollMs = 500 } = {}) {
    const cap = Math.max(1, Math.min(16 * 1024 * 1024, Math.floor(Number(maxCaptureBytes) || 4 * 1024 * 1024)));
    const operation = async () => {
      await waitForServedAssistantMessage(page, { waitMs: firstMessageWaitMs, pollMs: firstMessagePollMs });
      return await captureConversationUnderContract(page, { cap, firstMessageWaitMs, firstMessagePollMs });
    };
    try {
      return await page.runCaptureWithHostDeadline(operation);
    } catch (error) {
      if (error?.code !== 'conversation_capture_timeout') throw error;
      return parseConversationCapture({
        status: 'partial',
        reason: 'conversation_capture_timeout',
        conversationUrl: null,
        capturedAt: new Date().toISOString(),
        rawTurns: [],
        evidence: {
          topBoundary: false,
          bottomBoundary: false,
          orderedWindowStitching: false,
          scrollPasses: 0,
          windowCount: 1,
          messageCount: 0,
          providerIdCount: 0,
          byteCount: 0
        }
      });
    }
}

  // The transcript capability resolves its assistant-message anchor before
  // the capture runs, and an absent anchor turns even a sound capture into
  // compatibility drift. Right after navigation a conversation can still be
  // hydrating, so on a canonical conversation page wait (bounded) for an
  // assistant message node before that resolution, text or not; the capture
  // bundle's own first-message wait then holds for text.
async function waitForServedAssistantMessage(page, { waitMs, pollMs }) {
    const assistantSelector = page.selectors?.assistantMessage;
    if (!assistantSelector || !(waitMs > 0)) return;
    try {
      if (parseChatGptEntryTarget(await page.getUrl())?.kind !== 'canonical-conversation') return;
    } catch {
      return;
    }
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      const probe = await page.eval(`(() => {
        // first-message probe for the transcript anchor resolution
        return { count: document.querySelectorAll(${JSON.stringify(assistantSelector)}).length };
      })()`).catch(() => null);
      const count = Number(probe?.count);
      if (!Number.isFinite(count) || count > 0) return;
      await sleep(pollMs);
    }
}

async function captureConversationUnderContract(page, { cap, firstMessageWaitMs, firstMessagePollMs }) {
    return await page.runCompatibilityCapability('transcript', async () => {
      const readOwnedTarget = async () => {
        try {
          const target = parseChatGptEntryTarget(await page.getUrl());
          if (target?.kind !== 'canonical-conversation') return null;
          const providerConversationId = providerConversationIdFromOwnedLocation(
            locationFromConversationUrl(target.chatUrl)
          );
          return { conversationUrl: target.chatUrl, providerConversationId };
        } catch {
          return null;
        }
      };
      const before = await readOwnedTarget();
      let routeGuard = null;
      let routeGuardStable = true;
      if (before && typeof page.raw?.beginNavigationGuard === 'function') {
        const matchesOwnedTarget = (value) => {
          try {
            const target = parseChatGptEntryTarget(value);
            if (target?.kind !== 'canonical-conversation') return false;
            return providerConversationIdFromOwnedLocation(
              locationFromConversationUrl(target.chatUrl)
            ) === before.providerConversationId;
          } catch {
            return false;
          }
        };
        try {
          routeGuard = await page.raw.beginNavigationGuard(matchesOwnedTarget);
          if (!routeGuard || typeof routeGuard.isStable !== 'function') routeGuardStable = false;
        } catch {
          routeGuardStable = false;
        }
      }
      let captured;
      let after = null;
      try {
        captured = before
          ? (await captureConversationBundle(page, {
              maxCaptureBytes: cap,
              providerConversationId: before.providerConversationId,
              firstMessageWaitMs,
              firstMessagePollMs
            })).captureWindow
          : {
              status: 'partial',
              reason: 'compatibility_drift',
              rawTurns: [],
              evidence: {
                topBoundary: false,
                bottomBoundary: false,
                orderedWindowStitching: false,
                scrollPasses: 0,
                windowCount: 1,
                messageCount: 0,
                providerIdCount: 0,
                byteCount: 0
              }
            };
        after = await readOwnedTarget();
        if (routeGuard) {
          try {
            routeGuardStable = routeGuardStable && !!(await routeGuard.isStable());
          } catch {
            routeGuardStable = false;
          }
        }
      } finally {
        try {
          await routeGuard?.dispose?.();
        } catch {
          routeGuardStable = false;
        }
      }
      const routeStable = !!before && !!after && routeGuardStable &&
        before.providerConversationId === after.providerConversationId;
      const conversationUrl = routeStable ? after.conversationUrl : null;
      try {
        if (routeStable) providerConversationIdFromOwnedLocation(locationFromConversationUrl(conversationUrl));
      } catch {
        return parseConversationCapture({
          ...captured,
          status: 'partial',
          reason: 'compatibility_drift',
          conversationUrl: null,
          capturedAt: new Date().toISOString()
        });
      }
      const capturedAt = new Date().toISOString();
      const value = captured.status === 'complete' && !routeStable
        ? { ...captured, status: 'partial', reason: 'compatibility_drift', conversationUrl: null, capturedAt }
        : { ...captured, conversationUrl, capturedAt };
      return parseConversationCapture(value);
    }, {
      anchorId: 'assistant-message',
      postcondition: (value) => value?.status === 'complete' ||
        (value?.status === 'partial' && value.reason !== 'compatibility_drift'),
      mapResult: (value, resolution) => {
        if (resolution?.kind === 'resolution' && resolution.healthStatus !== 'fail') return value;
        return value?.status === 'partial' && value.reason === 'compatibility_drift'
          ? value
          : { ...value, status: 'partial', reason: 'compatibility_drift' };
      }
    });
}

export async function captureConversationBundle(page, {
    maxCaptureBytes,
    includeLegacyDiagnostic = false,
    providerConversationId = null,
    firstMessageWaitMs = 10_000,
    firstMessagePollMs = 500
}) {
    const messageSelector = page.transcriptDependencySelector(
      'transcript-message',
      '[data-message-author-role]'
    );
    const ownerSelector = page.transcriptDependencySelector(
      'transcript-message-id',
      '[data-message-id]'
    );
    const turnOrdinalSelector = page.transcriptDependencySelector(
      'transcript-turn-ordinal',
      '[data-testid^="conversation-turn-"]'
    );
    const stopSelector = page.selectors?.stopButton ||
      (page.uiContract?.kind === 'chatgpt' ? null : 'button[data-testid="stop-button"]');
    const generationIndicatorSelector = page.transcriptDependencySelector(
      'transcript-generation-indicator',
      '[role="status"], [aria-live]'
    );
    const artifactDownloadSelector = page.transcriptDependencySelector(
      'conversation-artifact-download-button',
      'button[aria-label="Download file"]'
    );
    const artifactNamedButtonSelector = page.transcriptDependencySelector(
      'conversation-artifact-named-button',
      'button[aria-label]'
    );
    const partialCaptureWindow = (reason = 'compatibility_drift') => ({
        status: 'partial',
        reason,
        rawTurns: [],
        evidence: {
          topBoundary: false,
          bottomBoundary: false,
          orderedWindowStitching: false,
          scrollPasses: 0,
          windowCount: 1,
          messageCount: 0,
          providerIdCount: 0,
          byteCount: 0
        }
    });
    if (
      !messageSelector ||
      !ownerSelector ||
      !turnOrdinalSelector ||
      !stopSelector ||
      !generationIndicatorSelector
    ) {
      return {
        captureWindow: partialCaptureWindow(),
        artifactInventory: emptyPartialConversationArtifactInventory()
      };
    }
    let captured;
    // Cold-start: a just-navigated conversation can still be hydrating when
    // the capture eval runs — its first read finds zero messages and the
    // bundle would report conversation_messages_not_found immediately (the
    // 2026-08-03 shape: messageCount 0 ~3s after tab creation, warm rerun
    // fine). On canonical conversations, wait (bounded) for a role-bearing
    // message node with text before capturing. Message nodes can mount before
    // their text: a read on 2026-12-13 found 6 message nodes while the page
    // held 117 characters of composer chrome, and failed as drift; the error
    // did not record which capture check reported it. So the wait holds while
    // every mounted message node is empty, read as the capture reads text.
    if (providerConversationId != null && messageSelector && firstMessageWaitMs > 0) {
      const firstMessageDeadline = Date.now() + firstMessageWaitMs;
      while (Date.now() < firstMessageDeadline) {
        const probe = await page.eval(`(() => {
          // first-message probe for the capture bundle
          const probeMessageSel = ${JSON.stringify(messageSelector)};
          const messageText = ${extractChatGptTranscriptMessageText.toString()};
          const nodes = Array.from(document.querySelectorAll(probeMessageSel));
          return {
            count: nodes.length,
            hasText: nodes.some((node) => messageText(node).trim().length > 0)
          };
        })()`).catch(() => null);
        const probeCount = Number(probe?.count);
        if (!Number.isFinite(probeCount) || (probeCount !== 0 && probe?.hasText !== false)) break;
        await sleep(firstMessagePollMs);
      }
    }
    try {
      captured = await page.evalCapture(`(async () => {
      const cap = ${maxCaptureBytes};
      const includeLegacyDiagnostic = ${includeLegacyDiagnostic === true ? 'true' : 'false'};
      const maxTurnTextChars = ${TRANSCRIPT_TURN_MAX_TEXT_CHARS};
      const maxProviderTurnOrdinal = 100_000;
      const maxProviderGapSpan = 64;
      const maxGapScanSteps = 4_096;
      const maxGapScanMs = 90_000;
      const messageSelector = ${JSON.stringify(messageSelector)};
      const ownerSelector = ${JSON.stringify(ownerSelector)};
      const turnOrdinalSelector = ${JSON.stringify(turnOrdinalSelector)};
      const stopSelector = ${JSON.stringify(stopSelector)};
      const generationIndicatorSelector = ${JSON.stringify(generationIndicatorSelector)};
      const artifactDownloadSelector = ${JSON.stringify(artifactDownloadSelector)};
      const artifactNamedButtonSelector = ${JSON.stringify(artifactNamedButtonSelector)};
      const artifactSelectorsAvailable = !!artifactDownloadSelector && !!artifactNamedButtonSelector;
      const transcriptTextForNode = ${extractChatGptTranscriptMessageText.toString()};
      const expandUserMessages = ${expandChatGptUserMessages.toString()};
      const messageRole = ${chatgptMessageRole.toString()};
      const messageId = ${chatgptMessageId.toString()};
      const cardName = ${chatgptFileCardName.toString()};
      // The search-unit markup has no turn-ordinal owners: messages carry ids
      // but no position, so windows stitch by overlapping ids alone.
      const searchUnitMarkup = document.querySelector?.('[data-chatgpt-search-unit-key]') != null &&
        document.querySelector?.(turnOrdinalSelector) == null;
      const utf8Bytes = (value) => {
        let bytes = 0;
        for (const symbol of String(value || '')) {
          const code = symbol.codePointAt(0);
          bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
        }
        return bytes;
      };
      const turnBytes = (turn) => utf8Bytes(turn.role) + utf8Bytes(turn.text) + utf8Bytes(turn.providerMessageId || '');
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const settle = async () => await wait(120);
      const settleProviderObservation = async () => {
        if (typeof requestAnimationFrame === 'function') {
          await new Promise((resolve) => requestAnimationFrame(() => resolve()));
          return;
        }
        await wait(16);
      };
      let mappedInputInvalid = false;
      const providerMessageIdForNode = (node) => {
        const providerMessageId = messageId(node, ownerSelector);
        if (typeof providerMessageId !== 'string' || !providerMessageId.length) return null;
        if (!/^[A-Za-z0-9](?:[A-Za-z0-9_.:-]{0,511})$/.test(providerMessageId)) {
          mappedInputInvalid = true;
          return null;
        }
        return providerMessageId;
      };
      const providerTurnIndexForNode = (node) => {
        const owner = node.closest(turnOrdinalSelector);
        const testId = owner?.getAttribute('data-testid') || '';
        if (!owner) return null;
        const matched = /^conversation-turn-(\\d+)$/.exec(testId);
        if (!matched) {
          mappedInputInvalid = true;
          return null;
        }
        const value = Number(matched[1]);
        if (!Number.isSafeInteger(value) || value < 1 || value > maxProviderTurnOrdinal) {
          mappedInputInvalid = true;
          return null;
        }
        return value;
      };
      const unresolvedMessageSignatures = new Map();
      const unresolvedProviderMessageAnchors = new Map();
      const unresolvedTurnOwnerShells = new Set();
      const turnOwnerShellCleanObservationCounts = new Map();
      const provenAbsentProviderOrdinals = new Set();
      const providerTurnIndexForOwner = (owner) => {
        const testId = String(owner?.getAttribute?.('data-testid') || '');
        const matched = /^conversation-turn-(\\d+)$/.exec(testId);
        if (!matched) {
          mappedInputInvalid = true;
          return null;
        }
        const value = Number(matched[1]);
        if (!Number.isSafeInteger(value) || value < 1 || value > maxProviderTurnOrdinal) {
          mappedInputInvalid = true;
          return null;
        }
        return value;
      };
      const historicalChromeObservationSignatures = new Map();
      const historicalChromeObservationCounts = new Map();
      const historicalProviderChromeSignature = (owner) => {
        try {
          if (
            typeof owner.getAttribute?.('data-message-id') === 'string' ||
            (owner.querySelectorAll?.('[data-message-id]')?.length || 0) > 0
          ) return null;
          const elements = [owner, ...Array.from(owner.querySelectorAll?.('*') || [])];
          if (elements.length > 64) return null;
          const mappedChrome = (element) => {
            try {
              return !!element?.matches?.(generationIndicatorSelector);
            } catch {
              return false;
            }
          };
          if (!elements.some(mappedChrome)) return null;
          const semanticContentSelector = [
            'p', 'pre', 'code', 'blockquote', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th',
            'ul', 'ol', 'li', 'a', 'canvas', 'audio', 'video', 'iframe', 'figure', 'figcaption'
          ].join(', ');
          if ((owner.querySelectorAll?.(semanticContentSelector)?.length || 0) > 0) {
            return null;
          }
          const text = String(owner.textContent || '');
          if (text.length > 256) return null;
          return 'map-owned-historical-chrome';
        } catch {
          return null;
        }
      };
      const providerNodeIsServed = (node) => {
        if (!node || node.isConnected === false || node.hidden === true) return false;
        if (node.getAttribute?.('aria-hidden') === 'true' || node.hasAttribute?.('inert')) return false;
        if (node.closest?.('[aria-hidden="true"], [inert]')) return false;
        try {
          if (
            typeof node.checkVisibility === 'function' &&
            node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) === false
          ) return false;
          const clientRectangles = node.getClientRects?.();
          if (
            clientRectangles &&
            typeof clientRectangles.length === 'number' &&
            clientRectangles.length === 0
          ) return false;
          const style = window.getComputedStyle?.(node);
          if (
            style?.display === 'none' ||
            style?.visibility === 'hidden' ||
            style?.visibility === 'collapse' ||
            style?.contentVisibility === 'hidden' ||
            Number.parseFloat(style?.opacity || '1') <= 0
          ) return false;
        } catch {
          return false;
        }
        return true;
      };
      const turnOwnerIsServed = (owner) => providerNodeIsServed(owner);
      const observeTurnOwnerShells = () => {
        const owners = Array.from(document.querySelectorAll(turnOrdinalSelector));
        if (owners.length > maxProviderTurnOrdinal) mappedInputInvalid = true;
        const groups = new Map();
        for (const owner of owners.slice(0, maxProviderTurnOrdinal)) {
          if (!turnOwnerIsServed(owner)) continue;
          const ordinal = providerTurnIndexForOwner(owner);
          if (!Number.isSafeInteger(ordinal)) continue;
          const group = groups.get(ordinal) || [];
          group.push(owner);
          groups.set(ordinal, group);
        }
        for (const ordinal of unresolvedTurnOwnerShells) {
          if (!groups.has(ordinal)) {
            turnOwnerShellCleanObservationCounts.set(ordinal, 0);
            historicalChromeObservationSignatures.delete(ordinal);
            historicalChromeObservationCounts.delete(ordinal);
          }
        }
        for (const [ordinal, group] of groups) {
          const ownerRecords = group.map((owner) => ({
            owner,
            mappedCount: (owner.matches?.(messageSelector) ? 1 : 0) +
              (owner.querySelectorAll?.(messageSelector)?.length || 0)
          }));
          const emptyOwners = ownerRecords.filter(({ mappedCount }) => mappedCount === 0);
          const hasEmptyOwner = emptyOwners.length > 0;
          if (hasEmptyOwner) {
            const historicalChromeSignatures = emptyOwners
              .map(({ owner }) => historicalProviderChromeSignature(owner));
            const historicalChromeSignature = historicalChromeSignatures.every(Boolean)
              ? 'eligible'
              : null;
            if (historicalChromeSignature !== null) {
              const priorSignature = historicalChromeObservationSignatures.get(ordinal);
              const observationCount = priorSignature === historicalChromeSignature
                ? Math.min(1_000, (historicalChromeObservationCounts.get(ordinal) || 0) + 1)
                : 1;
              historicalChromeObservationSignatures.set(ordinal, historicalChromeSignature);
              historicalChromeObservationCounts.set(ordinal, observationCount);
              if (observationCount >= 4) {
                unresolvedTurnOwnerShells.delete(ordinal);
                turnOwnerShellCleanObservationCounts.delete(ordinal);
                continue;
              }
            } else {
              historicalChromeObservationSignatures.delete(ordinal);
              historicalChromeObservationCounts.delete(ordinal);
            }
            unresolvedTurnOwnerShells.add(ordinal);
            turnOwnerShellCleanObservationCounts.set(ordinal, 0);
            continue;
          }
          historicalChromeObservationSignatures.delete(ordinal);
          historicalChromeObservationCounts.delete(ordinal);
          if (!unresolvedTurnOwnerShells.has(ordinal)) continue;
          const cleanCount = Math.min(
            1_000,
            (turnOwnerShellCleanObservationCounts.get(ordinal) || 0) + 1
          );
          turnOwnerShellCleanObservationCounts.set(ordinal, cleanCount);
          if (cleanCount >= 4) {
            unresolvedTurnOwnerShells.delete(ordinal);
            turnOwnerShellCleanObservationCounts.delete(ordinal);
          }
        }
      };
      const unresolvedMessageRecord = (message) => ({
        providerMessageId: message.providerMessageId,
        providerTurnIndex: message.providerTurnIndex,
        providerTurnPartIndex: message.providerTurnPartIndex,
        role: message.role
      });
      const unresolvedMessageAnchor = (message) => Number.isSafeInteger(message.providerTurnIndex) &&
          Number.isSafeInteger(message.providerTurnPartIndex)
        ? 'position:' + message.providerTurnIndex + ':' + message.providerTurnPartIndex
        : message.providerMessageId
          ? 'id:' + message.providerMessageId
          : 'unpositioned';
      const conversationArtifacts = new Map();
      let artifactInputInvalid = !artifactSelectorsAvailable;
      const artifactNodeIsServed = (node) => {
        if (!node || node.isConnected === false || node.hidden === true) return false;
        if (node.getAttribute?.('aria-hidden') === 'true' || node.hasAttribute?.('inert')) return false;
        if (node.closest?.('[aria-hidden="true"], [inert]')) return false;
        try {
          const style = window.getComputedStyle?.(node);
          if (
            style?.display === 'none' ||
            style?.visibility === 'hidden' ||
            style?.visibility === 'collapse' ||
            style?.contentVisibility === 'hidden'
          ) return false;
        } catch {
          return false;
        }
        return true;
      };
      const observeConversationArtifacts = ({
        scopeNode,
        role,
        providerMessageId,
        providerTurnIndex
      }) => {
        if (!artifactSelectorsAvailable) return;
        if (String(role || '').trim().toLowerCase() !== 'assistant') return;
        let downloadButtons;
        try {
          downloadButtons = Array.from(scopeNode.querySelectorAll?.(artifactDownloadSelector) || []);
        } catch {
          artifactInputInvalid = true;
          return;
        }
        for (let occurrenceWithinMessage = 0; occurrenceWithinMessage < downloadButtons.length; occurrenceWithinMessage += 1) {
          const downloadButton = downloadButtons[occurrenceWithinMessage];
          if (!artifactNodeIsServed(downloadButton)) {
            artifactInputInvalid = true;
            continue;
          }
          // On the search-unit markup a message has no position while it is
          // read; the card takes the message's place in the finished
          // transcript once the capture ends.
          if (!providerMessageId || (!searchUnitMarkup && !Number.isSafeInteger(providerTurnIndex))) {
            artifactInputInvalid = true;
            continue;
          }
          let container = downloadButton.parentElement;
          let name = null;
          let depth = 0;
          while (container && container !== scopeNode && depth < 8) {
            let candidates = [];
            try {
              candidates = Array.from(container.querySelectorAll?.(artifactNamedButtonSelector) || [])
                .filter((candidate) => candidate !== downloadButton && artifactNodeIsServed(candidate))
                .filter((candidate) => String(candidate.getAttribute?.('aria-label') || '').trim() !== 'Download file');
            } catch {
              artifactInputInvalid = true;
              break;
            }
            if (candidates.length === 1) {
              name = cardName(candidates[0].getAttribute?.('aria-label'), container);
              break;
            }
            if (candidates.length > 1) {
              artifactInputInvalid = true;
              break;
            }
            container = container.parentElement;
            depth += 1;
          }
          if (!name || name.length > 1_024 || name.includes('\u0000')) {
            artifactInputInvalid = true;
            continue;
          }
          const identity = providerMessageId + ':' + occurrenceWithinMessage;
          const observation = {
            providerMessageId,
            providerTurnIndex,
            occurrenceWithinMessage,
            name,
            kind: 'file'
          };
          const prior = conversationArtifacts.get(identity);
          if (prior && JSON.stringify(prior) !== JSON.stringify(observation)) {
            artifactInputInvalid = true;
            continue;
          }
          conversationArtifacts.set(identity, observation);
        }
      };
      const readMessages = async () => {
        observeTurnOwnerShells();
        const records = Array.from(document.querySelectorAll(messageSelector))
          .map((node) => {
            const turnOwner = node.closest(turnOrdinalSelector);
            if (!providerNodeIsServed(node) || (turnOwner && !turnOwnerIsServed(turnOwner))) {
              mappedInputInvalid = true;
              return null;
            }
            const roleValue = messageRole(node);
            const role = typeof roleValue === 'string' && roleValue.length ? roleValue : 'unknown';
            const text = transcriptTextForNode(node);
            const normalizedRole = role.trim().toLowerCase();
            const roleInvalid = role.length < 1 || role.length > 64 ||
              /[\\u0000-\\u001f\\u007f]/.test(role) || !normalizedRole ||
              normalizedRole.length > 64 || /[\\u0000-\\u001f\\u007f]/.test(normalizedRole);
            const textInvalid = typeof text !== 'string' || text.length > maxTurnTextChars || text.includes('\\u0000');
            if (roleInvalid || textInvalid) mappedInputInvalid = true;
            const providerTurnIndex = providerTurnIndexForNode(node);
            const providerMessageId = providerMessageIdForNode(node);
            return {
              node,
              providerTurnIndex,
              providerMessageId,
              role,
              text: textInvalid ? '' : text,
              turnOwner
            };
          })
          .filter(Boolean);
        // Retain every observed part before expansion can change the layout
        // and unmount another message, including a part whose text is absent.
        const users = records.filter((message) => message.role === 'user');
        const expansion = await expandUserMessages(users.map((message) => message.node));
        if (!expansion.ok) mappedInputInvalid = true;
        if (expansion.ok && expansion.expanded) {
          for (const message of users) {
            const text = transcriptTextForNode(message.node);
            const invalid = typeof text !== 'string' || text.length > maxTurnTextChars || text.includes('\\u0000');
            if (invalid) mappedInputInvalid = true;
            message.text = invalid ? '' : text;
          }
        }
        const assistantRecordsByOwner = new Map();
        for (const message of records) {
          if (String(message.role || '').trim().toLowerCase() !== 'assistant') continue;
          const scopeNode = message.turnOwner || message.node;
          const grouped = assistantRecordsByOwner.get(scopeNode) || [];
          grouped.push(message);
          assistantRecordsByOwner.set(scopeNode, grouped);
        }
        for (const [scopeNode, assistantRecords] of artifactSelectorsAvailable ? assistantRecordsByOwner : []) {
          let scopedDownloads = [];
          try {
            scopedDownloads = Array.from(scopeNode.querySelectorAll?.(artifactDownloadSelector) || []);
          } catch {
            artifactInputInvalid = true;
            continue;
          }
          if (!scopedDownloads.length) continue;
          if (assistantRecords.length !== 1) {
            artifactInputInvalid = true;
            continue;
          }
          const [message] = assistantRecords;
          observeConversationArtifacts({
            scopeNode,
            role: message.role,
            providerMessageId: message.providerMessageId,
            providerTurnIndex: message.providerTurnIndex
          });
        }
        const partCounts = new Map();
        const positioned = records
          .map((message) => {
            const providerTurnPartIndex = message.turnOwner
              ? partCounts.get(message.turnOwner) || 0
              : null;
            if (message.turnOwner) {
              partCounts.set(message.turnOwner, providerTurnPartIndex + 1);
            }
            if (providerTurnPartIndex !== null && providerTurnPartIndex >= maxProviderTurnOrdinal) {
              mappedInputInvalid = true;
            }
            return {
              providerTurnIndex: message.providerTurnIndex,
              providerTurnPartIndex,
              providerMessageId: message.providerMessageId,
              role: message.role,
              text: message.text
            };
          });
        const providerMessageIdCounts = new Map();
        const messageAnchorCounts = new Map();
        for (const message of positioned) {
          if (message.providerMessageId) {
            providerMessageIdCounts.set(
              message.providerMessageId,
              (providerMessageIdCounts.get(message.providerMessageId) || 0) + 1
            );
          }
          const anchor = unresolvedMessageAnchor(message);
          messageAnchorCounts.set(anchor, (messageAnchorCounts.get(anchor) || 0) + 1);
        }
        for (const message of positioned) {
          const anchor = unresolvedMessageAnchor(message);
          const signature = JSON.stringify(unresolvedMessageRecord(message));
          const unique = messageAnchorCounts.get(anchor) === 1 && (
            !message.providerMessageId || providerMessageIdCounts.get(message.providerMessageId) === 1
          );
          const empty = typeof message.text !== 'string' || !message.text.trim().length;
          if (anchor === 'unpositioned') {
            if (empty) unresolvedMessageSignatures.set(anchor, signature);
            continue;
          }
          if (!unique) continue;
          const priorAnchor = message.providerMessageId
            ? unresolvedProviderMessageAnchors.get(message.providerMessageId)
            : null;
          if (priorAnchor && priorAnchor !== anchor) mappedInputInvalid = true;
          const priorSignature = unresolvedMessageSignatures.get(anchor);
          if (priorSignature && priorSignature !== signature) mappedInputInvalid = true;
          if (empty) {
            if (!priorSignature) unresolvedMessageSignatures.set(anchor, signature);
            if (message.providerMessageId && !priorAnchor) {
              unresolvedProviderMessageAnchors.set(message.providerMessageId, anchor);
            }
          }
        }
        // Keep empty records inside the capture walk so their provider identity,
        // position, and ordering remain evidence-bearing. They are filtered only
        // from the published raw turns after the capture is proven partial.
        return positioned;
      };
      const messageNodes = () => Array.from(document.querySelectorAll(messageSelector));
      const messageNodeForProviderId = (providerMessageId) => messageNodes()
        .find((node) => providerMessageIdForNode(node) === providerMessageId) || null;
      const token = (turn) => turn.providerMessageId
        ? 'id:' + turn.providerMessageId
        : Number.isSafeInteger(turn.providerTurnIndex) && Number.isSafeInteger(turn.providerTurnPartIndex)
          ? 'turn:' + turn.providerTurnIndex + ':' + turn.providerTurnPartIndex
          : 'fallback:' + turn.role + '\\u0000' + turn.text;
      const hasProviderPosition = (turn) => Number.isSafeInteger(turn.providerTurnIndex) &&
        Number.isSafeInteger(turn.providerTurnPartIndex);
      const providerPositionKey = (turn) => hasProviderPosition(turn)
        ? turn.providerTurnIndex + ':' + turn.providerTurnPartIndex
        : null;
      const compareProviderPosition = (left, right) =>
        left.providerTurnIndex - right.providerTurnIndex ||
        left.providerTurnPartIndex - right.providerTurnPartIndex;
      const followsProviderPosition = (previous, turn) => {
        if (turn.providerTurnIndex === previous.providerTurnIndex) {
          return turn.providerTurnPartIndex === previous.providerTurnPartIndex + 1;
        }
        if (turn.providerTurnIndex <= previous.providerTurnIndex || turn.providerTurnPartIndex !== 0) {
          return false;
        }
        if (turn.providerTurnIndex - previous.providerTurnIndex - 1 > maxProviderGapSpan) return false;
        for (let ordinal = previous.providerTurnIndex + 1; ordinal < turn.providerTurnIndex; ordinal += 1) {
          if (!provenAbsentProviderOrdinals.has(ordinal)) return false;
        }
        return true;
      };
      const startsAtProvenProviderBoundary = (turn) => {
        if (!turn || !hasProviderPosition(turn) || turn.providerTurnPartIndex !== 0) return false;
        const leadingGapSpan = turn.providerTurnIndex - 1;
        if (leadingGapSpan > maxProviderGapSpan) return false;
        for (let ordinal = 1; ordinal < turn.providerTurnIndex; ordinal += 1) {
          if (!provenAbsentProviderOrdinals.has(ordinal)) return false;
        }
        return true;
      };
      const contiguousProviderPositionKeys = (turns) => {
        const ordered = turns.filter(hasProviderPosition).sort(compareProviderPosition);
        const keys = new Set();
        if (!startsAtProvenProviderBoundary(ordered[0])) return keys;
        keys.add(providerPositionKey(ordered[0]));
        for (let index = 1; index < ordered.length; index += 1) {
          if (!followsProviderPosition(ordered[index - 1], ordered[index])) break;
          keys.add(providerPositionKey(ordered[index]));
        }
        return keys;
      };
      const orderedCaptureStructure = () => {
        if (!transcript.every(hasProviderPosition)) return null;
        const turns = [...transcript];
        const positions = new Set(turns.map(providerPositionKey));
        for (const signature of unresolvedMessageSignatures.values()) {
          let unresolved;
          try {
            unresolved = JSON.parse(signature);
          } catch {
            return null;
          }
          if (!hasProviderPosition(unresolved)) return null;
          const { providerTurnIndex, providerTurnPartIndex } = unresolved;
          const positionKey = providerTurnIndex + ':' + providerTurnPartIndex;
          if (positions.has(positionKey)) continue;
          positions.add(positionKey);
          turns.push({ providerTurnIndex, providerTurnPartIndex });
        }
        return turns.sort(compareProviderPosition);
      };
      const sameTurn = (left, right) => {
        if (token(left) !== token(right)) return false;
        return left.providerTurnIndex === right.providerTurnIndex &&
          left.providerTurnPartIndex === right.providerTurnPartIndex &&
          left.providerMessageId === right.providerMessageId &&
          left.role === right.role && left.text === right.text;
      };
      const isExactUnavailableTextHydration = (turn) => {
        // Search units have no ordinal. The same id and role that let the
        // merged text replace the empty turn must also clear its missing text.
        if (
          (!searchUnitMarkup && !hasProviderPosition(turn)) ||
          !turn.providerMessageId ||
          typeof turn.text !== 'string' ||
          !turn.text.trim().length
        ) return false;
        const anchor = unresolvedMessageAnchor(turn);
        return unresolvedMessageSignatures.get(anchor) === JSON.stringify(unresolvedMessageRecord(turn)) &&
          unresolvedProviderMessageAnchors.get(turn.providerMessageId) === anchor;
      };
      const acceptUnavailableTextHydrations = (window) => {
        for (const turn of window) {
          if (!isExactUnavailableTextHydration(turn)) continue;
          if (!transcript.some((candidate) => sameTurn(candidate, turn))) continue;
          const anchor = unresolvedMessageAnchor(turn);
          unresolvedMessageSignatures.delete(anchor);
          unresolvedProviderMessageAnchors.delete(turn.providerMessageId);
        }
      };
      const sameSlice = (left, leftStart, right, rightStart, length) => {
        for (let index = 0; index < length; index += 1) {
          if (!sameTurn(left[leftStart + index], right[rightStart + index])) return false;
        }
        return true;
      };
      const fallbackIsAmbiguous = (turns) => {
        const seen = new Set();
        for (const turn of turns) {
          if (turn.providerMessageId) continue;
          const key = token(turn);
          if (seen.has(key)) return true;
          seen.add(key);
        }
        return false;
      };
      const visible = (node) => {
        if (!node) return false;
        const rectangle = node.getBoundingClientRect?.();
        const style = window.getComputedStyle?.(node);
        if (style?.visibility === 'hidden' || style?.display === 'none') return false;
        if (
          rectangle && Number.isFinite(rectangle.width) && Number.isFinite(rectangle.height) &&
          (rectangle.width <= 0 || rectangle.height <= 0)
        ) return false;
        return true;
      };
      const generationIsActive = () => {
        if (Array.from(document.querySelectorAll(stopSelector)).some(visible)) return true;
        const messages = messageNodes();
        return Array.from(document.querySelectorAll(generationIndicatorSelector)).some((node) => {
          if (!visible(node)) return false;
          if (messages.some((message) => message === node || message.contains?.(node))) return false;
          const text = String(node.textContent || node.getAttribute?.('aria-label') || '').trim();
          return /\\b(?:thinking|reasoning|working|searching|browsing|generating|analyzing)\\b/i.test(text);
        });
      };
      const generationActiveBefore = generationIsActive();

      let transcript = [];
      let byteCount = 0;
      let windowCount = 0;
      let reason = null;
      let legacyDiagnosticReason = null;
      const providerPositionStabilityObservations = 4;
      const providerPositionObservationCounts = new Map();
      const unsettledProviderPositions = new Set();
      const providerOwnerObservationSignatures = new Map();
      const providerOwnerObservationCounts = new Map();
      const unsettledProviderOwners = new Set();
      const hasUnresolvedStructuralState = () => mappedInputInvalid ||
        unresolvedTurnOwnerShells.size > 0 ||
        unsettledProviderPositions.size > 0 ||
        unsettledProviderOwners.size > 0;
      const providerOwnerGroups = (window) => {
        const groups = new Map();
        for (const turn of window) {
          if (!hasProviderPosition(turn)) continue;
          const key = String(turn.providerTurnIndex);
          const group = groups.get(key) || [];
          group.push(turn);
          groups.set(key, group);
        }
        return groups;
      };
      const providerOwnerSignature = (group) => JSON.stringify(group.map((turn) => ({
        part: turn.providerTurnPartIndex,
        identity: turn.providerMessageId
          ? { kind: 'provider', id: turn.providerMessageId }
          : { kind: 'fallback', role: turn.role, text: turn.text }
      })));
      const observeProviderOwners = (window, { reconcile = false } = {}) => {
        for (const [ownerKey, group] of providerOwnerGroups(window)) {
          const signature = providerOwnerSignature(group);
          const priorSignature = providerOwnerObservationSignatures.get(ownerKey);
          if (priorSignature === undefined) {
            providerOwnerObservationSignatures.set(ownerKey, signature);
            providerOwnerObservationCounts.set(ownerKey, 1);
            unsettledProviderOwners.add(ownerKey);
            continue;
          }
          if (priorSignature === signature) {
            const count = Math.min(1_000, (providerOwnerObservationCounts.get(ownerKey) || 0) + 1);
            providerOwnerObservationCounts.set(ownerKey, count);
            if (count >= providerPositionStabilityObservations) unsettledProviderOwners.delete(ownerKey);
            else unsettledProviderOwners.add(ownerKey);
            continue;
          }
          if (!reconcile || (providerOwnerObservationCounts.get(ownerKey) || 0) >= providerPositionStabilityObservations) {
            reason = 'compatibility_drift';
            return { ok: false, failure: 'provider-owner-composition-changed' };
          }
          const ownerOrdinal = Number(ownerKey);
          const existing = transcript.filter((turn) => turn.providerTurnIndex === ownerOrdinal);
          if (
            existing.some((turn) => !turn.providerMessageId) ||
            group.some((turn) => !turn.providerMessageId)
          ) {
            reason = 'compatibility_drift';
            return { ok: false, failure: 'provider-owner-idless-composition-changed' };
          }
          const existingIds = existing.map((turn) => turn.providerMessageId);
          const nextIds = group.map((turn) => turn.providerMessageId);
          let existingCursor = 0;
          for (const providerMessageId of nextIds) {
            if (providerMessageId === existingIds[existingCursor]) existingCursor += 1;
          }
          if (existingCursor !== existingIds.length || new Set(nextIds).size !== nextIds.length) {
            reason = 'compatibility_drift';
            return { ok: false, failure: 'provider-owner-sequence-changed' };
          }
          const otherProviderIds = new Set(transcript
            .filter((turn) => turn.providerTurnIndex !== ownerOrdinal && turn.providerMessageId)
            .map((turn) => turn.providerMessageId));
          if (nextIds.some((providerMessageId) => otherProviderIds.has(providerMessageId))) {
            reason = 'compatibility_drift';
            return { ok: false, failure: 'duplicate-provider-id' };
          }
          const existingBytes = existing.reduce((total, turn) => total + turnBytes(turn), 0);
          const replacementBytes = group.reduce((total, turn) => total + turnBytes(turn), 0);
          const nextByteCount = byteCount - existingBytes + replacementBytes;
          if (nextByteCount > cap) {
            reason = 'max_capture_bytes';
            return { ok: false, failure: 'capture-limit' };
          }
          for (const turn of existing) {
            const positionKey = providerPositionKey(turn);
            providerPositionObservationCounts.delete(positionKey);
            unsettledProviderPositions.delete(positionKey);
          }
          transcript = [
            ...transcript.filter((turn) => turn.providerTurnIndex !== ownerOrdinal),
            ...group
          ].sort(compareProviderPosition);
          byteCount = nextByteCount;
          for (const turn of group) {
            const positionKey = providerPositionKey(turn);
            providerPositionObservationCounts.set(positionKey, 1);
            unsettledProviderPositions.add(positionKey);
          }
          providerOwnerObservationSignatures.set(ownerKey, signature);
          providerOwnerObservationCounts.set(ownerKey, 1);
          unsettledProviderOwners.add(ownerKey);
        }
        return { ok: true };
      };
      const adopt = (window) => {
        windowCount += 1;
        if (mappedInputInvalid) {
          reason = 'compatibility_drift';
          return false;
        }
        if (!window.length) return true;
        const providerIds = new Set();
        const hasProviderPositions = window.every(hasProviderPosition);
        const hasAnyProviderPosition = window.some((turn) =>
          Number.isSafeInteger(turn.providerTurnIndex) || Number.isSafeInteger(turn.providerTurnPartIndex)
        );
        if (hasAnyProviderPosition && !hasProviderPositions) {
          reason = 'compatibility_drift';
          return false;
        }
        for (let index = 0; index < window.length; index += 1) {
          const turn = window[index];
          if (turn.providerMessageId && providerIds.has(turn.providerMessageId)) {
            reason = 'compatibility_drift';
            return false;
          }
          if (turn.providerMessageId) providerIds.add(turn.providerMessageId);
          if (
            hasProviderPositions && index > 0 &&
            compareProviderPosition(turn, window[index - 1]) <= 0
          ) {
            reason = 'compatibility_drift';
            return false;
          }
        }
        const ownerObservation = observeProviderOwners(window);
        if (!ownerObservation.ok) return false;
        const nextBytes = window.reduce((total, turn) => total + turnBytes(turn), 0);
        if (nextBytes > cap) {
          reason = 'max_capture_bytes';
          return false;
        }
        transcript = [...window];
        byteCount = nextBytes;
        for (const turn of window) {
          const positionKey = providerPositionKey(turn);
          if (positionKey) {
            providerPositionObservationCounts.set(positionKey, 1);
            unsettledProviderPositions.add(positionKey);
          }
        }
        acceptUnavailableTextHydrations(window);
        return true;
      };
      const mergeWindow = (window, direction, { allowTextRefresh = false } = {}) => {
        windowCount += 1;
        if (mappedInputInvalid) {
          reason = 'compatibility_drift';
          return { ok: false, added: 0, failure: 'invalid-mapped-input' };
        }
        if (!window.length) return { ok: true, added: 0 };
        if (!transcript.length) {
          windowCount -= 1;
          return { ok: adopt(window), added: transcript.length };
        }
        const windowHasProviderPositions = window.every(hasProviderPosition);
        const windowHasAnyProviderPosition = window.some((turn) =>
          Number.isSafeInteger(turn.providerTurnIndex) || Number.isSafeInteger(turn.providerTurnPartIndex)
        );
        if (windowHasProviderPositions) {
          const seenWindowPositions = new Set();
          for (let index = 0; index < window.length; index += 1) {
            const positionKey = providerPositionKey(window[index]);
            if (
              seenWindowPositions.has(positionKey) ||
              (index > 0 && compareProviderPosition(window[index], window[index - 1]) <= 0)
            ) {
              reason = 'compatibility_drift';
              return { ok: false, added: 0, failure: 'provider-order-changed' };
            }
            seenWindowPositions.add(positionKey);
          }
          const ownerObservation = observeProviderOwners(window, { reconcile: true });
          if (!ownerObservation.ok) return { ok: false, added: 0, failure: ownerObservation.failure };
        }
        const lockedProviderPositions = contiguousProviderPositionKeys(transcript);
        const providerTurns = new Map();
        const providerIndices = new Map();
        const providerPositionTurns = new Map();
        for (let index = 0; index < transcript.length; index += 1) {
          const turn = transcript[index];
          if (hasProviderPosition(turn)) {
            const positionKey = providerPositionKey(turn);
            if (providerPositionTurns.has(positionKey)) {
              reason = 'compatibility_drift';
              return { ok: false, added: 0, failure: 'duplicate-provider-position' };
            }
            providerPositionTurns.set(positionKey, turn);
          }
          if (!turn.providerMessageId) continue;
          if (providerTurns.has(turn.providerMessageId)) {
            reason = 'compatibility_drift';
            return { ok: false, added: 0, failure: 'duplicate-provider-id' };
          }
          providerTurns.set(turn.providerMessageId, turn);
          providerIndices.set(turn.providerMessageId, index);
        }
        const windowProviderIds = new Set();
        const windowProviderPositions = new Map();
        let refreshed = 0;
        for (const turn of window) {
          if (hasProviderPosition(turn)) {
            const positionKey = providerPositionKey(turn);
            if (windowProviderPositions.has(positionKey)) {
              reason = 'compatibility_drift';
              return { ok: false, added: 0, failure: 'duplicate-provider-position' };
            }
            windowProviderPositions.set(positionKey, turn);
            const priorPosition = providerPositionTurns.get(positionKey);
            if (priorPosition && !sameTurn(priorPosition, turn)) {
              const exactUnavailableTextHydration =
                !String(priorPosition.text || '').trim().length &&
                isExactUnavailableTextHydration(turn);
              const textRefresh = (
                exactUnavailableTextHydration ||
                allowTextRefresh ||
                !lockedProviderPositions.has(positionKey) ||
                (providerPositionObservationCounts.get(positionKey) || 0) < providerPositionStabilityObservations
              ) &&
                priorPosition.providerMessageId === turn.providerMessageId &&
                priorPosition.role === turn.role &&
                priorPosition.text !== turn.text;
              if (textRefresh) {
                const nextByteCount = byteCount - turnBytes(priorPosition) + turnBytes(turn);
                if (nextByteCount > cap) {
                  reason = 'max_capture_bytes';
                  return { ok: false, added: 0, refreshed, failure: 'capture-limit' };
                }
                transcript = transcript.map((candidate) =>
                  providerPositionKey(candidate) === positionKey ? turn : candidate
                );
                byteCount = nextByteCount;
                providerPositionTurns.set(positionKey, turn);
                if (turn.providerMessageId) providerTurns.set(turn.providerMessageId, turn);
                providerPositionObservationCounts.set(positionKey, 1);
                unsettledProviderPositions.add(positionKey);
                refreshed += 1;
                continue;
              }
              reason = 'compatibility_drift';
              const changedField = priorPosition.providerMessageId !== turn.providerMessageId
                ? 'id'
                : priorPosition.role !== turn.role
                  ? 'role'
                  : 'text';
              return {
                ok: false,
                added: 0,
                failure: 'provider-position-' + changedField + '-changed'
              };
            }
            if (priorPosition) {
              const observationCount = Math.min(
                1_000,
                (providerPositionObservationCounts.get(positionKey) || 0) + 1
              );
              providerPositionObservationCounts.set(positionKey, observationCount);
              if (observationCount >= providerPositionStabilityObservations) {
                unsettledProviderPositions.delete(positionKey);
              } else {
                unsettledProviderPositions.add(positionKey);
              }
            }
          }
          if (turn.providerMessageId && windowProviderIds.has(turn.providerMessageId)) {
            reason = 'compatibility_drift';
            return { ok: false, added: 0, failure: 'duplicate-provider-id' };
          }
          if (turn.providerMessageId) windowProviderIds.add(turn.providerMessageId);
          const prior = turn.providerMessageId ? providerTurns.get(turn.providerMessageId) : null;
          if (prior && !sameTurn(prior, turn)) {
            // Rich content (link cards, images, tables) in a search-unit
            // message keeps filling in after the message is first served, so
            // its text can grow under the same id. The later reading replaces
            // the earlier one; confirmStableWindow keeps reading until a
            // window produces no refresh, so the kept text is a settled one.
            if (
              searchUnitMarkup &&
              !hasProviderPosition(prior) && !hasProviderPosition(turn) &&
              prior.role === turn.role
            ) {
              const nextByteCount = byteCount - turnBytes(prior) + turnBytes(turn);
              if (nextByteCount > cap) {
                reason = 'max_capture_bytes';
                return { ok: false, added: 0, refreshed, failure: 'capture-limit' };
              }
              transcript = transcript.map((candidate) => candidate === prior ? turn : candidate);
              providerTurns.set(turn.providerMessageId, turn);
              byteCount = nextByteCount;
              refreshed += 1;
              continue;
            }
            reason = 'compatibility_drift';
            return { ok: false, added: 0, failure: 'compatibility-drift' };
          }
        }
        if (windowHasProviderPositions) {
          if (!transcript.every(hasProviderPosition)) {
            reason = 'compatibility_drift';
            return { ok: false, added: 0, failure: 'provider-position-coverage-changed' };
          }
          for (let index = 1; index < window.length; index += 1) {
            if (compareProviderPosition(window[index], window[index - 1]) <= 0) {
              reason = 'compatibility_drift';
              return { ok: false, added: 0, failure: 'provider-order-changed' };
            }
          }
          const additions = window.filter((turn) => !providerPositionTurns.has(providerPositionKey(turn)));
          const addedBytes = additions.reduce((total, turn) => total + turnBytes(turn), 0);
          if (byteCount + addedBytes > cap) {
            reason = 'max_capture_bytes';
            return { ok: false, added: 0, failure: 'capture-limit' };
          }
          transcript = [...transcript, ...additions]
            .sort(compareProviderPosition);
          for (const turn of additions) {
            const positionKey = providerPositionKey(turn);
            providerPositionObservationCounts.set(positionKey, 1);
            unsettledProviderPositions.add(positionKey);
          }
          byteCount += addedBytes;
          return { ok: true, added: additions.length, refreshed };
        }
        if (windowHasAnyProviderPosition) {
          reason = 'compatibility_drift';
          return { ok: false, added: 0, failure: 'provider-position-coverage-changed' };
        }
        if (window.every((turn) => turn.providerMessageId)) {
          const known = [];
          const novel = [];
          for (let windowIndex = 0; windowIndex < window.length; windowIndex += 1) {
            const providerMessageId = window[windowIndex].providerMessageId;
            if (providerIndices.has(providerMessageId)) {
              known.push({ windowIndex, transcriptIndex: providerIndices.get(providerMessageId) });
            } else {
              novel.push(windowIndex);
            }
          }
          if (known.length > 0) {
            for (let index = 1; index < known.length; index += 1) {
              if (known[index].transcriptIndex <= known[index - 1].transcriptIndex) {
                reason = 'compatibility_drift';
                return { ok: false, added: 0, failure: 'provider-order-changed' };
              }
            }
            if (!novel.length) return { ok: true, added: 0, refreshed };
            const firstKnown = known[0];
            const lastKnown = known[known.length - 1];
            const additions = direction === 'prepend' && firstKnown.transcriptIndex === 0 &&
                novel.every((windowIndex) => windowIndex < firstKnown.windowIndex)
              ? window.slice(0, firstKnown.windowIndex)
              : direction === 'append' && lastKnown.transcriptIndex === transcript.length - 1 &&
                  novel.every((windowIndex) => windowIndex > lastKnown.windowIndex)
                ? window.slice(lastKnown.windowIndex + 1)
                : null;
            if (additions) {
              const addedBytes = additions.reduce((total, turn) => total + turnBytes(turn), 0);
              if (byteCount + addedBytes > cap) {
                reason = 'max_capture_bytes';
                return { ok: false, added: 0, failure: 'capture-limit' };
              }
              transcript = direction === 'prepend'
                ? [...additions, ...transcript]
                : [...transcript, ...additions];
              byteCount += addedBytes;
              return { ok: true, added: additions.length, refreshed };
            }
          }
        }
        if (window.length <= transcript.length) {
          for (let start = 0; start <= transcript.length - window.length; start += 1) {
            if (sameSlice(transcript, start, window, 0, window.length)) {
              return { ok: true, added: 0, refreshed };
            }
          }
        }
        const limit = Math.min(window.length, transcript.length);
        const candidates = [];
        for (let overlap = 1; overlap <= limit; overlap += 1) {
          const matches = direction === 'prepend'
            ? sameSlice(window, window.length - overlap, transcript, 0, overlap)
            : sameSlice(transcript, transcript.length - overlap, window, 0, overlap);
          if (matches) candidates.push(overlap);
        }
        if (!candidates.length) {
          return { ok: false, added: 0, failure: 'no-overlap' };
        }
        const overlap = candidates[candidates.length - 1];
        const additions = direction === 'prepend'
          ? window.slice(0, window.length - overlap)
          : window.slice(overlap);
        if (additions.length > 0 && candidates.length > 1 && fallbackIsAmbiguous([...transcript, ...window])) {
          reason = 'ambiguous_message_overlap';
          return { ok: false, added: 0, failure: 'ambiguous-fallback' };
        }
        const addedBytes = additions.reduce((total, turn) => total + turnBytes(turn), 0);
        if (byteCount + addedBytes > cap) {
          reason = 'max_capture_bytes';
          return { ok: false, added: 0, failure: 'capture-limit' };
        }
        transcript = direction === 'prepend'
          ? [...additions, ...transcript]
          : [...transcript, ...additions];
        byteCount += addedBytes;
        return { ok: true, added: additions.length, refreshed };
      };

      const merge = (window, direction, options = {}) => {
        const result = mergeWindow(window, direction, options);
        if (result.ok) acceptUnavailableTextHydrations(window);
        return { ...result, observedWindow: window };
      };
      const visibleWindowHasUnsettledProviderState = (window) => window.some((turn) => {
        const positionKey = providerPositionKey(turn);
        const ownerKey = Number.isSafeInteger(turn.providerTurnIndex)
          ? String(turn.providerTurnIndex)
          : null;
        return (positionKey ? unsettledProviderPositions.has(positionKey) : false) ||
          (ownerKey ? unsettledProviderOwners.has(ownerKey) : false);
      });
      const resultHasStableObservedWindow = (result) => result.ok &&
        (result.refreshed || 0) <= 0 &&
        Array.isArray(result.observedWindow) &&
        result.observedWindow.length > 0 &&
        !visibleWindowHasUnsettledProviderState(result.observedWindow);
      const confirmStableWindow = async (direction, initialResult) => {
        let result = initialResult;
        for (let retry = 0; result.ok && retry < providerPositionStabilityObservations * 2; retry += 1) {
          // Search-unit content fills in over network time, not a frame.
          if (searchUnitMarkup) await wait(150);
          else await settleProviderObservation();
          const observedWindow = await readMessages();
          result = merge(observedWindow, direction);
          if (resultHasStableObservedWindow(result)) return result;
        }
        if (result.ok) {
          reason = 'compatibility_drift';
          return { ok: false, added: 0, failure: 'provider-position-did-not-settle' };
        }
        return result;
      };

      const findScroller = () => {
        const firstMessage = messageNodes()[0] || null;
        const candidates = [];
        const seen = new Set();
        const add = (node) => {
          if (!node || seen.has(node)) return;
          seen.add(node);
          candidates.push(node);
        };
        for (let node = firstMessage; node && node !== document.documentElement; node = node.parentElement) add(node);
        add(document.querySelector('main'));
        add(document.scrollingElement);
        add(document.documentElement);
        add(document.body);
        const ranked = candidates
          .filter((node) => Number.isFinite(node.scrollHeight) && Number.isFinite(node.clientHeight) && node.clientHeight > 32)
          .map((node) => {
            const overflow = node.scrollHeight - node.clientHeight;
            const containsMessage = !!firstMessage && node.contains(firstMessage);
            const messageCount = node.querySelectorAll?.(messageSelector).length || 0;
            const overflowY = String(getComputedStyle(node).overflowY || '').toLowerCase();
            const isDocumentScroller = node === document.scrollingElement || node === document.documentElement || node === document.body;
            const acceptsVerticalScroll = isDocumentScroller || /auto|scroll|overlay/.test(overflowY);
            return {
              node,
              overflow,
              score: (overflow > 8 && acceptsVerticalScroll ? 1_000_000 : 0) +
                (containsMessage ? 10_000 : 0) +
                (messageCount * 100) +
                Math.min(node.clientHeight, 2_000) * 1_000 +
                Math.max(0, overflow)
            };
          })
          .sort((left, right) => right.score - left.score);
        const movable = ranked.find(({ node, overflow }) => {
          if (overflow <= 1) return false;
          const previousTop = node.scrollTop;
          const maximum = Math.max(0, node.scrollHeight - node.clientHeight);
          node.scrollTop = previousTop >= maximum - 1
            ? Math.max(0, previousTop - 1)
            : Math.min(previousTop + 1, maximum);
          const moved = node.scrollTop !== previousTop;
          node.scrollTop = previousTop;
          return moved;
        });
        if (movable) return movable.node;
        const windowScroller = {
          get scrollTop() {
            return Math.max(window.scrollY || 0, document.documentElement.scrollTop || 0, document.body?.scrollTop || 0);
          },
          set scrollTop(value) {
            window.scrollTo(0, Math.max(0, Number(value) || 0));
          },
          get scrollHeight() {
            return Math.max(document.documentElement.scrollHeight || 0, document.body?.scrollHeight || 0);
          },
          get clientHeight() {
            return Math.max(1, window.innerHeight || document.documentElement.clientHeight || 1);
          }
        };
        if (windowScroller.scrollHeight - windowScroller.clientHeight > 1) {
          const previousTop = windowScroller.scrollTop;
          const maximum = windowScroller.scrollHeight - windowScroller.clientHeight;
          windowScroller.scrollTop = previousTop >= maximum - 1
            ? Math.max(0, previousTop - 1)
            : Math.min(previousTop + 1, maximum);
          const moved = windowScroller.scrollTop !== previousTop;
          windowScroller.scrollTop = previousTop;
          if (moved) return windowScroller;
        }
        return ranked.every(({ overflow }) => overflow <= 1) ? ranked[0]?.node || null : null;
      };

      const initial = await readMessages();
      windowCount += 1;
      if (!initial.length || mappedInputInvalid) {
        const generationActiveAfter = generationIsActive();
        return {
          status: 'partial',
          reason: mappedInputInvalid || unresolvedTurnOwnerShells.size > 0
            ? 'compatibility_drift'
            : generationActiveBefore || generationActiveAfter
            ? 'conversation_generation_active'
            : 'conversation_messages_not_found',
          rawTurns: [],
          evidence: {
            topBoundary: false,
            bottomBoundary: false,
            orderedWindowStitching: false,
            scrollPasses: 0,
            windowCount,
            messageCount: 0,
            providerIdCount: 0,
            byteCount: 0
          }
        };
      }
      windowCount -= 1;

      // The search-unit markup scrolls a column-reverse container, whose bottom
      // is scrollTop 0 and whose top is negative, so the scroller walk below,
      // which treats scrollTop 0 as the top, cannot drive it. It takes the
      // message-anchored walk instead, stepping the message area itself.
      const scroller = searchUnitMarkup ? null : findScroller();
      const messageAreaFor = ${chatgptMessageArea.toString()};
      const stepArea = ${chatgptStepMessageArea.toString()};
      const olderHistoryLoadingIn = ${chatgptOlderHistoryLoading.toString()};
      const messageArea = () => messageAreaFor(messageNodes());
      const stepMessageArea = (message, direction) => stepArea(messageArea(), message, direction);
      // The step anchors on the transcript's own edge message, not on the
      // first or last one served: a chunk of older history can render above
      // the edge between passes, and stepping past that unread chunk would
      // leave no overlap with the transcript.
      const edgeMessage = (direction) => {
        const edge = direction === 'up' ? transcript[0] : transcript[transcript.length - 1];
        const anchored = edge?.providerMessageId ? messageNodeForProviderId(edge.providerMessageId) : null;
        const nodes = messageNodes();
        return anchored || (direction === 'up' ? nodes[0] : nodes[nodes.length - 1]) || null;
      };
      const olderHistoryLoading = () => olderHistoryLoadingIn(messageArea(), messageNodes()[0]);
      const maxEdgePasses = searchUnitMarkup ? 400 : 100;
      let scrollPasses = 0;
      let topBoundary = false;
      let bottomBoundary = false;
      if (!scroller) {
        adopt(initial);
        let quietPasses = 0;
        for (let topPasses = 0; !reason && topPasses < maxEdgePasses; topPasses += 1) {
          scrollPasses += 1;
          const firstMessage = messageNodes()[0];
          if (!firstMessage) {
            reason = 'conversation_messages_not_found';
            break;
          }
          const beforeTop = firstMessage.getBoundingClientRect().top;
          const areaMoved = searchUnitMarkup ? stepMessageArea(edgeMessage('up'), 'up') : false;
          if (!searchUnitMarkup) firstMessage.scrollIntoView({ block: 'end', behavior: 'instant' });
          await settle();
          let result = merge(await readMessages(), 'prepend', { allowTextRefresh: true });
          result = await confirmStableWindow('prepend', result);
          const afterTop = firstMessage.isConnected ? firstMessage.getBoundingClientRect().top : Number.NaN;
          const moved = searchUnitMarkup
            ? areaMoved
            : !Number.isFinite(afterTop) || Math.abs(afterTop - beforeTop) > 2;
          if (!result.ok) {
            if (!reason) reason = 'ambiguous_message_overlap';
            break;
          }
          if (result.added > 0 || result.refreshed > 0 || moved) {
            quietPasses = 0;
            continue;
          }
          if (searchUnitMarkup && olderHistoryLoading()) {
            quietPasses = 0;
            await wait(300);
            continue;
          }
          quietPasses += 1;
          if (quietPasses >= 4) {
            topBoundary = true;
            break;
          }
          await wait(250 * quietPasses);
        }
        if (!reason && !topBoundary) {
          reason = 'conversation_capture_limit_reached';
        }

        quietPasses = 0;
        for (let bottomPasses = 0; !reason && bottomPasses < maxEdgePasses; bottomPasses += 1) {
          scrollPasses += 1;
          const messages = messageNodes();
          const lastMessage = messages[messages.length - 1];
          if (!lastMessage) {
            reason = 'conversation_messages_not_found';
            break;
          }
          const beforeTop = lastMessage.getBoundingClientRect().top;
          const areaMoved = searchUnitMarkup ? stepMessageArea(edgeMessage('down'), 'down') : false;
          if (!searchUnitMarkup) lastMessage.scrollIntoView({ block: 'start', behavior: 'instant' });
          await settle();
          let result = merge(await readMessages(), 'append');
          result = await confirmStableWindow('append', result);
          const afterTop = lastMessage.isConnected ? lastMessage.getBoundingClientRect().top : Number.NaN;
          const moved = searchUnitMarkup
            ? areaMoved
            : !Number.isFinite(afterTop) || Math.abs(afterTop - beforeTop) > 2;
          if (!result.ok) {
            if (!reason) reason = 'ambiguous_message_overlap';
            break;
          }
          if (result.added > 0 || moved) {
            quietPasses = 0;
            continue;
          }
          quietPasses += 1;
          if (quietPasses >= 4) {
            bottomBoundary = true;
            break;
          }
          await wait(250 * quietPasses);
        }
        if (!reason && !bottomBoundary) {
          reason = 'conversation_capture_limit_reached';
        }
      } else {
        const originalTop = scroller.scrollTop;
        const recoverDisjointWindow = async (direction, previousScrollTop, attemptedScrollTop) => {
          const boundary = direction === 'prepend' ? transcript[0] : transcript[transcript.length - 1];
          if (!boundary?.providerMessageId) {
            reason = 'ambiguous_message_overlap';
            return { ok: false, added: 0, failure: 'unanchored-overlap' };
          }
          const block = direction === 'prepend' ? 'end' : 'start';
          const movedInDirection = () => direction === 'prepend'
            ? scroller.scrollTop < previousScrollTop - 0.5
            : scroller.scrollTop > previousScrollTop + 0.5;
          for (let retry = 0; retry < 6; retry += 1) {
            scroller.scrollTop = previousScrollTop;
            await wait(120 + (retry * 80));
            const anchor = messageNodeForProviderId(boundary.providerMessageId);
            if (anchor) {
              anchor.scrollIntoView({ block, behavior: 'instant' });
              await wait(120 + (retry * 80));
              const anchored = merge(await readMessages(), direction);
              if ((anchored.ok && (anchored.added > 0 || movedInDirection())) ||
                  (!anchored.ok && anchored.failure !== 'no-overlap')) return anchored;
            }

            const divisor = 2 ** (retry + 1);
            const bridgeTop = previousScrollTop + ((attemptedScrollTop - previousScrollTop) / divisor);
            if (Math.abs(bridgeTop - previousScrollTop) <= 0.5) break;
            scroller.scrollTop = bridgeTop;
            await wait(120 + (retry * 80));
            const bridged = merge(await readMessages(), direction);
            if ((bridged.ok && (bridged.added > 0 || movedInDirection())) ||
                (!bridged.ok && bridged.failure !== 'no-overlap')) return bridged;
          }
          reason = 'ambiguous_message_overlap';
          return { ok: false, added: 0, failure: 'overlap-recovery-exhausted' };
        };
        try {
          const topStartedAt = performance.now();
          let quietPasses = 0;
          let stillPasses = 0;
          for (let topPasses = 0; !reason && topPasses < 60; topPasses += 1) {
            scrollPasses += 1;
            if (performance.now() - topStartedAt >= 15_000) {
              reason = 'conversation_capture_timeout';
              legacyDiagnosticReason = 'conversation_top_capture_timeout';
              break;
            }
            const firstMessage = messageNodes()[0];
            if (!firstMessage) {
              reason = 'conversation_messages_not_found';
              break;
            }
            const beforeTop = firstMessage.getBoundingClientRect().top;
            const previousScrollTop = scroller.scrollTop;
            if (previousScrollTop > 1) {
              scroller.scrollTop = 0;
            } else {
              firstMessage.scrollIntoView({ block: 'end', behavior: 'instant' });
              scroller.scrollTop = 0;
            }
            await settle();
            const attemptedScrollTop = scroller.scrollTop;
            let result = merge(await readMessages(), 'prepend', { allowTextRefresh: true });
            if (!result.ok && result.failure === 'no-overlap') {
              result = await recoverDisjointWindow('prepend', previousScrollTop, attemptedScrollTop);
            }
            result = await confirmStableWindow('prepend', result);
            const afterTop = firstMessage.isConnected ? firstMessage.getBoundingClientRect().top : Number.NaN;
            const moved = scroller.scrollTop < previousScrollTop ||
              !Number.isFinite(afterTop) || Math.abs(afterTop - beforeTop) > 2;
            if (!result.ok) {
              if (!reason) reason = 'ambiguous_message_overlap';
              break;
            }
            if (result.added > 0 || result.refreshed > 0 || moved) {
              quietPasses = 0;
              stillPasses = 0;
              continue;
            }
            if (scroller.scrollTop <= 1) {
              quietPasses += 1;
              if (quietPasses >= 4) {
                topBoundary = true;
                break;
              }
              await wait(250 * quietPasses);
              continue;
            }
            quietPasses = 0;
            stillPasses += 1;
            if (stillPasses >= 3) {
              reason = 'conversation_scroll_stalled';
              legacyDiagnosticReason = 'conversation_top_scroll_stalled';
              break;
            }
          }
          if (!reason && !topBoundary) reason = 'conversation_top_not_reached';

          const downStartedAt = performance.now();
          const maxDownwardNavigationPasses = 4_000;
          const maxDownwardGapProofPasses = maxProviderGapSpan * maxGapScanSteps;
          const maxDownwardCaptureMs = 300_000;
          let downwardNavigationPasses = 0;
          let downwardGapProofPasses = 0;
          let bottomQuietPasses = 0;
          let downwardProviderFrontier = 0;
          let downwardSearchLower = null;
          let downwardSearchUpper = null;
          let downwardSearchExpectedTop = null;
          let downwardSearchPreviousSnapshot = null;
          let downwardSearchCandidateOrdinals = [];
          let downwardSearchSuccessorOrdinal = null;
          let downwardSearchSawPredecessor = false;
          let downwardSearchSawSuccessor = false;
          let downwardSearchStartedAt = null;
          const observedTurnOwnerMessageCounts = new Map();
          const maxGapScrollPositionRetries = 6;
          const settleGapScan = async () => {
            if (typeof requestAnimationFrame === 'function') {
              await new Promise((resolve) => requestAnimationFrame(() => resolve()));
              return;
            }
            await wait(1);
          };
          const restoreGapScrollPosition = async (expectedTop) => {
            let adjusted = false;
            for (let attempt = 0; attempt < maxGapScrollPositionRetries; attempt += 1) {
              if (Math.abs(scroller.scrollTop - expectedTop) <= 0.5) return { ok: true, adjusted };
              adjusted = true;
              scroller.scrollTop = expectedTop;
              await settleGapScan();
            }
            return {
              ok: Math.abs(scroller.scrollTop - expectedTop) <= 0.5,
              adjusted
            };
          };
          const resetDownwardSearch = () => {
            downwardSearchLower = null;
            downwardSearchUpper = null;
            downwardSearchExpectedTop = null;
            downwardSearchPreviousSnapshot = null;
            downwardSearchCandidateOrdinals = [];
            downwardSearchSuccessorOrdinal = null;
            downwardSearchSawPredecessor = false;
            downwardSearchSawSuccessor = false;
            downwardSearchStartedAt = null;
          };
          const nextDownwardScrollTop = (top, maximum) => {
            const mappedNodes = messageNodes();
            const turnOwners = Array.from(document.querySelectorAll(turnOrdinalSelector));
            const scrollerRectangle = scroller.getBoundingClientRect?.();
            const viewportTop = Number.isFinite(scrollerRectangle?.top) ? scrollerRectangle.top : 0;
            const viewportBottom = viewportTop + Math.max(1, scroller.clientHeight);
            const rectangleForNode = (node) => {
              const turnOwner = node?.closest?.(turnOrdinalSelector);
              const ownerRectangle = turnOwner?.getBoundingClientRect?.();
              return ownerRectangle &&
                  Number.isFinite(ownerRectangle.top) && Number.isFinite(ownerRectangle.bottom)
                ? ownerRectangle
                : node?.getBoundingClientRect?.();
            };
            const intersectsViewport = (node) => {
              const rectangle = rectangleForNode(node);
              return Number.isFinite(rectangle?.top) && Number.isFinite(rectangle?.bottom) &&
                rectangle.bottom > viewportTop && rectangle.top < viewportBottom;
            };
            const nodesByOrdinal = new Map();
            const viewportNodesByOrdinal = new Map();
            const mappedCountsByOrdinal = new Map();
            const viewportMappedOrdinals = new Set();
            for (const node of mappedNodes) {
              const ordinal = providerTurnIndexForNode(node);
              if (Number.isSafeInteger(ordinal)) {
                mappedCountsByOrdinal.set(ordinal, (mappedCountsByOrdinal.get(ordinal) || 0) + 1);
                if (intersectsViewport(node)) viewportMappedOrdinals.add(ordinal);
                observedTurnOwnerMessageCounts.set(
                  ordinal,
                  Math.max(observedTurnOwnerMessageCounts.get(ordinal) || 0, mappedCountsByOrdinal.get(ordinal))
                );
              }
              const text = transcriptTextForNode(node);
              if (
                Number.isSafeInteger(ordinal) &&
                text.trim().length > 0
              ) {
                nodesByOrdinal.set(ordinal, node);
                if (intersectsViewport(node)) viewportNodesByOrdinal.set(ordinal, node);
              }
            }
            const viewportOwnerOrdinals = new Set();
            for (const owner of turnOwners) {
              const matched = /^conversation-turn-(\\d+)$/.exec(owner.getAttribute?.('data-testid') || '');
              const ordinal = matched ? Number(matched[1]) : null;
              if (!Number.isSafeInteger(ordinal)) continue;
              if (intersectsViewport(owner)) viewportOwnerOrdinals.add(ordinal);
              const mappedCount = (owner.matches?.(messageSelector) ? 1 : 0) +
                (owner.querySelectorAll?.(messageSelector)?.length || 0);
              observedTurnOwnerMessageCounts.set(
                ordinal,
                Math.max(observedTurnOwnerMessageCounts.get(ordinal) || 0, mappedCount)
              );
            }
            let target = nodesByOrdinal.get(downwardProviderFrontier) || null;
            let frontierAdvanced = false;
            const capturedProviderOrdinals = new Set(
              transcript.filter(hasProviderPosition).map((turn) => turn.providerTurnIndex)
            );
            while (
              nodesByOrdinal.has(downwardProviderFrontier + 1) ||
              capturedProviderOrdinals.has(downwardProviderFrontier + 1) ||
              provenAbsentProviderOrdinals.has(downwardProviderFrontier + 1)
            ) {
              downwardProviderFrontier += 1;
              target = nodesByOrdinal.get(downwardProviderFrontier) || target;
              frontierAdvanced = true;
            }
            if (frontierAdvanced) {
              resetDownwardSearch();
            }
            const missingOrdinal = downwardProviderFrontier + 1;
            const nearVisibleFutureOrdinals = [...viewportNodesByOrdinal.keys()]
              .filter((ordinal) => ordinal > missingOrdinal && ordinal <= missingOrdinal + maxProviderGapSpan);
            if (nearVisibleFutureOrdinals.length > 0) {
              if (downwardSearchUpper === null) {
                const successorOrdinal = Math.min(...nearVisibleFutureOrdinals);
                const servedScrollInterval = (node) => {
                  const rectangle = rectangleForNode(node);
                  if (
                    !Number.isFinite(rectangle?.top) ||
                    !Number.isFinite(rectangle?.bottom) ||
                    rectangle.bottom <= rectangle.top
                  ) return null;
                  return {
                    lower: Math.floor(top + rectangle.top - viewportBottom) + 1,
                    upper: Math.ceil(top + rectangle.bottom - viewportTop) - 1
                  };
                };
                const successorInterval = servedScrollInterval(
                  viewportNodesByOrdinal.get(successorOrdinal)
                );
                const predecessorOrdinal = missingOrdinal - 1;
                const predecessorInterval = predecessorOrdinal === 0 && topBoundary
                  ? { lower: 0, upper: Number.POSITIVE_INFINITY }
                  : servedScrollInterval(nodesByOrdinal.get(predecessorOrdinal));
                if (!successorInterval || (predecessorOrdinal === 0 && !predecessorInterval)) {
                  reason = 'ambiguous_message_overlap';
                  return top;
                }
                const overlapLower = predecessorInterval
                  ? Math.max(
                      0,
                      predecessorOrdinal === 0 ? 0 : predecessorInterval.lower,
                      successorInterval.lower
                    )
                  : null;
                const overlapUpper = predecessorInterval
                  ? Math.min(
                      maximum,
                      predecessorInterval.upper,
                      successorInterval.upper
                    )
                  : null;
                const overlapSampleCount = overlapLower === null || overlapUpper === null
                  ? 0
                  : overlapUpper - overlapLower + 1;
                const needsOvershootRecovery = predecessorOrdinal > 0 && overlapSampleCount <= 2;
                const searchLower = needsOvershootRecovery
                  ? Math.ceil(Math.max(0, top - scroller.clientHeight))
                  : overlapLower;
                const searchUpper = needsOvershootRecovery
                  ? Math.floor(Math.min(maximum, top + scroller.clientHeight))
                  : overlapUpper;
                const gapScanSampleCount = searchUpper - searchLower + 1;
                if (!Number.isSafeInteger(searchLower) || !Number.isSafeInteger(searchUpper)) {
                  reason = 'ambiguous_message_overlap';
                  return top;
                }
                if (gapScanSampleCount <= 2) {
                  reason = 'ambiguous_message_overlap';
                  return top;
                }
                if (gapScanSampleCount > maxGapScanSteps) {
                  reason = 'ambiguous_message_overlap';
                  return top;
                }
                downwardSearchLower = searchLower;
                downwardSearchUpper = searchUpper;
                downwardSearchSuccessorOrdinal = successorOrdinal;
                downwardSearchCandidateOrdinals = Array.from(
                  { length: successorOrdinal - missingOrdinal },
                  (_unused, offset) => missingOrdinal + offset
                );
                downwardSearchStartedAt = performance.now();
                downwardSearchExpectedTop = downwardSearchLower;
                return downwardSearchLower;
              }
            }
            if (downwardSearchUpper !== null) {
              if (performance.now() - downwardSearchStartedAt >= maxGapScanMs) {
                reason = 'ambiguous_message_overlap';
                return top;
              }
              const servedOrdinals = new Set([
                ...viewportMappedOrdinals,
                ...viewportOwnerOrdinals
              ]);
              const servedProviderIds = new Set(mappedNodes
                .filter(intersectsViewport)
                .map((node) => providerMessageIdForNode(node))
                .filter(Boolean));
              const sortedServedOrdinals = [...servedOrdinals].sort((left, right) => left - right);
              if (!sortedServedOrdinals.length) {
                reason = 'ambiguous_message_overlap';
                return top;
              }
              const predecessorOrdinal = downwardSearchCandidateOrdinals[0] - 1;
              const snapshot = {
                top,
                low: sortedServedOrdinals[0],
                high: sortedServedOrdinals[sortedServedOrdinals.length - 1],
                providerIds: servedProviderIds
              };
              if (downwardSearchPreviousSnapshot) {
                const previous = downwardSearchPreviousSnapshot;
                const scrollConnected = top >= previous.top - 0.5 && top - previous.top <= 1.5;
                const sharesProviderAnchor = [...servedProviderIds].some((id) => previous.providerIds.has(id));
                const ordinalRangesConnect = snapshot.low <= previous.high + 1 && previous.low <= snapshot.high + 1;
                if (!scrollConnected || (!sharesProviderAnchor && !ordinalRangesConnect)) {
                  reason = 'ambiguous_message_overlap';
                  return top;
                }
              }
              downwardSearchPreviousSnapshot = snapshot;
              downwardSearchSawPredecessor ||= predecessorOrdinal === 0
                ? topBoundary
                : servedOrdinals.has(predecessorOrdinal);
              downwardSearchSawSuccessor ||= servedOrdinals.has(downwardSearchSuccessorOrdinal);
              if (top >= downwardSearchUpper) {
                const candidateOrdinals = new Set(downwardSearchCandidateOrdinals);
                const observedCandidate = downwardSearchCandidateOrdinals.some((ordinal) =>
                  (observedTurnOwnerMessageCounts.get(ordinal) || 0) > 0
                ) || transcript.some((turn) => candidateOrdinals.has(turn.providerTurnIndex));
                if (observedCandidate) {
                  reason = 'ambiguous_message_overlap';
                  return top;
                }
                if (!downwardSearchSawPredecessor) {
                  reason = 'ambiguous_message_overlap';
                  return top;
                }
                if (!downwardSearchSawSuccessor) {
                  reason = 'ambiguous_message_overlap';
                  return top;
                }
                for (const ordinal of downwardSearchCandidateOrdinals) {
                  provenAbsentProviderOrdinals.add(ordinal);
                }
                downwardProviderFrontier = downwardSearchSuccessorOrdinal - 1;
                resetDownwardSearch();
                return nextDownwardScrollTop(top, maximum);
              }
              const nextTop = Math.min(downwardSearchUpper, Math.floor(top) + 1);
              downwardSearchExpectedTop = nextTop;
              return nextTop;
            }
            const step = Math.max(240, Math.floor(scroller.clientHeight * 0.8));
            if (!target) return Math.min(maximum, top + step);
            const rectangle = rectangleForNode(target);
            const targetBottom = Number.isFinite(rectangle?.bottom) ? rectangle.bottom : null;
            const targetTop = Number.isFinite(rectangle?.top) ? rectangle.top : null;
            const overlap = Math.max(1, Math.floor(scroller.clientHeight * 0.2));
            const spansViewport = targetTop !== null && targetBottom !== null &&
              targetTop <= viewportTop + 1 && targetBottom > viewportBottom + 1;
            const distance = targetTop !== null && targetTop > viewportTop + 1
              ? targetTop - viewportTop
              : spansViewport
                ? targetBottom - viewportTop + 1
                : targetBottom !== null && targetBottom > viewportTop + overlap
                  ? targetBottom - viewportTop - overlap
                  : step;
            return Math.min(maximum, top + Math.max(1, distance));
          };
          while (!reason) {
            scrollPasses += 1;
            if (performance.now() - downStartedAt >= maxDownwardCaptureMs) {
              reason = 'conversation_capture_timeout';
              break;
            }
            const restoredGapPosition = downwardSearchUpper !== null
              ? await restoreGapScrollPosition(downwardSearchExpectedTop)
              : { ok: true, adjusted: false };
            if (!restoredGapPosition.ok) {
              reason = 'ambiguous_message_overlap';
              break;
            }
            if (downwardSearchUpper !== null) {
              if (downwardGapProofPasses >= maxDownwardGapProofPasses) {
                reason = 'conversation_capture_limit_reached';
                break;
              }
              downwardGapProofPasses += 1;
            } else {
              if (downwardNavigationPasses >= maxDownwardNavigationPasses) {
                reason = 'conversation_capture_limit_reached';
                break;
              }
              downwardNavigationPasses += 1;
            }
            if (restoredGapPosition.adjusted) {
              let result = merge(await readMessages(), 'append');
              result = await confirmStableWindow('append', result);
              if (!result.ok) {
                if (!reason) reason = 'ambiguous_message_overlap';
                break;
              }
              continue;
            }
            const top = scroller.scrollTop;
            const maximum = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
            if (top >= maximum - 1) {
              const recoveryTop = nextDownwardScrollTop(top, maximum);
              if (Math.abs(recoveryTop - top) > 0.5) {
                scroller.scrollTop = recoveryTop;
                await (downwardSearchUpper !== null ? settleGapScan() : settle());
                let result = merge(await readMessages(), 'append');
                result = await confirmStableWindow('append', result);
                if (!result.ok) {
                  if (!reason) reason = 'ambiguous_message_overlap';
                  break;
                }
                bottomQuietPasses = 0;
                continue;
              }
              if (reason) break;
              await settle();
              let result = merge(await readMessages(), 'append');
              if (!result.ok && result.failure === 'no-overlap') {
                result = await recoverDisjointWindow('append', top, scroller.scrollTop);
              }
              result = await confirmStableWindow('append', result);
              if (!result.ok) {
                if (!reason) reason = 'ambiguous_message_overlap';
                break;
              }
              const settledMaximum = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
              if (result.added > 0 || scroller.scrollTop < settledMaximum - 1) {
                bottomQuietPasses = 0;
                continue;
              }
              bottomQuietPasses += 1;
              if (bottomQuietPasses >= 4) {
                bottomBoundary = true;
                break;
              }
              await wait(250 * bottomQuietPasses);
              continue;
            }
            bottomQuietPasses = 0;
            const requestedScrollTop = nextDownwardScrollTop(top, maximum);
            const scanningProviderGap = downwardSearchUpper !== null;
            const movingBackward = requestedScrollTop < top - 0.5;
            scroller.scrollTop = requestedScrollTop;
            await (scanningProviderGap ? settleGapScan() : settle());
            const attemptedScrollTop = scroller.scrollTop;
            let result = merge(await readMessages(), 'append');
            if (!result.ok && result.failure === 'no-overlap') {
              result = await recoverDisjointWindow('append', top, attemptedScrollTop);
            }
            result = await confirmStableWindow('append', result);
            if (!result.ok) {
              if (!reason) reason = 'ambiguous_message_overlap';
              break;
            }
            if (
              !scanningProviderGap &&
              !movingBackward &&
              scroller.scrollTop <= top &&
              scroller.scrollHeight - scroller.clientHeight > top + 1
            ) {
              reason = 'conversation_scroll_stalled';
              break;
            }
          }
        } finally {
          scroller.scrollTop = originalTop;
        }
      }

      const leadingTurnMissing = topBoundary && transcript[0]?.role === 'assistant';
      if (!reason && hasUnresolvedStructuralState()) reason = 'compatibility_drift';
      const captureStructure = !reason ? orderedCaptureStructure() : null;
      if (!reason && captureStructure) {
        // A clean assistant-first head can begin at a later provider turn: that
        // is the evidence for conversation_leading_turn_missing. It must still
        // begin at part zero and every served position after it must be ordered.
        const startsAtProviderTurnBoundary = captureStructure[0]?.providerTurnPartIndex === 0;
        let providerPositionsComplete = startsAtProvenProviderBoundary(captureStructure[0]) ||
          (leadingTurnMissing && startsAtProviderTurnBoundary);
        for (let index = 1; providerPositionsComplete && index < captureStructure.length; index += 1) {
          const previous = captureStructure[index - 1];
          const turn = captureStructure[index];
          if (!followsProviderPosition(previous, turn)) {
            providerPositionsComplete = false;
          }
        }
        if (!providerPositionsComplete) {
          reason = 'ambiguous_message_overlap';
        }
      } else if (!reason && !(
        // Without positions, order rests on id overlap alone: every window
        // joined the transcript through a shared provider id, so the
        // transcript is complete between the proven boundaries only when
        // every turn in it carries one.
        searchUnitMarkup &&
        transcript.length > 0 &&
        transcript.every((turn) => turn.providerMessageId && !hasProviderPosition(turn))
      )) {
        reason = 'compatibility_drift';
      }
      // A few mapped messages with no transcript text are ordinary image-only
      // turns. A fully served conversation where no mapped message produced any
      // text is text extraction failing against changed provider markup, not a
      // thread made entirely of images: a real conversation always carries at
      // least one text turn. Require both boundaries and a minimum message count
      // so a small or partially served window cannot manufacture drift.
      const TEXTLESS_CONVERSATION_DRIFT_MIN_MESSAGES = 4;
      const hasTranscriptText = (turn) => typeof turn.text === 'string' && turn.text.trim().length > 0;
      const textBearingTurnCount = transcript.filter(hasTranscriptText).length;
      if (
        !reason &&
        topBoundary &&
        bottomBoundary &&
        textBearingTurnCount === 0 &&
        unresolvedMessageSignatures.size >= TEXTLESS_CONVERSATION_DRIFT_MIN_MESSAGES
      ) {
        reason = 'compatibility_drift';
      }
      if (!reason && unresolvedMessageSignatures.size > 0) reason = 'conversation_message_text_unavailable';
      // The scroller quieted at the top of what the provider served, and that
      // head is an assistant turn: either the thread truly opens that way or
      // turn 1 was withheld. Report that only after structure and mapped text
      // are sound; those failures carry stronger evidence about the capture.
      // The top boundary remains proven, so a caller can distinguish this from
      // a scroll that fell short. Recovering turn 1 needs export import, not
      // another capture pass.
      if (!reason && leadingTurnMissing) {
        reason = 'conversation_leading_turn_missing';
      }
      if (!reason && (!topBoundary || !bottomBoundary)) {
        reason = !topBoundary ? 'conversation_top_not_reached' : 'conversation_scroll_stalled';
      }
      const generationActiveAfter = generationIsActive();
      if (generationActiveBefore || generationActiveAfter) reason = 'conversation_generation_active';
      const rawTurns = transcript
        .filter(hasTranscriptText)
        .map((turn, ordinal) => ({
          ordinal,
          providerMessageId: turn.providerMessageId,
          role: turn.role,
          text: turn.text
        }));
      const publishedByteCount = rawTurns.reduce((total, turn) => total + turnBytes(turn), 0);
      const evidence = {
        topBoundary,
        bottomBoundary,
        orderedWindowStitching: ![
          'ambiguous_message_overlap',
          'compatibility_drift'
        ].includes(reason),
        scrollPasses,
        windowCount: Math.max(1, windowCount),
        messageCount: rawTurns.length,
        providerIdCount: rawTurns.filter((turn) => turn.providerMessageId !== null).length,
        byteCount: publishedByteCount
      };
      const captureWindow = reason
        ? { status: 'partial', reason, rawTurns, evidence }
        : { status: 'complete', rawTurns, evidence };
      const artifactBoundaryInvalid = !topBoundary || !bottomBoundary || [
        'ambiguous_message_overlap',
        'conversation_capture_limit_reached',
        'conversation_capture_timeout',
        'conversation_scroll_stalled',
        'conversation_top_not_reached'
      ].includes(reason);
      if (searchUnitMarkup) {
        for (const item of conversationArtifacts.values()) {
          const position = transcript.findIndex((turn) => turn.providerMessageId === item.providerMessageId) + 1;
          if (position < 1) artifactInputInvalid = true;
          item.providerTurnIndex = position;
        }
      }
      const artifactReason = artifactInputInvalid
        ? 'compatibility_drift'
        : generationActiveBefore || generationActiveAfter
          ? 'conversation_generation_active'
          : artifactBoundaryInvalid
            ? reason === 'conversation_capture_timeout'
              ? 'conversation_capture_timeout'
              : 'conversation_boundary_incomplete'
            : null;
      const artifactItems = [...conversationArtifacts.values()]
        .sort((left, right) =>
          left.providerTurnIndex - right.providerTurnIndex ||
          left.occurrenceWithinMessage - right.occurrenceWithinMessage
        );
      const artifactInventory = artifactReason
        ? { status: 'partial', reason: artifactReason, items: artifactItems }
        : { status: 'complete', items: artifactItems };
      const publishedCaptureWindow = includeLegacyDiagnostic && legacyDiagnosticReason
        ? { ...captureWindow, legacyDiagnosticReason }
        : captureWindow;
      return { captureWindow: publishedCaptureWindow, artifactInventory };
      })()`);
    } catch (error) {
      if (error?.code !== 'conversation_capture_timeout') throw error;
      return {
        captureWindow: partialCaptureWindow('conversation_capture_timeout'),
        artifactInventory: emptyPartialConversationArtifactInventory('conversation_capture_timeout')
      };
    }
    if (!captured || typeof captured !== 'object' || Array.isArray(captured)) {
      return {
        captureWindow: partialCaptureWindow(),
        artifactInventory: emptyPartialConversationArtifactInventory()
      };
    }
    // Keep narrow page doubles that model only the historical transcript
    // scanner usable. The live evaluator always returns the bundle shape.
    if (captured.status === 'complete' || captured.status === 'partial') {
      captured = {
        captureWindow: captured,
        artifactInventory: { status: 'complete', items: [] }
      };
    }
    const rawInventory = captured.artifactInventory;
    const rawItems = Array.isArray(rawInventory?.items) ? rawInventory.items : [];
    if (!providerConversationId) {
      return {
        captureWindow: captured.captureWindow,
        artifactInventory: emptyPartialConversationArtifactInventory('artifact_identity_unavailable')
      };
    }
    let items;
    try {
      items = rawItems.map((item) => createConversationArtifactDescriptor({
        providerConversationId,
        providerMessageId: item?.providerMessageId,
        providerTurnIndex: item?.providerTurnIndex,
        occurrenceWithinMessage: item?.occurrenceWithinMessage,
        name: item?.name,
        kind: item?.kind
      }));
    } catch {
      return {
        captureWindow: captured.captureWindow,
        artifactInventory: emptyPartialConversationArtifactInventory()
      };
    }
    const artifactInventory = parseConversationArtifactInventory(
      rawInventory?.status === 'complete'
        ? { status: 'complete', items }
        : { status: 'partial', reason: rawInventory?.reason || 'compatibility_drift', items }
    );
    return { captureWindow: captured.captureWindow, artifactInventory };
}

export async function readConversationText(page, { maxChars = 200_000, includeTranscriptText = false, firstMessageWaitMs = 10_000, firstMessagePollMs = 500 } = {}) {
    if (page.recipient.kind === 'dot') throw new Error('dot_operation_unsupported');
    const projectionCap = Math.max(1, Math.min(1_000_000, Math.floor(Number(maxChars) || 200_000)));
    const maxCaptureBytes = 16 * 1024 * 1024;
    let captureWindow;
    let artifactInventory = emptyPartialConversationArtifactInventory('artifact_identity_unavailable');
    let legacyDiagnosticReason = null;
    let canonicalConversation = false;
    try {
      let providerConversationId = null;
      try {
        const target = parseChatGptEntryTarget(await page.getUrl());
        if (target?.kind === 'canonical-conversation') {
          canonicalConversation = true;
          providerConversationId = providerConversationIdFromOwnedLocation(
            locationFromConversationUrl(target.chatUrl)
          );
        }
      } catch {}
      const capturedBundle = await page.runCaptureWithHostDeadline(
        async () => await captureConversationBundle(page, {
          maxCaptureBytes,
          includeLegacyDiagnostic: true,
          providerConversationId,
          firstMessageWaitMs,
          firstMessagePollMs
        })
      );
      ({ legacyDiagnosticReason = null, ...captureWindow } = capturedBundle.captureWindow);
      artifactInventory = capturedBundle.artifactInventory;
    } catch (error) {
      if (error?.code !== 'conversation_capture_timeout') throw error;
      captureWindow = {
        status: 'partial',
        reason: 'conversation_capture_timeout',
        rawTurns: [],
        evidence: {
          topBoundary: false,
          bottomBoundary: false,
          orderedWindowStitching: false,
          scrollPasses: 0,
          windowCount: 1,
          messageCount: 0,
          providerIdCount: 0,
          byteCount: 0
        }
      };
      artifactInventory = emptyPartialConversationArtifactInventory('conversation_capture_timeout');
    }
    const projection = projectLegacyConversationWindowText(captureWindow, {
        maxChars: projectionCap,
        legacyDiagnosticReason,
        includeTranscriptText
      });
    // An empty capture must say what the page held: a page full of text with
    // zero message nodes is selector drift, a blocked-looking page is a
    // provider interstitial, and both currently surface as a bare
    // conversation_messages_not_found. The probe runs only on the failing path
    // of a canonical conversation page.
    let captureDiagnostics = null;
    if (
      canonicalConversation &&
      captureWindow?.status === 'partial' &&
      Number(captureWindow?.evidence?.messageCount) === 0
    ) {
      captureDiagnostics = await captureReadDiagnostics(page).catch(() => null);
    }
    return {
      ...projection,
      // captureReason folds several of these into conversation_capture_invalid.
      structuredCaptureReason: captureWindow?.status === 'partial' ? captureWindow.reason : null,
      ...(captureDiagnostics ? { captureDiagnostics } : {}),
      artifactInventory
    };
}

async function captureReadDiagnostics(page) {
    const messageSel = page.transcriptDependencySelector('transcript-message', '[data-message-author-role]');
    const assistantSel = page.selectors.assistantMessage || '';
    const promptSelSource = JSON.stringify(String(page.selectors.promptTextarea || ''));
    return await page.eval(`(() => {
      const operation = 'capture-read-diagnostics';
      const count = (sel) => { try { return document.querySelectorAll(sel).length; } catch { return -1; } };
      const bodyText = String(document.body?.innerText || '');
      const mainText = String((document.querySelector('main') || document.body)?.innerText || '');
      const pageText = (mainText || bodyText).trim();
      // Attribute names only, never text: the sample fingerprints the DOM
      // shape that replaced the message markers without copying conversation
      // content into logs or run records. The head sample usually lands in
      // app-shell chrome, so the tail sample (composer and last message) and
      // a role-label-anchored ancestry walk carry the thread structure.
      const describe = (el) => {
        const attrs = Array.from(el.attributes || []).map((a) => a.name);
        const testid = el.getAttribute('data-testid') || el.getAttribute('data-test-id') || '';
        return el.tagName.toLowerCase() + (testid ? '[' + testid + ']' : '') + '{' + attrs.join(',') + '}';
      };
      const marked = (el) => el.attributes && el.attributes.length && (
        Array.from(el.attributes).some((a) => /^data-|^aria-/i.test(a.name)) || /^(article|section)$/i.test(el.tagName)
      );
      const underMain = Array.from(
        (document.querySelector('main') || document.body)?.querySelectorAll('*') || []
      );
      const structureSample = underMain.filter(marked).slice(0, 40).map(describe);
      const tailSample = underMain.filter(marked).slice(-40).map(describe);
      let turnAncestry = null;
      try {
        const walker = document.createTreeWalker(
          document.querySelector('main') || document.body,
          NodeFilter.SHOW_TEXT
        );
        let node;
        while ((node = walker.nextNode())) {
          if (/You said/i.test(String(node.textContent || ''))) {
            const chain = [];
            let el = node.parentElement;
            while (el && chain.length < 8) {
              chain.push(describe(el));
              if (/^main$/i.test(el.tagName) || el.getAttribute?.('role') === 'main') break;
              el = el.parentElement;
            }
            turnAncestry = chain;
            break;
          }
        }
      } catch {}
      // Turn identity and role labels are page structure, not conversation
      // content: keys, label text, child shapes, and text length only.
      const turnSel = '[data-turn-key]';
      const headingSel = 'h1,h2,h3,h4,h5,h6';
      let turnProbe = null;
      try {
        turnProbe = Array.from(document.querySelectorAll(turnSel)).slice(0, 12).map((el) => ({
          turnKey: el.getAttribute('data-turn-key'),
          label: String(el.querySelector(headingSel)?.textContent || '').trim().slice(0, 40),
          textChars: String(el.innerText || '').trim().length,
          childShapes: Array.from(el.children).slice(0, 4).map(describe)
        }));
      } catch {}
      return {
        pageTextChars: pageText.length,
        blocked: {
          looks403: /\\b403\\b|access denied|forbidden|unusual traffic|verify/i.test(bodyText) && !/prompt/i.test(bodyText),
          loginLike: /\\blog ?in\\b|\\bsign ?up\\b/i.test(bodyText) && !/prompt/i.test(bodyText),
          promptVisible: (() => { const promptSel = ${promptSelSource}; return !!promptSel && !!document.querySelector(promptSel); })()
        },
        selectorCounts: {
          messageSelector: count(${JSON.stringify(messageSel || '')}),
          assistantMessage: count(${JSON.stringify(assistantSel)}),
          dataMessageAuthorRole: count('[data-message-author-role]'),
          dataMessageId: count('[data-message-id]'),
          conversationTurn: count('[data-testid^="conversation-turn-"]'),
          modelResponse: count('model-response'),
          article: count('article'),
          dataTestidAnswer: count('[data-testid*="answer" i]'),
          chatMessage: count('[data-testid="chat-message"]'),
          dataIsAssistant: count('[data-is-assistant="true"]'),
          turnKey: count('[data-turn-key]'),
          contentSearchTurnKey: count('[data-content-search-turn-key]')
        },
        structureSample,
        tailSample,
        turnAncestry,
        turnProbe
      };
    })()`);
}
