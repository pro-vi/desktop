import { readFileSync } from 'node:fs';

import { sameConversationIdentity, identityFromOwnedLocation } from '../../conversation-identity.mjs';
import { PROVIDER_REQUIRED_ANCHORS, parseProviderProfile } from '../profile-schema.mjs';
import { readAttachments, readComposer, readLastUserText, readPageState, readSendButton } from '../../page-script.mjs';
import { sanitizeBrowserText } from '../../privacy-projection.mjs';
import { compareStagedPrompt, matchAttachments, promptDeliveryFor } from '../../provider-core.mjs';
import { getProviderDescriptor } from '../descriptors.mjs';
import {
  conversationAt,
  createKimiCapture,
  findSequencePlaces,
  hashTurnText,
  kimiError,
  kimiPageSelectors,
  suffixPrefixOverlap,
  waitUntil
} from './capture.mjs';
import { kimiLocation } from './location.mjs';
import { createKimiPicker, kimiPickerSelectors } from './picker.mjs';

// The refusal texts Kimi's notice showed live on 2026-11-18. Any other notice
// is recorded and does not end a run.
const KIMI_REFUSAL_NOTICES = Object.freeze([
  /too many people are chatting/i,
  /already have several chats open/i
]);

// Without these a query would go wrong silently, such as a draft's files going
// out with the next prompt.
const KIMI_REQUIRED_ANCHORS = Object.freeze([
  ...PROVIDER_REQUIRED_ANCHORS, 'attachment-area', 'attachment-remove', 'blocking-notice', 'mode-trigger', 'mode-trigger-model', 'mode-trigger-effort'
]);
const MAX_PAGE_NOTICES = 10;

const kimiProfile = parseProviderProfile(
  JSON.parse(readFileSync(new URL('./profile.json', import.meta.url), 'utf8')),
  { vendorId: 'kimi', requiredAnchorIds: KIMI_REQUIRED_ANCHORS }
);

const asSequenceTurn = (turn) => ({ role: turn.role, textHash: turn.textHash || hashTurnText(turn.text) });
const turnSignature = (turn) => `${turn.role}:${turn.textHash}`;

// Prompt delivery compares letters and digits only, so a prompt with neither
// ("???") is compared whole.
function showsPrompt(text, prompt) {
  if (!/[\p{L}\p{N}]/u.test(prompt)) return hashTurnText(text) === hashTurnText(prompt);
  return promptDeliveryFor(prompt, text).complete;
}

// Kimi's page gives its turns no message ids, so a new answer is proved by
// order: the turns from before Send, then the sent prompt as a new user turn,
// then an assistant turn after it.
//
// The page can drop turns from the top, so the turns from before Send may
// survive only as their last few. Two readings then look alike and prove
// nothing: a remainder that occurs twice in the earlier sequence, where a
// window of old turns ("ping", "OK", "ping", "OK") reads like old turns and a
// new answer; and a prompt equal to a dropped one, which the page may have
// mounted again out of order. Whatever cannot be placed is left unproved,
// never taken as the answer.
export function evaluateKimiTurnProgression({ baseline, currentTurns = [], expectedUserText = baseline?.expectedUserText } = {}) {
  const before = baseline?.turns || [];
  const now = currentTurns.map(asSequenceTurn);
  const unproved = (reason, extra = {}) => ({ verified: false, reason, promptShown: false, ...extra });

  const beforeKeys = before.map(turnSignature);
  const nowKeys = now.map(turnSignature);
  const { longest: overlap } = suffixPrefixOverlap(beforeKeys, nowKeys);
  if (before.length && !overlap) return unproved('earlier_turns_changed');
  if (overlap < before.length && findSequencePlaces(beforeKeys, beforeKeys, {
    needleStart: before.length - overlap,
    needleLen: overlap,
    maxMatches: 2
  }).length > 1) {
    return unproved('earlier_turns_ambiguous');
  }
  const placed = { overlapTurns: overlap, droppedTurns: before.length - overlap };

  const prompt = String(expectedUserText || '');
  const addedCount = currentTurns.length - overlap;
  if (addedCount <= 0) return unproved('prompt_not_shown', placed);
  const firstAdded = currentTurns[overlap];
  // One prompt was sent, so its turn comes directly after the earlier ones.
  if (!prompt.trim() || firstAdded.role !== 'user' || !showsPrompt(firstAdded.text, prompt)) {
    return unproved('next_turn_is_not_the_prompt', placed);
  }
  const droppedCount = before.length - overlap;
  const promptKey = nowKeys[overlap];
  for (let i = 0; i < droppedCount; i += 1) {
    if (beforeKeys[i] === promptKey) return unproved('prompt_equals_a_dropped_turn', placed);
  }
  const shown = { ...placed, promptShown: true, userIndex: overlap };
  for (let i = overlap + 1; i < currentTurns.length; i += 1) {
    if (currentTurns[i].role === 'user') return unproved('another_prompt_followed', shown);
  }
  if (addedCount === 1) return unproved('answer_not_shown', shown);
  return { verified: true, reason: null, ...shown, assistantIndex: now.length - 1, answerTextHash: now[now.length - 1].textHash };
}

