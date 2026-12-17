import crypto from 'node:crypto';

const GEMINI_HOST = 'gemini.google.com';
const CONVERSATION_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,255})$/;
const ACCT_SCOPE_PATTERN = /^([A-Za-z0-9](?:[A-Za-z0-9._-]{0,115})):acct-(\d+)$/;
const FOREIGN_SCOPE_PATTERN = /:kimi-(?:ai|com)$/;

function urlError(field, reason, extra = {}) {
  const error = new Error('invalid_provider_url');
  error.code = 'invalid_provider_url';
  error.data = { provider: 'gemini', field, reason, ...extra };
  return error;
}

function scopeError(reason, extra = {}) {
  const error = new Error('conversation_scope_mismatch');
  error.code = 'conversation_scope_mismatch';
  error.data = { provider: 'gemini', reason, ...extra };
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
  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname !== GEMINI_HOST ||
    parsed.port ||
    parsed.username ||
    parsed.password
  ) {
    throw urlError(field, 'unsupported_origin');
  }
  parsed.search = '';
  parsed.hash = '';
  parsed.pathname = parsed.pathname.replace(/\/+$/, '') || '/';
  return parsed;
}

function parseAccountSlot(pathname) {
  const withSlot = pathname.match(/^\/u\/(\d+)\/app\/([^/]+)$/);
  if (withSlot) {
    return { accountIndex: Number(withSlot[1]), explicitSlot: true, id: withSlot[2] };
  }
  const plain = pathname.match(/^\/app\/([^/]+)$/);
  if (plain) {
    return { accountIndex: 0, explicitSlot: false, id: plain[1] };
  }
  return null;
}

export function parseGeminiEntryTarget(value) {
  const parsed = parseUrl(value);
  if (!parsed) return null;
  const matched = parseAccountSlot(parsed.pathname);
  if (matched) {
    if (!CONVERSATION_ID_PATTERN.test(matched.id)) {
      throw urlError('chatUrl', 'invalid_conversation_id', { pathname: parsed.pathname });
    }
    return {
      kind: 'canonical-conversation',
      chatUrl: parsed.toString(),
      accountIndex: matched.accountIndex
    };
  }
  throw urlError('chatUrl', 'unsupported_path', { pathname: parsed.pathname });
}

export function locationFromConversationUrl(value) {
  const target = parseGeminiEntryTarget(value);
  if (!target || target.kind !== 'canonical-conversation') {
    throw urlError('conversationUrl', 'canonical_conversation_required');
  }
  return {
    kind: 'standalone-conversation',
    conversationUrl: target.chatUrl,
    accountIndex: target.accountIndex
  };
}

export function freshChatUrl(currentUrl = null) {
  if (currentUrl) {
    try {
      const parsed = parseUrl(currentUrl, { field: 'currentUrl' });
      const slot = parsed?.pathname.match(/^\/u\/(\d+)(?:\/|$)/);
      if (slot) return `https://${GEMINI_HOST}/u/${slot[1]}/app`;
    } catch {}
  }
  return `https://${GEMINI_HOST}/app`;
}

export function decodeGeminiLocation(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { kind: 'home' };
  const kind = String(input.kind || '').trim();
  try {
    if (kind === 'home') {
      const idx = Number.isSafeInteger(input.accountIndex) && input.accountIndex >= 0 ? input.accountIndex : null;
      return idx === null ? { kind: 'home' } : { kind: 'home', accountIndex: idx };
    }
    if (kind === 'standalone-conversation') {
      return locationFromConversationUrl(input.conversationUrl);
    }
  } catch {}
  return { kind: 'home' };
}

export function decodePersistedGeminiLocation(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { kind: 'home' };
  if (input.location) return decodeGeminiLocation(input.location);
  if (typeof input.conversationUrl === 'string' && input.conversationUrl.trim()) {
    try { return locationFromConversationUrl(input.conversationUrl); } catch {}
  }
  return { kind: 'home' };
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
    error.data = { provider: 'gemini', field: 'location', reason: 'canonical_conversation_required' };
    throw error;
  }
  const canonical = locationFromConversationUrl(conversationUrl);
  const parsed = new URL(canonical.conversationUrl);
  const matched = parseAccountSlot(parsed.pathname);
  if (!matched || !CONVERSATION_ID_PATTERN.test(matched.id)) {
    const error = new Error('invalid_provider_conversation_id');
    error.code = 'invalid_provider_conversation_id';
    error.data = { provider: 'gemini', field: 'providerConversationId', reason: 'invalid_format' };
    throw error;
  }
  return matched.id;
}

