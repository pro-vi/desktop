import {
  PROVIDER_DESCRIPTORS,
  detectProviderFromUrl,
  getProviderDescriptor,
  isSupportedProviderId
} from './providers/descriptors.mjs';
import { chatKeyFromCanonicalUrl } from './providers/location-helpers.mjs';

function locationError(code, data = {}) {
  const error = new Error(code);
  error.code = code;
  error.data = data;
  return error;
}

export function detectProviderFromLocation(location, { fallback = null } = {}) {
  if (location && typeof location === 'object' && !Array.isArray(location)) {
    if (isSupportedProviderId(location.provider)) return location.provider;
    for (const candidate of [location.conversationUrl, location.projectUrl, location.origin, location.sourceUrl]) {
      const detected = detectProviderFromUrl(candidate);
      if (detected) return detected;
    }
    if (Object.hasOwn(location, 'accountIndex')) return 'gemini';
  }
  return fallback;
}

export function parseEntryTarget(value, { provider = null } = {}) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const detected = detectProviderFromUrl(value);
  if (provider !== null) {
    const descriptor = getProviderDescriptor(provider);
    if (detected && detected !== descriptor.id) {
      throw locationError('conversation_scope_mismatch', {
        expectedProvider: descriptor.id,
        actualProvider: detected,
        field: 'chatUrl'
      });
    }
    const target = descriptor.location.parseEntryTarget(value);
    return target ? { provider: descriptor.id, ...target } : null;
  }
  if (!detected) {
    throw locationError('invalid_provider_url', { field: 'chatUrl', reason: 'unsupported_origin' });
  }
  const target = PROVIDER_DESCRIPTORS[detected].location.parseEntryTarget(value);
  return target ? { provider: detected, ...target } : null;
}

export function locationFromConversationUrl(value, { provider = null, sourceUrl = null } = {}) {
  const detected = detectProviderFromUrl(value);
  const resolvedProvider = provider ?? detected;
  if (!resolvedProvider || !isSupportedProviderId(resolvedProvider)) {
    throw locationError('invalid_provider_url', { field: 'conversationUrl', reason: 'unsupported_origin' });
  }
  if (provider && detected && detected !== provider) {
    throw locationError('conversation_scope_mismatch', {
      expectedProvider: provider,
      actualProvider: detected,
      field: 'conversationUrl'
    });
  }
  return PROVIDER_DESCRIPTORS[resolvedProvider].location.locationFromConversationUrl(value, { sourceUrl });
}

export function locationFromProjectUrl(value, { provider = null } = {}) {
  const detected = detectProviderFromUrl(value);
  const resolvedProvider = provider ?? detected ?? 'chatgpt';
  const descriptor = getProviderDescriptor(resolvedProvider);
  if (provider && detected && detected !== descriptor.id) {
    throw locationError('conversation_scope_mismatch', {
      expectedProvider: descriptor.id,
      actualProvider: detected,
      field: 'projectUrl'
    });
  }
  if (typeof descriptor.location.locationFromProjectUrl !== 'function') {
    throw locationError('project_unavailable', { provider: descriptor.id, field: 'projectUrl' });
  }
  return descriptor.location.locationFromProjectUrl(value);
}

export function conversationUrlForLocation(location) {
  const provider = detectProviderFromLocation(location);
  if (!provider) return null;
  return PROVIDER_DESCRIPTORS[provider].location.conversationUrlForLocation(location);
}

export function projectUrlForLocation(location) {
  const provider = detectProviderFromLocation(location);
  if (!provider) return null;
  return PROVIDER_DESCRIPTORS[provider].location.projectUrlForLocation(location);
}

export function freshChatUrlForProvider(provider, currentUrl = null) {
  return getProviderDescriptor(provider).location.freshChatUrl(currentUrl);
}

// Reads an address as a place a prompt can go: a conversation, a shared chat to
// continue, a project (a new chat in it), or the page a site opens for a new chat.
// Any other page is null, among them a sign-in page, a chat that still shows its
// temporary id, and a new-chat page with a query, which can ask for another kind.
export function destinationFromUrl(url) {
  const provider = detectProviderFromUrl(url);
  if (!provider) return null;
  try {
    const target = parseEntryTarget(url);
    return { kind: target.kind === 'shared-snapshot' ? target.kind : 'conversation', url: target.chatUrl };
  } catch {}
  try {
    return { kind: 'project', url: locationFromProjectUrl(url).projectUrl };
  } catch {}
  const newChatUrl = freshChatUrlForProvider(provider, url);
  return new URL(url).href === newChatUrl ? { kind: 'new-chat', url: newChatUrl } : null;
}

