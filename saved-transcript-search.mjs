import { createHash } from 'node:crypto';
import { formatConversationIdentity, parseProfileScopeId } from './conversation-identity.mjs';
import { isSupportedProviderId } from './providers/descriptors.mjs';
import { assertNoForbiddenSecrets } from './privacy-projection.mjs';
import { fitTranscriptPage, parseTranscriptQuery, savedPassages } from './transcript-query.mjs';

const fields = new Set([
  'scope', 'provider', 'profileScopeId', 'search', 'flexibleWhitespace', 'roles', 'previewChars', 'limit',
  'maxResponseBytes', 'cursor', 'refresh', 'includeFiles'
]);
export const SAVED_SEARCH_CURSOR = /^[1-9]\d{0,15}\.[\w-]{43}$/;

function fail(code) {
  throw Object.assign(new Error(code), { code });
}

export function parseSavedSearch(request) {
  const { scope, provider = 'chatgpt', profileScopeId = 'profile-main', cursor, ...options } = request;
  if (scope !== 'saved' || !isSupportedProviderId(provider) || Object.keys(request).some(key => !fields.has(key)) ||
    options.search === undefined || (options.refresh !== undefined && options.refresh !== 'never') ||
    (options.roles !== undefined && (!Array.isArray(options.roles) || options.roles.some(role => typeof role !== 'string'))) ||
    (options.includeFiles !== undefined && options.includeFiles !== false)) {
    fail('transcript_query_invalid');
  }
  parseProfileScopeId(profileScopeId, { provider });
  if (cursor !== undefined && (typeof cursor !== 'string' || !SAVED_SEARCH_CURSOR.test(cursor))) fail('transcript_cursor_mismatch');
  const offset = cursor === undefined ? 0 : Number(cursor.split('.')[0]);
  if (!Number.isSafeInteger(offset)) fail('transcript_cursor_mismatch');
  return { provider, profileScopeId, offset, query: parseTranscriptQuery(options) };
}

// Only current references are discoverable. Walking the blob directory
// would also find previous versions and conversations the user forgot.
async function savedSources(store, imported, provider, profileScopeId, signal) {
  if (typeof store.list !== 'function' || (provider === 'chatgpt' && imported && typeof imported.list !== 'function')) {
    fail('transcript_service_unavailable');
  }
  const selected = new Map();
  const inScope = identity => identity.provider === provider && identity.profileScopeId === profileScopeId;
  if (provider === 'chatgpt' && imported) {
    let cursor;
    do {
      signal?.throwIfAborted();
      let page;
      try {
        page = await imported.list({ profileScopeId, cursor, limit: 100 });
      } catch (error) {
        fail(error.code === 'catalog_cursor_mismatch' ? 'transcript_stale_capture' : 'transcript_service_unavailable');
      }
      for (const { identity, latestImportedSnapshot } of page.items) {
        if (inScope(identity)) selected.set(formatConversationIdentity(identity), { identity, latestImportedSnapshot });
      }
      cursor = page.nextCursor;
    } while (cursor);
  }
  signal?.throwIfAborted();
  for (const { id, identity, enabled, latestLiveSnapshot } of await store.list()) {
    if (!inScope(identity)) continue;
    const key = formatConversationIdentity(identity);
    if (!enabled) selected.delete(key);
    else selected.set(key, { ...selected.get(key), identity, id, latestLiveSnapshot });
  }
  const sources = [...selected.keys()].sort().map(key => selected.get(key));
  return { sources, digest: createHash('sha256').update(JSON.stringify(sources)).digest('hex') };
}

function unavailable(error) {
  return error.code === 'privacy_projection_forbidden' || error.code === 'transcript_snapshot_identity_mismatch' ||
    error.code?.startsWith('library_blob_');
}

export async function searchSavedTranscripts(request, { store, imported, blobs, loadSnapshot, savedPages, signal }) {
  const { provider, profileScopeId, offset, query } = parseSavedSearch(request);
  const { sources, digest } = await savedSources(store, imported, provider, profileScopeId, signal);
  const scan = createHash('sha256').update(JSON.stringify([digest, provider, profileScopeId,
    query.search, query.roles, query.previewChars, ...(query.flexibleWhitespace ? [true] : [])]));
  const key = scan.copy().digest('hex');
  const previous = request.cursor ? savedPages.get(key) : null;
  const counts = [];
  const coverage = { checked: 0, missing: 0, unavailable: 0 };
  const turns = [];
  let total = 0;

  // Only reuse counts outside this page. A file with competing live and
  // imported versions always goes through snapshot selection again.
  const read = async (source, index) => {
    const prior = previous?.[index];
    if (prior && (!prior.count || prior.start + prior.count <= offset || prior.start >= offset + query.limit) &&
      await prior.unchanged()) return { prior };
    const latest = await loadSnapshot(source, signal);
    if (latest && !(source.latestLiveSnapshot && source.latestImportedSnapshot)) {
      latest.unchanged = blobs.snapshotCheck?.(latest.snapshot);
    }
    return latest;
  };

  // Bound open files, then consume each group in identity order.
  const width = 4;
  for (let start = 0; start < sources.length; start += width) {
    signal?.throwIfAborted();
    const group = sources.slice(start, start + width);
    const loaded = await Promise.allSettled(group.map((source, i) => read(source, start + i)));
    for (const [i, result] of loaded.entries()) {
      signal?.throwIfAborted();
      try {
        if (result.status === 'rejected') throw result.reason;
        if (!result.value) {
          coverage.missing++;
          scan.update('missing');
          continue;
        }
        const { snapshot, ref, prior, unchanged } = result.value;
        if (prior) {
          counts[start + i] = prior;
          scan.update(prior.hash);
          total += prior.count;
        } else {
          const page = savedPassages(snapshot.turns, query, offset - total, query.limit - turns.length);
          for (const hit of page.hits) turns.push({ conversation: group[i].identity, snapshot: ref, ...hit });
          if (unchanged) counts[start + i] = { start: total, count: page.total, hash: ref.hash, unchanged };
          scan.update(ref.hash);
          total += page.total;
        }
        coverage.checked++;
      } catch (error) {
        if (!unavailable(error)) throw error;
        coverage.unavailable++;
        scan.update('unavailable');
      }
    }
  }
  const current = await savedSources(store, imported, provider, profileScopeId, signal);
  signal?.throwIfAborted();
  if (current.digest !== digest) fail('transcript_stale_capture');
  const cursorAt = n => n + '.' + scan.copy().update(String(n)).digest('base64url');
  if (request.cursor && (offset >= total || request.cursor !== cursorAt(offset))) fail('transcript_cursor_mismatch');
  const result = fitTranscriptPage(turns, 0, query.maxResponseBytes, (start, end, truncatedByBytes) => ({
    scope: 'saved', provider, profileScopeId, coverage, total, turns: [], truncatedByBytes,
    ...(query.flexibleWhitespace ? { flexibleWhitespace: true } : {}),
    nextCursor: offset + end < total ? cursorAt(offset + end) : null
  }));
  assertNoForbiddenSecrets(result, { field: 'savedTranscriptSearch' });
  savedPages.delete(key);
  if (result.nextCursor && counts.length) {
    savedPages.set(key, counts);
    if (savedPages.size > 2) savedPages.delete(savedPages.keys().next().value);
  }
  return result;
}