const sequenceOf = (read) => ({
  turns: read.turns.map(asSequenceTurn),
  userTurns: read.turns.filter((turn) => turn.role === 'user').length
});

const refusalIn = (notice) => (notice && KIMI_REFUSAL_NOTICES.some((pattern) => pattern.test(notice)) ? sanitizeBrowserText(notice) : null);

export function createKimiAdapter({ profile = kimiProfile } = {}) {
  const selectors = Object.freeze({ ...kimiPageSelectors(profile), ...kimiPickerSelectors(profile) });
  const picker = createKimiPicker({ profile, selectors });
  const capture = createKimiCapture({ profile, selectors });

  // What one query has seen so far. The core hands every step of a query the
  // same context object.
  const queries = new WeakMap();
  const seenBy = (ctx) => {
    if (!queries.has(ctx)) {
      queries.set(ctx, { draftAttachmentsRemoved: [], attachmentReport: [], notices: new Set(), answerHash: null, finishedSince: 0, stableSince: 0 });
    }
    return queries.get(ctx);
  };

  async function prepareEntry(ctx, { chatUrl = null, projectUrl = null, timeoutMs }) {
    const { location } = kimiLocation.resolveLocation({ chatUrl, projectUrl });
    const { conversationUrl = null } = location;
    if (!ctx.options?.expectedConversationUrl || !conversationUrl || await ctx.page.getUrl() !== conversationUrl) {
      await ctx.core.navigate(conversationUrl || kimiLocation.freshChatUrl(await ctx.page.getUrl()));
    }
    const ready = await ctx.core.ensureReady({ timeoutMs });
    if (conversationUrl && conversationAt(ready.url)?.conversationUrl !== conversationUrl) {
      throw kimiError('conversation_scope_mismatch', { reason: 'page_shows_another_conversation' });
    }
    if (!conversationUrl && (ready.turns.user || ready.turns.assistant)) {
      throw kimiError('fresh_chat_unavailable', { reason: 'page_shows_earlier_turns' });
    }
  }

  // A draft left by a refused send would go out with the next prompt, files
  // included, so a query starts with none.
  async function ensureSurface(ctx, { pickerIntent, research, imageGeneration }) {
    await picker.rejectUnsupported(ctx, pickerIntent, { research, imageGeneration });
    const { removed, remaining } = await capture.clearDraftAttachments(ctx);
    seenBy(ctx).draftAttachmentsRemoved = removed.map(sanitizeBrowserText);
    if (remaining.length) {
      throw kimiError('fresh_chat_unavailable', { reason: 'draft_attachments', draftAttachments: remaining.map(sanitizeBrowserText) });
    }
  }

  // An open conversation can show its composer before its turns. Turns that
  // mount after Send would pass for new ones, so they must be there, and hold
  // still, before anything is sent.
  async function readBaseline(ctx) {
    const inConversation = conversationAt(await ctx.page.getUrl()) !== null;
    const first = await capture.readTurns(ctx);
    let previous = JSON.stringify(sequenceOf(first).turns);
    ctx.throwIfStopRequested?.();
    await ctx.sleep(Math.min(250, ctx.timings.pollMs));
    const read = await waitUntil(ctx, async () => {
      const next = await capture.readTurns(ctx);
      const key = JSON.stringify(sequenceOf(next).turns);
      const usable = key === previous && !next.stopVisible && (next.turns.length > 0 || !inConversation);
      previous = key;
      return { ...next, usable };
    }, (value) => value.usable, ctx.timings.controlMs);
    if (read.stopVisible) throw kimiError('already_generating', { reason: 'earlier_answer_still_running' });
    if (!read.usable) throw kimiError('conversation_capture_timeout', { reason: 'earlier_turns_not_settled' });
    return { ...sequenceOf(read), expectedUserText: null };
  }

  const readSend = (ctx) => ctx.evalScript(readSendButton, selectors);

  const usableSend = (send) => send.found && send.enabled;
  const requireSend = (send) => {
    if (!usableSend(send)) throw kimiError('send_not_triggered', { reason: send.found ? 'send_disabled' : 'send_not_found' });
    return send;
  };

  // Kimi keeps Send disabled while it processes files, which took longer than
  // a few seconds live. The composer, its files and the page itself can change
  // in that time, so each is read again before the click (picker confirmation
  // runs once immediately afterwards in ProviderCore).
  async function awaitSendReady(ctx, { prompt, baseline, attachmentReport }) {
    requireSend(await waitUntil(ctx, () => readSend(ctx), usableSend, ctx.timings.sendEnableMs));
    const identity = ctx.submission?.scopedIdentity;
    const location = conversationAt(await ctx.page.getUrl());
    if (
      identity &&
      !(location && sameConversationIdentity(identityFromOwnedLocation(identity.profileScopeId || ctx.profileNamespace, location), identity))
    ) {
      throw kimiError('conversation_scope_mismatch', { reason: 'page_left_the_conversation' });
    }
    const staged = await ctx.evalScript(readComposer, selectors);
    const mismatch = compareStagedPrompt(prompt, staged.text, { usesValue: staged.usesValue });
    if (mismatch) throw kimiError('prompt_staging_failed', { reason: 'prompt_changed_before_send', stagedChars: mismatch.stagedChars, expectedChars: mismatch.expectedChars });
    const attached = await ctx.evalScript(readAttachments, selectors);
    if (attached.errorTexts.length || attached.items.some((item) => item.error)) {
      throw kimiError('attachment_upload_failed', { reason: 'provider_error' });
    }
    const match = matchAttachments(attachmentReport, attached);
    if (!match.done) {
      throw kimiError('attachment_not_shown', {
        reason: 'files_changed_before_send',
        missing: match.report.filter((file) => !file.matchedBy || file.pending).map((file) => file.name),
        unexpected: match.unexpected.map(sanitizeBrowserText)
      });
    }
    // Earlier turns that mounted since the baseline join it. A list that only
    // dropped turns from the top adds nothing to it, and one that changed no
    // longer says what came before this prompt.
    const latest = await readBaseline(ctx);
    const baseKeys = baseline.turns.map(turnSignature);
    const latestKeys = latest.turns.map(turnSignature);
    if (findSequencePlaces(latestKeys, baseKeys, { maxMatches: 1 }).length) {
      Object.assign(baseline, latest);
    } else {
      const offset = baseKeys.length - latestKeys.length;
      let isSuffix = latestKeys.length > 0 && offset >= 0;
      for (let i = 0; isSuffix && i < latestKeys.length; i += 1) {
        if (baseKeys[offset + i] !== latestKeys[i]) isSuffix = false;
      }
      if (!isSuffix) {
        throw kimiError('conversation_navigation_changed', { reason: 'earlier_turns_changed_before_send' });
      }
    }
    baseline.expectedUserText = prompt;
    baseline._awaitSendReadyDone = true;
  }

  async function clickSend(ctx, { prompt, baseline, confirmedPicker = null, attachmentReport = [] }) {
    if (!baseline?._awaitSendReadyDone) {
      await awaitSendReady(ctx, { prompt, baseline, confirmedPicker, attachmentReport });
    }
    seenBy(ctx).attachmentReport = attachmentReport;
    const send = requireSend(await readSend(ctx));
    ctx.throwIfStopRequested();
    ctx.assertAttemptActive();
    await ctx.clickRect(send.rect);
    // Only the new user turn or a stop control proves the send: a composer can
    // empty for a moment and refill when Kimi refuses.
    const state = await waitUntil(ctx, () => pollTurnState(ctx, baseline), (value) => value.submissionObserved || value.refusalNotice, ctx.timings.sendAckMs);
    // A refusal after Kimi took the prompt is left to the wait, which by then
    // has the send on record.
    if (!state.submissionObserved && state.refusalNotice) throw kimiError('send_refused', { notice: state.refusalNotice, stage: 'at_send' });
    if (!state.submissionObserved) throw kimiError('send_unconfirmed', { reason: 'no_user_turn_or_stop_control', waitedMs: ctx.timings.sendAckMs });
    return { acknowledged: true, ...state.submissionReceipt };
  }

  async function clickStop(ctx) {
    const stop = await ctx.evalScript((a, h) => {
      const node = h.first(a.stop);
      return node ? h.rectOf(node) : null;
    }, selectors);
    if (!stop) return false;
    await ctx.clickRect(stop);
    return true;
  }

  async function pollTurnState(ctx, baseline) {
    const read = await capture.readTurns(ctx);
    const seen = seenBy(ctx);
    const refusalNotice = refusalIn(read.notice);
    if (read.notice && !refusalNotice && seen.notices.size < MAX_PAGE_NOTICES) seen.notices.add(sanitizeBrowserText(read.notice));
    const progression = evaluateKimiTurnProgression({ baseline, currentTurns: read.turns });
    const turn = progression.verified ? read.turns[progression.assistantIndex] : null;
    const now = Date.now();
    const finished = !!turn && !!turn.text && turn.idle && !read.stopVisible;
    if (finished) {
      seen.finishedSince ||= now;
      if (progression.answerTextHash !== seen.answerHash) seen.stableSince = now;
      seen.answerHash = progression.answerTextHash;
    } else {
      seen.finishedSince = 0;
      seen.answerHash = null;
    }
    const settled = finished && now - seen.stableSince >= ctx.timings.stableMs;
    return {
      stopVisible: read.stopVisible,
      // An answer that has just finished still needs its settling time, even
      // when Kimi worked past the caller's deadline.
      generating: read.stopVisible || (finished && !settled && now - seen.finishedSince < ctx.timings.idleSettleMs),
      refusalNotice,
      providerError: settled && turn.error ? sanitizeBrowserText(turn.text).slice(0, 180) : null,
      submissionObserved: progression.promptShown || read.stopVisible,
      submissionReceipt: { observedBy: progression.promptShown ? 'user_turn' : 'stop_control' },
      pageNotices: [...seen.notices],
      progression,
      answer: turn ? { chars: turn.text.length, idle: turn.idle, settled } : null
    };
  }

  function isNewAssistantTurn(state) {
    const progression = state?.progression;
    if (!progression?.verified) {
      return { isNew: false, proof: null, status: 'unverified', reason: progression?.reason ?? 'page_not_read' };
    }
    return {
      isNew: true,
      proof: {
        kind: 'ordered-turns',
        status: 'verified',
        overlapTurns: progression.overlapTurns,
        droppedTurns: progression.droppedTurns,
        answerTextHash: progression.answerTextHash
      }
    };
  }

  function missingProof(state) {
    if (!state?.progression?.verified) return state?.progression?.reason ?? 'page_not_read';
    if (state.refusalNotice) return 'refusal_notice_shown';
    if (state.stopVisible) return 'stop_control_shown';
    if (!state.answer.idle) return 'answer_actions_not_shown';
    if (!state.answer.chars) return 'answer_empty';
    return state.answer.settled ? null : 'answer_still_changing';
  }

  function qualifyCompletion(state) {
    const reason = missingProof(state);
    if (reason) return { qualified: false, reason };
    return { qualified: true, evidence: { source: 'assistant-node', observedAt: Date.now() } };
  }

  // The files the sent turn lists, against those that were attached. A turn
  // whose file cards cannot be found is "not checked", never "missing".
  function attachmentDeliveryFor(report, turn) {
    if (!report.length) return { checked: false, reason: 'no_attachments' };
    if (!turn.cards.length) return { checked: false, reason: 'no_file_cards_in_turn' };
    const match = matchAttachments(report, { items: turn.cards.map((text) => ({ text })) });
    return {
      checked: true,
      complete: match.done,
      missing: match.report.filter((file) => !file.matchedBy).map((file) => file.name),
      unexpected: match.unexpected.map(sanitizeBrowserText)
    };
  }

  async function captureAnswer(ctx, { baseline } = {}) {
    const captured = await capture.captureAnswer(ctx);
    // The capture reads the last answer on the page. Checked after it, so a
    // prompt someone sent meanwhile cannot lend its answer to this one.
    const read = await capture.readTurns(ctx);
    const progression = evaluateKimiTurnProgression({ baseline, currentTurns: read.turns });
    if (!progression.verified) throw kimiError('answer_capture_failed', { reason: progression.reason });
    const seen = seenBy(ctx);
    return {
      ...captured,
      meta: {
        ...captured.meta,
        attachmentDelivery: attachmentDeliveryFor(seen.attachmentReport, read.turns[progression.userIndex]),
        ...(seen.draftAttachmentsRemoved.length ? { draftAttachmentsRemoved: seen.draftAttachmentsRemoved } : {}),
        ...(seen.notices.size ? { pageNotices: [...seen.notices] } : {}),
        profileContractVersion: profile.contractVersion
      }
    };
  }

  const { id, name, defaultUrl } = getProviderDescriptor('kimi');
  return Object.freeze({
    id,
    name,
    defaultUrl,
    timings: Object.freeze({ sendEnableMs: 60_000 }),
    selectors,
    location: kimiLocation,
    entry: Object.freeze({
      blockedUrls: Object.freeze([]),
      detectPageState: (ctx) => ctx.evalScript(readPageState, selectors),
      prepareEntry,
      ensureSurface
    }),
    picker,
    composer: Object.freeze({
      clearDraftAttachments: capture.clearDraftAttachments,
      awaitSendReady,
      clickSend,
      clickStop,
      readLastUserText: (ctx) => ctx.evalScript(readLastUserText, selectors)
    }),
    wait: Object.freeze({ readBaseline, pollTurnState, isNewAssistantTurn, qualifyCompletion }),
    capture: Object.freeze({
      captureConversation: capture.captureConversation,
      captureAnswer,
      readPageText: capture.readPageText
    }),
    capabilities: Object.freeze({})
  });
}

export const kimiAdapter = createKimiAdapter();
