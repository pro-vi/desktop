import {
  completionEvidenceFor,
  isQualifiedCompletionEvidence
} from '../../chatgpt-completion-evidence.mjs';
import { captureConversation } from './capture.mjs';
import { isTemporaryConversationUrl, parseChatGptEntryTarget } from './location.mjs';
import {
  applyAssistantNodeBasis,
  captureExtendsAssistantBaseline,
  chatgptMessageId,
  chatgptMessageRole
} from './message-identity.mjs';
import {
  EVALUATION_TERMINATION_TIMEOUT_MS,
  clipText,
  freshStopCountScript,
  sleep
} from './page.mjs';
import {
  MODE_READ_LIMIT,
  isRetryableModeReadFailure,
  modeReadFailureDetail,
  readChatGptResponseMetadataFromPage,
  responseModeEvidenceForMessage
} from './response-metadata.mjs';
import { DEEP_RESEARCH_IFRAME_SELECTOR } from '../../deep-research-target.mjs';

const RESPONSE_BACKSTOP_MARGIN_MS = 10_000;
const DEEP_RESEARCH_OBSERVATION_INTERVAL_MS = 5_000;
// A finished generation that shows no new reply for this long makes the wait
// reload the conversation, at most this many times per wait. The time counts
// from the latest of the stop control going away, the observed reply text
// last changing, and the previous reload.
const RESPONSE_RENDER_STALL_MS = 30_000;
const MAX_RESPONSE_RENDER_RELOADS = 2;
const CONVERSATION_URL_WAIT_MS = 15_000;
// Pro can think for many minutes, and an answer that lands after the hard
// deadline is never attached to its run, so the default grace stretches the
// hard deadline (soft deadline + grace) to at least this long.
const MIN_RESPONSE_HARD_DEADLINE_MS = 60 * 60_000;

export function defaultReconcileGraceMs(softDeadlineMs) {
  const soft = Math.max(0, Math.floor(Number(softDeadlineMs) || 0));
  return Math.max(5 * 60_000, Math.min(soft, 10 * 60_000), MIN_RESPONSE_HARD_DEADLINE_MS - soft);
}

const IMAGE_PLACEHOLDER_RE = /(^|(?:\\n)|\n)\s*(?:(?:creating|generating)\s+images?|(?:creating|generating)\b[^\n]{0,120}\bimages?)\b/i;
const IMAGE_THINKING_LINE_RE = /(^|(?:\\n)|\n)\s*thinking(?:\s*(?:\\n|\n|$))/i;

// Completion evidence: the controller's decision that a captured provider
// surface is final output for this run, not transient progress. HTTP accepts
// query/research output only when this is present. The closed source
// set names where finality came from; transient, error, and timeout paths
// never construct one.
// Progress-only assistant labels: surfaces whose entire text is a known
// provider progress state. Exact equality after whitespace collapse (with an
// optional trailing ellipsis) — an answer that merely discusses "thinking" or
// "reasoning" at length stays final. Mirrors the chrome-banner words the
// wait loop already treats as thinking outside the assistant node.
const PROGRESS_ONLY_ASSISTANT_LABELS = new Set(['pro thinking', 'thinking', 'extended pro', 'reasoning']);

