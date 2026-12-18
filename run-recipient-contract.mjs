import { redactForbiddenSecrets } from './privacy-projection.mjs';

// Provider-neutral run recipient, Dot record, and mode-read limit contracts
// shared by run-store.mjs without importing vendor-specific chatgpt-* modules.

export const CHAT_RECIPIENT = Object.freeze({ kind: 'chat' });
export const DOT_SUBMISSION_STATES = Object.freeze(['not-submitted', 'unknown', 'submitted']);
export const DOT_BINDING_IDENTITY_FIELDS = Object.freeze(['accountKey', 'roomId', 'peerAeonId']);

// An answer's mode is read at most this many times before a run reports that
// it could not be read.
export const MODE_READ_LIMIT = 3;

// The browser's own words for a read step that threw, kept so a run record can
// say why the read failed: printable ASCII of bounded length, or null.
export function modeReadFailureDetail(text) {
  return typeof text === 'string'
    ? redactForbiddenSecrets(text).replace(/[^\x20-\x7E]+/g, ' ').trim().slice(0, 200) || null
    : null;
}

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

export function parseDotUrl(value) {
  const input = text(value, 'invalid_dot_url');
  let url;
  try {
    url = new URL(input);
  } catch {
    throw invalid('invalid_dot_url');
  }
  if (
    url.protocol !== 'https:' || url.hostname !== 'chatgpt.com' ||
    url.port || url.username || url.password
  ) throw invalid('invalid_dot_url');
  return url.toString();
}

export function parseRunRecipient(value) {
  if (value === undefined) return CHAT_RECIPIENT;
  const input = record(value, 'invalid_recipient');
  if (input.kind === 'chat') {
    fields(input, ['kind'], [], 'invalid_recipient');
    return CHAT_RECIPIENT;
  }
  if (input.kind === 'dot') {
    fields(input, ['kind'], ['dotUrl'], 'invalid_recipient');
    return Object.freeze({ kind: 'dot', dotUrl: input.dotUrl == null ? null : parseDotUrl(input.dotUrl) });
  }
  throw invalid('invalid_recipient');
}

export function parseDotBinding(value) {
  const input = record(value, 'invalid_dot_binding');
  fields(input, ['dotUrl', 'conversationId', 'roomId', 'peerAeonId', 'accountKey'], [], 'invalid_dot_binding');
  const dotUrl = parseDotUrl(input.dotUrl);
  const conversationId = text(input.conversationId, 'invalid_dot_binding');
  if (!/^\/dots\/[^/]+$/.test(new URL(dotUrl).pathname)) throw invalid('invalid_dot_binding');
  return Object.freeze({
    dotUrl,
    conversationId,
    roomId: text(input.roomId, 'invalid_dot_binding'),
    peerAeonId: text(input.peerAeonId, 'invalid_dot_binding'),
    accountKey: text(input.accountKey, 'invalid_dot_binding')
  });
}

export function sameDotBinding(left, right) {
  const a = parseDotBinding(left);
  const b = parseDotBinding(right);
  return DOT_BINDING_IDENTITY_FIELDS.every((field) => a[field] === b[field]);
}

export function parseDotSubmission(value) {
  const input = record(value, 'invalid_dot_submission');
  fields(input, ['state', 'userMessageId', 'requestId'], [], 'invalid_dot_submission');
  if (!DOT_SUBMISSION_STATES.includes(input.state)) throw invalid('invalid_dot_submission');
  if (input.state === 'submitted') {
    return Object.freeze({
      state: 'submitted',
      userMessageId: text(input.userMessageId, 'invalid_dot_submission'),
      requestId: text(input.requestId, 'invalid_dot_submission')
    });
  }
  if (input.userMessageId !== null) throw invalid('invalid_dot_submission');
  if (input.state === 'not-submitted' && input.requestId !== null) throw invalid('invalid_dot_submission');
  return Object.freeze({
    state: input.state,
    userMessageId: null,
    requestId: input.requestId === null ? null : text(input.requestId, 'invalid_dot_submission')
  });
}

export function parseDotCursor(value) {
  const input = text(value, 'invalid_dot_cursor');
  if (!/^[A-Za-z0-9_-]+$/.test(input)) throw invalid('invalid_dot_cursor');
  try {
    const bytes = Buffer.from(input, 'base64url');
    if (bytes.toString('base64url') !== input) throw invalid('invalid_dot_cursor');
    const decoded = record(JSON.parse(bytes.toString('utf8')), 'invalid_dot_cursor');
    fields(decoded, ['binding', 'messageId'], [], 'invalid_dot_cursor');
    return {
      binding: parseDotBinding(decoded.binding),
      messageId: decoded.messageId === null ? null : text(decoded.messageId, 'invalid_dot_cursor')
    };
  } catch {
    throw invalid('invalid_dot_cursor');
  }
}

export function parseDotRunFields(value) {
  record(value, 'invalid_dot_run');
  const recipient = parseRunRecipient(value.recipient);
  if (recipient.kind !== 'dot') throw invalid('invalid_dot_run');
  const dotBinding = value.dotBinding == null ? null : parseDotBinding(value.dotBinding);
  const dotSubmission = parseDotSubmission(value.dotSubmission);
  if (dotSubmission.state !== 'not-submitted' && dotBinding === null) throw invalid('invalid_dot_run');
  const dotCursor = value.dotCursor == null ? null : text(value.dotCursor, 'invalid_dot_cursor');
  if (dotCursor) {
    const cursor = parseDotCursor(dotCursor);
    if (!dotBinding || !sameDotBinding(cursor.binding, dotBinding)) throw invalid('invalid_dot_run');
  }
  return { recipient, dotBinding, dotSubmission, dotCursor };
}
