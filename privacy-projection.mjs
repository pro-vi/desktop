// Positive browser-to-application privacy boundary enforced uniformly before
// caching, hashing, logging, error recording, persistence, and MCP responses.
// Rejects or strips temporary signed download URLs, Bearer tokens, cookies,
// and unknown internal provider message content types while preserving benign
// filenames and visible prose or Markdown code blocks.

export const VISIBLE_CONTENT_TYPES = Object.freeze(['text', 'multimodal_text', 'code_visible']);
export const INTERNAL_EXCLUDED_CONTENT_TYPES = Object.freeze([
  'thoughts',
  'reasoning_recap',
  'user_editable_context',
  'model_editable_context',
  'code',
  'execution_output',
  'system_error',
  'tether_browsing_display',
  'tether_quote'
]);

const FORBIDDEN_RULES = Object.freeze([
  {
    reason: 'signed_provider_download_url',
    pattern: /https?:\/\/[^\s"'<>)]*(?:oaiusercontent\.com|backend-api\/estuary\/content|googleusercontent\.com\/(?:gg|rd-gg|download)[^\s"'<>)]*)[^\s"'<>)]*/gi
  },
  {
    reason: 'signed_url_query_parameter',
    pattern: /https?:\/\/[^\s"'<>)]*[?&](?:sig|x-amz-signature|x-goog-signature|x-amz-credential|x-amz-security-token|access_token|token)=[^\s"'<>)]+/gi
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
    if (rule.pattern.test(text)) {
      rule.pattern.lastIndex = 0;
      return { forbidden: true, reason: rule.reason };
    }
  }
  return { forbidden: false, reason: null };
}

export function redactForbiddenSecrets(text, replacement = '[redacted-secret]') {
  if (typeof text !== 'string' || text.length === 0) return '';
  let output = text;
  for (const rule of FORBIDDEN_RULES) {
    rule.pattern.lastIndex = 0;
    output = output.replace(rule.pattern, replacement);
    rule.pattern.lastIndex = 0;
  }
  return output;
}

export function sanitizeBrowserText(text) {
  if (typeof text !== 'string' || text.length === 0) return '';
  return redactForbiddenSecrets(text, '[provider-file]');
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
  if (INTERNAL_EXCLUDED_CONTENT_TYPES.includes(normalizedType)) return false;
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

const SAFE_ERROR_DATA_SCALAR_KEYS = Object.freeze([
  'field', 'reason', 'provider', 'vendorId', 'tabId', 'status', 'code',
  'failureStage', 'pageVisibility', 'expectedProvider', 'actualProvider',
  'expectedAccountIndex', 'actualAccountIndex', 'expectedSuffix', 'actualSuffix',
  'maxBytes', 'actualBytes', 'limit', 'timeoutMs', 'requested', 'axis'
]);

function sanitizeSafeValue(value, depth = 0) {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') return redactForbiddenSecrets(value).slice(0, 400);
  if (depth >= 4) return null;
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => sanitizeSafeValue(item, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (['cookie', 'cookies', 'authorization', 'token', 'headers', 'signedUrl', 'downloadUrl', 'rawHtml', 'body'].includes(k)) {
        continue;
      }
      out[k] = sanitizeSafeValue(v, depth + 1);
    }
    return out;
  }
  return null;
}

export function sanitizeErrorPayload(errorLike) {
  const code = typeof errorLike?.code === 'string' && errorLike.code.trim()
    ? redactForbiddenSecrets(errorLike.code.trim()).slice(0, 120)
    : typeof errorLike?.message === 'string' && /^[a-z0-9_:-]{1,120}$/i.test(errorLike.message.trim())
      ? errorLike.message.trim()
      : 'internal_error';
  const rawMessage = typeof errorLike?.message === 'string' ? errorLike.message : String(errorLike || code);
  const message = redactForbiddenSecrets(rawMessage).replace(/[^\x20-\x7E\n]+/g, ' ').trim().slice(0, 400) || code;
  const data = {};
  if (errorLike?.data && typeof errorLike.data === 'object' && !Array.isArray(errorLike.data)) {
    for (const key of SAFE_ERROR_DATA_SCALAR_KEYS) {
      if (Object.hasOwn(errorLike.data, key)) {
        data[key] = sanitizeSafeValue(errorLike.data[key], 0);
      }
    }
    if (errorLike.data.availableOptions && typeof errorLike.data.availableOptions === 'object') {
      data.availableOptions = sanitizeSafeValue(errorLike.data.availableOptions, 0);
    }
  }
  const result = Object.keys(data).length > 0 ? { code, message, data } : { code, message };
  assertNoForbiddenSecrets(result, { field: 'error' });
  return result;
}
