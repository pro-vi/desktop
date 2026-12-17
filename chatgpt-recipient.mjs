import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  CHAT_RECIPIENT,
  DOT_BINDING_IDENTITY_FIELDS,
  DOT_SUBMISSION_STATES,
  parseDotBinding,
  parseDotCursor,
  parseDotRunFields,
  parseDotSubmission,
  parseDotUrl,
  parseRunRecipient,
  sameDotBinding
} from './run-recipient-contract.mjs';

export const CHATGPT_CHAT_RECIPIENT = CHAT_RECIPIENT;
export {
  DOT_BINDING_IDENTITY_FIELDS,
  DOT_SUBMISSION_STATES,
  parseDotBinding,
  parseDotCursor,
  parseDotRunFields,
  parseDotSubmission,
  parseDotUrl,
  sameDotBinding
};
export const parseChatGptRecipient = parseRunRecipient;
export const DOT_HTTP_ERROR_STATUS = Object.freeze({
  invalid_dot_url: 400,
  invalid_recipient: 400,
  invalid_dot_request: 400,
  invalid_dot_binding: 409,
  invalid_dot_submission: 409,
  invalid_dot_run: 409,
  recipient_conflict: 409,
  saved_dot_binding_invalid: 409,
  dot_binding_mismatch: 409,
  dot_binding_unconfirmed: 409,
  dot_delivery_unconfirmed: 409,
  dot_submission_transition_invalid: 409,
  dot_operation_unsupported: 409,
  invalid_dot_cursor: 400,
  invalid_dot_batch: 409,
  dot_cursor_unavailable: 409,
  dot_message_too_large: 409,
  dot_draft_conflict: 409,
  run_status_unconfirmed: 503
});

function invalid(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function record(value, code) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid(code);
  return value;
}

function fields(value, required, optional, code) {
  const allowed = new Set([...required, ...optional]);
  if (Object.keys(value).some((key) => !allowed.has(key))) throw invalid(code);
  if (required.some((key) => !Object.hasOwn(value, key))) throw invalid(code);
}

function text(value, code) {
  if (typeof value !== 'string' || !value.trim()) throw invalid(code);
  return value.trim();
}

export function derivedDotKey(dotUrl) {
  if (dotUrl == null) return 'personal-dot';
  return `dot-${createHash('sha256').update(parseDotUrl(dotUrl)).digest('hex').slice(0, 16)}`;
}

export function assertSameDotBinding(left, right) {
  const a = parseDotBinding(left);
  const b = parseDotBinding(right);
  const mismatchedFields = DOT_BINDING_IDENTITY_FIELDS.filter((field) => a[field] !== b[field]);
  if (mismatchedFields.length) {
    const error = invalid('dot_binding_mismatch');
    error.data = { mismatchedFields };
    throw error;
  }
}

export function dotConversationScope(binding) {
  const parsed = parseDotBinding(binding);
  const identity = JSON.stringify(DOT_BINDING_IDENTITY_FIELDS.map((field) => parsed[field]));
  return `dot:${createHash('sha256').update(identity).digest('hex')}`;
}

export function initialDotSubmission() {
  return Object.freeze({ state: 'not-submitted', userMessageId: null, requestId: null });
}

export function parseDotKeyMeta(value) {
  const input = record(value, 'saved_dot_binding_invalid');
  try {
    fields(input, ['recipient', 'dotBinding'], [], 'saved_dot_binding_invalid');
    const recipient = parseChatGptRecipient(input.recipient);
    if (recipient.kind !== 'dot') throw invalid('saved_dot_binding_invalid');
    const dotBinding = parseDotBinding(input.dotBinding);
    if (recipient.dotUrl !== null && recipient.dotUrl !== dotBinding.dotUrl) throw invalid('saved_dot_binding_invalid');
    return { recipient, dotBinding };
  } catch {
    throw invalid('saved_dot_binding_invalid');
  }
}

export function encodeDotCursor(binding, messageId = null) {
  const parsed = parseDotBinding(binding);
  const anchor = messageId === null ? null : text(messageId, 'invalid_dot_cursor');
  return Buffer.from(JSON.stringify({ binding: parsed, messageId: anchor }), 'utf8').toString('base64url');
}

