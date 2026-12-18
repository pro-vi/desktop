import { locationFromConversationUrl } from '../provider-location.mjs';
import {
  LIBRARY_LOCAL_ID_PATTERN,
  identityFromOwnedLocation,
  sameConversationIdentity
} from '../conversation-identity.mjs';
import { parseTranscriptSourceKey } from '../transcript-source-contract.mjs';
import { getTabIdFromUrl, normalizeVendorToken, trimOrNull } from './request-fields.mjs';

// Checks that a query naming a live transcript source still reaches the
// conversation, key and tab that source is bound to.

export function liveContinuationError() {
  const error = new Error('conversation-not-live-bound');
  error.code = 'conversation-not-live-bound';
  return error;
}

export function assertLiveContinuationSelectors(body, requestUrl) {
  const hasSelector = (value) => value !== null && value !== undefined && String(value).trim() !== '';
  if (
    hasSelector(body?.tabId) ||
    hasSelector(body?.model) ||
    hasSelector(body?.vendorId) ||
    hasSelector(body?.projectUrl) ||
    body?.imageGeneration === true ||
    getTabIdFromUrl(requestUrl)
  ) {
    throw liveContinuationError();
  }
}

export function assertLiveContinuationTab(source, tabMeta) {
  const expectedProvider = normalizeVendorToken(source?.identity?.provider || '');
  if (
    !source ||
    !tabMeta ||
    !expectedProvider ||
    tabMeta.key !== source.key ||
    normalizeVendorToken(tabMeta.vendorId || '') !== expectedProvider
  ) {
    throw liveContinuationError();
  }
}

export function assertLiveContinuationServedRoute(source, requestedUrl, servedUrl) {
  try {
    const sourceIdentity = identityFromOwnedLocation(
      source.identity.profileScopeId,
      source.target.location
    );
    const requestedIdentity = identityFromOwnedLocation(
      source.identity.profileScopeId,
      locationFromConversationUrl(requestedUrl)
    );
    const servedIdentity = identityFromOwnedLocation(
      source.identity.profileScopeId,
      locationFromConversationUrl(servedUrl)
    );
    if (
      sameConversationIdentity(sourceIdentity, source.identity) &&
      sameConversationIdentity(requestedIdentity, source.identity) &&
      sameConversationIdentity(servedIdentity, source.identity)
    ) return;
  } catch {}
  throw liveContinuationError();
}

export function createLiveContinuation({ tabs, transcriptSync }) {
  function assertLiveContinuationTabInventory(source) {
    const rows = tabs.listTabs?.();
    if (!Array.isArray(rows)) throw liveContinuationError();
    const matches = rows.filter((tab) => tab?.key === source?.key);
    if (matches.length > 1) throw liveContinuationError();
    if (matches.length === 1) assertLiveContinuationTab(source, matches[0]);
  }

  async function requireLiveContinuationBinding({ liveSourceId, key, conversationUrl } = {}) {
    const sourceId = trimOrNull(liveSourceId);
    const requestedUrl = trimOrNull(conversationUrl);
    let sourceKey;
    try {
      sourceKey = parseTranscriptSourceKey(key);
    } catch {
      throw liveContinuationError();
    }
    if (
      !sourceId ||
      !LIBRARY_LOCAL_ID_PATTERN.test(sourceId) ||
      !requestedUrl ||
      !transcriptSync ||
      typeof transcriptSync.list !== 'function'
    ) {
      throw liveContinuationError();
    }
    let requestedLocation;
    try {
      requestedLocation = locationFromConversationUrl(requestedUrl);
    } catch {
      throw liveContinuationError();
    }
    let sources;
    try {
      sources = await transcriptSync.list();
    } catch (error) {
      const code = String(error?.code || error?.message || '');
      if (code === 'transcript_service_unavailable' || code.startsWith('transcript_store_')) {
        const safe = new Error(code);
        safe.code = code;
        throw safe;
      }
      throw liveContinuationError();
    }
    if (!Array.isArray(sources)) throw liveContinuationError();
    const matches = sources.filter((source) => {
      let storedSourceKey;
      try {
        storedSourceKey = parseTranscriptSourceKey(source?.key);
      } catch {
        return false;
      }
      if (
        source?.id !== sourceId ||
        source?.enabled !== true ||
        storedSourceKey !== sourceKey ||
        !source?.identity ||
        source?.target?.kind !== 'owned-conversation' ||
        !source.target.location
      ) return false;
      try {
        const sourceIdentity = identityFromOwnedLocation(
          source.identity.profileScopeId,
          source.target.location
        );
        const requestedIdentity = identityFromOwnedLocation(
          source.identity.profileScopeId,
          requestedLocation
        );
        if (
          !sameConversationIdentity(sourceIdentity, source.identity) ||
          !sameConversationIdentity(requestedIdentity, source.identity)
        ) return false;
        return true;
      } catch {
        return false;
      }
    });
    if (matches.length !== 1) throw liveContinuationError();
    return matches[0];
  }

  return { assertLiveContinuationTabInventory, requireLiveContinuationBinding };
}
