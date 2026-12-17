import {
  PROVIDER_DESCRIPTORS,
  SUPPORTED_PROVIDER_IDS,
  isSupportedProviderId
} from './providers/descriptors.mjs';
import {
  assertLocationMatchesScope,
  canonicalProfileScopeIdForLocation,
  detectProviderFromLocation,
  providerConversationIdFromLocation
} from './provider-location.mjs';

export const PROFILE_SCOPE_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._:-]{0,127})$/;
export const PROVIDER_CONVERSATION_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,255})$/;
export const CHATGPT_CONVERSATION_ID_PATTERN = PROVIDER_CONVERSATION_ID_PATTERN;
export const LIBRARY_LOCAL_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9_.:-]{0,255})$/;
const IDENTITY_KEYS = Object.freeze(['provider', 'profileScopeId', 'providerConversationId']);

function identityError(code, field, reason, extra = {}) {
  const error = new Error(code);
  error.code = code;
  error.data = { field, reason, ...extra };
  return error;
}

function assertExactKeys(value, keys) {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw identityError('invalid_conversation_identity', 'identity', 'unexpected_fields');
  }
}

export function parseProfileScopeId(value, { provider = null } = {}) {
  if (typeof value !== 'string' || !PROFILE_SCOPE_ID_PATTERN.test(value)) {
    throw identityError('invalid_profile_scope_id', 'profileScopeId', 'invalid_format');
  }
  if (provider && isSupportedProviderId(provider)) {
    const validator = PROVIDER_DESCRIPTORS[provider].location.isValidProfileScopeId;
    if (typeof validator === 'function' && !validator(value)) {
      throw identityError('invalid_profile_scope_id', 'profileScopeId', 'provider_scope_format_invalid', { provider });
    }
  }
  return value;
}

export function parseProviderConversationId(value) {
  if (typeof value !== 'string' || !PROVIDER_CONVERSATION_ID_PATTERN.test(value)) {
    throw identityError('invalid_provider_conversation_id', 'providerConversationId', 'invalid_format');
  }
  return value;
}

export const parseChatGptConversationId = parseProviderConversationId;

export function providerConversationIdFromOwnedLocation(location, { expectedProvider = null } = {}) {
  const id = providerConversationIdFromLocation(location, { expectedProvider });
  return parseProviderConversationId(id);
}

export function identityFromOwnedLocation(profileScopeId, location) {
  const provider = detectProviderFromLocation(location);
  if (!provider) {
    throw identityError('owned_conversation_required', 'location', 'canonical_conversation_required');
  }
  const baseScope = parseProfileScopeId(profileScopeId);
  const scoped = canonicalProfileScopeIdForLocation(location, { profileNamespace: baseScope });
  return Object.freeze({
    provider,
    profileScopeId: parseProfileScopeId(scoped, { provider }),
    providerConversationId: providerConversationIdFromOwnedLocation(location, { expectedProvider: provider })
  });
}

export function parseConversationIdentity(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw identityError('invalid_conversation_identity', 'identity', 'expected_object');
  }
  assertExactKeys(value, IDENTITY_KEYS);
  if (!isSupportedProviderId(value.provider)) {
    throw identityError('invalid_conversation_identity', 'provider', 'unsupported_provider', {
      supportedProviders: SUPPORTED_PROVIDER_IDS
    });
  }
  const provider = value.provider;
  return Object.freeze({
    provider,
    profileScopeId: parseProfileScopeId(value.profileScopeId, { provider }),
    providerConversationId: parseProviderConversationId(value.providerConversationId)
  });
}

export function formatConversationIdentity(value) {
  const identity = parseConversationIdentity(value);
  return `${identity.provider}/${identity.profileScopeId}/${identity.providerConversationId}`;
}

export const canonicalIdentityKey = formatConversationIdentity;

export function sameConversationIdentity(left, right) {
  return formatConversationIdentity(left) === formatConversationIdentity(right);
}

export const identitiesEqual = sameConversationIdentity;

export function assertIdentityMatchesLocation(identity, location) {
  const parsed = parseConversationIdentity(identity);
  const locationProvider = detectProviderFromLocation(location);
  if (!locationProvider) {
    throw identityError('owned_conversation_required', 'location', 'canonical_conversation_required');
  }
  if (locationProvider !== parsed.provider) {
    throw identityError('conversation_scope_mismatch', 'provider', 'provider_mismatch', {
      expectedProvider: parsed.provider,
      actualProvider: locationProvider
    });
  }
  assertLocationMatchesScope(location, parsed.profileScopeId, { expectedProvider: parsed.provider });
  const locationConversationId = providerConversationIdFromOwnedLocation(location, { expectedProvider: parsed.provider });
  if (locationConversationId !== parsed.providerConversationId) {
    throw identityError('conversation_scope_mismatch', 'providerConversationId', 'conversation_id_mismatch', {
      expectedConversationId: parsed.providerConversationId,
      actualConversationId: locationConversationId
    });
  }
  return parsed;
}
