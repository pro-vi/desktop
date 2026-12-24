import crypto from 'node:crypto';

function locationHelperError(code, data = {}) {
  const error = new Error(code);
  error.code = code;
  error.data = data;
  return error;
}

export function parseHttpsProviderUrl(value, {
  provider,
  field = 'chatUrl',
  errorCode = 'invalid_provider_url',
  allowedHosts = null,
  hostToOrigin = null
} = {}) {
  if (typeof value !== 'string' || !value.trim()) return null;
  let parsed;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw locationHelperError(errorCode, { provider, field, reason: 'malformed_url' });
  }
  const host = parsed.hostname.toLowerCase();
  const origin = hostToOrigin
    ? (hostToOrigin[host] || null)
    : (Array.isArray(allowedHosts) && allowedHosts.includes(host) ? `https://${host}` : null);
  if (
    parsed.protocol !== 'https:' ||
    !origin ||
    parsed.port ||
    parsed.username ||
    parsed.password
  ) {
    throw locationHelperError(errorCode, { provider, field, reason: 'unsupported_origin' });
  }
  // Looks at a row of slashes from its first one only, and not again from each.
  const pathname = parsed.pathname.replace(/(?<!\/)\/+$/, '') || '/';
  return { origin, pathname, url: `${origin}${pathname}` };
}

export function requireConversationUrl(conversationUrl, { provider } = {}) {
  if (!conversationUrl) {
    throw locationHelperError('owned_conversation_required', {
      provider,
      field: 'location',
      reason: 'canonical_conversation_required'
    });
  }
  return conversationUrl;
}

export function validateProviderConversationId(id, { provider } = {}) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,255})$/.test(id)) {
    throw locationHelperError('invalid_provider_conversation_id', {
      provider,
      field: 'providerConversationId',
      reason: 'invalid_format'
    });
  }
  return id;
}

export function hasExactKeys(value, expectedKeys) {
  const actual = Object.keys(value).sort();
  const expected = [...expectedKeys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

export function chatKeyFromCanonicalUrl(canonicalUrl) {
  return `chat-${crypto.createHash('sha256').update(String(canonicalUrl)).digest('hex').slice(0, 16)}`;
}