export function canonicalProfileScopeId(location, { profileNamespace = 'profile-main' } = {}) {
  const canonical = locationFromConversationUrl(conversationUrlForLocation(location));
  const raw = String(profileNamespace || '').trim();
  if (FOREIGN_SCOPE_PATTERN.test(raw)) {
    throw scopeError('foreign_provider_scope', { profileScopeId: raw });
  }
  const existing = ACCT_SCOPE_PATTERN.exec(raw);
  if (existing) {
    const slot = Number(existing[2]);
    if (slot !== canonical.accountIndex) {
      throw scopeError('account_slot_mismatch', {
        profileScopeId: raw,
        expectedAccountIndex: canonical.accountIndex,
        actualAccountIndex: slot
      });
    }
    return raw;
  }
  return `${raw}:acct-${canonical.accountIndex}`;
}

export function assertLocationMatchesScope(location, profileScopeId) {
  const canonical = locationFromConversationUrl(conversationUrlForLocation(location));
  const matched = ACCT_SCOPE_PATTERN.exec(String(profileScopeId || ''));
  if (!matched) {
    throw scopeError('missing_account_scope', { profileScopeId, expectedAccountIndex: canonical.accountIndex });
  }
  const slot = Number(matched[2]);
  if (slot !== canonical.accountIndex) {
    throw scopeError('account_slot_mismatch', {
      profileScopeId,
      expectedAccountIndex: canonical.accountIndex,
      actualAccountIndex: slot
    });
  }
}

export function parseStrictOwnedLocation(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.kind !== 'standalone-conversation') return null;
  const actual = Object.keys(value).sort();
  const expected = ['accountIndex', 'conversationUrl', 'kind'];
  if (actual.length !== expected.length || actual.some((k, i) => k !== expected[i])) return null;
  const canonical = locationFromConversationUrl(value.conversationUrl);
  if (canonical.conversationUrl !== value.conversationUrl || canonical.accountIndex !== value.accountIndex) {
    return null;
  }
  return canonical;
}

export function resolveGeminiLocation({ chatUrl = null, projectUrl = null, savedMeta = null } = {}) {
  if (projectUrl) {
    throw urlError('projectUrl', 'projects_unsupported');
  }
  if (chatUrl) {
    const entryTarget = parseGeminiEntryTarget(chatUrl);
    return { location: locationFromConversationUrl(entryTarget.chatUrl), entryTarget, source: 'explicit-chat' };
  }
  const saved = decodePersistedGeminiLocation(savedMeta);
  if (saved.kind !== 'home') return { location: saved, entryTarget: null, source: 'saved-key' };
  return { location: { kind: 'home' }, entryTarget: null, source: 'home' };
}

export function derivedChatKey(chatUrl) {
  const target = parseGeminiEntryTarget(chatUrl);
  return `chat-${crypto.createHash('sha256').update(target.chatUrl).digest('hex').slice(0, 16)}`;
}

export function isValidGeminiProfileScopeId(value) {
  return ACCT_SCOPE_PATTERN.test(String(value || ''));
}

export const geminiLocation = Object.freeze({
  providerId: 'gemini',
  hosts: Object.freeze([GEMINI_HOST]),
  parseEntryTarget: parseGeminiEntryTarget,
  locationFromConversationUrl,
  decodeLocation: decodeGeminiLocation,
  decodePersistedLocation: decodePersistedGeminiLocation,
  parseStrictOwnedLocation,
  projectUrlForLocation,
  conversationUrlForLocation,
  freshChatUrl,
  providerConversationIdFromLocation,
  canonicalProfileScopeId,
  assertLocationMatchesScope,
  resolveLocation: resolveGeminiLocation,
  derivedChatKey,
  isValidProfileScopeId: isValidGeminiProfileScopeId
});
