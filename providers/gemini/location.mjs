import {
  chatKeyFromCanonicalUrl,
  hasExactKeys,
  parseHttpsProviderUrl,
  requireConversationUrl,
  validateProviderConversationId
} from '../location-helpers.mjs';

const GEMINI_HOST = 'gemini.google.com';
const GEMINI_ALLOWED_HOSTS = Object.freeze([GEMINI_HOST]);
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
  return parseHttpsProviderUrl(value, {
    provider: 'gemini',
    field,
    allowedHosts: GEMINI_ALLOWED_HOSTS
  });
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
      chatUrl: parsed.url,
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

function accountSlot(pathname) {
  return pathname.match(/^\/u\/(\d+)(?:\/|$)/)?.[1] ?? null;
}

export function freshChatUrl(currentUrl = null) {
  if (currentUrl) {
    try {
      const parsed = parseUrl(currentUrl, { field: 'currentUrl' });
      const slot = accountSlot(parsed.pathname);
      if (slot) return `https://${GEMINI_HOST}/u/${slot}/app`;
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
  const conversationUrl = requireConversationUrl(conversationUrlForLocation(location), { provider: 'gemini' });
  const canonical = locationFromConversationUrl(conversationUrl);
  const parsed = new URL(canonical.conversationUrl);
  const matched = parseAccountSlot(parsed.pathname);
  return validateProviderConversationId(matched?.id, { provider: 'gemini' });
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
  assertAccountScope(canonical.accountIndex, profileScopeId);
}

function assertPageScope(url, profileScopeId) {
  const page = parseUrl(url, { field: 'currentUrl' });
  if (!page) throw scopeError('conversation_not_served');
  assertAccountScope(Number(accountSlot(page.pathname) ?? 0), profileScopeId);
}

function assertAccountScope(accountIndex, profileScopeId) {
  const matched = ACCT_SCOPE_PATTERN.exec(String(profileScopeId || ''));
  if (!matched) {
    throw scopeError('missing_account_scope', { profileScopeId, expectedAccountIndex: accountIndex });
  }
  const slot = Number(matched[2]);
  if (slot !== accountIndex) {
    throw scopeError('account_slot_mismatch', {
      profileScopeId,
      expectedAccountIndex: accountIndex,
      actualAccountIndex: slot
    });
  }
}

export function parseStrictOwnedLocation(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.kind !== 'standalone-conversation') return null;
  if (!hasExactKeys(value, ['accountIndex', 'conversationUrl', 'kind'])) return null;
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
  return chatKeyFromCanonicalUrl(target.chatUrl);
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
  assertPageScope,
  resolveLocation: resolveGeminiLocation,
  derivedChatKey,
  isValidProfileScopeId: isValidGeminiProfileScopeId
});
