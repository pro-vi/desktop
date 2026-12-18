import { URL } from 'node:url';
import { normalizePersistedKeyMeta, readProjects, writeProjects } from '../state.mjs';
import {
  conversationUrlForLocation,
  detectProviderFromLocation,
  locationFromConversationUrl,
  locationFromProjectUrl,
  parseEntryTarget,
  projectUrlForLocation
} from '../provider-location.mjs';
import {
  formatConversationIdentity,
  identityFromOwnedLocation,
  providerConversationIdFromOwnedLocation
} from '../conversation-identity.mjs';

// Conversation and project URLs, and the location saved for each key.

function normalizeLocationUrl(value) {
  const text = String(value || '').trim();
  if (!text) return null;
  try {
    return new URL(text).toString();
  } catch {
    return text;
  }
}

export function extractConversationUrl(value) {
  const text = normalizeLocationUrl(value);
  if (!text) return null;
  try {
    const target = parseEntryTarget(text);
    if (target?.kind === 'canonical-conversation') return target.chatUrl;
  } catch {}
  try {
    const parsed = new URL(text);
    return /\/c\/[^/]+\/?$/.test(parsed.pathname) ? parsed.toString() : null;
  } catch {
    return /\/c\/[^/?#]+/.test(text) ? text : null;
  }
}

function extractProjectUrl(value) {
  const text = normalizeLocationUrl(value);
  if (!text) return null;
  try {
    const parsed = new URL(text);
    return /\/project\/?$/.test(parsed.pathname) ? parsed.toString() : null;
  } catch {
    return /\/project\/?$/.test(text) ? text : null;
  }
}

export function conversationIdFromUrl(value) {
  try {
    return providerConversationIdFromOwnedLocation(locationFromConversationUrl(value));
  } catch {
    return null;
  }
}

export function scopedConversationKeyFromUrl(value) {
  try {
    const location = locationFromConversationUrl(value);
    return formatConversationIdentity(identityFromOwnedLocation('profile-main', location));
  } catch {
    return null;
  }
}

// Throws `code` unless the served URL names the same conversation or project as
// the target. A target or served URL without a readable id fails the check.
export function assertServedLocation({ idOf, target, servedUrl, code }) {
  const targetId = idOf(target);
  if (targetId !== null && idOf(servedUrl) === targetId) return;
  const error = new Error(code);
  error.data = { expected: target, servedUrl: servedUrl || null };
  throw error;
}

function deriveProjectUrlFromConversationUrl(value) {
  const conversationUrl = extractConversationUrl(value);
  if (!conversationUrl) return null;
  try {
    const parsed = new URL(conversationUrl);
    const idx = parsed.pathname.indexOf('/c/');
    const prefix = idx > 0 ? parsed.pathname.slice(0, idx) : '';
    if (!prefix || prefix === '/') return null;
    parsed.pathname = `${prefix}/project`;
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    const match = conversationUrl.match(/^(https?:\/\/[^/]+(?:\/[^/?#]+)+)\/c\/[^/?#]+/);
    return match ? `${match[1]}/project` : null;
  }
}

function locationPatchForPersistence({ url = null, projectUrl = null, conversationUrl = null } = {}) {
  const nextConversationUrl = extractConversationUrl(conversationUrl || url);
  const nextProjectUrl =
    extractProjectUrl(projectUrl || url) ||
    deriveProjectUrlFromConversationUrl(conversationUrl || url) ||
    null;
  const patch = {};
  if (nextConversationUrl) {
    try {
      const location = locationFromConversationUrl(nextConversationUrl);
      const provider = detectProviderFromLocation(location);
      if (provider && provider !== 'chatgpt') patch.vendorId = provider;
      patch.location = location;
      patch.projectUrl = projectUrlForLocation(location);
      patch.conversationUrl = conversationUrlForLocation(location);
    } catch {}
  } else if (nextProjectUrl) {
    try {
      const location = locationFromProjectUrl(nextProjectUrl);
      const provider = detectProviderFromLocation(location);
      if (provider && provider !== 'chatgpt') patch.vendorId = provider;
      patch.location = location;
      patch.projectUrl = projectUrlForLocation(location);
      patch.conversationUrl = null;
    } catch {}
  }
  return patch;
}

// Whether a served URL is a canonical owned conversation — the transcript
// publication gate. parseEntryTarget throws on non-conforming conversation
// URLs, so callers route through this instead.
export function isCanonicalConversationUrl(url) {
  try {
    return parseEntryTarget(url)?.kind === 'canonical-conversation';
  } catch {
    return false;
  }
}

export function createKeyLocations({ stateDir }) {
  // Persistent key -> normalized multi-provider location & intent metadata map.
  let keyMetaByKey = {};
  let keyMetaWriteQueue = Promise.resolve();
  const projectsReady = readProjects(stateDir).then((p) => { keyMetaByKey = p; }).catch(() => {});
  function persistKeyMeta(key, patch) {
    if (!key || !patch) return Promise.resolve(null);
    const operation = keyMetaWriteQueue.catch(() => {}).then(async () => {
      const hasExisting = Object.hasOwn(keyMetaByKey, key);
      const existing = normalizePersistedKeyMeta(keyMetaByKey[key]);
      const dotPatch = patch.recipient?.kind === 'dot';
      if (dotPatch && hasExisting && existing.recipient?.kind !== 'dot') throw new Error('recipient_conflict');
      if (!dotPatch && existing.recipient?.kind === 'dot') throw new Error('recipient_conflict');
      const updated = normalizePersistedKeyMeta(dotPatch ? patch : { ...existing, ...patch });
      if (JSON.stringify(existing) === JSON.stringify(updated)) return updated;
      const previous = keyMetaByKey;
      const snapshot = { ...previous, [key]: updated };
      keyMetaByKey = snapshot;
      try {
        await writeProjects(snapshot, stateDir);
      } catch (error) {
        if (dotPatch) {
          keyMetaByKey = previous;
          throw error;
        }
      }
      return updated;
    });
    keyMetaWriteQueue = operation;
    return operation;
  }
  function getPersistedKeyMeta(key) {
    return key ? normalizePersistedKeyMeta(keyMetaByKey[key]) : null;
  }
  function hasPersistedKeyMeta(key) {
    return Object.hasOwn(keyMetaByKey, key);
  }

  function persistKeyLocation(key, { url = null, projectUrl = null, conversationUrl = null, sourceUrl = null } = {}) {
    if (!key) return Promise.resolve(null);
    const patch = locationPatchForPersistence({ url, projectUrl, conversationUrl });
    if (!Object.keys(patch).length) return Promise.resolve(null);
    if (sourceUrl && patch.location && patch.conversationUrl) {
      patch.location = { ...patch.location, sourceUrl };
    }
    return Promise.resolve(persistKeyMeta(key, patch)).then(() => patch);
  }

  return {
    projectsReady, persistKeyMeta, getPersistedKeyMeta, hasPersistedKeyMeta, persistKeyLocation
  };
}
