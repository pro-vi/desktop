import crypto from 'node:crypto';

const KIMI_HOST_TO_ORIGIN = Object.freeze({
  'www.kimi.ai': 'https://www.kimi.ai',
  'kimi.ai': 'https://www.kimi.ai',
  'www.kimi.com': 'https://www.kimi.com',
  'kimi.com': 'https://www.kimi.com'
});
const ORIGIN_TO_SCOPE_SUFFIX = Object.freeze({
  'https://www.kimi.ai': 'kimi-ai',
  'https://www.kimi.com': 'kimi-com'
});
const DEFAULT_ORIGIN = 'https://www.kimi.ai';
const CONVERSATION_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,255})$/;
const KIMI_SCOPE_PATTERN = /^([A-Za-z0-9](?:[A-Za-z0-9._-]{0,115})):(kimi-ai|kimi-com)$/;
const FOREIGN_SCOPE_PATTERN = /:acct-\d+$/;

function urlError(field, reason, extra = {}) {
  const error = new Error('invalid_provider_url');
  error.code = 'invalid_provider_url';
  error.data = { provider: 'kimi', field, reason, ...extra };
  return error;
}

function scopeError(reason, extra = {}) {
  const error = new Error('conversation_scope_mismatch');
  error.code = 'conversation_scope_mismatch';
  error.data = { provider: 'kimi', reason, ...extra };
  return error;
}

function parseUrl(value, { field = 'chatUrl' } = {}) {
  if (typeof value !== 'string' || !value.trim()) return null;
  let parsed;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw urlError(field, 'malformed_url');
  }
  const canonicalOrigin = KIMI_HOST_TO_ORIGIN[parsed.hostname.toLowerCase()] || null;
  if (
    parsed.protocol !== 'https:' ||
    !canonicalOrigin ||
    parsed.port ||
    parsed.username ||
    parsed.password
  ) {
    throw urlError(field, 'unsupported_origin');
  }
  const pathname = parsed.pathname.replace(/\/+$/, '') || '/';
  return { origin: canonicalOrigin, pathname, url: `${canonicalOrigin}${pathname}` };
}

export function parseKimiEntryTarget(value) {
  const parsed = parseUrl(value);
  if (!parsed) return null;
  const match = parsed.pathname.match(/^\/chat\/([^/]+)$/);
  if (!match) {
    throw urlError('chatUrl', 'unsupported_path', { pathname: parsed.pathname });
  }
  const id = match[1];
  if (!CONVERSATION_ID_PATTERN.test(id)) {
    throw urlError('chatUrl', 'invalid_conversation_id', { pathname: parsed.pathname });
  }
  return {
    kind: 'canonical-conversation',
    chatUrl: parsed.url,
    origin: parsed.origin
  };
}

export function locationFromConversationUrl(value) {
  const target = parseKimiEntryTarget(value);
  if (!target || target.kind !== 'canonical-conversation') {
    throw urlError('conversationUrl', 'canonical_conversation_required');
  }
  return {
    kind: 'standalone-conversation',
    conversationUrl: target.chatUrl,
    origin: target.origin
  };
}

export function freshChatUrl(currentUrl = null) {
  if (currentUrl) {
    try {
      const parsed = parseUrl(currentUrl, { field: 'currentUrl' });
      if (parsed?.origin) return `${parsed.origin}/`;
    } catch {}
  }
  return `${DEFAULT_ORIGIN}/`;
}

export function decodeKimiLocation(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { kind: 'home', origin: DEFAULT_ORIGIN };
  const kind = String(input.kind || '').trim();
  try {
    if (kind === 'home') {
      const origin = typeof input.origin === 'string' && ORIGIN_TO_SCOPE_SUFFIX[input.origin]
        ? input.origin
        : DEFAULT_ORIGIN;
      return { kind: 'home', origin };
    }
    if (kind === 'standalone-conversation') {
      return locationFromConversationUrl(input.conversationUrl);
    }
  } catch {}
  return { kind: 'home', origin: DEFAULT_ORIGIN };
}

export function decodePersistedKimiLocation(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { kind: 'home', origin: DEFAULT_ORIGIN };
  if (input.location) return decodeKimiLocation(input.location);
  if (typeof input.conversationUrl === 'string' && input.conversationUrl.trim()) {
    try { return locationFromConversationUrl(input.conversationUrl); } catch {}
  }
  return { kind: 'home', origin: DEFAULT_ORIGIN };
}

export function projectUrlForLocation() {
  return null;
}

export function conversationUrlForLocation(location) {
  return location?.kind === 'standalone-conversation' && typeof location.conversationUrl === 'string'
    ? location.conversationUrl
    : null;
}