function isProgressOnlyAssistantText(value) {
  const text = String(value || '')
    .replace(/…/g, '.')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .replace(/\.+$/, '')
    .trim();
  return text.length > 0 && PROGRESS_ONLY_ASSISTANT_LABELS.has(text);
}
export function extractConversationUrl(value) {
  const text = String(value || '').trim();
  if (!text || isTemporaryConversationUrl(text)) return null;
  try {
    const parsed = new URL(text);
    return /\/c\/[^/]+\/?$/.test(parsed.pathname) ? parsed.toString() : null;
  } catch {
    return /\/c\/[^/?#]+/.test(text) ? text : null;
  }
}

// A short first answer can finish while the page still shows the chat's
// temporary id. Saving the answer and reading its model need the real one.
async function waitForConversationUrl(page, run, currentUrl, { pollMs }) {
  if (!isTemporaryConversationUrl(currentUrl)) return null;
  const deadline = Date.now() + CONVERSATION_URL_WAIT_MS;
  while (Date.now() < deadline) {
    const conversationUrl = extractConversationUrl(await page.getUrl().catch(() => ''));
    if (conversationUrl) {
      await run.progress({ conversationUrl });
      return conversationUrl;
    }
    await sleep(pollMs);
  }
  return null;
}

// Reads which model wrote one saved answer by reloading the page, which must
// already be on that answer's conversation. A read that fails for a reason
// another read may cure is made again after a short wait, up to
// MODE_READ_LIMIT reads, and `modeReadFailures` lists every failed read in
// order. A read that ran into the deadline is not repeated: its browser
// commands have not settled, and the tab stays quarantined until they do.
// Nor is a read repeated once a stop was requested for the running query.
// A query calls this when its answer completes, and a finished run left
// unverified can call it again later. `onRepeat` is called before each read
// after the first. `unverifiedReason` is the last failed read's reason, or
// `model_slug_unrecognized` when the evidence maps to no mode.
export async function readAnswerMode(page, run, { conversationUrl, providerMessageId, onRepeat = async () => {}, modeReadRetryDelayMs = 2_000 } = {}) {
    if (typeof page.raw.captureNetworkJson !== 'function') {
      return { responseModeEvidence: null, unverifiedReason: 'response_metadata_unsupported' };
    }
    const modeReadFailures = [];
    let reason = 'response_metadata_unavailable';
    for (let read = 1; read <= MODE_READ_LIMIT; read += 1) {
      if (read > 1) {
        if (run?.requested) break;
        await sleep(modeReadRetryDelayMs);
        if (run?.requested) break;
        await onRepeat();
      }
      const observation = await page.runResponseObservationWithDeadline(
        async () => await readChatGptResponseMetadataFromPage(page.raw, { conversationUrl, providerMessageId, timeoutMs: page.navigationTimeoutMs }),
        // The reader's own timer ends its wait for the network; this deadline
        // stops only a reader whose browser commands then fail to settle.
        page.navigationTimeoutMs + page.responseSettlementTimeoutMs,
        { terminateEvaluation: false }
      ).catch((error) => error?.code === 'response_observation_deadline'
        ? { unavailable: 'response_metadata_deadline' }
        : { unavailable: 'response_metadata_read_failed', detail: modeReadFailureDetail(error?.message) });
      const responseModeEvidence = responseModeEvidenceForMessage(observation, { conversationUrl, providerMessageId });
      if (responseModeEvidence) return { responseModeEvidence, unverifiedReason: 'model_slug_unrecognized', modeReadFailures };
      reason = observation?.unavailable ?? 'response_metadata_unavailable';
      modeReadFailures.push({ reason, detail: modeReadFailureDetail(observation?.detail) });
      if (!isRetryableModeReadFailure(reason)) break;
    }
    return { responseModeEvidence: null, unverifiedReason: reason, modeReadFailures };
}

export async function waitForAssistantStable(page, run, options = {}) {
    const operation = async () => await page.runCompatibilityCapability(
        'response',
        async () => await waitForAssistantStableImpl(page, run, options),
        {
          anchorId: 'assistant-message',
          resolveAnchorAfterOperation: true,
          postcondition: (result) => typeof result?.text === 'string' &&
            result.text.length > 0 &&
            isQualifiedCompletionEvidence(result?.meta?.completionEvidence)
        }
      );
    if (!options?.durableObservation) return await operation();
    const timeoutMs = Math.max(
      1,
      Math.floor(Number(options.timeoutMs) || 0),
      Math.floor(Number(options.minimumTimeoutMs) || 0)
    );
    const reconcileGraceMs = Number.isFinite(Number(options.reconcileGraceMs)) && Number(options.reconcileGraceMs) > 0
      ? Math.floor(Number(options.reconcileGraceMs))
      : defaultReconcileGraceMs(timeoutMs);
    const recoveryTimeoutMs = Number.isFinite(Number(options.recoveryTimeoutMs)) && Number(options.recoveryTimeoutMs) > 0
      ? Math.floor(Number(options.recoveryTimeoutMs))
      : Math.min(page.captureHostTimeoutMs, 30_000);
    const backstopSlackMs = Number.isFinite(Number(options.backstopSlackMs)) && Number(options.backstopSlackMs) > 0
      ? Math.floor(Number(options.backstopSlackMs))
      : 3 * (EVALUATION_TERMINATION_TIMEOUT_MS + page.responseSettlementTimeoutMs) +
        5_000 + RESPONSE_BACKSTOP_MARGIN_MS;
    const observationStartedAt = Date.now();
    try {
      return await page.runResponseObservationWithDeadline(
        operation,
        timeoutMs + reconcileGraceMs + recoveryTimeoutMs + backstopSlackMs
      );
    } catch (error) {
      if (error?.code !== 'response_observation_deadline') throw error;
      const timeout = new Error('response_reconcile_timeout');
      timeout.data = {
        conversationUrl: null,
        responseDebug: {
          version: 1,
          softDeadlineMs: timeoutMs,
          reconcileGraceMs,
          hardDeadlineMs: timeoutMs + reconcileGraceMs,
          elapsedMs: Math.max(0, Date.now() - observationStartedAt)
        },
        recovery: { status: 'unavailable', reason: 'response_capability_deadline' }
      };
      throw timeout;
    }
}

async function captureAssistantBaseline(page, { preSendCount = 0, preSendText = '', providerMessageId = null } = {}) {
    const currentUrl = await page.getUrl().catch(() => null);
    let target = null;
    try {
      target = parseChatGptEntryTarget(currentUrl);
    } catch {}
    if (target?.kind !== 'canonical-conversation') {
      return preSendCount === 0 && !String(preSendText || '').trim() ? { kind: 'empty' } : null;
    }
    const id = String(providerMessageId || '').trim();
    return id ? { kind: 'provider-tail', signature: `provider:${id}` } : null;
}

export async function readLastAssistantState(page, { durableObservation = false } = {}) {
    const assistantSel = JSON.stringify(page.selectors.assistantMessage);
    const assistantOwnerSel = JSON.stringify(page.transcriptDependencySelector(
      'transcript-message-id',
      '[data-message-id]'
    ) || '');
    const roleSelRaw = page.transcriptDependencySelector(
      'transcript-message',
      '[data-message-author-role]'
    );
    const roleSel = JSON.stringify(typeof roleSelRaw === 'string' && roleSelRaw.trim() ? roleSelRaw : '');
    const roleStrict = page.uiContract?.kind === 'chatgpt' &&
      typeof roleSelRaw === 'string' && !!roleSelRaw.trim();
    const snapshot = applyAssistantNodeBasis(await page.eval(`(() => {
      const messageRole = ${chatgptMessageRole.toString()};
      const messageId = ${chatgptMessageId.toString()};
      const nodes = Array.from(document.querySelectorAll(${assistantSel}));
      const lastNode = nodes[nodes.length - 1];
      const pageText = ((document.querySelector('main') || document.body)?.innerText || '').trim();
      const ownerSelector = ${assistantOwnerSel};
      const rawProviderMessageId = lastNode ? messageId(lastNode, ownerSelector) : '';
      const providerMessageId = /^[A-Za-z0-9](?:[A-Za-z0-9_.:-]{0,511})$/.test(rawProviderMessageId)
        ? rawProviderMessageId
        : null;
      const roleSel = ${roleSel};
      const qualifiedNodes = roleSel
        ? nodes.filter(n => messageRole(n) === 'assistant')
        : [];
      const qualifiedLast = qualifiedNodes[qualifiedNodes.length - 1] || null;
      const rawQualifiedProviderMessageId = qualifiedLast ? messageId(qualifiedLast, ownerSelector) : '';
      const qualifiedProviderMessageId = /^[A-Za-z0-9](?:[A-Za-z0-9_.:-]{0,511})$/.test(rawQualifiedProviderMessageId)
        ? rawQualifiedProviderMessageId
        : null;
      const qualifiedTxt = (qualifiedLast?.innerText || '').trim();
      return { count: nodes.length,
        lastText: (lastNode?.innerText || '').trim(),
        pageText,
        providerMessageId,
        qualifiedCount: qualifiedNodes.length,
        qualifiedTxt,
        qualifiedProviderMessageId
      };
    })()`), { roleStrict });
    const structuredAssistantBaseline = durableObservation
      ? await captureAssistantBaseline(page, {
          preSendCount: snapshot?.count || 0,
          preSendText: snapshot?.lastText || '',
          providerMessageId: snapshot?.providerMessageId || null
        })
      : null;
    return { snapshot, structuredAssistantBaseline };
}

// Loads the conversation page again as a new document. Returns null once it
// has loaded, else why it did not.
async function reloadConversationPage(page, currentUrl, { navigateToNewDocument }) {
    let target = null;
    try {
      target = parseChatGptEntryTarget(currentUrl || '');
    } catch {}
    if (target?.kind !== 'canonical-conversation') return 'not_a_conversation_page';
    try {
      await navigateToNewDocument(target.chatUrl, Date.now() + page.navigationTimeoutMs);
      return null;
    } catch (error) {
      return modeReadFailureDetail(error?.message) || error?.code || 'reload_failed';
    }
}

// Loads the conversation again and reads its last reply, for a reply whose
// message was replaced while the live tab kept showing both messages. The
// reloaded reply is taken only once it holds still and is the end of the
// text the live tab showed, so a page that shows another message, an early
// message alone or nothing leaves that text as the answer.
async function rereadReplacedReply(page, run, { heldText, currentUrl, readUntil, stableMs, pollMs, durableObservation, navigateToNewDocument }) {
    const reloadFailure = await reloadConversationPage(page, currentUrl, { navigateToNewDocument });
    if (reloadFailure) return { outcome: reloadFailure };
    const squash = (text) => String(text || '').replace(/\s+/g, ' ').trim();
    const held = squash(heldText);
    const deadline = Math.min(Date.now() + RESPONSE_RENDER_STALL_MS, readUntil);
    let candidate = '';
    let candidateSince = 0;
    while (Date.now() < deadline) {
      run.throwIfStopRequested();
      let snapshot;
      try {
        ({ snapshot } = durableObservation
          ? await page.runResponseObservationWithDeadline(
              async () => await readLastAssistantState(page),
              Math.max(1, deadline - Date.now())
            )
          : await readLastAssistantState(page));
      } catch {
        // The answer is already in hand; a failed read keeps it.
        break;
      }
      const text = String(snapshot?.lastText || '').trim();
      if (!text || isProgressOnlyAssistantText(text) || !held.endsWith(squash(text))) {
        candidate = '';
      } else if (text !== candidate) {
        candidate = text;
        candidateSince = Date.now();
      } else if (Date.now() - candidateSince >= stableMs) {
        return { outcome: 'reloaded', text };
      }
      await sleep(pollMs);
    }
    return { outcome: 'reloaded_reply_not_matched' };
}

async function waitForAssistantStableImpl(page, run, {
    timeoutMs = 5 * 60_000,
    stableMs = 1500,
    pollMs = 400,
    preSendCount = 0,
    preSendText = '',
    preSendPageText = '',
    preSendStopCount = 0,
    sendReceipt = null,
    preSendProviderMessageId = null,
    minimumTimeoutMs = 0,
    minimumStableMs = 0,
    extraThinkingPattern = '',
    imageGeneration = false,
    durableObservation = false,
    reconcileGraceMs = null,
    recoveryTimeoutMs = null,
    structuredAssistantBaseline = null,
    deepResearchObservation = false,
    preSendDeepResearchText = '',
    readDeepResearchText = async () => '',
    navigateToNewDocument
} = {}) {
    const assistantSel = JSON.stringify(page.selectors.assistantMessage);
    const assistantOwnerSel = JSON.stringify(page.transcriptDependencySelector(
      'transcript-message-id',
      '[data-message-id]'
    ) || '');
    const assistantRoleSelRaw = page.transcriptDependencySelector(
      'transcript-message',
      '[data-message-author-role]'
    );
    const assistantRoleSel = JSON.stringify(typeof assistantRoleSelRaw === 'string' && assistantRoleSelRaw.trim() ? assistantRoleSelRaw : '');
    const roleStrict = page.uiContract?.kind === 'chatgpt' &&
      typeof assistantRoleSelRaw === 'string' && !!assistantRoleSelRaw.trim();
    const stopSel = JSON.stringify(page.selectors.stopButton);
    const sendSel = JSON.stringify(page.selectors.sendButton);
    const promptSel = JSON.stringify(page.selectors.promptTextarea || '');
    const composerRootSel = JSON.stringify(
      page.selectors.composerRoot || page.selectors.promptTextarea || 'form'
    );
    const extraThinkingSource = JSON.stringify(String(extraThinkingPattern || '').trim());
    const imageGenerationSource = imageGeneration ? 'true' : 'false';
    const effectiveTimeoutMs = Math.max(
      Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Math.floor(Number(timeoutMs)) : 0,
      Number.isFinite(Number(minimumTimeoutMs)) && Number(minimumTimeoutMs) > 0 ? Math.floor(Number(minimumTimeoutMs)) : 0,
      1
    );
    const effectiveReconcileGraceMs = durableObservation
      ? Math.max(
          1,
          Number.isFinite(Number(reconcileGraceMs)) && Number(reconcileGraceMs) > 0
            ? Math.floor(Number(reconcileGraceMs))
            : defaultReconcileGraceMs(effectiveTimeoutMs)
        )
      : 0;
    const hardDeadlineMs = effectiveTimeoutMs + effectiveReconcileGraceMs;
    const start = Date.now();
    let last = '';
    let lastChange = Date.now();
    let newResponseSeen = false;
    let stopGoneAt = null;
    let continueClicks = 0;
    let generationObserved = false;
    let emittedConversationUrl = null;
    let lastWaitDebugAt = 0;
    let lastResponseDebug = null;
    let reconciling = false;
    let renderReloads = 0;
    let renderReloadFailure = null;
    let lastRenderReloadAt = 0;
    // Every message id the reply showed after the send, in order. More than
    // one was seen when ChatGPT replaced the reply's message while generating it.
    const replyMessageIds = [];
    const waitLimitMs = durableObservation ? hardDeadlineMs : effectiveTimeoutMs;
    // Room for a reload that runs to the navigation limit, so it never
    // carries the wait past its deadline.
    const reloadFitsDeadline = () => waitLimitMs - (Date.now() - start) > page.navigationTimeoutMs + 5_000;
    let deepResearchObservationPoll = 0;
    let lastDeepResearchText = '';
    const deepResearchObservationPollInterval = Math.max(
      1,
      Math.ceil(DEEP_RESEARCH_OBSERVATION_INTERVAL_MS / Math.max(1, Number(pollMs) || 1))
    );
    const baselineStopCount = Math.max(0, Number(preSendStopCount) || 0);
    const freshStopCountExpr = freshStopCountScript(sendReceipt?.preSendStopToken || null);

    while (Date.now() - start < waitLimitMs) {
      run.throwIfStopRequested();
      if (durableObservation && !reconciling && Date.now() - start >= effectiveTimeoutMs) {
        reconciling = true;
        await run.progress({
          phase: 'reconciling_response',
          blocked: false,
          responseDebug: {
            version: 1,
            softDeadlineMs: effectiveTimeoutMs,
            reconcileGraceMs: effectiveReconcileGraceMs,
            hardDeadlineMs,
            elapsedMs: Date.now() - start
          }
        });
      }
      let snap;
      try {
        const evaluateResponse = async () => await page.eval(`(() => {
        const extraThinkingRe = ${extraThinkingSource} ? new RegExp(${extraThinkingSource}, 'i') : null;
        const visible = (n) => {
          if (!n) return false;
          const r = n.getBoundingClientRect();
          const style = window.getComputedStyle(n);
          return r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
        };
        const stopNodes = Array.from(document.querySelectorAll(${stopSel})).filter(visible);
        const stopCount = stopNodes.length;
        const stop = stopCount > 0;
        const freshStopCount = ${freshStopCountExpr};
        const send = Array.from(document.querySelectorAll(${sendSel})).find((n) => {
          return visible(n);
        });
        const sendEnabled = send ? !send.disabled : false;
        const sendFound = !!send;
        const messageRole = ${chatgptMessageRole.toString()};
        const messageId = ${chatgptMessageId.toString()};
        const nodes = Array.from(document.querySelectorAll(${assistantSel}));
        const lastNode = nodes[nodes.length - 1];
        const messageIdOwnerSelector = ${assistantOwnerSel};
        const rawProviderMessageId = lastNode ? messageId(lastNode, messageIdOwnerSelector) : '';
        const providerMessageId = /^[A-Za-z0-9](?:[A-Za-z0-9_.:-]{0,511})$/.test(rawProviderMessageId)
          ? rawProviderMessageId
          : null;
        const roleSel = ${assistantRoleSel};
        const qualifiedNodes = roleSel
          ? nodes.filter(n => messageRole(n) === 'assistant')
          : [];
        const qualifiedLast = qualifiedNodes[qualifiedNodes.length - 1] || null;
        const rawQualifiedProviderMessageId = qualifiedLast ? messageId(qualifiedLast, messageIdOwnerSelector) : '';
        const qualifiedProviderMessageId = /^[A-Za-z0-9](?:[A-Za-z0-9_.:-]{0,511})$/.test(rawQualifiedProviderMessageId)
          ? rawQualifiedProviderMessageId
          : null;
        const qualifiedTxt = (qualifiedLast?.innerText || '').trim();
        const prompt = Array.from(document.querySelectorAll(${promptSel})).find(visible) ||
          Array.from(document.querySelectorAll('main textarea, main [role="textbox"], main [contenteditable="true"], textarea, [role="textbox"], [contenteditable="true"]')).find(visible) ||
          null;
        const composerRoot =
          prompt?.closest(${composerRootSel}) ||
          null;
        const fallbackMainText = ((document.querySelector('main') || document.body)?.innerText || '').trim();
        const txt = (lastNode?.innerText || fallbackMainText).trim();
        const imageRoot = lastNode || document.querySelector('main') || document.body;
        const currentUrl = window.location.href || '';
        const hasContinue = Array.from(document.querySelectorAll('button, a')).some(b => /continue generating/i.test((b.textContent||'').trim()));
        const hasRegenerate = Array.from(document.querySelectorAll('button, a')).some(b => /regenerate/i.test((b.textContent||'').trim()));
        const hasError = /something went wrong|try again|error/i.test(txt) && txt.length < 500;
        const isImagePlaceholder = ${IMAGE_PLACEHOLDER_RE}.test(txt);
        const imageVisuals = imageRoot
          ? Array.from(imageRoot.querySelectorAll('img, canvas')).filter((el) => {
              const r = el.getBoundingClientRect();
              const style = window.getComputedStyle(el);
              if (style.visibility === 'hidden' || style.display === 'none') return false;
              return r.width >= 96 && r.height >= 96;
            })
          : [];
        const imageCandidateCount = imageVisuals.length;
        const hasThinkingLine = ${IMAGE_THINKING_LINE_RE}.test(txt);
        // Detect thinking state from UI chrome (banners, status elements), NOT from the
        // assistant response text — responses that mention "reasoning" or "thinking" must
        // not trigger this. Scan elements outside the assistant message nodes.
        const thinkingBanner = Array.from(document.querySelectorAll(
          '[class*="think"], [data-testid*="think"], [aria-label*="think"], [class*="research"], [data-testid*="research"], [aria-label*="research"], [class*="search"], [data-testid*="search"], [aria-label*="search"], [class*="source"], [data-testid*="source"], [aria-label*="source"], [class*="clarif"], [data-testid*="clarif"], [aria-label*="clarif"], .sr-only, [role="status"], [aria-live]'
        )).some(el => {
          if (lastNode && lastNode.contains(el)) return false;
          if (composerRoot && composerRoot.contains(el)) return false;
          const text = (el.textContent || '').trim();
          if (!text) return false;
          if (/\bthinking\b|\bpro thinking\b|\bextended pro\b|\breasoning\b/i.test(text)) return true;
          if (extraThinkingRe && extraThinkingRe.test(text)) return true;
          return false;
        });
        const isThinking = thinkingBanner || isImagePlaceholder || (${imageGenerationSource} && imageCandidateCount === 0 && hasThinkingLine);
        const deepResearchFramePresent = !!document.querySelector(${JSON.stringify(DEEP_RESEARCH_IFRAME_SELECTOR)});
        return {
          deepResearchFramePresent,
          stop,
          stopCount,
          freshStopCount,
          sendEnabled,
          sendFound,
          txt,
          count: nodes.length,
          usedFallback: !lastNode,
          hasError,
          hasContinue,
          hasRegenerate,
          isThinking,
          imageCandidateCount,
          pageText: fallbackMainText,
          currentUrl,
          providerMessageId,
          qualifiedCount: qualifiedNodes.length,
          qualifiedTxt,
          qualifiedProviderMessageId
        };
        })()`);
        if (durableObservation) {
          const remainingObservationMs = Math.max(1, hardDeadlineMs - (Date.now() - start));
          snap = await page.runResponseObservationWithDeadline(evaluateResponse, remainingObservationMs);
        } else {
          snap = await evaluateResponse();
        }
      } catch (error) {
        if (error?.code !== 'response_observation_deadline') throw error;
        break;
      }
      snap = applyAssistantNodeBasis(snap, { roleStrict });

      const mainTxt = String(snap?.txt || '');
      const pageText = String(snap?.pageText || '');
      const stopCount = Number.isFinite(Number(snap?.stopCount))
        ? Math.max(0, Number(snap.stopCount))
        : (snap?.stop ? 1 : 0);
      // A snapshot without freshStopCount carries no pre-send baseline, so
      // every visible stop control counts as this send's own.
      const freshStopCount = Number.isFinite(snap?.freshStopCount) ? Math.max(0, snap.freshStopCount) : stopCount;
      const activeStop = freshStopCount > 0;
      const hasImageOutput = Number(snap?.imageCandidateCount || 0) > 0;
      const imagePlaceholder = IMAGE_PLACEHOLDER_RE.test(mainTxt);
      const hasThinkingLine = IMAGE_THINKING_LINE_RE.test(mainTxt);
      const thinking = !!snap?.isThinking || imagePlaceholder || (imageGeneration && !hasImageOutput && hasThinkingLine);
      const finalImageOutput = hasImageOutput && !(imageGeneration && thinking);
      if (activeStop || thinking) generationObserved = true;
      if (
        deepResearchObservation &&
        deepResearchObservationPoll % deepResearchObservationPollInterval === 0
      ) {
        lastDeepResearchText = await readDeepResearchText({ maxChars: 200_000 }).catch(() => '');
      }
      deepResearchObservationPoll += 1;
      const deepResearchText = lastDeepResearchText;
      const deepResearchCompleted = /\bresearch completed in\b/i.test(deepResearchText);
      // A changed nested frame is progress, never final output: ChatGPT keeps
      // rewriting the research panel while it plans and searches. Only the
      // native completion marker qualifies the frame text as the report.
      const nestedResearchReport = !!(
        deepResearchObservation &&
        generationObserved &&
        !activeStop &&
        deepResearchText &&
        deepResearchText !== String(preSendDeepResearchText || '') &&
        deepResearchCompleted
      );
      const effectiveThinking = thinking && !nestedResearchReport;
      const txt = nestedResearchReport ? deepResearchText : mainTxt;
      const conversationUrl = extractConversationUrl(snap?.currentUrl || '');
      if (conversationUrl && conversationUrl !== emittedConversationUrl) {
        emittedConversationUrl = conversationUrl;
        await run.progress({ conversationUrl });
      }
      const replyMessageId = snap?.providerMessageId || null;
      // Only on the page the send ran in: after a render-stall reload the
      // page is already a fresh load.
      if (
        renderReloads === 0 && replyMessageId &&
        replyMessageId !== preSendProviderMessageId && !replyMessageIds.includes(replyMessageId)
      ) {
        replyMessageIds.push(replyMessageId);
      }
      lastResponseDebug = {
        version: 1,
        softDeadlineMs: effectiveTimeoutMs,
        reconcileGraceMs: effectiveReconcileGraceMs || null,
        hardDeadlineMs: waitLimitMs,
        elapsedMs: Date.now() - start,
        count: snap?.count || 0,
        usedFallback: nestedResearchReport ? false : !!snap?.usedFallback,
        deepResearchReport: nestedResearchReport,
        stop: activeStop,
        rawStop: !!snap?.stop,
        stopCount,
        freshStopCount,
        baselineStopCount,
        providerMessageId: snap?.providerMessageId || null,
        preSendProviderMessageId: preSendProviderMessageId || null,
        nodeBasis: snap?.nodeBasis || 'verbatim',
        sendFound: !!snap?.sendFound,
        sendEnabled: !!snap?.sendEnabled,
        thinking: effectiveThinking,
        hasContinue: !!snap?.hasContinue,
        hasError: !!snap?.hasError,
        currentUrl: snap?.currentUrl || null,
        textPreview: clipText(txt, 180) || null,
        pageTextChanged: pageText !== preSendPageText,
        preSendPageTextChars: String(preSendPageText || '').length,
        pageTextChars: pageText.length,
        ...(renderReloads ? { renderReloads } : {}),
        ...(renderReloadFailure ? { renderReloadFailure } : {}),
        ...(replyMessageIds.length > 1 ? { replyMessageIds: [...replyMessageIds] } : {})
      };
      if (Date.now() - lastWaitDebugAt >= 10_000) {
        lastWaitDebugAt = Date.now();
        await run.progress({ responseDebug: { ...lastResponseDebug } });
      }
      const assistantAdvanced = nestedResearchReport ||
        (snap?.count || 0) > preSendCount ||
        ((snap?.count || 0) > 0 && txt !== preSendText);
      const pageChanged = pageText !== preSendPageText;
      if (txt !== last) {
        last = txt;
        lastChange = Date.now();
      }

      // Detect whether we've seen a NEW response (not pre-existing page content).
      // A new response is indicated by: more assistant nodes than before send,
      // or different text than the pre-send last message, or a new stop control appearing.
      if (!newResponseSeen) {
        if (assistantAdvanced || activeStop || effectiveThinking || (preSendCount === 0 && pageChanged)) {
          newResponseSeen = true;
          lastChange = Date.now(); // Reset stability timer for the new response
        }
      }

      // Treat as "generating" when: stop button visible and send not enabled,
      // thinking indicator detected, or stop button visible while send button missing.
      // A missing send button alone is NOT treated as generating — the selector may
      // simply not match the current UI. Only block completion when there's active
      // evidence of generation (stop button or thinking state).
      const generating = (activeStop && !snap?.sendEnabled) || effectiveThinking || (activeStop && !snap?.sendFound);
      // "Stop gone" means the stop control is gone: a hydrating page can show
      // a visible stop control alongside a found-and-enabled send button, and
      // under that contradiction generating is false — timing stop-gone from
      // there let completion fire while the stop was still on screen
      // (2026-09-17 probe run 1's completing snapshot).
      if (generating || activeStop) stopGoneAt = null;
      else if (stopGoneAt == null) stopGoneAt = Date.now();

      const dynamicStableMs = Math.max(
        stableMs,
        Number.isFinite(Number(minimumStableMs)) && Number(minimumStableMs) > 0 ? Math.floor(Number(minimumStableMs)) : 0,
        txt.length > 8000 ? 3000 : txt.length > 2000 ? 2200 : stableMs
      );
      const stable = Date.now() - lastChange >= dynamicStableMs;
      const stopGoneLongEnough = stopGoneAt != null && Date.now() - stopGoneAt >= 800;

      if (!activeStop && snap?.hasContinue && continueClicks < 3) {
        continueClicks += 1;
        await page.eval(`(() => {
          const btn = Array.from(document.querySelectorAll('button, a')).find(b => /continue generating/i.test((b.textContent||'').trim()));
          if (btn) btn.click();
        })()`);
        await sleep(250);
        continue;
      }

      const readyByNodes = (snap?.count || 0) > 0;
      const fallbackWaited = !!snap?.usedFallback && (Date.now() - start >= 2500);
      const fallbackStableLongEnough = txt.length > 0 && (Date.now() - lastChange >= Math.max(dynamicStableMs, 5000));
      const sendReady = snap?.sendEnabled || (!snap?.sendFound && !activeStop && !effectiveThinking);
      // Page-wide fallback text can contain Pro progress chrome even when ChatGPT has
      // not mounted an assistant turn. Durable runs may use it to observe progress,
      // but only an assistant node or the final structured-capture recovery may
      // establish output-bearing success.
      const fallbackReady = !durableObservation && fallbackWaited && pageChanged && (generationObserved || snap?.hasError);
      // Image candidates only count as content for image-generation runs. With no
      // assistant node matched, imageRoot falls back to `main`, where page chrome
      // (empty-state art, picker visuals) yields ≥96px img/canvas elements that
      // would otherwise complete a durable text query on fallback page text —
      // the prompt echo — before the reply mounts.
      const contentReady = readyByNodes || nestedResearchReport || fallbackReady || (imageGeneration && finalImageOutput) || snap?.hasError;
      const responseReady = snap?.hasError || (imageGeneration ? (finalImageOutput || (txt.length > 0 && !effectiveThinking)) : txt.length > 0);
      // A capture whose entire text is a known progress-only label ("Pro
      // thinking") is transient even when every other readiness signal says
      // the surface settled: keep observing until real output or the existing
      // reconciliation timeout.
      const progressOnlyCapture = isProgressOnlyAssistantText(txt);
      // Turn identity: when the page exposed the pre-send tail's provider
      // message id, only a completing node whose id differs may finish the run.
      // The stop control alone proves generation started, not that the observed
      // node is the new reply — on project-routed conversations the previous
      // reply stays mounted and stable while the new turn takes seconds to
      // mount (2026-09-14 probe: "3+3"/"5+5" captured the previous answers as
      // receipt-backed success). Pages that expose no id degrade to the
      // positional/textual advancement above, with the absence recorded in the
      // result meta.
      const turnIdentitySatisfied = preSendProviderMessageId == null || nestedResearchReport ||
        (snap?.providerMessageId != null && snap.providerMessageId !== preSendProviderMessageId);
      // Deep Research now acknowledges a request with an ordinary reply ("Deep
      // Research has started working...") while the report builds in its app
      // frame; until that frame shows the native completion marker the reply
      // is not the output, however stable it is.
      const researchStillRunning = deepResearchObservation && !deepResearchCompleted &&
        (!!snap?.deepResearchFramePresent || !!deepResearchText);
      const done = newResponseSeen && !progressOnlyCapture && !researchStillRunning && turnIdentitySatisfied && (
        (!generating && stopGoneLongEnough && sendReady && stable && responseReady && contentReady) ||
        (!generating && !effectiveThinking && !activeStop && fallbackStableLongEnough && contentReady));
      if (done) {
        // ChatGPT shows a reply's messages in one content element (a reply and
        // the Deep Research report after it share one, per
        // docs/probes/2026-09-26-search-unit-markup-probe.md). When the reply's
        // message is replaced mid-generation, the tab can keep the first
        // message's cut text above the final one, while a fresh load shows only
        // the final one (live 2026-12-14). So a reply that showed more than one
        // message id is read again from a reloaded page. Image and Deep
        // Research runs are left alone, as the render-stall reload leaves them.
        const readCodeBlocks = async () => await page.eval(`(() => {
          const nodes = Array.from(document.querySelectorAll(${assistantSel}));
          const lastNode = nodes[nodes.length - 1];
          const codes = Array.from(lastNode?.querySelectorAll('pre code') || []).map(c => {
            const cls = String(c.className || '');
            const lang = (cls.match(/language-([a-z0-9_-]+)/i) || [])[1] || null;
            return { language: lang, text: (c.innerText || '').trim() };
          }).filter(c => c.text);
          return { codeBlocks: codes };
        })()`);
        // Read before any reload, so the code blocks come from the page whose
        // text is saved.
        let extra = await readCodeBlocks();
        let finalText = txt;
        // A page reloaded for a render stall is already a fresh load.
        if (replyMessageIds.length > 1 && renderReloads === 0 && !imageGeneration && !deepResearchObservation) {
          const reread = reloadFitsDeadline()
            ? await rereadReplacedReply(page, run, {
                navigateToNewDocument,
                heldText: txt,
                currentUrl: snap?.currentUrl,
                readUntil: start + waitLimitMs,
                stableMs: dynamicStableMs,
                pollMs,
                durableObservation
              })
            : { outcome: 'no_time_for_reload' };
          if (reread.text) {
            finalText = reread.text;
            extra = await readCodeBlocks();
          }
          lastResponseDebug = {
            ...lastResponseDebug,
            textPreview: clipText(finalText, 180) || null,
            replacedReplyReload: reread.outcome
          };
        }
        // The 10s-gated wait debug above leaves the run record frozen at the
        // first poll; emit the completing snapshot so post-mortems see the state
        // that actually satisfied the done condition.
        await run.progress({ phase: 'response_received', responseDebug: { ...lastResponseDebug } });
        const servedConversationUrl = conversationUrl || await waitForConversationUrl(page, run, snap?.currentUrl, { pollMs });
        // Qualify the surface this completion came from. Error surfaces carry
        // no evidence (they are not final output); fallback page text without
        // an assistant node is not a qualified surface either — only image
        // runs may complete on visual output alone.
        const completionSource = snap?.hasError
          ? null
          : nestedResearchReport
            ? 'deep-research-report'
            : readyByNodes
              ? 'assistant-node'
              : (imageGeneration && finalImageOutput ? 'image-output' : null);
        return {
          text: finalText,
          codeBlocks: extra?.codeBlocks || [],
          meta: {
            count: snap?.count || 0,
            hasError: !!snap?.hasError,
            providerMessageId: snap?.providerMessageId || null,
            conversationUrl: servedConversationUrl,
            nodeBasis: snap?.nodeBasis || 'verbatim',
            modeUsed: null,
            actualModeIntent: null,
            actualModeLabel: null,
            actualModeSource: null,
            completionEvidence: completionEvidenceFor(completionSource)
          }
        };
      }

      // ChatGPT can finish a reply without rendering it in this tab (live
      // 2026-12-13; why is not known), so ended generation with no completing
      // reply reloads the conversation page, and the polls that follow read
      // the new page as any other. No readiness check: a page without a
      // prompt must not mark the run blocked. Left alone: image and Deep
      // Research runs, which complete through other surfaces, and a node
      // showing only a progress label ("Pro thinking"), which is still
      // working. stopGoneAt is set only while nothing is generating.
      if (
        generationObserved && stopGoneAt != null && !progressOnlyCapture &&
        !imageGeneration && !deepResearchObservation && renderReloads < MAX_RESPONSE_RENDER_RELOADS &&
        Date.now() - Math.max(stopGoneAt, lastChange, lastRenderReloadAt) >= RESPONSE_RENDER_STALL_MS &&
        reloadFitsDeadline()
      ) {
        const reloadFailure = await reloadConversationPage(page, snap?.currentUrl, { navigateToNewDocument });
        if (reloadFailure !== 'not_a_conversation_page') {
          renderReloads += 1;
          renderReloadFailure = reloadFailure;
          lastRenderReloadAt = Date.now();
          lastResponseDebug = {
            ...lastResponseDebug,
            renderReloads,
            ...(renderReloadFailure ? { renderReloadFailure } : {})
          };
          await run.progress({ responseDebug: { ...lastResponseDebug } });
          continue;
        }
      }

      await sleep(pollMs);
    }

    const conversationUrl = await page.runResponseObservationWithDeadline(
      async () => await page.getUrl(),
      Math.min(page.captureHostTimeoutMs, 5_000)
    ).catch(() => null);
    if (durableObservation) {
      let recovery = { status: 'unavailable', reason: 'capture_not_attempted' };
      let target = null;
      try {
        target = parseChatGptEntryTarget(conversationUrl);
      } catch {}
      if (target?.kind === 'canonical-conversation') {
        try {
          const effectiveRecoveryTimeoutMs = Number.isFinite(Number(recoveryTimeoutMs)) && Number(recoveryTimeoutMs) > 0
            ? Math.floor(Number(recoveryTimeoutMs))
            : Math.min(page.captureHostTimeoutMs, 30_000);
          const capture = await page.runResponseObservationWithDeadline(
            async () => await captureConversation(page, { maxCaptureBytes: 16 * 1024 * 1024 }),
            effectiveRecoveryTimeoutMs
          );
          const assistants = capture?.status === 'complete'
            ? capture.rawTurns.filter((turn) => String(turn?.role || '').trim().toLowerCase() === 'assistant')
            : [];
          const finalAssistant = assistants[assistants.length - 1] || null;
          const advanced = captureExtendsAssistantBaseline(capture, structuredAssistantBaseline);
          recovery = {
            status: capture?.status || 'partial',
            reason: capture?.reason || null,
            assistantCount: assistants.length,
            advanced
          };
          if (capture?.status === 'complete' && advanced && String(finalAssistant?.text || '').trim()) {
            const recoveredText = String(finalAssistant.text).trim();
            // The recovery tail passes through the same final-output
            // qualification: a recovered turn whose entire text is a
            // progress-only label cannot establish output-bearing success, so
            // the run keeps its existing non-success terminal path.
            if (isProgressOnlyAssistantText(recoveredText)) {
              recovery = {
                status: 'complete',
                reason: 'final_assistant_progress_only',
                assistantCount: assistants.length,
                advanced: true
              };
            } else {
            return {
              text: recoveredText,
              codeBlocks: [],
              recovery: {
                status: 'complete',
                reason: 'structured_conversation_capture',
                assistantCount: assistants.length,
                advanced: true
              },
              meta: {
                count: assistants.length,
                hasError: false,
                recoveredBy: 'structured_conversation_capture',
                modeVerification: 'unverified_after_recovery',
                providerMessageId: finalAssistant.providerMessageId || null,
                conversationUrl: capture.conversationUrl || conversationUrl,
                modeUsed: null,
                actualModeIntent: null,
                actualModeLabel: null,
                actualModeSource: null,
                completionEvidence: completionEvidenceFor('structured-recovery')
              }
            };
            }
          }
        } catch (error) {
          recovery = {
            status: 'error',
            reason: clipText(error?.code || 'capture_failed', 160)
          };
        }
      } else {
        recovery = { status: 'unavailable', reason: 'canonical_conversation_unavailable' };
      }
      const err = new Error('response_reconcile_timeout');
      err.data = {
        conversationUrl,
        responseDebug: lastResponseDebug,
        recovery
      };
      throw err;
    }
    const err = new Error('timeout_waiting_for_response');
    err.data = { last, conversationUrl, responseDebug: lastResponseDebug };
    throw err;
}