const hasText = (value) => !!value.trim();
const nonempty = z.string().refine(hasText);
const dotTarget = {
  dotUrl: nonempty.refine((value) => { try { parseDotUrl(value); return true; } catch { return false; } }).optional(),
  key: nonempty.optional()
};
const readBounds = {
  maxChars: z.number().int().positive().max(1_000_000).optional(),
  limit: z.number().int().positive().max(32).optional()
};
const cursorInput = nonempty.refine((value) => { try { parseDotCursor(value); return true; } catch { return false; } });

export const DOT_TALK_SCHEMA = z.object({ ...dotTarget, text: z.string().max(200_000).refine(hasText), timeoutMs: z.number().finite().positive().optional() }).strict();
export const DOT_READ_SCHEMA = z.object({ ...dotTarget, ...readBounds, after: cursorInput.optional() }).strict();
export const DOT_WAIT_SCHEMA = z.object({ ...dotTarget, ...readBounds, after: cursorInput, timeoutMs: z.number().finite().nonnegative().optional() }).strict();
export const DOT_OPERATION_SCHEMAS = Object.freeze({ talk: DOT_TALK_SCHEMA, read: DOT_READ_SCHEMA, wait: DOT_WAIT_SCHEMA });

export function parseDotOperationRequest(value, operation, { allowSource = false } = {}) {
  const schema = DOT_OPERATION_SCHEMAS[operation];
  if (!schema) throw invalid('dot_operation_unsupported');
  const effective = allowSource ? schema.extend({ source: nonempty.optional() }) : schema;
  const result = effective.safeParse(value);
  if (!result.success) throw invalid('invalid_dot_request');
  return { ...result.data, ...(result.data.dotUrl ? { dotUrl: parseDotUrl(result.data.dotUrl) } : {}), ...(result.data.key ? { key: result.data.key.trim() } : {}) };
}

export function parseDotMessageBatch(value) {
  const input = record(value, 'invalid_dot_batch');
  fields(input, ['binding', 'messages', 'cursor', 'hasMore'], ['timedOut'], 'invalid_dot_batch');
  const binding = parseDotBinding(input.binding);
  const cursor = parseDotCursor(input.cursor);
  if (!sameDotBinding(binding, cursor.binding) || typeof input.hasMore !== 'boolean' || !Array.isArray(input.messages) || input.messages.length > 32) throw invalid('invalid_dot_batch');
  if (Object.hasOwn(input, 'timedOut') && typeof input.timedOut !== 'boolean') throw invalid('invalid_dot_batch');
  const ids = new Set();
  const messages = input.messages.map((value) => {
    const message = record(value, 'invalid_dot_batch');
    fields(message, ['id', 'sender', 'text', 'createdAt', 'hasAttachments', 'taskCardOnly'], [], 'invalid_dot_batch');
    const id = text(message.id, 'invalid_dot_batch');
    if (ids.has(id) || message.sender !== 'dot' || (message.text !== null && typeof message.text !== 'string') || typeof message.createdAt !== 'string' || typeof message.hasAttachments !== 'boolean' || typeof message.taskCardOnly !== 'boolean') throw invalid('invalid_dot_batch');
    ids.add(id);
    return { ...message, id };
  });
  if (messages.reduce((count, message) => count + (message.text?.length || 0), 0) > 1_000_000) throw invalid('invalid_dot_batch');
  if ((messages.length && cursor.messageId !== messages.at(-1).id) || (input.timedOut === true && (messages.length || input.hasMore))) throw invalid('invalid_dot_batch');
  return { binding, messages, cursor: input.cursor, hasMore: input.hasMore, ...(Object.hasOwn(input, 'timedOut') ? { timedOut: input.timedOut } : {}) };
}

export function parseDotDelivery(value) {
  const input = record(value, 'invalid_dot_run');
  const runId = text(input.runId, 'invalid_dot_run');
  const dot = parseDotRunFields(input);
  if (dot.dotSubmission.state !== 'submitted' || !dot.dotCursor) throw invalid('dot_delivery_unconfirmed');
  return { runId, ...dot };
}
