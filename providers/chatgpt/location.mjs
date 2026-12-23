import {
  chatKeyFromCanonicalUrl,
  hasExactKeys,
  parseHttpsProviderUrl,
  requireConversationUrl,
  validateProviderConversationId
} from '../location-helpers.mjs';

const CHATGPT_HOST = 'chatgpt.com';
const CHATGPT_ALLOWED_HOSTS = Object.freeze([CHATGPT_HOST]);
// ChatGPT shows a new chat's first turn under a temporary id
// (`/c/local-chatgpt%3A<uuid>`, live 2026-12-23) and puts the conversation's own
// id in the URL later. The temporary one names no conversation.
const TEMPORARY_CONVERSATION_PATH = /^(?:\/g\/g-p-[^/]+)?\/c\/local-chatgpt(?::|%3A)[^/]+$/i;
const FOREIGN_SCOPE_SUFFIX = /:(?:acct-\d+|kimi-(?:ai|com))$/;

function parseUrl(value, { field = 'chatUrl' } = {}) {
  return parseHttpsProviderUrl(value, {
    provider: 'chatgpt',
    field,
    errorCode: 'invalid_chatgpt_url',
    allowedHosts: CHATGPT_ALLOWED_HOSTS
  });
}

function projectUrlForConversation(parsed) {
  const match = parsed.pathname.match(/^\/g\/(g-p-[^/]+)\/c\/[^/]+$/);
  return match ? `https://${CHATGPT_HOST}/g/${match[1]}/project` : null;
}

export function isTemporaryConversationUrl(value) {
  try {
    return TEMPORARY_CONVERSATION_PATH.test(parseUrl(value)?.pathname || '');
  } catch {
    return false;
  }
}

export function parseChatGptEntryTarget(value) {
  const parsed = parseUrl(value);
  if (!parsed) return null;
  if (/^\/share\/[^/]+$/.test(parsed.pathname)) {
    return { kind: 'shared-snapshot', chatUrl: parsed.url };
  }
  if (!TEMPORARY_CONVERSATION_PATH.test(parsed.pathname) &&
    (/^\/c\/[^/]+$/.test(parsed.pathname) || /^\/g\/g-p-[^/]+\/c\/[^/]+$/.test(parsed.pathname))) {
    return { kind: 'canonical-conversation', chatUrl: parsed.url };
  }
  const error = new Error('invalid_chatgpt_url');
  error.code = 'invalid_chatgpt_url';
  error.data = { provider: 'chatgpt', field: 'chatUrl', reason: 'unsupported_path', pathname: parsed.pathname };
  throw error;
}

export function parseChatGptProjectUrl(value, { field = 'projectUrl' } = {}) {
  const parsed = parseUrl(value, { field });
  if (!parsed) return null;
  if (!/^\/g\/g-p-[^/]+\/project$/.test(parsed.pathname)) {
    const error = new Error('invalid_chatgpt_url');
    error.code = 'invalid_chatgpt_url';
    error.data = { provider: 'chatgpt', field, reason: 'unsupported_project_path', pathname: parsed.pathname };
    throw error;
  }
  return parsed.url;
}

// A project path segment is `g-p-<32 hex id>` plus an optional `-<slug>` that
// follows the project's current name, so only the id identifies the project.
export function chatGptProjectIdFromUrl(value) {
  try {
    return parseUrl(value)?.pathname.match(/^\/g\/(g-p-(?:[0-9a-f]{32}|[^/]+))/)?.[1] || null;
  } catch {
    return null;
  }
}

export function locationFromConversationUrl(value, { sourceUrl = null } = {}) {
  const target = parseChatGptEntryTarget(value);
  if (!target || target.kind !== 'canonical-conversation') {
    const error = new Error('invalid_chatgpt_url');
    error.code = 'invalid_chatgpt_url';
    error.data = { provider: 'chatgpt', field: 'conversationUrl', reason: 'canonical_conversation_required' };
    throw error;
  }
  const parsed = new URL(target.chatUrl);
  const projectUrl = projectUrlForConversation(parsed);
  return projectUrl
    ? { kind: 'project-conversation', projectUrl, conversationUrl: target.chatUrl, ...(sourceUrl ? { sourceUrl } : {}) }
    : { kind: 'standalone-conversation', conversationUrl: target.chatUrl, ...(sourceUrl ? { sourceUrl } : {}) };
}

export function locationFromProjectUrl(value) {
  const projectUrl = parseChatGptProjectUrl(value);
  return projectUrl ? { kind: 'project-home', projectUrl } : { kind: 'home' };
}

export function decodeChatGptLocation(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { kind: 'home' };
  const kind = String(input.kind || '').trim();
  try {
    if (kind === 'home') return { kind: 'home' };
    if (kind === 'project-home') return locationFromProjectUrl(input.projectUrl);
    if (kind === 'standalone-conversation' || kind === 'project-conversation') {
      return locationFromConversationUrl(input.conversationUrl, {
        sourceUrl: typeof input.sourceUrl === 'string' && input.sourceUrl.trim() ? parseChatGptEntryTarget(input.sourceUrl)?.chatUrl : null
      });
    }
  } catch {}
  return { kind: 'home' };
}