export function providerConversationIdFromLocation(location, { expectedProvider = null } = {}) {
  const provider = detectProviderFromLocation(location);
  if (!provider) {
    throw locationError('owned_conversation_required', { field: 'location', reason: 'canonical_conversation_required' });
  }
  if (expectedProvider && provider !== expectedProvider) {
    throw locationError('conversation_scope_mismatch', {
      expectedProvider,
      actualProvider: provider,
      field: 'location'
    });
  }
  return PROVIDER_DESCRIPTORS[provider].location.providerConversationIdFromLocation(location);
}

export function canonicalProfileScopeIdForLocation(location, { profileNamespace = 'profile-main' } = {}) {
  const provider = detectProviderFromLocation(location);
  if (!provider) {
    throw locationError('owned_conversation_required', { field: 'location', reason: 'canonical_conversation_required' });
  }
  return PROVIDER_DESCRIPTORS[provider].location.canonicalProfileScopeId(location, { profileNamespace });
}

export function sameConversationDocumentUrl(expectedUrl, actualUrl) {
  if (!expectedUrl || !actualUrl) return true;
  if (expectedUrl === actualUrl) return true;
  try {
    const expLoc = locationFromConversationUrl(expectedUrl);
    const actLoc = locationFromConversationUrl(actualUrl);
    const expProvider = detectProviderFromLocation(expLoc);
    const actProvider = detectProviderFromLocation(actLoc);
    if (!expProvider || expProvider !== actProvider) return false;
    const expId = providerConversationIdFromLocation(expLoc, { expectedProvider: expProvider });
    const actId = providerConversationIdFromLocation(actLoc, { expectedProvider: actProvider });
    if (expId !== actId) return false;
    return canonicalProfileScopeIdForLocation(expLoc) === canonicalProfileScopeIdForLocation(actLoc);
  } catch {
    return false;
  }
}

export function assertLocationMatchesScope(location, profileScopeId, { expectedProvider = null } = {}) {
  const provider = detectProviderFromLocation(location);
  if (!provider) {
    throw locationError('owned_conversation_required', { field: 'location', reason: 'canonical_conversation_required' });
  }
  if (expectedProvider && provider !== expectedProvider) {
    throw locationError('conversation_scope_mismatch', {
      expectedProvider,
      actualProvider: provider,
      field: 'location'
    });
  }
  PROVIDER_DESCRIPTORS[provider].location.assertLocationMatchesScope(location, profileScopeId);
}

export function parseStrictOwnedLocation(value, { expectedProvider = null } = {}) {
  const provider = detectProviderFromLocation(value);
  if (!provider) return null;
  if (expectedProvider && provider !== expectedProvider) return null;
  try {
    return PROVIDER_DESCRIPTORS[provider].location.parseStrictOwnedLocation(value);
  } catch {
    return null;
  }
}

export function decodeLocation(input, { provider = 'chatgpt' } = {}) {
  const resolved = detectProviderFromLocation(input, { fallback: provider });
  if (!isSupportedProviderId(resolved)) return { kind: 'home' };
  return PROVIDER_DESCRIPTORS[resolved].location.decodeLocation(input);
}

export function decodePersistedLocation(input, { vendorId = null } = {}) {
  if (typeof input === 'string') {
    const detected = detectProviderFromUrl(input) || vendorId || 'chatgpt';
    if (!isSupportedProviderId(detected)) return { kind: 'home' };
    return PROVIDER_DESCRIPTORS[detected].location.decodePersistedLocation(input);
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { kind: 'home' };
  const detected =
    (isSupportedProviderId(vendorId) ? vendorId : null) ||
    (isSupportedProviderId(input.vendorId) ? input.vendorId : null) ||
    detectProviderFromLocation(input.location) ||
    detectProviderFromUrl(input.conversationUrl) ||
    detectProviderFromUrl(input.projectUrl) ||
    'chatgpt';
  return PROVIDER_DESCRIPTORS[detected].location.decodePersistedLocation(input);
}

export function resolveProviderLocation({
  provider = 'chatgpt',
  chatUrl = null,
  projectUrl = null,
  savedMeta = null,
  defaultProjectUrl = null
} = {}) {
  const descriptor = getProviderDescriptor(provider);
  if (chatUrl) {
    const detected = detectProviderFromUrl(chatUrl);
    if (detected && detected !== descriptor.id) {
      throw locationError('conversation_scope_mismatch', {
        expectedProvider: descriptor.id,
        actualProvider: detected,
        field: 'chatUrl'
      });
    }
  }
  return descriptor.location.resolveLocation({ chatUrl, projectUrl, savedMeta, defaultProjectUrl });
}

export function derivedChatKey(chatUrl, { provider = null } = {}) {
  const target = parseEntryTarget(chatUrl, { provider });
  if (!target) {
    throw locationError('invalid_provider_url', { field: 'chatUrl', reason: 'missing_url' });
  }
  return chatKeyFromCanonicalUrl(target.chatUrl);
}
