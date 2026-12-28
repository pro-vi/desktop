// Positive browser-to-application privacy boundary enforced uniformly before
// caching, hashing, logging, error recording, persistence, and MCP responses.
// Rejects or strips temporary signed download URLs, Bearer tokens, cookies,
// and unknown internal provider message content types while preserving benign
// filenames and visible prose or Markdown code blocks.

export const VISIBLE_CONTENT_TYPES = Object.freeze(['text', 'multimodal_text', 'code_visible']);

// From a link's start to the first character that cannot be part of it. Links
// with no such character between them count as one.
const LINK = /https?:\/\/[^\s"'<>)]*/gi;
const SIGNATURE_NAMES = '(?:sig|x-amz-signature|x-goog-signature|x-amz-credential|x-amz-security-token|access_token|token)';

// Each rule finds what matches its `pattern` and, where it has a `secret`,
// contains that. Both in one expression would look through the rest of joined
// links again from each "http://" in them: 200 KB of such links took 2.8 seconds,
// in which the process did nothing else.
const FORBIDDEN_RULES = Object.freeze([
  {
    reason: 'signed_provider_download_url',
    pattern: LINK,
    secret: /oaiusercontent\.com|backend-api\/estuary\/content|googleusercontent\.com\/(?:gg|rd-gg|download)/i
  },
  {
    reason: 'signed_url_query_parameter',
    pattern: LINK,
    secret: new RegExp(`[?&]${SIGNATURE_NAMES}=[^\\s"'<>)]`, 'i')
  },
  {
    reason: 'bearer_token',
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/g
  },
  {
    reason: 'cookie_header',
    pattern: /\b(?:Set-Cookie|Cookie)\s*:\s*[^;\r\n=]{1,64}=[^\r\n)]{4,}/gi
  },
  {
    reason: 'session_cookie_value',
    pattern: /\b(?:__Secure-next-auth\.session-token|__Secure-1PSID|__Secure-3PSID|cf_clearance)=[^\s;,'"]{8,}/g
  }
]);

const isSecret = ({ secret }, found) => !secret || secret.test(found);

function privacyError(code, field, reason) {
  const error = new Error(`${code}:${reason}`);
  error.code = code;
  error.data = { field, reason };
  return error;
}

export function detectForbiddenSecret(text) {
  if (typeof text !== 'string' || text.length === 0) return { forbidden: false, reason: null };
  for (const rule of FORBIDDEN_RULES) {
    rule.pattern.lastIndex = 0;
    for (let match; (match = rule.pattern.exec(text));) {
      if (isSecret(rule, match[0])) return { forbidden: true, reason: rule.reason };
    }
  }
  return { forbidden: false, reason: null };
}

const LINK_RULES = FORBIDDEN_RULES.filter(({ pattern }) => pattern === LINK);
const SIGNATURE = new RegExp(`(?:[?&]|&amp;)${SIGNATURE_NAMES}=[^\\s"'<>)]`, 'i');
// A link up to where a reader ends it: at the end of code, of a table cell, of a
// string that is escaped for JSON or HTML, at a ")" or "}" that it did not open, at
// "](", at a bracket or sign that is escaped for Markdown, at Chinese punctuation.
const WHOLE_LINK = /^https?:\/\/(?:[^(){}\]`|\\&，。；：、！？（）]+|\([^()]*\)|\{[^{}]*\}|\](?!\()|\\(?![nrt)\]*|]|$)|&(?!(?:quot|apos|lt|gt|nbsp|#3[49]|#x2[27]|#x3[ce]);))*/i;
// Punctuation and words of another script at its end are not of it. The lookbehind
// is there for time: each run of them is looked at once, not from each of its signs.
const AFTER_LINK = /(?<![\].,:;!?*_~\u0080-\uffff])[\].,:;!?*_~\u0080-\uffff]+$/;

// The rules end a link at its first ")" and do not know "&amp;", so they miss the
// signature in "file(1).pdf?sig=" and "?a=1&amp;sig=". This masks such a link whole.
// Where its end is in doubt, because a signature follows it or the name of another
// secret is in it, it stays as it is.
function maskMissedLinks(text, replacement) {
  return text.replace(/https?:\/\/[^\s"'<>]*/gi, (links) => links.split(/(?=https?:\/\/)/i).map((link) => {
    const [found] = WHOLE_LINK.exec(link);
    const whole = found.replace(AFTER_LINK, '');
    const rest = link.slice(whole.length);
    const seen = whole.split(')', 1)[0];
    const isMissed = SIGNATURE.test(whole.slice(seen.length)) ||
      (SIGNATURE.test(whole) && !LINK_RULES.some((rule) => isSecret(rule, seen)));
    const isClear = !/Bearer$|Cookie:/i.test(found) && !SIGNATURE.test(rest);
    return isMissed && isClear ? replacement + rest : link;
  }).join(''));
}

export function redactForbiddenSecrets(text, replacement = '[redacted-secret]') {
  if (typeof text !== 'string' || text.length === 0) return '';
  let output = maskMissedLinks(text, replacement);
  for (const rule of FORBIDDEN_RULES) {
    output = output.replace(rule.pattern, (found) => (isSecret(rule, found) ? replacement : found));
  }
  return output;
}

export function sanitizeBrowserText(text) {
  if (typeof text !== 'string' || text.length === 0) return '';
  return redactForbiddenSecrets(text, '[provider-file]');
}

// An archive withholds the whole member. It never needs to guess which
// closing parenthesis belongs to Markdown and which belongs to the URL.
export function checkedHistoryText(text) {
  assertNoForbiddenSecrets(text);
  for (const [link] of text.matchAll(/https?:\/\/[^\s"'<>]*/gi)) {
    const decoded = link.replace(/&(?:amp|#0*38|#x0*26);/gi, '&');
    if (SIGNATURE.test(decoded)) {
      throw privacyError('privacy_projection_forbidden', 'history', 'signed_url_query_parameter');
    }
  }
  return text;
}

export function redactStrings(value, transform = sanitizeBrowserText) {
  if (typeof value === 'string') return transform(value);
  if (Array.isArray(value)) return value.map((item) => redactStrings(item, transform));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, redactStrings(item, transform)])
    );
  }
  return value;
}

export function assertNoForbiddenSecrets(value, {
  field = 'payload',
  errorCode = 'privacy_projection_forbidden',
  maxDepth = 16
} = {}) {
  const walk = (node, currentField, depth) => {
    if (node === null || node === undefined) return;
    if (depth > maxDepth) return;
    if (typeof node === 'string') {
      const check = detectForbiddenSecret(node);
      if (check.forbidden) {
        throw privacyError(errorCode, currentField, check.reason);
      }
      return;
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        walk(node[i], `${currentField}.${i}`, depth + 1);
      }
      return;
    }
    if (typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) {
        const keyCheck = detectForbiddenSecret(k);
        if (keyCheck.forbidden) {
          throw privacyError(errorCode, currentField, keyCheck.reason);
        }
        walk(v, `${currentField}.${k}`, depth + 1);
      }
    }
  };
  walk(value, field, 0);
}

export function isVisibleProviderContent({
  role,
  contentType = 'text',
  isThinkingPreamble = false,
  isVisuallyHidden = false
} = {}) {
  if (isThinkingPreamble || isVisuallyHidden) return false;
  const normalizedRole = String(role || '').trim().toLowerCase();
  if (normalizedRole !== 'user' && normalizedRole !== 'assistant') return false;
  const normalizedType = String(contentType || '').trim().toLowerCase();
  if (!VISIBLE_CONTENT_TYPES.includes(normalizedType)) return false;
  return true;
}

export function projectVisibleTurnContent({
  role,
  contentType = 'text',
  text,
  isThinkingPreamble = false,
  isVisuallyHidden = false,
  redactInlineLinks = true
} = {}) {
  if (!isVisibleProviderContent({ role, contentType, isThinkingPreamble, isVisuallyHidden })) {
    return null;
  }
  if (typeof text !== 'string') return null;
  const projected = redactInlineLinks ? sanitizeBrowserText(text) : text;
  assertNoForbiddenSecrets(projected, { field: 'turn.text' });
  const trimmed = projected.replace(/\r\n?/g, '\n').trim();
  return trimmed.length > 0 ? trimmed : null;
}

const SAFE_ERROR_DATA_KEYS = Object.freeze([
  // Identity, location, scope, and provider routing
  'provider', 'vendorId', 'vendor', 'urlProvider', 'tabId', 'key', 'tabKey', 'scope',
  'profileScopeId', 'expectedProvider', 'actualProvider',
  'expectedAccountIndex', 'actualAccountIndex', 'expectedSuffix', 'actualSuffix',
  'expectedIdentity', 'actualIdentity', 'expectedConversationId', 'actualConversationId',
  'origin', 'pathname', 'url', 'conversationUrl', 'sourceUrl', 'projectUrl', 'servedUrl',
  'targetUrl', 'currentUrl', 'expectedUrl', 'actualUrl', 'chatUrl',
  'location', 'expectedLocation', 'actualLocation', 'supportedProviders', 'supportedVendors',
  // Validation, contract, and file diagnostics
  'field', 'fields', 'reason', 'status', 'code', 'kind', 'mode', 'name', 'target', 'retryable',
  'capability', 'items', 'artifactKey',
  'file', 'files', 'path', 'filePath', 'folderPath', 'outDir', 'input', 'metadataPath',
  'fileKey', 'turnId', 'providerMessageId',
  // Picker and model/mode/surface/fast intents
  'axis', 'requested', 'expected', 'observed', 'supported', 'candidates', 'availableOptions',
  'model', 'modelIntent', 'normalizedModelIntent', 'modeIntent', 'legacyModeIntent',
  'effort', 'surface', 'fast',
  'targetIntent', 'activeMode', 'impliedSurface', 'shown', 'modeVerification',
  'modeIntentProvenance', 'modelIntentProvenance', 'generatesImages', 'imageModel',
  // Run lifecycle, pacing, timeouts, staging, and browser UI diagnostics
  'runId', 'stage', 'failureStage', 'phase', 'step', 'pageVisibility',
  'blocked', 'blockedKind', 'submission', 'previousSubmission',
  'activeQuery', 'providerSlots', 'retryAfterMs',
  'timeoutMs', 'limitMs', 'durationMs', 'elapsedMs', 'waitedMs', 'maxBytes', 'actualBytes', 'maxChars', 'actualChars', 'limit',
  'count', 'index', 'userTurns', 'assistantTurns', 'expectedChars', 'stagedChars', 'firstDifference',
  'missing', 'extra', 'unexpected', 'draftAttachments', 'pendingText',
  'detail', 'notice', 'preview', 'answerText', 'imagesShown', 'savedImages', 'recoveredBy',
  'sendDebug', 'state', 'lastState', 'trigger', 'attempts',
  'outputManifest', 'exportState', 'responseDebug', 'recovery', 'structure'
]);

const SENSITIVE_NESTED_ERROR_KEYS = new Set([
  'cookie', 'cookies', 'set-cookie', 'setcookie',
  'authorization', 'auth', 'token', 'accesstoken', 'access_token', 'sessiontoken', 'session_token',
  'headers', 'header', 'signedurl', 'signed_url', 'downloadurl', 'download_url',
  'rawhtml', 'raw_html', 'body', 'secret', 'password', 'credentials'
]);

function sanitizeSafeValue(value, depth = 0) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') return redactForbiddenSecrets(value).slice(0, 2_000);
  if (depth >= 6) return null;
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => sanitizeSafeValue(item, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      if (SENSITIVE_NESTED_ERROR_KEYS.has(k.toLowerCase()) || detectForbiddenSecret(k).forbidden) {
        continue;
      }
      out[k] = sanitizeSafeValue(v, depth + 1);
    }
    return out;
  }
  return null;
}

// Called while an error is handled, so it must not throw another.
export function sanitizeErrorPayload(errorLike) {
  try {
    return describeError(errorLike);
  } catch {
    return { code: 'internal_error', message: 'internal_error' };
  }
}

function describeError(errorLike) {
  const code = typeof errorLike?.code === 'string' && errorLike.code.trim()
    ? redactForbiddenSecrets(errorLike.code.trim()).slice(0, 120)
    : typeof errorLike?.message === 'string' && /^[a-z0-9_:-]{1,120}$/i.test(errorLike.message.trim())
      ? errorLike.message.trim()
      : 'internal_error';
  const rawMessage = typeof errorLike?.message === 'string' ? errorLike.message : String(errorLike || code);
  // Masked again after characters are dropped, because what is left can be a secret.
  const message = redactForbiddenSecrets(redactForbiddenSecrets(rawMessage).replace(/[^\x20-\x7E\n]+/g, ' '))
    .trim().slice(0, 400) || code;
  const data = {};
  if (errorLike?.data && typeof errorLike.data === 'object' && !Array.isArray(errorLike.data)) {
    for (const key of SAFE_ERROR_DATA_KEYS) {
      if (Object.hasOwn(errorLike.data, key) && errorLike.data[key] !== undefined) {
        data[key] = sanitizeSafeValue(errorLike.data[key], 0);
      }
    }
  }
  const result = Object.keys(data).length > 0 ? { code, message, data } : { code, message };
  assertNoForbiddenSecrets(result, { field: 'error' });
  return result;
}