export function decodePersistedChatGptLocation(input) {
  if (typeof input === 'string') {
    try { return locationFromProjectUrl(input); } catch { return { kind: 'home' }; }
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { kind: 'home' };
  if (input.location) return decodeChatGptLocation(input.location);
  // Legacy nullable-pair repair: the specific conversation is authoritative.
  if (typeof input.conversationUrl === 'string' && input.conversationUrl.trim()) {
    try { return locationFromConversationUrl(input.conversationUrl); } catch {}
  }
  if (typeof input.projectUrl === 'string' && input.projectUrl.trim()) {
    try { return locationFromProjectUrl(input.projectUrl); } catch {}
  }
  return { kind: 'home' };
}

export function projectUrlForLocation(location) {
  return location?.kind === 'project-home' || location?.kind === 'project-conversation'
    ? location.projectUrl
    : null;
}

export function conversationUrlForLocation(location) {
  return location?.kind === 'standalone-conversation' || location?.kind === 'project-conversation'
    ? location.conversationUrl
    : null;
}

export function freshChatUrl() {
  return `https://${CHATGPT_HOST}/`;
}

export function providerConversationIdFromLocation(location) {
  const conversationUrl = requireConversationUrl(conversationUrlForLocation(location), { provider: 'chatgpt' });
  const canonicalLocation = locationFromConversationUrl(conversationUrl);
  const canonicalUrl = conversationUrlForLocation(canonicalLocation);
  const segments = new URL(canonicalUrl).pathname.split('/').filter(Boolean);
  return validateProviderConversationId(segments.at(-1), { provider: 'chatgpt' });
}

export function canonicalProfileScopeId(location, { profileNamespace = 'profile-main' } = {}) {
  const scope = String(profileNamespace || '').trim();
  assertLocationMatchesScope(location, scope);
  return scope;
}

export function isValidProfileScopeId(value) {
  return typeof value === 'string' && value.trim().length > 0 && !FOREIGN_SCOPE_SUFFIX.test(value);
}

export function assertLocationMatchesScope(location, profileScopeId) {
  if (FOREIGN_SCOPE_SUFFIX.test(String(profileScopeId || ''))) {
    const error = new Error('conversation_scope_mismatch');
    error.code = 'conversation_scope_mismatch';
    error.data = { provider: 'chatgpt', profileScopeId, reason: 'foreign_provider_scope' };
    throw error;
  }
}

export function parseStrictOwnedLocation(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (!['standalone-conversation', 'project-conversation'].includes(value.kind)) return null;
  const expectedKeys = value.kind === 'project-conversation'
    ? ['kind', 'projectUrl', 'conversationUrl', ...(value.sourceUrl === undefined ? [] : ['sourceUrl'])]
    : ['kind', 'conversationUrl', ...(value.sourceUrl === undefined ? [] : ['sourceUrl'])];
  if (!hasExactKeys(value, expectedKeys)) return null;
  let sourceUrl = null;
  if (value.sourceUrl !== undefined) {
    const sourceTarget = parseChatGptEntryTarget(value.sourceUrl);
    if (sourceTarget?.kind !== 'shared-snapshot') return null;
    sourceUrl = sourceTarget.chatUrl;
  }
  const canonical = locationFromConversationUrl(value.conversationUrl, { sourceUrl });
  if (
    canonical.kind !== value.kind ||
    (value.kind === 'project-conversation' && canonical.projectUrl !== value.projectUrl) ||
    (value.sourceUrl !== undefined && canonical.sourceUrl !== value.sourceUrl)
  ) {
    return null;
  }
  return canonical;
}

export function resolveChatGptLocation({ chatUrl = null, projectUrl = null, savedMeta = null, defaultProjectUrl = null } = {}) {
  if (chatUrl && projectUrl) {
    const error = new Error('chatgpt_location_conflict');
    error.code = 'chatgpt_location_conflict';
    error.data = { fields: ['chatUrl', 'projectUrl'] };
    throw error;
  }
  if (chatUrl) {
    const entryTarget = parseChatGptEntryTarget(chatUrl);
    if (entryTarget.kind === 'canonical-conversation') {
      return { location: locationFromConversationUrl(entryTarget.chatUrl), entryTarget, source: 'explicit-chat' };
    }
    return { location: { kind: 'home' }, entryTarget, source: 'explicit-chat' };
  }
  if (projectUrl) {
    return { location: locationFromProjectUrl(projectUrl), entryTarget: null, source: 'explicit-project' };
  }
  const saved = decodePersistedChatGptLocation(savedMeta);
  if (saved.kind !== 'home') return { location: saved, entryTarget: null, source: 'saved-key' };
  if (defaultProjectUrl) {
    return { location: locationFromProjectUrl(defaultProjectUrl), entryTarget: null, source: 'default-project' };
  }
  return { location: { kind: 'home' }, entryTarget: null, source: 'home' };
}

export function derivedChatKey(chatUrl) {
  const target = parseChatGptEntryTarget(chatUrl);
  return chatKeyFromCanonicalUrl(target.chatUrl);
}

export const chatgptLocation = Object.freeze({
  providerId: 'chatgpt',
  hosts: Object.freeze([CHATGPT_HOST]),
  parseEntryTarget: parseChatGptEntryTarget,
  locationFromConversationUrl,
  locationFromProjectUrl,
  decodeLocation: decodeChatGptLocation,
  decodePersistedLocation: decodePersistedChatGptLocation,
  parseStrictOwnedLocation,
  projectUrlForLocation,
  conversationUrlForLocation,
  freshChatUrl,
  providerConversationIdFromLocation,
  canonicalProfileScopeId,
  assertLocationMatchesScope,
  // ChatGPT uses the same browser profile at home, in projects and in chats.
  assertPageScope: assertLocationMatchesScope,
  resolveLocation: resolveChatGptLocation,
  derivedChatKey,
  isValidProfileScopeId
});
