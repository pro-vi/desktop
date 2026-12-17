import { readFileSync } from 'node:fs';

import { ONESHOT_REQUIRED_ANCHORS, parseOneShotProfile } from '../../oneshot-profile.mjs';
import {
  focusComposer,
  readAttachments,
  readComposer,
  readPageState,
  readSendButton
} from '../../page-script.mjs';
import { redactForbiddenSecrets } from '../../privacy-projection.mjs';
import { compareStagedPrompt } from '../../provider-core.mjs';
import { createGeminiCapture, geminiPageFunction, messageIdFor } from './capture.mjs';
import { createGeminiImages } from './images.mjs';
import { geminiLocation, locationFromConversationUrl } from './location.mjs';
import { closeGeminiMenus, createGeminiPicker, geminiError, geminiSelectors, openGeminiToolsMenu, readMenus, waitFor } from './picker.mjs';

// Google's rate check ("unusual traffic") answers on google.com/sorry/; a
// script that loaded ten chats in about 40 seconds was sent there (2026-12-09).
const BLOCKED_URLS = Object.freeze([/^https?:\/\/[^/]*\bgoogle\.[a-z.]+\/sorry\//i]);

// Whole answer texts that are progress, not an answer. Neither was seen live;
// both only delay completion if an answer is exactly that.
const PROGRESS_LABELS = Object.freeze(['just a sec', 'thinking']);

const PROFILE_URL = new URL('./profile.json', import.meta.url);
// Without these an answer cannot be told from an old one, nor a model chosen.
const REQUIRED_ANCHORS = Object.freeze([...ONESHOT_REQUIRED_ANCHORS, 'exchange', 'mode-trigger', 'mode-option']);

// The conversation's turns as the send and the wait need them: which
// exchanges exist and, for the wait, the state of the newest answer.
const readTurnState = geminiPageFunction((a, h, dom) => {
  const turns = dom.turns();
  const of = (role) => turns.filter((turn) => turn.role === role);
  const idOf = (turn) => (turn ? dom.exchangeIdOf(turn.node) : null);
  const newest = a.withAnswer ? of('assistant').at(-1) : null;
  return {
    url: String(location.href || ''),
    userTurns: of('user').length,
    assistantTurns: of('assistant').length,
    exchangeIds: [...new Set(turns.map(idOf).filter(Boolean))],
    lastRole: turns.at(-1)?.role ?? null,
    lastUserExchangeId: idOf(of('user').at(-1)),
    stopVisible: !!h.first(a.stop),
    lastAssistant: newest ? {
      exchangeId: idOf(newest),
      ...dom.statusOf(newest.node),
      text: dom.answerBodies(newest.node).map((body) => dom.plainText(body)).join('\n').trim(),
      images: a.withImages ? dom.generatedImages(newest.node).map(dom.imageFacts) : [],
      ...(a.withTurnText ? { turnText: h.textOf(newest.node).slice(0, 2000) } : {})
    } : null
  };
});

const readLastUserText = geminiPageFunction((a, h, dom) => {
  const turn = dom.turns().filter((item) => item.role === 'user').at(-1);
  return turn ? dom.userText(turn.node) : null;
});

// Chrome on macOS gives a page no "select all" for a Command+A that arrives
// through DevTools (Chrome 159.0.8154.107, 2026-12-17), so the text is
// selected here too.
function selectComposerText(a, h) {
  const composer = h.first(a.composer);
  if (!composer) return;
  if (composer.matches('textarea, input')) composer.select();
  else window.getSelection?.()?.selectAllChildren(composer);
}

function clickStopButton(a, h) {
  const stop = h.first(a.stop);
  stop?.click();
  return !!stop;
}

function loadProfile(raw) {
  if (typeof raw?.selectorsFor === 'function') return raw;
  return parseOneShotProfile(raw ?? JSON.parse(readFileSync(PROFILE_URL, 'utf8')), {
    vendorId: 'gemini',
    requiredAnchorIds: REQUIRED_ANCHORS
  });
}

function oneLine(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function isProgressOnly(text) {
  const normalized = oneLine(text).toLowerCase().replace(/[.…]+$/u, '');
  return !normalized || PROGRESS_LABELS.includes(normalized);
}

// The newest answer belongs to this send only if its exchange was not on the
// page before the send, and nothing follows it. A page that gives no exchange
// ids is judged by its turn counts, which a fresh chat starts at zero; once
// ids were seen, an answer without one is not yet the server's.
export function isNewAssistantTurn(state, baseline) {
  const none = { isNew: false, turnId: null, proof: null };
  const answer = state?.lastAssistant;
  if (!answer || state.lastRole !== 'assistant') return none;
  const before = state.beforeSend || baseline || {};
  const known = before.exchangeIds || [];
  if (answer.exchangeId) {
    if (known.includes(answer.exchangeId)) return none;
    const providerMessageId = messageIdFor(answer.exchangeId, 'assistant');
    return {
      isNew: true,
      turnId: `provider:${providerMessageId}`,
      proof: { basis: 'exchange-id', exchangeId: answer.exchangeId, providerMessageId, previousExchangeId: known.at(-1) ?? null }
    };
  }
  if (known.length) return none;
  const grew = (name) => Number(state[name] || 0) > Number(before[name] || 0);
  if (!grew('assistantTurns') || !grew('userTurns')) return none;
  return { isNew: true, turnId: null, proof: { basis: 'turn-count', exchangeId: null, providerMessageId: null, assistantTurns: state.assistantTurns } };
}

export function createGeminiAdapter({ profile: givenProfile } = {}) {
  const profile = loadProfile(givenProfile);
  const selectors = geminiSelectors(profile);
  const picker = createGeminiPicker({ profile, selectors });
  const images = createGeminiImages({ selectors });
  const capture = createGeminiCapture({ profile, selectors, images });

  // What one query learns between its steps. The adapter serves every Gemini
  // tab, so it is kept by the query's own context.
  const attempts = new WeakMap();
  const attemptOf = (ctx) => {
    if (!attempts.has(ctx)) attempts.set(ctx, { chatUrl: null, beforeSend: null, imageModel: null, reading: null, changedAt: 0 });
    return attempts.get(ctx);
  };
  const readTurns = (ctx, extra = {}) => ctx.evalScript(readTurnState, { ...selectors, ...extra });

  // --- entry ---

  async function prepareEntry(ctx, { chatUrl = null, projectUrl = null } = {}) {
    // Gemini has no projects; the location module refuses one by name.
    const entry = geminiLocation.resolveLocation({ chatUrl: projectUrl ? null : chatUrl, projectUrl });
    const conversationUrl = geminiLocation.conversationUrlForLocation(entry.location);
    attemptOf(ctx).chatUrl = conversationUrl;
    await ctx.emitProgress({ phase: conversationUrl ? 'resuming_conversation' : 'opening_fresh_chat' });
    const currentUrl = await ctx.page.getUrl().catch(() => '');
    await ctx.core.navigate(conversationUrl || geminiLocation.freshChatUrl(currentUrl));
  }

  // The page must be the conversation asked for, in the same account slot,
  // with its turns shown: a turn that appears only after the send would look
  // like a new answer.
  async function confirmConversation(ctx, chatUrl) {
    const read = () => readTurns(ctx);
    let previous = null;
    const state = await waitFor(ctx, read, (value) => {
      const shown = JSON.stringify([value.url, value.userTurns, value.assistantTurns, value.exchangeIds]);
      const settled = value.userTurns + value.assistantTurns > 0 && shown === previous;
      previous = shown;
      return settled;
    }, { timeoutMs: ctx.timings.controlMs });
    const wanted = locationFromConversationUrl(chatUrl);
    let served = null;
    try { served = locationFromConversationUrl(state.url); } catch {}
    const idOf = geminiLocation.providerConversationIdFromLocation;
    const reason = !served ? 'conversation_not_served'
      : served.accountIndex !== wanted.accountIndex ? 'account_slot_mismatch'
        : idOf(served) !== idOf(wanted) ? 'conversation_id_mismatch' : null;
    if (reason) {
      throw geminiError('conversation_scope_mismatch', {
        reason,
        expectedAccountIndex: wanted.accountIndex,
        actualAccountIndex: served?.accountIndex ?? null
      });
    }
    if (!(state.userTurns + state.assistantTurns)) throw geminiError('conversation_capture_timeout', { reason: 'conversation_messages_not_found' });
  }

  async function confirmFreshChat(ctx) {
    const state = await readTurns(ctx);
    if (state.userTurns || state.assistantTurns) {
      throw geminiError('fresh_chat_unavailable', { servedUrl: state.url, userTurns: state.userTurns, assistantTurns: state.assistantTurns });
    }
    // Files left in the composer by an earlier draft would go out with this prompt.
    const draft = await ctx.evalScript(readAttachments, selectors);
    if (draft.items.length) {
      throw geminiError('fresh_chat_unavailable', {
        servedUrl: state.url,
        reason: 'draft_attachments',
        draftAttachments: draft.items.map((item) => item.text)
      });
    }
  }

  // Gemini has one surface, so there is nothing to switch, and a request for
  // another is refused by the picker, which can say what is offered. What is
  // left to make sure of is the page itself: the conversation asked for, or an
  // empty fresh chat.
  async function ensureSurface(ctx) {
    const { chatUrl } = attemptOf(ctx);
    if (chatUrl) await confirmConversation(ctx, chatUrl);
    else await confirmFreshChat(ctx);
  }

  // --- composer ---

  const lastUserText = (ctx) => ctx.evalScript(readLastUserText, selectors);

  // The upload input can be missing until the tools menu is opened.
  async function revealFileInput(ctx) {
    if ((await readMenus(ctx, selectors)).fileInputs) return null;
    const state = await openGeminiToolsMenu(ctx, selectors);
    return state.tools.length ? { close: () => closeGeminiMenus(ctx, selectors) } : null;
  }

  async function typePrompt(ctx, { prompt, baseline }) {
    const composer = await ctx.evalScript(readComposer, selectors);
    if (!composer?.found) throw geminiError('prompt_focus_failed', { reason: 'composer_not_found' });
    await ctx.clickRect(composer.rect);
    const focus = await ctx.evalScript(focusComposer, selectors);
    if (!focus?.found) throw geminiError('prompt_focus_failed', { reason: 'composer_not_found' });
    let mismatch = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      await ctx.page.sendKey('A', { modifiers: [process.platform === 'darwin' ? 'meta' : 'control'] });
      await ctx.evalScript(selectComposerText, selectors);
      await ctx.page.sendKey('Backspace');
      const lines = prompt.split('\n');
      for (const [index, line] of lines.entries()) {
        ctx.throwIfStopRequested();
        if (line) await ctx.page.insertText(line);
        if (index === lines.length - 1) break;
        // Shift+Enter is meant to add a line, but a page can send on it. The
        // key is named Enter because the Chrome backend knows no "Return" and
        // would give the page a key without a name.
        await ctx.submission.recordDispatchPossible({ reason: 'shift_enter_newline' });
        ctx.throwIfStopRequested();
        await ctx.page.sendKey('Enter', { modifiers: ['shift'] });
      }
      // A user turn that appeared while typing holds part of this prompt if
      // the page sent it; older history that loaded late does not.
      const after = await readTurns(ctx);
      if (after.userTurns > Number(baseline?.userTurns || 0) && oneLine(prompt).includes(oneLine(await lastUserText(ctx)))) {
        ctx.submission.recordSubmissionObserved({ observedBy: 'early_user_turn' });
        throw geminiError('prompt_sent_early', { userTurns: after.userTurns });
      }
      const staged = await ctx.evalScript(readComposer, selectors);
      if (!staged?.found) throw geminiError('missing_staged_prompt', { reason: 'composer_not_found' });
      mismatch = compareStagedPrompt(prompt, staged.text, { usesValue: staged.usesValue });
      if (!mismatch) return { attempts: attempt };
    }
    throw geminiError('prompt_staging_failed', mismatch);
  }

  function requireSendReady(send) {
    if (send.found && send.enabled) return;
    throw geminiError('send_not_triggered', { sendDebug: { found: send.found, enabled: !!send.enabled, clicked: false } });
  }

  // Types the prompt and waits for Send to turn on, then checks everything
  // once more, all before the click on Send. (A prompt of several lines is
  // already recorded as possibly sent, from its first Shift+Enter.)
  async function stagePrompt(ctx, { prompt, baseline }) {
    await images.confirmToolStillOn(ctx, 'before_typing');
    await ctx.emitProgress({ phase: 'typing_prompt' });
    const files = () => ctx.evalScript(readAttachments, selectors);
    const filesBefore = (await files()).items.map((item) => item.text);
    const typing = await typePrompt(ctx, { prompt, baseline });
    requireSendReady(await waitFor(ctx, () => ctx.evalScript(readSendButton, selectors), (value) => value.found && value.enabled, { timeoutMs: ctx.timings.sendEnableMs }));
    await images.confirmToolStillOn(ctx, 'before_send');
    const staged = await ctx.evalScript(readComposer, selectors);
    const mismatch = compareStagedPrompt(prompt, staged?.text, { usesValue: staged?.usesValue });
    if (mismatch) throw geminiError('prompt_staging_failed', { ...mismatch, stage: 'before_send' });
    const shown = await files();
    const failed = [...shown.errorTexts, ...shown.items.filter((item) => item.error).map((item) => item.text)].filter(Boolean);
    if (failed.length) throw geminiError('attachment_upload_failed', { reason: 'provider_error', stage: 'before_send', detail: failed[0] });
    const filesNow = shown.items.map((item) => item.text);
    if (filesNow.join('\n') !== filesBefore.join('\n')) {
      throw geminiError('attachment_not_shown', { stage: 'before_send', expected: filesBefore, shown: filesNow });
    }
    return typing;
  }

  async function clickSend(ctx, { baseline } = {}) {
    await ctx.emitProgress({ phase: 'sending' });
    // Everything on the page at this moment came before the send, turns that
    // loaded while the prompt was typed included.
    const now = await readTurns(ctx);
    const known = new Set([...(baseline?.exchangeIds || []), ...now.exchangeIds]);
    const beforeSend = {
      exchangeIds: [...known],
      userTurns: Math.max(Number(baseline?.userTurns || 0), now.userTurns),
      assistantTurns: Math.max(Number(baseline?.assistantTurns || 0), now.assistantTurns)
    };
    attemptOf(ctx).beforeSend = beforeSend;
    const send = await ctx.evalScript(readSendButton, selectors);
    requireSendReady(send);
    await ctx.clickRect(send.rect);
    // Only a new user turn or a stop control proves the send; a composer can
    // empty for a moment and refill when a provider refuses.
    const seen = (state) => (state.userTurns > beforeSend.userTurns || (state.lastUserExchangeId && !known.has(state.lastUserExchangeId))
      ? 'user_turn'
      : state.stopVisible ? 'stop_control' : null);
    const observedBy = seen(await waitFor(ctx, () => readTurns(ctx), (value) => seen(value) !== null, { timeoutMs: ctx.timings.sendAckMs }));
    if (!observedBy) {
      throw geminiError('send_unconfirmed', { sendDebug: { found: true, enabled: true, clicked: true }, waitedMs: ctx.timings.sendAckMs });
    }
    return { acknowledged: true, observedBy };
  }

  // --- wait ---

  async function readBaseline(ctx) {
    const state = await readTurns(ctx);
    if (state.stopVisible) throw geminiError('already_generating', { reason: 'stop_control_visible' });
    return {
      userTurns: state.userTurns,
      assistantTurns: state.assistantTurns,
      exchangeIds: state.exchangeIds
    };
  }

  // One reading of the wait. The run may pass its deadline only while this
  // says the page is generating: a stop control shows, the new answer changed
  // lately, or it is finished and has not yet held still for the stable
  // window. An answer that ends in some other way stops holding the run.
  async function pollTurnState(ctx, baseline, { imageGeneration = false } = {}) {
    const attempt = attemptOf(ctx);
    const state = await readTurns(ctx, { withAnswer: true, withImages: imageGeneration, withTurnText: imageGeneration && !attempt.imageModel });
    state.beforeSend = attempt.beforeSend || baseline;
    const { isNew } = isNewAssistantTurn(state, baseline);
    const answer = state.lastAssistant;
    if (answer) {
      // The page names the image model only while it draws.
      if (isNew && answer.turnText) attempt.imageModel = images.imageModelFromTurnText(answer.turnText);
      delete answer.turnText;
      answer.text = redactForbiddenSecrets(answer.text);
    }
    state.imageModel = attempt.imageModel;
    // The page shows a full-size control before the image has loaded.
    const finished = isNew && !state.stopVisible && (answer.error || (answer.idle && (answer.images.length
      ? answer.images.every((image) => image.loaded && image.downloadable)
      : !isProgressOnly(answer.text))));
    const reading = JSON.stringify([finished, isNew ? answer.exchangeId : null, isNew && (answer.images.length ? answer.images : answer.text)]);
    if (reading !== attempt.reading) attempt.changedAt = Date.now();
    attempt.reading = reading;
    const heldMs = Date.now() - attempt.changedAt;
    state.stable = finished && heldMs >= ctx.timings.stableMs;
    state.generating = state.stopVisible || (isNew && (finished ? !state.stable : heldMs < ctx.timings.idleSettleMs));
    return state;
  }

  async function qualifyCompletion(state, _baseline, _ctx, { imageGeneration = false, turnProof = null } = {}) {
    if (!state?.stable) return { qualified: false };
    const answer = state.lastAssistant;
    if (answer.error) throw geminiError('provider_response_error', { preview: answer.text.slice(0, 180) });
    if (imageGeneration && !answer.images.length) {
      // Words and no image: a refusal, or a question back.
      throw geminiError('image_not_generated', { preview: answer.text.slice(0, 180), answerText: answer.text.slice(0, 4000), imageModel: state.imageModel });
    }
    const source = imageGeneration ? 'image-output' : 'assistant-node';
    return {
      qualified: true,
      evidence: {
        kind: source,
        source,
        observedAt: Date.now(),
        turnStatus: answer.status,
        providerMessageId: turnProof?.providerMessageId ?? null
      }
    };
  }

  return Object.freeze({
    id: 'gemini',
    name: 'Gemini',
    defaultUrl: 'https://gemini.google.com/app',
    profile,
    selectors,
    location: geminiLocation,
    entry: Object.freeze({
      detectPageState: (ctx) => ctx.evalScript(readPageState, selectors),
      blockedUrls: BLOCKED_URLS,
      prepareEntry,
      ensureSurface
    }),
    picker,
    composer: Object.freeze({
      revealFileInput,
      stagePrompt,
      clickSend,
      clickStop: (ctx) => ctx.evalScript(clickStopButton, selectors),
      readLastUserText: lastUserText
    }),
    wait: Object.freeze({ readBaseline, pollTurnState, isNewAssistantTurn, qualifyCompletion }),
    capture: Object.freeze({
      captureConversation: capture.captureConversation,
      // The core calls this for the answer it just waited for, the one answer
      // whose citation chips are opened.
      captureAnswer: (ctx, options = {}) => capture.captureAnswer(ctx, { expandCitations: true, ...options })
    }),
    capabilities: Object.freeze({
      imageGen: images,
      conversationArtifacts: Object.freeze({
        download: capture.downloadConversationArtifacts,
        downloadOne: capture.downloadConversationArtifact
      })
    })
  });
}

export const geminiAdapter = createGeminiAdapter();

export default geminiAdapter;