export function providerConversationIdFromLocation(location) {
  const conversationUrl = conversationUrlForLocation(location);
  if (!conversationUrl) {
    const error = new Error('owned_conversation_required');
    error.code = 'owned_conversation_required';
    error.data = { provider: 'kimi', field: 'location', reason: 'canonical_conversation_required' };
    throw error;
  }
  const canonical = locationFromConversationUrl(conversationUrl);
  const id = new URL(canonical.conversationUrl).pathname.slice('/chat/'.length);
  if (!CONVERSATION_ID_PATTERN.test(id)) {
    const error = new Error('invalid_provider_conversation_id');
    error.code = 'invalid_provider_conversation_id';
    error.data = { provider: 'kimi', field: 'providerConversationId', reason: 'invalid_format' };
    throw error;
  }
  return id;
}

export function canonicalProfileScopeId(location, { profileNamespace = 'profile-main' } = {}) {
  const canonical = locationFromConversationUrl(conversationUrlForLocation(location));
  const expectedSuffix = ORIGIN_TO_SCOPE_SUFFIX[canonical.origin];
  const raw = String(profileNamespace || '').trim();
  if (FOREIGN_SCOPE_PATTERN.test(raw)) {
    throw scopeError('foreign_provider_scope', { profileScopeId: raw });
  }
  const existing = KIMI_SCOPE_PATTERN.exec(raw);
  if (existing) {
    if (existing[2] !== expectedSuffix) {
      throw scopeError('origin_scope_mismatch', {
        profileScopeId: raw,
        expectedSuffix,
        actualSuffix: existing[2],
        origin: canonical.origin
      });
    }
    return raw;
  }
  return `${raw}:${expectedSuffix}`;
}

export function assertLocationMatchesScope(location, profileScopeId) {
  const canonical = locationFromConversationUrl(conversationUrlForLocation(location));
  const expectedSuffix = ORIGIN_TO_SCOPE_SUFFIX[canonical.origin];
  const matched = KIMI_SCOPE_PATTERN.exec(String(profileScopeId || ''));
  if (!matched) {
    throw scopeError('missing_origin_scope', { profileScopeId, expectedSuffix, origin: canonical.origin });
  }
  if (matched[2] !== expectedSuffix) {
    throw scopeError('origin_scope_mismatch', {
      profileScopeId,
      expectedSuffix,
      actualSuffix: matched[2],
      origin: canonical.origin
    });
  }
}

export function parseStrictOwnedLocation(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.kind !== 'standalone-conversation') return null;
  const actual = Object.keys(value).sort();
  const expected = ['conversationUrl', 'kind', 'origin'];
  if (actual.length !== expected.length || actual.some((k, i) => k !== expected[i])) return null;
  const canonical = locationFromConversationUrl(value.conversationUrl);
  if (canonical.conversationUrl !== value.conversationUrl || canonical.origin !== value.origin) {
    return null;
  }
  return canonical;
}

export function resolveKimiLocation({ chatUrl = null, projectUrl = null, savedMeta = null } = {}) {
  if (projectUrl) {
    throw urlError('projectUrl', 'projects_unsupported');
  }
  if (chatUrl) {
    const entryTarget = parseKimiEntryTarget(chatUrl);
    return { location: locationFromConversationUrl(entryTarget.chatUrl), entryTarget, source: 'explicit-chat' };
  }
  const saved = decodePersistedKimiLocation(savedMeta);
  if (saved.kind !== 'home') return { location: saved, entryTarget: null, source: 'saved-key' };
  return { location: { kind: 'home', origin: DEFAULT_ORIGIN }, entryTarget: null, source: 'home' };
}

export function derivedChatKey(chatUrl) {
  const target = parseKimiEntryTarget(chatUrl);
  return `chat-${crypto.createHash('sha256').update(target.chatUrl).digest('hex').slice(0, 16)}`;
}

export function isValidKimiProfileScopeId(value) {
  return KIMI_SCOPE_PATTERN.test(String(value || ''));
}

export const kimiLocation = Object.freeze({
  providerId: 'kimi',
  hosts: Object.freeze(['www.kimi.ai', 'kimi.ai', 'www.kimi.com', 'kimi.com']),
  parseEntryTarget: parseKimiEntryTarget,
  locationFromConversationUrl,
  decodeLocation: decodeKimiLocation,
  decodePersistedLocation: decodePersistedKimiLocation,
  parseStrictOwnedLocation,
  projectUrlForLocation,
  conversationUrlForLocation,
  freshChatUrl,
  providerConversationIdFromLocation,
  canonicalProfileScopeId,
  assertLocationMatchesScope,
  resolveLocation: resolveKimiLocation,
  derivedChatKey,
  isValidProfileScopeId: isValidKimiProfileScopeId
});
