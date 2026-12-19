import crypto from 'node:crypto';
import {
  assertSameDotBinding,
  encodeDotCursor,
  parseChatGptRecipient,
  parseDotBinding,
  parseDotCursor,
  parseDotMessageBatch
} from '../../chatgpt-recipient.mjs';
import { dotPageScript, parseDotPageObservation } from '../../chatgpt-dot-ui.mjs';
import { freshRunAttempt, stampRunFailure } from '../../run-failure.mjs';
import { sleep } from './page.mjs';

async function observeDot(ctx, options = {}) {
  if (ctx.core.recipient.kind !== 'dot') throw new Error('recipient_conflict');
  return parseDotPageObservation(await ctx.core.chatPage.eval(dotPageScript(options)), { binding: options.binding || ctx.core.dotBinding || null });
}

export async function inspectBinding(ctx) {
  return (await observeDot(ctx)).binding;
}

export async function prepareEntry(ctx, { recipient = ctx.core.recipient, dotBinding = null, timeoutMs = 30_000 } = {}) {
  const requested = parseChatGptRecipient(recipient);
  if (requested.kind !== 'dot' || ctx.core.recipient.kind !== 'dot') throw new Error('recipient_conflict');
  const expected = dotBinding ? parseDotBinding(dotBinding) : ctx.core.dotBinding || null;
  const url = expected?.dotUrl || requested.dotUrl || 'https://chatgpt.com/';
  const current = await ctx.core.getUrl();
  if (current !== url) await ctx.core.navigate(url);
  const deadline = Date.now() + timeoutMs;
  let opened = !!expected || !!requested.dotUrl;
  let lastUnconfirmed;
  while (Date.now() < deadline) {
    ctx.throwIfStopRequested();
    if (!opened) {
      const entry = await ctx.core.chatPage.eval(dotPageScript({ action: 'open' }));
      opened = entry?.state === 'opening';
      if (!opened) {
        try { parseDotPageObservation(entry); } catch (error) {
          if (error.message !== 'dot_binding_unconfirmed') throw error;
          lastUnconfirmed = error;
        }
      }
    }
    if (opened) {
      try {
        const observation = await observeDot(ctx, { binding: expected });
        if (expected) assertSameDotBinding(expected, observation.binding);
        if (requested.dotUrl) {
          const requestedPath = new URL(requested.dotUrl).pathname;
          if (requestedPath !== new URL(observation.binding.dotUrl).pathname && requestedPath !== `/dots/${encodeURIComponent(observation.binding.conversationId)}`) {
            const error = new Error('dot_binding_mismatch');
            error.data = { mismatchedFields: ['dotUrl'] };
            throw error;
          }
        }
        ctx.core.dotBinding = observation.binding;
        return observation.binding;
      } catch (error) {
        if (error.message !== 'dot_binding_unconfirmed') throw error;
        lastUnconfirmed = error;
      }
    }
    await sleep(200);
  }
  throw lastUnconfirmed || new Error('dot_binding_unconfirmed');
}

export async function readMessages(ctx, { after = undefined, limit = 32, maxChars = 20_000, binding = ctx.core.dotBinding } = {}) {
  if (!binding) throw new Error('dot_binding_unconfirmed');
  const cursor = after === undefined ? null : parseDotCursor(after);
  if (cursor) assertSameDotBinding(cursor.binding, binding);
  let observation;
  const deadline = Date.now() + 2_000;
  while (true) {
    try {
      observation = await observeDot(ctx, { action: 'read', binding, ...(cursor ? { after: cursor.messageId } : {}), limit, maxChars });
      break;
    } catch (error) {
      if (error.message !== 'dot_cursor_unavailable' || !cursor || Date.now() >= deadline) throw error;
      await observeDot(ctx, { action: 'history', binding });
      await sleep(200);
    }
  }
  const messages = observation.received;
  if (!Array.isArray(messages)) throw new Error('dot_binding_unconfirmed');
  const unconfirmed = new Set(observation.unconfirmedRequestIds);
  const last = messages.at(-1)?.id ?? cursor?.messageId ?? observation.messages.filter((message) => message.deliveryState === '' && !message.deleted && !unconfirmed.has(message.requestId || message.id)).at(-1)?.id ?? null;
  return parseDotMessageBatch({ binding: observation.binding, messages, cursor: !messages.length && after !== undefined ? after : encodeDotCursor(observation.binding, last), hasMore: observation.hasMore });
}

export async function talk(ctx, { text, binding, timeoutMs = 30_000, recordDotSubmission, recordDotCursor } = {}) {
  if (ctx.core.recipient.kind !== 'dot') throw new Error('recipient_conflict');
  if (typeof text !== 'string' || !text.trim() || text.length > 200_000) throw new Error('invalid_dot_request');
  if (typeof recordDotSubmission !== 'function' || typeof recordDotCursor !== 'function') throw new Error('invalid_dot_submission');
  const run = { kind: 'send', ...freshRunAttempt('send') };
  ctx.core.currentRun = run;
  try {
    ctx.throwIfStopRequested();
    const before = await observeDot(ctx, { binding });
    if (before.draftChars !== 0 || before.uploadCount !== 0) throw new Error('dot_draft_conflict');
    if (before.historyAfter !== null) throw new Error('dot_cursor_unavailable');
    const unconfirmed = new Set(before.unconfirmedRequestIds);
    const canonical = before.messages.filter((message) => message.deliveryState === '' && !unconfirmed.has(message.requestId || message.id));
    if (canonical.length !== before.messages.length) throw new Error('dot_delivery_unconfirmed');
    const cursor = encodeDotCursor(before.binding, canonical.at(-1)?.id ?? null);
    await recordDotCursor(cursor);
    const requestId = crypto.randomUUID();
    await recordDotSubmission({ state: 'unknown', userMessageId: null, requestId });
    ctx.throwIfStopRequested();
    const submitted = await observeDot(ctx, { action: 'submit', binding: before.binding, text, requestId });
    if (submitted.submitted !== true) throw new Error('dot_delivery_unconfirmed');
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      ctx.throwIfStopRequested();
      const observation = await observeDot(ctx, { binding: before.binding });
      const matches = observation.messages.filter((message) => message.direction === 'outgoing' && message.requestId === requestId);
      if (matches.length > 1) throw new Error('dot_delivery_unconfirmed');
      const accepted = matches[0];
      if (accepted && accepted.id !== requestId && accepted.deliveryState === '' && !observation.unconfirmedRequestIds.includes(requestId)) {
        await recordDotSubmission({ state: 'submitted', userMessageId: accepted.id, requestId });
        return { userMessageId: accepted.id, cursor };
      }
      await sleep(200);
    }
    throw new Error('dot_delivery_unconfirmed');
  } catch (error) {
    // http/dot-messages.mjs and http/run-outcomes.mjs take this run's submission from its saved checkpoint.
    throw stampRunFailure(error, run);
  } finally {
    ctx.core.currentRun = null;
  }
}
